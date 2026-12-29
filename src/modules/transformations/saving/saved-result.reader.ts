import type { Readable } from 'node:stream';

import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { isUUID } from 'class-validator';
import { Repository } from 'typeorm';

import { ApiException } from '@/core/http/api-exception';
import {
  StorageAdapter,
  type StorageFound,
} from '@/core/storage/storage.adapter';
import { TempWorkspaces } from '@/core/temp/temp-workspace';

import { hasStoredFile } from '../history/has-stored-file';
import {
  auditAccess,
  auditResult,
  elapsedMs,
  type HistoryAccess,
} from '../history/history-access';
import {
  Transformation,
  TransformationStorageStatus,
} from '../history/transformation.entity';
import { transformErrorResponse } from '../transform-error-response';
import type { ConvertedFile } from '../transformations.service';
import { TransformerRegistry } from '../transformer-registry';

const unavailable = () =>
  new ApiException(
    HttpStatus.SERVICE_UNAVAILABLE,
    'service_unavailable',
    'The saved file is temporarily unavailable',
  );
const notFound = (message: string) =>
  new ApiException(HttpStatus.NOT_FOUND, 'not_found', message);

/** Opens a saved result for download (storage doc 1.3.2). */
@Injectable()
export class SavedResultReader {
  private readonly logger = new Logger(SavedResultReader.name);

  constructor(
    @InjectRepository(Transformation)
    private readonly transformations: Repository<Transformation>,
    private readonly storage: StorageAdapter,
    private readonly workspaces: TempWorkspaces,
    private readonly registry: TransformerRegistry,
  ) {}

  /**
   * The route's permission has already been checked. One audit line per call, whatever the outcome: the
   * log also shows who tried to get which file (storage doc 1.5).
   * @throws ApiException 404, 409 or 503.
   */
  async open(
    access: HistoryAccess,
    itemId: string,
    clientGone: AbortSignal,
  ): Promise<ConvertedFile> {
    const started = performance.now();
    const audit = (size: number | 'none', result: string) =>
      this.logger.log(
        `transformation.download ${auditAccess(access)} transformationId=${itemId} ` +
          `size=${size} result=${result} durationMs=${elapsedMs(started)}`,
      );
    try {
      const file = await this.find(access.ownerUserId, itemId, clientGone);
      audit(file.size, 'success');
      return file;
    } catch (error) {
      audit('none', clientGone.aborted ? 'client_aborted' : auditResult(error));
      throw error;
    }
  }

  private async find(
    userId: string,
    itemId: string,
    clientGone: AbortSignal,
  ): Promise<ConvertedFile> {
    // The owner is part of the query, so another user's item is exactly as unknown as one that does not
    // exist. A non-UUID never reaches the `uuid` columns: Postgres would fail, and that would be a 500.
    const row =
      isUUID(userId) && isUUID(itemId)
        ? await this.transformations.findOneBy({ id: itemId, userId })
        : null;
    if (!row) throw notFound('Conversion not found');

    const key = this.keyOf(row);
    const direction = this.registry.find(
      row.type,
      row.sourceFormat,
      row.targetFormat,
    );

    const file = await this.storage.read(key);
    if (file.status !== 'found') {
      // `not_found`: the row promises a file that is not there. Our fault, so not a 404. The adapter
      // has logged an unavailable storage itself.
      if (file.status === 'not_found') {
        this.logger.error(
          `transformation.file_missing transformationId=${row.id}`,
        );
      }
      throw unavailable();
    }
    return {
      stream: await this.fetch(file, row.id, clientGone),
      size: file.size,
      contentType: direction?.contentType ?? 'application/octet-stream',
      fileName: `converted.${direction?.extension ?? 'bin'}`,
    };
  }

  /**
   * Storage → temp file → client, never storage → client directly:
   * - the S3 client drops a connection that is idle for 5 s (S3_SOCKET_TIMEOUT_MS). A client that stops
   *   reading for longer, easily done with 50 MB on a phone, would get a broken file;
   * - a storage failure halfway is still a 503 here. After the 200 is sent it could not be reported.
   */
  private async fetch(
    { stream, size }: StorageFound,
    transformationId: string,
    clientGone: AbortSignal,
  ): Promise<Readable> {
    try {
      const workspace = await this.workspaces.create();
      try {
        const received = await workspace.fillOutput(stream, clientGone);
        if (received !== size) throw new Error('incomplete');
        // Stays readable after `dispose`: see TempWorkspace.
        return await workspace.openOutput();
      } finally {
        await workspace.dispose();
      }
    } catch (error) {
      stream.destroy(); // no workspace: nobody has read it
      if (clientGone.aborted) throw transformErrorResponse('client_aborted');
      // The name only: a storage or fs message can contain the key or a path.
      this.logger.error(
        `transformation.download_failed transformationId=${transformationId} ` +
          `error=${(error as Error)?.name ?? 'unknown'}`,
      );
      throw unavailable();
    }
  }

  /**
   * Only `pending` has its own answer, because waiting helps. Not saved, failed and expired are all 404.
   *
   * The expiry is checked here, not left to the retention job: that runs once a day, and a file must not
   * stay readable for up to a day longer than promised.
   */
  private keyOf(row: Transformation): string {
    switch (row.storageStatus) {
      case TransformationStorageStatus.Available:
        if (hasStoredFile(row.storageStatus, row.storedFileUntil)) {
          return row.storedFileKey!; // set: CHK_transformations_storage_fields
        }
        throw notFound('This conversion has no saved result');
      case TransformationStorageStatus.Pending:
        throw new ApiException(
          HttpStatus.CONFLICT,
          'file_not_ready',
          'The result is still being saved, try again later',
        );
      case TransformationStorageStatus.Error:
      case TransformationStorageStatus.NotRequested:
        throw notFound('This conversion has no saved result');
    }
  }
}
