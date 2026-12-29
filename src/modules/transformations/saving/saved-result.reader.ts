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

/** Opens a saved result for download (spec §5 "Secure Download", plan D4). */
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
   * The caller has already checked that the actor may read `userId`'s results.
   * @throws ApiException 404, 409, 410 or 503.
   */
  async open(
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

  /** Only a stored result has a file to give; each other state gets the answer a client can act on. */
  private keyOf({ storageStatus, storageKey }: Transformation): string {
    switch (storageStatus) {
      case TransformationStorageStatus.Stored:
        return storageKey!; // CHK_transformations_storage_key
      case TransformationStorageStatus.Pending:
        throw new ApiException(
          HttpStatus.CONFLICT,
          'conflict',
          'The result is still being saved, try again later',
        );
      case TransformationStorageStatus.Expired:
        throw new ApiException(
          HttpStatus.GONE,
          'gone',
          'The saved result has expired',
        );
      case TransformationStorageStatus.Failed:
      case null:
        throw notFound('This conversion has no saved result');
    }
  }
}
