import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import type { SafeProfileSource } from './dto/safe-profile.dto';
import { User, UserStatus } from './entities/user.entity';

export type CreateUserData = Pick<User, 'email' | 'passwordHash' | 'status'>;

/**
 * What `findProfileById` loads: exactly what the projector reads, never `passwordHash`.
 * One type for both, so a column the projector starts reading must be added to the select too.
 */
export type ProfileRow = SafeProfileSource;

/** What `findPhotoRefById` loads: just enough to decide 404 vs reading storage. */
export type PhotoRef = Pick<User, 'id' | 'status' | 'photoKey'>;

/**
 * Data access for the `users` table. Other modules go through this service
 * instead of injecting the repository themselves.
 *
 * Runs inside the caller's transaction automatically: typeorm-transactional
 * patches repositories, so a `@Transactional()` method in AuthModule that calls
 * `create()` gets the same DB transaction without passing anything around.
 */
@Injectable()
export class UsersService {
  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
  ) {}

  /** `email` must already be normalized (trimmed + lowercased) by the DTO. */
  findByEmail(email: string): Promise<User | null> {
    return this.users.findOneBy({ email });
  }

  findById(id: string): Promise<User | null> {
    return this.users.findOneBy({ id });
  }

  /**
   * `GET /users/{id}` (viewing plan "What the profile query selects"): the 7 profile sources +
   * `photo_key` (to compute photoUrl). An explicit select, so `password_hash` never reaches memory
   * on this path, even if someone later logs or spreads the row by mistake.
   * `id` must already be a UUID: Postgres rejects anything else on a `uuid` column (22P02 → 500).
   */
  findProfileById(id: string): Promise<ProfileRow | null> {
    return this.users.findOne({
      where: { id },
      select: {
        id: true,
        email: true,
        displayName: true,
        photoKey: true,
        status: true,
        createdAt: true,
        updatedAt: true,
      },
    });
  }

  /** `GET /users/{id}/photo`: only what the 404 decision and the storage read need. Same UUID rule. */
  findPhotoRefById(id: string): Promise<PhotoRef | null> {
    return this.users.findOne({
      where: { id },
      select: { id: true, status: true, photoKey: true },
    });
  }

  /**
   * `SELECT id, status` only, for the per-request access check (plan A6). It runs on every
   * protected request, so it never loads the password hash or anything else it doesn't need.
   */
  findStatusById(id: string): Promise<Pick<User, 'id' | 'status'> | null> {
    return this.users.findOne({
      where: { id },
      select: { id: true, status: true },
    });
  }

  /**
   * `SELECT … FOR UPDATE`: must run inside a `@Transactional()` caller, or the lock is released at once.
   * Login uses this row as a per-user mutex (plan B "Login" 5.1): it exists even when no
   * challenge row does yet, so two parallel logins can't both create one.
   */
  lockById(id: string): Promise<User | null> {
    return this.users.findOne({
      where: { id },
      lock: { mode: 'pessimistic_write' },
    });
  }

  /** pending → active, after a successful registration confirmation. */
  async activate(id: string): Promise<void> {
    await this.users.update(id, { status: UserStatus.Active });
  }

  /**
   * Inserts a user. A duplicate email is NOT checked here: the unique constraint
   * throws a QueryFailedError with Postgres code 23505, and the caller maps it to 409.
   */
  create(data: CreateUserData): Promise<User> {
    return this.users.save(this.users.create(data));
  }
}
