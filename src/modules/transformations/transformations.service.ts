import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';

import {
  type BeforeApplicationShutdown,
  HttpStatus,
  Injectable,
  Logger,
} from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { ApiException } from '@/core/http/api-exception';
import { type DeclaredFile, readUpload } from '@/core/http/multipart-upload';
import { KeptFiles } from '@/core/temp/kept-files';
import { type TempWorkspace, TempWorkspaces } from '@/core/temp/temp-workspace';

import type { ConversionResult } from './engine/conversion-job';
import { ConversionRunner } from './engine/conversion-runner';
import {
  type FinishedAttempt,
  initialStorageStatus,
  type SaveOutcome,
  TransformationRecorder,
} from './history/transformation-recorder';
import {
  type TransformationStorageStatus,
  TransformationType,
} from './history/transformation.entity';
import { newFileName, storageKeyOf } from './saving/storage-key';
import { transformErrorResponse } from './transform-error-response';
import type { TransformParams } from './transformer';
import {
  type Direction,
  type DirectionType,
  TransformerRegistry,
} from './transformer-registry';

/** `file` is the source format the upload was accepted as. */
export interface AcceptedUpload {
  file: string;
  maxBytes: number;
}

/** What differs between the text and the image endpoint. */
export interface UploadRules {
  readonly type: DirectionType;
  /** Throws 415 for a file this endpoint does not take. */
  accept(declared: DeclaredFile): AcceptedUpload;
  /**
   * Turns the raw `options` field into converter parameters, or throws 400. An endpoint without this
   * method does not take the field at all.
   */
  parseOptions?(raw: string | undefined, direction: Direction): TransformParams;
}

export interface ConvertedFile {
  stream: Readable;
  size: number;
  contentType: string;
  fileName: string;
}

/** A new result: also what the client needs to find it in the history (storage doc 1.3.1). */
export interface ConversionOutput extends ConvertedFile {
  transformationId: string;
  saveStatus: TransformationStorageStatus;
}

interface ReceivedUpload {
  direction: Direction;
  params: TransformParams;
  inputSize: number;
  save: boolean;
}

const TEXT_FIELDS = ['targetFormat', 'save'] as const;
/** Every text field is a short word, or the small `options` object. */
const MAX_FIELD_BYTES = 1024;

const HISTORY_TYPE: Record<DirectionType, TransformationType> = {
  file: TransformationType.File,
  image: TransformationType.Image,
};

const badRequest = (message: string) =>
  new ApiException(HttpStatus.BAD_REQUEST, 'bad_request', message);

/**
 * The shared conversion process (common doc 1.3.2 steps 4–9), the same for every format. The guards
 * have already checked the session, CSRF and `transformations@convert` before a byte was read.
 */
@Injectable()
export class TransformationsService implements BeforeApplicationShutdown {
  private readonly logger = new Logger(TransformationsService.name);
  /** Conversions that have started: each still has to write its history row. */
  private readonly inFlight = new Set<Promise<unknown>>();

  constructor(
    private readonly workspaces: TempWorkspaces,
    private readonly kept: KeptFiles,
    private readonly registry: TransformerRegistry,
    private readonly runner: ConversionRunner,
    private readonly recorder: TransformationRecorder,
  ) {}

  /**
   * Shutdown, after ConversionRunner has stopped its children (`onModuleDestroy`) and before the
   * database closes: the stopped attempts are recorded. The web server does not reliably wait for them.
   */
  async beforeApplicationShutdown(): Promise<void> {
    await Promise.allSettled(this.inFlight);
  }

  /**
   * @returns the finished file, only after its history row is committed.
   * @throws ApiException for every expected failure.
   */
  async convert(
    rules: UploadRules,
    userId: string,
    request: FastifyRequest,
    clientGone: AbortSignal,
  ): Promise<ConversionOutput> {
    const workspace = await this.workspaces.create();
    try {
      const received = await this.receive(rules, userId, request, workspace);
      const work = this.convertReceived(
        received,
        userId,
        workspace,
        clientGone,
      );
      this.inFlight.add(work);
      try {
        return await work;
      } finally {
        this.inFlight.delete(work);
      }
    } finally {
      // Every outcome, success too: the result's stream holds the open file, and the system keeps the
      // data until it is closed, even though the name is already gone. So no cleanup depends on the
      // response.
      await workspace.dispose();
    }
  }

