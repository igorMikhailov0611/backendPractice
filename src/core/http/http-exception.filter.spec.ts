import {
  ArgumentsHost,
  HttpStatus,
  Logger,
  NotFoundException,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ThrottlerException } from '@nestjs/throttler';
import { QueryFailedError } from 'typeorm';

import { ApiException } from './api-exception';
import { HttpExceptionFilter } from './http-exception.filter';

describe('HttpExceptionFilter', () => {
  const filter = new HttpExceptionFilter();
  const reply = { status: jest.fn(), send: jest.fn(), header: jest.fn() };
  const host = {
    switchToHttp: () => ({ getResponse: () => reply }),
  } as unknown as ArgumentsHost;

  beforeEach(() => {
    reply.status.mockReset().mockReturnValue(reply);
    reply.send.mockReset();
    reply.header.mockReset().mockReturnValue(reply);
    jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });

  /** The body passed to `reply.send`. `unknown`: it is only ever compared with toEqual/toMatchObject. */
  const sent = (): unknown => (reply.send.mock.calls as unknown[][])[0][0];

  it('uses the explicit code and details of an ApiException', () => {
    filter.catch(
      new ApiException(
        HttpStatus.BAD_REQUEST,
        'bad_request',
        'Validation failed',
        { details: ['email must be an email'] },
      ),
      host,
    );

    expect(reply.status).toHaveBeenCalledWith(400);
    expect(sent()).toEqual({
      statusCode: 400,
      code: 'bad_request',
      message: 'Validation failed',
      details: ['email must be an email'],
    });
  });

  it('merges `extra` into the body and sends retryAfterSeconds as body field + Retry-After header', () => {
    filter.catch(
      new ApiException(
        HttpStatus.SERVICE_UNAVAILABLE,
        'service_unavailable',
        'Email service is unavailable',
        {
          extra: { confirmationRequired: true, method: 'otp', attemptId: 'a1' },
          retryAfterSeconds: 60,
        },
      ),
      host,
    );

    expect(reply.status).toHaveBeenCalledWith(503);
    expect(reply.header).toHaveBeenCalledWith('Retry-After', '60');
    expect(sent()).toEqual({
      statusCode: 503,
      code: 'service_unavailable',
      message: 'Email service is unavailable',
      confirmationRequired: true,
      method: 'otp',
      attemptId: 'a1',
      retryAfterSeconds: 60,
    });
  });

  it('does not let `extra` overwrite the core error fields', () => {
    filter.catch(
      new ApiException(
        HttpStatus.TOO_MANY_REQUESTS,
        'rate_limit_exceeded',
        'Slow down',
        {
          extra: {
            statusCode: 200,
            code: 'conflict',
            message: 'ok',
            hint: 'x',
          },
        },
      ),
      host,
    );

    expect(reply.status).toHaveBeenCalledWith(429);
    expect(sent()).toEqual({
      statusCode: 429,
      code: 'rate_limit_exceeded',
      message: 'Slow down',
      hint: 'x',
    });
  });

  it('sends no Retry-After header when retryAfterSeconds is absent', () => {
    filter.catch(
      new ApiException(HttpStatus.CONFLICT, 'conflict', 'Taken'),
      host,
    );

    expect(reply.header).not.toHaveBeenCalled();
    expect(sent()).toEqual({
      statusCode: 409,
      code: 'conflict',
      message: 'Taken',
    });
  });

  it('derives a default code from the status of plain Nest exceptions', () => {
    filter.catch(new NotFoundException('Cannot GET /nope'), host);
    expect(sent()).toMatchObject({ statusCode: 404, code: 'not_found' });

    reply.send.mockReset();
    filter.catch(new ThrottlerException(), host);
    expect(sent()).toMatchObject({
      statusCode: 429,
      code: 'rate_limit_exceeded',
    });
  });

  it('masks the message of 5xx HttpExceptions', () => {
    filter.catch(
      new ServiceUnavailableException('smtp://secret-host down'),
      host,
    );

    expect(sent()).toEqual({
      statusCode: 503,
      code: 'service_unavailable',
      message: 'Internal server error',
    });
  });

  it('turns unknown errors into a generic 500 internal_error', () => {
    filter.catch(new Error('db password is hunter2'), host);

    expect(sent()).toEqual({
      statusCode: 500,
      code: 'internal_error',
      message: 'Internal server error',
    });
  });

  it('maps an unreachable database to a masked 503 service_unavailable', () => {
    filter.catch(
      Object.assign(new Error('connect ECONNREFUSED 127.0.0.1:5432'), {
        code: 'ECONNREFUSED',
      }),
      host,
    );

    expect(reply.status).toHaveBeenCalledWith(503);
    expect(sent()).toEqual({
      statusCode: 503,
      code: 'service_unavailable',
      message: 'Internal server error',
    });
  });

  it('keeps a query the database rejected (constraint violation) as 500', () => {
    filter.catch(
      new QueryFailedError(
        'INSERT ...',
        [],
        Object.assign(new Error('dup'), { code: '23505' }),
      ),
      host,
    );

    expect(sent()).toMatchObject({ statusCode: 500, code: 'internal_error' });
  });
});
