import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { User } from '@/modules/users/entities/user.entity';

/**
 * The access check's one DB read: "does `sub` exist, and what is its status?" (spec §1 stage 2).
 *
 * Its own repository instead of UsersService: UsersModule must use ProtectedChain (deletion-confirm),
 * and AuthModule imports UsersModule, so the chain cannot depend on UsersModule (a module cycle).
 * Same query as `UsersService.findStatusById`: id and status only, never the hash or the email.
 */
@Injectable()
export class UserStatusReader {
  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
  ) {}

  findStatusById(id: string): Promise<Pick<User, 'id' | 'status'> | null> {
    return this.users.findOne({
      where: { id },
      select: { id: true, status: true },
    });
  }
}
