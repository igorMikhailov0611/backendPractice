import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';

import { JobScheduler } from '@/core/jobs/job-scheduler.service';
import { StorageAdapter } from '@/core/storage/storage.adapter';
import { type KeptFile, KeptFiles } from '@/core/temp/kept-files';

import {
  Transformation,
  TransformationStorageStatus,
} from '../history/transformation.entity';
import { TransformerRegistry } from '../transformer-registry';
import { storageKeyOf } from './storage-key';

export const UPLOAD_INTERVAL_MS = 15_000;
/** How long storage may be down before a save is given up. */
export const GIVE_UP_AFTER_HOURS = 24;
/**
 * A file is kept BEFORE its row is committed, so a young file without a row is normal. An older one
 * belongs to a request that failed or to a deleted account.
 */
export const ROW_GRACE_MS = 5 * 60 * 1000;

/** What happened to one file. `waiting` and `retry` = it is still here for the next pass. */
type Outcome = 'stored' | 'retry' | 'waiting' | 'discarded';

export type UploadSummary = Record<Outcome | 'failed', number>;

/**
 * Uploads kept results to storage (`save=true`, spec §5 "asynchronously persisted", plan D3).
 *
 * The folder is the queue: only the instance that has a file can upload it, so there is nothing to
 * claim in the database. Every step can be repeated, and the local file goes LAST. After a crash at any
 * point the next pass finds the file again and finishes the work.
 *
 * One file at a time, because `StorageAdapter.write` takes the whole file: at most one result
 * (TRANSFORM_MAX_OUTPUT_BYTES) is in memory.
 */
@Injectable()
export class SavedResultUploader implements OnApplicationBootstrap {
  private readonly logger = new Logger(SavedResultUploader.name);

  constructor(
    @InjectRepository(Transformation)
    private readonly transformations: Repository<Transformation>,
    private readonly kept: KeptFiles,
    private readonly storage: StorageAdapter,
    private readonly registry: TransformerRegistry,
    private readonly scheduler: JobScheduler,
  ) {}

  onApplicationBootstrap(): void {
    this.scheduler.every('saved-result-upload', UPLOAD_INTERVAL_MS, () =>
      this.tick(),
    );
  }

  /** One pass. Public so tests can run it at an exact moment. */
  async tick(): Promise<UploadSummary> {
    const summary: UploadSummary = {
      stored: 0,
      retry: 0,
      waiting: 0,
      discarded: 0,
      failed: await this.giveUp(),
    };
    for (const file of await this.kept.list()) {
      summary[await this.process(file)]++;
    }
    return summary;
  }

  private async process({ name, ageMs }: KeptFile): Promise<Outcome> {
    const key = storageKeyOf(name);
    const row = await this.findRow(key);
    if (!row) {
      return ageMs < ROW_GRACE_MS ? 'waiting' : this.discard(name);
    }
    if (row.storageStatus !== TransformationStorageStatus.Pending) {
      // Stored just before a crash, or given up: only the local copy is left.
      await this.kept.remove(name);
      return 'discarded';
    }

    const bytes = await this.kept.read(name);
    if (!bytes) return 'retry';
    const written = await this.storage.write(key, bytes, this.typeOf(row));
    if (written.status !== 'written') {
      this.logger.warn(`transformation.save_retry transformationId=${row.id}`);
      return 'retry';
    }

    const { affected } = await this.transformations.update(
      { id: row.id, storageStatus: TransformationStorageStatus.Pending },
      { storageStatus: TransformationStorageStatus.Stored },
    );
    // The account was deleted while we were uploading. Its eraser ran before our object existed, so
    // nobody else will ever delete it.
    if (!affected && !(await this.findRow(key))) return this.discard(name);

    await this.kept.remove(name);
    this.logger.log(`transformation.saved transformationId=${row.id}`);
    return 'stored';
  }

  /** No row: the object must not exist either. The local file is our only note of it, so it goes last. */
  private async discard(name: string): Promise<Outcome> {
    const { status } = await this.storage.delete(storageKeyOf(name));
    if (status === 'unavailable') return 'retry';
    await this.kept.remove(name);
    return 'discarded';
  }

  /**
   * Also covers what no local file can report: a `pending` row whose copy was lost with its machine.
   * The conversion itself stays `success`.
   */
  private async giveUp(): Promise<number> {
    // A CTE: TypeORM returns `[rows, count]` for a bare UPDATE, but plain rows for a SELECT.
    const rows = await this.transformations.query<{ id: string }[]>(
      `WITH given_up AS (
         UPDATE transformations SET storage_status = 'failed'
         WHERE storage_status = 'pending' AND completed_at < now() - make_interval(hours => $1)
         RETURNING id
       )
       SELECT id FROM given_up`,
      [GIVE_UP_AFTER_HOURS],
    );
    for (const { id } of rows) {
      this.logger.error(`transformation.save_failed transformationId=${id}`);
    }
    return rows.length;
  }

  private findRow(storageKey: string): Promise<Transformation | null> {
    return this.transformations.findOneBy({ storageKey });
  }

  private typeOf(row: Transformation): string {
    const direction = this.registry.find(
      row.type,
      row.sourceFormat,
      row.targetFormat,
    );
    // Unknown only if a format was removed after the conversion.
    return direction?.contentType ?? 'application/octet-stream';
  }
}
