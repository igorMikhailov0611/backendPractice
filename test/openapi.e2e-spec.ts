import { RequestMethod } from '@nestjs/common';
import { METHOD_METADATA } from '@nestjs/common/constants';
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';
import { NestFastifyApplication } from '@nestjs/platform-fastify';
import type { OpenAPIObject, OperationObject } from '@nestjs/swagger';

import { buildApiDocument } from '@/core/docs/api-docs';
import { IS_PUBLIC_KEY } from '@/modules/auth/decorators/public.decorator';
import { ACCESS_TOKEN_COOKIE } from '@/modules/auth/token.constants';

import { createE2eApp } from './e2e/app';

interface Operation {
  /** `Controller_method`, the default operationId of @nestjs/swagger. */
  id: string;
  isPublic: boolean;
}

/**
 * The OpenAPI document must describe the protection each route REALLY has (plan Step 14):
 *   - protected → `access_token` cookie security, and 401 / 403 / 503 documented;
 *   - public    → no `access_token` security (it would tell clients to send a session that the
 *                 route ignores, or hide that the route is reachable without one).
 *
 * Which routes are public is read from the same `@Public()` metadata the guards use, not from a
 * list in this file, so a route added later is checked without anyone remembering to add it here.
 */
describe('OpenAPI document matches route protection (e2e, Step 14)', () => {
  let app: NestFastifyApplication;
  let document: OpenAPIObject;
  let operations: Operation[];

  beforeAll(async () => {
    app = await createE2eApp();
    document = buildApiDocument(app);
    operations = discoverOperations(app);
  });
  afterAll(async () => {
    await app.close();
  });

  /** Every documented operation, keyed by operationId. */
  const documented = (): Map<string, OperationObject> => {
    const byId = new Map<string, OperationObject>();
    for (const pathItem of Object.values(document.paths)) {
      for (const op of Object.values(pathItem) as OperationObject[]) {
        if (op?.operationId) byId.set(op.operationId, op);
      }
    }
    return byId;
  };

  const usesAccessCookie = (op: OperationObject): boolean =>
    (op.security ?? []).some((req) => ACCESS_TOKEN_COOKIE in req);

  it('finds the routes (sanity: discovery and the document agree)', () => {
    const ids = operations.map((o) => o.id);
    expect(ids).toEqual(
      expect.arrayContaining([
        'AuthController_login',
        'UsersController_getById',
        'UserRolesController_replace',
        'HealthController_ready',
      ]),
    );
    for (const id of ids) {
      expect(documented().has(id)).toBe(true);
    }
  });

  it('every protected operation: access_token cookie + 401, 403 and 503', () => {
    const problems: string[] = [];
    for (const { id } of operations.filter((o) => !o.isPublic)) {
      const op = documented().get(id)!;
      if (!usesAccessCookie(op))
        problems.push(`${id}: no access_token security`);
      for (const status of ['401', '403', '503']) {
        if (!(status in op.responses))
          problems.push(`${id}: ${status} missing`);
      }
    }
    expect(problems).toEqual([]);
  });

  it('no public operation claims the access_token cookie', () => {
    const problems = operations
      .filter((o) => o.isPublic)
      .filter((o) => usesAccessCookie(documented().get(o.id)!))
      .map((o) => o.id);
    expect(problems).toEqual([]);
  });

  it('every documented error response is application/json only (the ErrorResponseDto shape)', () => {
    // Catches an operation-level @ApiProduces leaking onto the errors: the photo route once
    // documented its 404/503 as image/webp, so a generated client would decode errors as images.
    const problems: string[] = [];
    for (const [id, op] of documented()) {
      for (const [status, response] of Object.entries(op.responses)) {
        if (Number(status) < 400) continue;
        const types = Object.keys(
          (response as { content?: object }).content ?? {},
        );
        if (types.join() !== 'application/json')
          problems.push(`${id} ${status}: ${types.join() || 'no content'}`);
      }
    }
    expect(problems).toEqual([]);
  });

  describe('users routes (viewing plan Step 8)', () => {
    it.each(['UsersController_getById', 'UsersController_getPhoto'])(
      '%s documents 400, 404 and 429, and the userId format',
      (id) => {
        const op = documented().get(id)!;

        expect(Object.keys(op.responses)).toEqual(
          expect.arrayContaining(['200', '400', '404', '429']),
        );
        expect(op.parameters).toEqual([
          expect.objectContaining({
            name: 'userId',
            in: 'path',
            schema: expect.objectContaining({
              pattern: '^[A-Za-z0-9_-]+$',
              maxLength: 128,
            }) as unknown,
          }),
        ]);
      },
    );

    it('the photo 200 is image/webp binary, and nothing else', () => {
      const ok = documented().get('UsersController_getPhoto')!.responses[
        '200'
      ] as { content: Record<string, unknown> };

      expect(ok.content).toEqual({
        'image/webp': { schema: { type: 'string', format: 'binary' } },
      });
    });
  });

  describe('users write routes (update plan Step A11)', () => {
    const responses = (id: string) =>
      Object.keys(documented().get(id)!.responses);

    it.each([
      ['UsersController_update', ['200', '400', '404', '409', '429']],
      ['UsersController_startEmailChange', ['202', '400', '409', '429']],
      ['UsersController_resendEmailChange', ['202', '400', '409', '429']],
      ['UsersController_confirmEmailChange', ['200', '400', '409', '429']],
      [
        'UsersController_uploadPhoto',
        ['200', '400', '404', '409', '413', '415', '429'],
      ],
      ['UsersController_clearPhoto', ['204', '404', '409', '429']],
    ])('%s documents %j', (id, statuses) => {
      expect(responses(id)).toEqual(expect.arrayContaining(statuses));
    });

    it('the photo upload takes multipart/form-data with exactly one binary `file`', () => {
      const body = documented().get('UsersController_uploadPhoto')!
        .requestBody as { content: Record<string, { schema: unknown }> };

      expect(Object.keys(body.content)).toEqual(['multipart/form-data']);
      expect(body.content['multipart/form-data'].schema).toEqual(
        expect.objectContaining({
          type: 'object',
          required: ['file'],
          properties: {
            file: expect.objectContaining({
              type: 'string',
              format: 'binary',
            }) as unknown,
          },
        }),
      );
    });

    it('the email-change 202 schema carries no address and no secret', () => {
      const schema = document.components!.schemas!.EmailChangeAcceptedDto as {
        properties: Record<string, unknown>;
      };

      expect(Object.keys(schema.properties).sort()).toEqual([
        'challengeId',
        'confirmationRequired',
        'expiresInSeconds',
        'method',
        'resendAfterSeconds',
      ]);
    });
  });

  describe('admin user list (listing plan C6)', () => {
    const op = () => documented().get('AdminUsersController_getPage')!;

    it('documents 200, 400, 401, 403, 429 and 503, and no 404', () => {
      const statuses = Object.keys(op().responses);

      expect(statuses).toEqual(
        expect.arrayContaining(['200', '400', '401', '403', '429', '503']),
      );
      expect(statuses).not.toContain('404');
    });

    it('documents exactly the 7 whitelisted query parameters, all optional', () => {
      const params = (op().parameters ?? []) as Array<{
        name: string;
        in: string;
        required?: boolean;
      }>;

      expect(params.map((p) => p.name).sort()).toEqual([
        'cursor',
        'limit',
        'order',
        'q',
        'searchBy',
        'sort',
        'status',
      ]);
      expect(params.every((p) => p.in === 'query' && !p.required)).toBe(true);
    });

    it('the page schema has items + nextCursor and no totalCount', () => {
      const schema = document.components!.schemas!.UserListPageDto as {
        properties: Record<string, unknown>;
      };

      expect(Object.keys(schema.properties).sort()).toEqual([
        'items',
        'nextCursor',
      ]);
    });
  });

  describe('text conversion (transformations plan B4)', () => {
    const op = () => documented().get('ConvertController_convert')!;

    it('documents every status of the text doc 1.4', () => {
      expect(Object.keys(op().responses).sort()).toEqual(
        ['200', '400', '401', '403', '413', '415', '503', '504'].sort(),
      );
    });

    it('takes multipart/form-data: file, targetFormat and an optional save', () => {
      const body = op().requestBody as {
        content: Record<string, { schema: unknown }>;
      };

      expect(Object.keys(body.content)).toEqual(['multipart/form-data']);
      expect(body.content['multipart/form-data'].schema).toMatchObject({
        required: ['file', 'targetFormat'],
        properties: {
          file: { type: 'string', format: 'binary' },
          targetFormat: { enum: ['csv', 'json', 'xml', 'yaml'] },
          save: { enum: ['true', 'false'] },
        },
      });
    });

    it('the 200 is a file in one of the four types and explains the XML rules', () => {
      const ok = op().responses['200'] as {
        description: string;
        content: Record<string, unknown>;
      };

      expect(Object.keys(ok.content)).toEqual([
        'text/csv',
        'application/json',
        'application/xml',
        'application/yaml',
      ]);
      for (const rule of ['`@name`', '`#text`', '<rows><row><field name=']) {
        expect(ok.description).toContain(rule);
      }
    });

    it('/formats is a list of source + target', () => {
      const ok = documented().get('ConvertController_formats')!.responses[
        '200'
      ] as { content: Record<string, { schema: unknown }> };

      expect(ok.content['application/json'].schema).toEqual({
        type: 'array',
        items: { $ref: '#/components/schemas/FormatTargetsDto' },
      });
      expect(document.components!.schemas!.FormatTargetsDto).toMatchObject({
        required: ['source', 'target'],
        properties: {
          source: { type: 'string' },
          target: { type: 'array', items: { type: 'string' } },
        },
      });
    });
  });

  it('image conversion documents every status, and exactly PNG and JPEG results', () => {
    const { responses } = documented().get('ConvertImagesController_convert')!;

    expect(Object.keys(responses).sort()).toEqual(
      ['200', '400', '401', '403', '413', '415', '503', '504'].sort(),
    );
    const ok = responses['200'] as { content: object };
    expect(Object.keys(ok.content)).toEqual(['image/png', 'image/jpeg']);
  });

  it.each(['ConvertController_convert', 'ConvertImagesController_convert'])(
    '%s documents the two save headers (storage doc 1.3.1)',
    (id) => {
      const ok = documented().get(id)!.responses['200'] as {
        headers: Record<string, unknown>;
      };

      expect(ok.headers).toEqual({
        'X-Transformation-Id': expect.objectContaining({
          schema: { type: 'string', format: 'uuid' },
        }) as unknown,
        'X-Save-Status': expect.objectContaining({
          schema: {
            type: 'string',
            enum: ['not_requested', 'pending', 'error'],
          },
        }) as unknown,
      });
    },
  );

  it('a history item has exactly the 13 fields of the history doc 1.3.4, all required', () => {
    const { properties, required } = document.components!.schemas!
      .HistoryItemDto as {
      properties: Record<string, { nullable?: boolean; enum?: string[] }>;
      required: string[];
    };
    // An exact list: a storage key, an owner or an internal error code must not slip in.
    const fields = [
      'createdAt',
      'durationMs',
      'errorCode',
      'fileExpiresAt',
      'hasStoredFile',
      'id',
      'inputSize',
      'outputSize',
      'sourceFormat',
      'status',
      'storageStatus',
      'targetFormat',
      'type',
    ];

    expect(Object.keys(properties).sort()).toEqual(fields);
    expect([...required].sort()).toEqual(fields);
    expect(fields.filter((name) => properties[name].nullable)).toEqual([
      'errorCode',
      'fileExpiresAt',
      'outputSize',
    ]);
    expect(document.components!.schemas!.HistoryPageDto).toMatchObject({
      required: ['items', 'nextCursor'],
      properties: { nextCursor: { nullable: true } },
    });
  });

  describe.each([
    ['TransformationHistoryController', [], []],
    ['AdminTransformationHistoryController', ['userId'], ['404']],
  ])('%s (transformation history update plan)', (name, path, notFound) => {
    const op = (handler: string) => documented().get(`${name}_${handler}`)!;
    const paramsOf = (handler: string, place: string) =>
      (
        (op(handler).parameters ?? []) as Array<{
          name: string;
          in: string;
          required?: boolean;
        }>
      ).filter((p) => p.in === place);

    it('documents every status it can answer', () => {
      expect(Object.keys(op('getPage').responses).sort()).toEqual(
        ['200', '400', '401', '403', '429', '503', ...notFound].sort(),
      );
      expect(Object.keys(op('download').responses).sort()).toEqual(
        ['200', '400', '401', '403', '404', '409', '503'].sort(),
      );
    });

    it('takes the cursor, limit and the filters, all optional; the user only in the admin path', () => {
      const query = paramsOf('getPage', 'query');

      expect(query.map((p) => p.name).sort()).toEqual([
        'createdAtFrom',
        'createdAtTo',
        'cursor',
        'limit',
        'sourceFormat',
        'status',
        'targetFormat',
        'type',
      ]);
      expect(query.every((p) => !p.required)).toBe(true);
      expect(paramsOf('getPage', 'path').map((p) => p.name)).toEqual(path);
      expect(paramsOf('download', 'query')).toEqual([]);
      expect(
        paramsOf('download', 'path')
          .map((p) => p.name)
          .sort(),
      ).toEqual(['itemId', ...path].sort());
    });
  });

  it('the refresh route documents its own cookie, not the access one', () => {
    const refresh = documented().get('AuthController_refresh')!;
    expect(refresh.security).toEqual([{ refresh_token: [] }]);
  });
});

/** Every HTTP route of every controller, with its effective `@Public()` (method or class). */
function discoverOperations(app: NestFastifyApplication): Operation[] {
  const discovery = app.get(DiscoveryService);
  const scanner = app.get(MetadataScanner);
  const reflector = app.get(Reflector);

  return discovery.getControllers().flatMap(({ metatype, instance }) => {
    if (!metatype || !instance) return [];
    const controller = metatype as new (...args: never[]) => object;
    const prototype = Object.getPrototypeOf(instance) as object;

    return scanner
      .getAllMethodNames(prototype)
      .filter(
        (name) =>
          reflector.get<RequestMethod | undefined>(
            METHOD_METADATA,
            (prototype as Record<string, () => unknown>)[name],
          ) !== undefined,
      )
      .map((name) => ({
        id: `${controller.name}_${name}`,
        isPublic:
          reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, [
            (prototype as Record<string, () => unknown>)[name],
            controller,
          ]) === true,
      }));
  });
}
