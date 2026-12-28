import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Transactional } from 'typeorm-transactional';

import { ConfigService } from '@/core/config/config.service';
import { isQueryCanceled } from '@/core/database/postgres-errors';
import { ApiException } from '@/core/http/api-exception';

import { toSafeProfile } from '../dto/safe-profile.dto';
import type { UserListPageDto } from '../dto/user-list-page.dto';
import { User, type UserStatus } from '../entities/user.entity';
import {
  type ListPosition,
  type ListWalk,
  UserListCursor,
  type VerifiedCursor,
} from './user-list-cursor';
import {
  buildUserListQuery,
  positionOf,
  SNAPSHOT_SQL,
  type UserListRow,
} from './user-list.sql';
import type { NormalizedListQuery } from './user-list.types';

/** Listing doc 1.3.1: "The database query has a timeout of 2 seconds." A fixed string, never a parameter. */
export const LIST_STATEMENT_TIMEOUT = '2s';

/**
 * `GET /admin/users` (listing doc 1.3.1 steps 4–9). Called only after the guards passed
 * `users@list` and the DTO normalized the query.
 */
@Injectable()
export class UserListService {
  private readonly logger = new Logger(UserListService.name);

  constructor(
    @InjectRepository(User) private readonly users: Repository<User>,
    private readonly cursor: UserListCursor,
    private readonly config: ConfigService,
  ) {}

  /**
   * Cursor first (step 5): a bad cursor costs no database work. Then one transaction for the
   * snapshot read and the page query, both bounded by `statement_timeout`.
   */
  async list(
    actorUserId: string,
    query: NormalizedListQuery,
    rawCursor?: string,
  ): Promise<UserListPageDto> {
    const startedAt = performance.now();

    let verified: VerifiedCursor | null = null;
    if (rawCursor !== undefined) {
      try {
        verified = this.cursor.verify(rawCursor, query);
      } catch (error) {
        // Doc 1.5: "400 invalid_cursor … by a safe category". Never the cursor itself or its payload.
        this.logger.warn(
          `users.list_invalid_cursor actorUserId=${actorUserId}`,
        );
        throw error;
      }
    }

    let fetched: { walk: ListWalk; rows: UserListRow[] };
    try {
      fetched = await this.fetch(query, verified?.walk, verified?.position);
    } catch (error) {
      if (!isQueryCanceled(error)) throw error;
      // 57014: the timeout fired, the transaction is rolled back, no partial page is returned.
      this.logger.warn(
        `users.list_timeout actorUserId=${actorUserId} durationMs=${this.since(startedAt)}`,
      );
      throw new ApiException(
        HttpStatus.SERVICE_UNAVAILABLE,
        'service_unavailable',
        'Service unavailable',
      );
    }
    const { walk, rows } = fetched;

    // `limit + 1` was selected: an extra row means there is a next page, and it is never returned.
    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    const nextCursor =
      rows.length > query.limit && last
        ? this.cursor.sign(query, walk, positionOf(query.sort, last))
        : null;

    this.audit(actorUserId, query, page.length, nextCursor !== null, startedAt);

    const baseUrl = this.config.get('PUBLIC_API_BASE_URL');
    return {
      items: page.map((row) =>
        toSafeProfile(
          {
            id: row.id,
            email: row.email,
            displayName: row.display_name,
            photoKey: row.photo_key,
            status: row.status as UserStatus,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
          },
          baseUrl,
        ),
      ),
      nextCursor,
    };
  }

  @Transactional()
  private async fetch(
    query: NormalizedListQuery,
    walk: ListWalk | undefined,
    position: ListPosition | undefined,
  ): Promise<{ walk: ListWalk; rows: UserListRow[] }> {
    // LOCAL: ends with this transaction, so the pooled connection doesn't keep a 2 s limit for others.
    await this.users.query(
      `SET LOCAL statement_timeout = '${LIST_STATEMENT_TIMEOUT}'`,
    );
    // First page: the walk starts at the DB clock (step 4), not the app clock, so `created_at < snapshotAt`
    // compares two values from the same clock.
    if (!walk) {
      const [{ snapshotAt }] =
        await this.users.query<{ snapshotAt: string }[]>(SNAPSHOT_SQL);
      walk = this.cursor.startWalk(snapshotAt);
    }
    const { sql, params } = buildUserListQuery(
      query,
      walk.snapshotAt,
      position,
    );
    const rows = await this.users.query<UserListRow[]>(sql, params);
    return { walk, rows };
  }

  /**
   * The success line (doc 1.5): actor, the NAMES and whitelisted values of the parameters, the page
   * size and `hasNext`, the duration. Never `q`, the cursor, the URL or anything from `items`.
   * `searchBy`, `sort` and `order` are enum values the DTO already checked, so they can't inject
   * a fake `key=value` or a newline. `requestId=` is appended by AppLogger.
   */
  private audit(
    actorUserId: string,
    query: NormalizedListQuery,
    count: number,
    hasNext: boolean,
    startedAt: number,
  ): void {
    this.logger.log(
      `users.list actorUserId=${actorUserId} searchBy=${query.searchBy ?? 'none'} ` +
        `status=${query.status === undefined ? 'none' : 'present'} sort=${query.sort} ` +
        `order=${query.order} limit=${query.limit} count=${count} hasNext=${hasNext} ` +
        `durationMs=${this.since(startedAt)}`,
    );
  }

  /** `performance.now()` is monotonic, unlike Date.now() (clock jumps). */
  private since(startedAt: number): number {
    return Math.round(performance.now() - startedAt);
  }
}
