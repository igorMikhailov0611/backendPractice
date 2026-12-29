import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Transactional } from 'typeorm-transactional';

import { isQueryCanceled } from '@/core/database/postgres-errors';
import { ApiException } from '@/core/http/api-exception';
import type {
  ListPosition,
  VerifiedCursor,
} from '@/core/pagination/signed-list-cursor';

import type { HistoryItemDto, HistoryPageDto } from '../dto/history-page.dto';
import {
  type HistoryQuery,
  TransformationHistoryCursor,
} from './transformation-history-cursor';
import {
  buildHistoryQuery,
  type HistoryRow,
} from './transformation-history.sql';
import { Transformation } from './transformation.entity';

/** Reads the history TransformationRecorder writes. The caller has already checked access. */
@Injectable()
export class TransformationHistoryService {
  private readonly logger = new Logger(TransformationHistoryService.name);

  constructor(
    @InjectRepository(Transformation)
    private readonly transformations: Repository<Transformation>,
    private readonly cursor: TransformationHistoryCursor,
  ) {}

  async list(
    actorUserId: string,
    userId: string,
    limit: number,
    rawCursor?: string,
  ): Promise<HistoryPageDto> {
    const started = performance.now();
    const query: HistoryQuery = {
      userId,
      limit,
      sort: 'createdAt',
      order: 'desc',
    };

    // Before any database work: a bad cursor should cost nothing.
    const verified = this.verify(actorUserId, query, rawCursor);
    const walk = verified?.walk ?? this.cursor.startWalk(snapshotNow());
    const rows = await this.fetch(query, walk.snapshotAt, verified?.position);

    const page = rows.slice(0, limit);
    const last = page.at(-1);
    const nextCursor =
      rows.length > limit && last
        ? this.cursor.sign(query, walk, {
            lastSortValue: last.cursor_created_at,
            lastTieBreaker: last.id,
          })
        : null;

    this.logger.log(
      `transformations.history actorUserId=${actorUserId} scope=${actorUserId === userId ? 'own' : 'any'} ` +
        `limit=${limit} count=${page.length} hasNext=${nextCursor !== null} ` +
        `durationMs=${Math.round(performance.now() - started)}`,
    );
    return { items: page.map(toItem), nextCursor };
  }

  private verify(
    actorUserId: string,
    query: HistoryQuery,
    rawCursor: string | undefined,
  ): VerifiedCursor | undefined {
    if (rawCursor === undefined) return undefined;
    try {
      return this.cursor.verify(rawCursor, query);
    } catch (error) {
      this.logger.warn(
        `transformations.history_invalid_cursor actorUserId=${actorUserId}`,
      );
      throw error;
    }
  }

  private async fetch(
    query: HistoryQuery,
    snapshotAt: string,
    position: ListPosition | undefined,
  ): Promise<HistoryRow[]> {
    try {
      return await this.select(query, snapshotAt, position);
    } catch (error) {
      if (!isQueryCanceled(error)) throw error;
      this.logger.warn('transformations.history_timeout');
      throw new ApiException(
        HttpStatus.SERVICE_UNAVAILABLE,
        'service_unavailable',
        'Service unavailable',
      );
    }
  }

  @Transactional()
  private async select(
    query: HistoryQuery,
    snapshotAt: string,
    position: ListPosition | undefined,
  ): Promise<HistoryRow[]> {
    // LOCAL: ends with this transaction, so the pooled connection does not keep the limit.
    await this.transformations.query(`SET LOCAL statement_timeout = '2s'`);
    const { sql, params } = buildHistoryQuery(query, snapshotAt, position);
    return this.transformations.query<HistoryRow[]>(sql, params);
  }
}

/**
 * The APP clock, unlike the user list: `created_at` here is set by the app too, and two times are only
 * comparable when they come from the same clock. If the database's were a second behind, the newest
 * conversion would be missing for that second. The cursor format has six fraction digits.
 */
const snapshotNow = (): string => new Date().toISOString().replace('Z', '000Z');

/** Field by field, so a column added later is not published by accident. */
const toItem = (row: HistoryRow): HistoryItemDto => ({
  id: row.id,
  type: row.type,
  sourceFormat: row.source_format,
  targetFormat: row.target_format,
  status: row.status,
  inputSize: row.input_size,
  outputSize: row.output_size,
  durationMs: row.duration_ms,
  errorCode: row.error_code,
  storageStatus: row.storage_status,
  createdAt: row.created_at.toISOString(),
  completedAt: row.completed_at.toISOString(),
});