  /** Steps 5–9: run, record, hand over the result. */
  private async convertReceived(
    { direction, params, inputSize, save }: ReceivedUpload,
    userId: string,
    workspace: TempWorkspace,
    clientGone: AbortSignal,
  ): Promise<ConversionOutput> {
    const id = randomUUID();
    const startedAt = new Date();
    const started = performance.now();
    const result = await this.runner.run(
      {
        source: direction.source,
        target: direction.target,
        params,
        inputPath: workspace.inputPath,
        outputPath: workspace.outputPath,
      },
      clientGone,
    );
    // Opened before recording: history must not say "success" for a file we cannot read.
    const stream = result.ok ? await workspace.openOutput() : null;
    const keptAs = result.ok && save ? newFileName(direction.extension) : null;
    let saved: SaveOutcome | undefined;

    try {
      // Also before recording: history must not promise a copy we do not have. The response does not
      // wait for storage: SavedResultUploader does the rest.
      if (keptAs) saved = await this.keep(workspace, keptAs);
      await this.record(
        {
          id,
          userId,
          type: HISTORY_TYPE[direction.type],
          sourceFormat: direction.source,
          targetFormat: direction.target,
          inputSize,
          startedAt,
          durationMs: Math.round(performance.now() - started),
        },
        result,
        saved,
      );
    } catch (error) {
      stream?.destroy();
      if (keptAs) await this.kept.remove(keptAs);
      throw error;
    }

    if (!result.ok || !stream) {
      throw transformErrorResponse(result.ok ? 'engine_failed' : result.code);
    }
    // Gone while we were recording. Sending would fail with a library error and its stack in the log.
    if (clientGone.aborted) {
      stream.destroy();
      throw transformErrorResponse('client_aborted');
    }
    return {
      stream,
      size: result.size,
      contentType: direction.contentType,
      fileName: `converted.${direction.extension}`,
      transformationId: id,
      saveStatus: initialStorageStatus(saved),
    };
  }

  /**
   * Failing to keep a copy is not a failed conversion (storage doc 1.3.1): the client still gets the file,
   * and the history says `error`. The result's stream is already open, so it does not need the copy.
   */
  private async keep(
    workspace: TempWorkspace,
    name: string,
  ): Promise<SaveOutcome> {
    try {
      await this.kept.keep(workspace.outputPath, name);
      return { storedFileKey: storageKeyOf(name) };
    } catch {
      return { storageErrorCode: 'copy_failed' }; // KeptFiles has logged the reason
    }
  }

  /**
   * Upload + everything the client chose. A refusal here has no valid pair of formats yet, so it goes
   * to the log only, not to history (plan "When a history row is written").
   */
  private async receive(
    rules: UploadRules,
    userId: string,
    request: FastifyRequest,
    workspace: TempWorkspace,
  ): Promise<ReceivedUpload> {
    try {
      const upload = await readUpload(request, {
        fileField: 'file',
        textFields: rules.parseOptions
          ? [...TEXT_FIELDS, 'options' as const]
          : TEXT_FIELDS,
        maxFieldBytes: MAX_FIELD_BYTES,
        destination: workspace.inputPath,
        accept: (declared) => rules.accept(declared),
      });
      const { targetFormat, save, options } = upload.fields;

      if (!targetFormat) throw badRequest('"targetFormat" is required');
      if (save !== undefined && save !== 'true' && save !== 'false') {
        throw badRequest('"save" must be "true" or "false"');
      }

      const direction = this.registry.find(
        rules.type,
        upload.file,
        targetFormat,
      );
      if (!direction) {
        throw new ApiException(
          HttpStatus.UNSUPPORTED_MEDIA_TYPE,
          'unsupported_media_type',
          'This conversion is not supported',
        );
      }
      // After the pair is known: which options apply depends on it.
      const params = rules.parseOptions?.(options, direction) ?? {};
      return {
        direction,
        params,
        inputSize: upload.size,
        save: save === 'true',
      };
    } catch (error) {
      this.logger.warn(
        `transformation.rejected userId=${userId} type=${rules.type} ` +
          `status=${error instanceof ApiException ? error.getStatus() : 500}`,
      );
      throw error;
    }
  }

  /** History row + audit line. Without the row there is no result (doc 1.3.2): 503, or 401. */
  private async record(
    attempt: Omit<FinishedAttempt, 'outcome'>,
    result: ConversionResult,
    save: SaveOutcome | undefined,
  ): Promise<void> {
    let recorded: Awaited<ReturnType<TransformationRecorder['record']>>;
    try {
      recorded = await this.recorder.record({
        ...attempt,
        outcome: result.ok
          ? { status: 'success', outputSize: result.size, save }
          : { status: 'error', errorCode: result.code },
      });
    } catch (error) {
      // The error name only: a driver message can carry SQL parameters.
      this.logger.error(
        `transformation.history_failed transformationId=${attempt.id} ` +
          `error=${(error as Error)?.name ?? 'unknown'}`,
      );
      throw new ApiException(
        HttpStatus.SERVICE_UNAVAILABLE,
        'service_unavailable',
        'The conversion could not be recorded',
      );
    }
    if (recorded === 'user_inactive') {
      // The same answer as the access check gives for an account that is no longer active.
      throw new ApiException(
        HttpStatus.UNAUTHORIZED,
        'invalid_session',
        'Authentication required',
      );
    }

    const facts = result.ok
      ? Object.entries(result.facts).map(([name, value]) => ` ${name}=${value}`)
      : [];
    this.logger.log(
      `transformation.finished transformationId=${attempt.id} userId=${attempt.userId} ` +
        `type=${attempt.type} source=${attempt.sourceFormat} target=${attempt.targetFormat} ` +
        `inputSize=${attempt.inputSize} outputSize=${result.ok ? result.size : 'none'}${facts.join('')} ` +
        `result=${result.ok ? 'success' : 'error'} save=${initialStorageStatus(save)} errorCode=${result.ok ? 'none' : result.code} ` +
        `durationMs=${attempt.durationMs}`,
    );
  }
}
