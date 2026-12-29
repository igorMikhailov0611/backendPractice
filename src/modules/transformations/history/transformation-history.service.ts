import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { Transactional } from 'typeorm-transactional';

import { isQueryCanceled } from '@/core/database/postgres-errors';
import { ApiException } from '@/core/http/api-exception';

import type { HistoryItemDto, HistoryPageDto } from '../dto/history-page.dto';
import { hasStoredFile } from './has-stored-file';
import {
  auditAccess,
  auditResult,
  elapsedMs,
  type HistoryAccess,
} from './history-access';
import {
  decodeHistoryCursor,
  encodeHistoryCursor,
} from './transformation-history-cursor';
import type { HistoryQuery } from './transformation-history-query';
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
  ) {}

  /** One audit line per call, whatever the outcome. */
  async list(
    access: HistoryAccess,
    query: HistoryQuery,
    rawCursor?: string,
  ): Promise<HistoryPageDto> {
    const started = performance.now();
    const { limit, ...filters } = query;
    const used = Object.entries(filters)
      .filter(([, value]) => value !== null)
      .map(([name]) => name);
    // The names of the filters, not their values, and never the cursor (history doc 1.5).
    const audit = (count: number | 'none', result: string) =>
      this.logger.log(
        `transformations.history ${auditAccess(access)} filters=${used.join(',') || 'none'} ` +
          `limit=${limit} count=${count} result=${result} durationMs=${elapsedMs(started)}`,
      );

    try {
      const page = await this.read(access.ownerUserId, query, rawCursor);
      audit(page.items.length, 'success');
      return page;
    } catch (error) {
      audit('none', auditResult(error));
      throw error;
    }
  }

  private async read(
    userId: string,
    query: HistoryQuery,
    rawCursor: string | undefined,
  ): Promise<HistoryPageDto> {
    // Before any database work: a bad cursor should cost nothing.
    const position =
      rawCursor === undefined
        ? undefined
        : decodeHistoryCursor(rawCursor, query);
    const rows = await this.fetch(userId, query, position);

    const page = rows.slice(0, query.limit);
    const last = page.at(-1);
    return {
      items: page.map(toItem),
      nextCursor:
        rows.length > query.limit && last
          ? encodeHistoryCursor(
              { createdAt: last.cursor_created_at, id: last.id },
              query,
            )
          : null,
    };
  }

  private async fetch(
    ...args: Parameters<typeof buildHistoryQuery>
  ): Promise<HistoryRow[]> {
    try {
      return await this.select(...args);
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
    ...args: Parameters<typeof buildHistoryQuery>
  ): Promise<HistoryRow[]> {
    // LOCAL: ends with this transaction, so the pooled connection does not keep the limit.
    await this.transformations.query(`SET LOCAL statement_timeout = '2s'`);
    const { sql, params } = buildHistoryQuery(...args);
    return this.transformations.query<HistoryRow[]>(sql, params);
  }
}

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
  hasStoredFile: hasStoredFile(row.storage_status, row.stored_file_until),
  fileExpiresAt: row.stored_file_until?.toISOString() ?? null,
  createdAt: row.created_at.toISOString(),
});
