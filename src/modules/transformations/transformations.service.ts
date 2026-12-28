import { randomUUID } from 'node:crypto';
import type { Readable } from 'node:stream';

import { HttpStatus, Injectable, Logger } from '@nestjs/common';
import type { FastifyRequest } from 'fastify';

import { ApiException } from '@/core/http/api-exception';
import { type DeclaredFile, readUpload } from '@/core/http/multipart-upload';
import { type TempWorkspace, TempWorkspaces } from '@/core/temp/temp-workspace';

import type { ConversionResult } from './engine/conversion-job';
import { ConversionRunner } from './engine/conversion-runner';
import {
  type FinishedAttempt,
  TransformationRecorder,
} from './history/transformation-recorder';
import { TransformationType } from './history/transformation.entity';
import { transformErrorResponse } from './transform-error-response';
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
}

export interface ConvertedFile {
  stream: Readable;
  size: number;
  contentType: string;
  fileName: string;
}

const TEXT_FIELDS = ['targetFormat', 'save'] as const;
/** Every text field is a short word. */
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
export class TransformationsService {
  private readonly logger = new Logger(TransformationsService.name);

  constructor(
    private readonly workspaces: TempWorkspaces,
    private readonly registry: TransformerRegistry,
    private readonly runner: ConversionRunner,
    private readonly recorder: TransformationRecorder,
  ) {}

  /**
   * @returns the finished file, only after its history row is committed.
   * @throws ApiException for every expected failure.
   */
  async convert(
    rules: UploadRules,
    userId: string,
    request: FastifyRequest,
    clientGone: AbortSignal,
  ): Promise<ConvertedFile> {
    const workspace = await this.workspaces.create();
    try {
      const { direction, inputSize } = await this.receive(
        rules,
        userId,
        request,
        workspace,
      );

      const id = randomUUID();
      const startedAt = new Date();
      const started = performance.now();
      const result = await this.runner.run(
        {
          source: direction.source,
          target: direction.target,
          params: {},
          inputPath: workspace.inputPath,
          outputPath: workspace.outputPath,
        },
        clientGone,
      );
      // Opened before recording: history must not say "success" for a file we cannot read.
      const stream = result.ok ? await workspace.openOutput() : null;

      try {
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
        );
      } catch (error) {
        stream?.destroy();
        throw error;
      }

      if (!result.ok || !stream) {
        throw transformErrorResponse(result.ok ? 'engine_failed' : result.code);
      }
      return {
        stream,
        size: result.size,
        contentType: direction.contentType,
        fileName: `converted.${direction.extension}`,
      };
    } finally {
      // Every outcome, success too: `stream` holds the open file, and the system keeps the data until
      // it is closed, even though the name is already gone. So no cleanup depends on the response.
      await workspace.dispose();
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
  ): Promise<{ direction: Direction; inputSize: number }> {
    try {
      const upload = await readUpload(request, {
        fileField: 'file',
        textFields: TEXT_FIELDS,
        maxFieldBytes: MAX_FIELD_BYTES,
        destination: workspace.inputPath,
        accept: (declared) => rules.accept(declared),
      });
      const { targetFormat, save } = upload.fields;

      if (!targetFormat) throw badRequest('"targetFormat" is required');
      if (save !== undefined && save !== 'true' && save !== 'false') {
        throw badRequest('"save" must be "true" or "false"');
      }
      if (save === 'true') {
        // Said out loud: ignoring it would let the client believe the file was kept.
        throw badRequest('Saving converted files is not available yet');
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
      return { direction, inputSize: upload.size };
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
  ): Promise<void> {
    let recorded: Awaited<ReturnType<TransformationRecorder['record']>>;
    try {
      recorded = await this.recorder.record({
        ...attempt,
        outcome: result.ok
          ? { status: 'success', outputSize: result.size }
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
        `result=${result.ok ? 'success' : 'error'} errorCode=${result.ok ? 'none' : result.code} ` +
        `durationMs=${attempt.durationMs}`,
    );
  }
}
