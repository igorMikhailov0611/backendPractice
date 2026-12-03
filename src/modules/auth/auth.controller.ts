import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Ip,
  Logger,
  Post,
  Req,
  Res,
} from '@nestjs/common';
import {
  ApiAcceptedResponse,
  ApiBadRequestResponse,
  ApiBody,
  ApiConflictResponse,
  ApiCookieAuth,
  ApiCreatedResponse,
  ApiForbiddenResponse,
  ApiNoContentResponse,
  ApiOkResponse,
  ApiOperation,
  ApiServiceUnavailableResponse,
  ApiTags,
  ApiTooManyRequestsResponse,
  ApiUnauthorizedResponse,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import type { FastifyReply, FastifyRequest } from 'fastify';

import { ErrorResponseDto } from '@/core/http/error-response.dto';
import {
  AuthThrottle,
  RegistrationThrottle,
} from '@/core/throttler/throttler.decorators';

import { AuthCookies } from './auth-cookies.service';
import { Public } from './decorators/public.decorator';
import { ConfirmLoginDto } from './dto/confirm-login.dto';
import { ConfirmRegistrationDto } from './dto/confirm-registration.dto';
import { LoginDto } from './dto/login.dto';
import { RegisterDto } from './dto/register.dto';
import { ConfirmationRequiredDto } from './dto/confirmation-required.dto';
import { RegisteredUserDto } from './dto/registered-user.dto';
import { ResendLoginDto } from './dto/resend-login.dto';
import { ResendRegistrationDto } from './dto/resend-registration.dto';
import { LoginConfirmationService } from './login-confirmation.service';
import { LoginResendService } from './login-resend.service';
import { LoginService } from './login.service';
import { RefreshService } from './refresh.service';
import {
  RegistrationResult,
  RegistrationService,
} from './registration.service';
import { REFRESH_TOKEN_COOKIE } from './token.constants';

@ApiTags('auth')
// Class-level: applies to every route here (all are POSTs, so the global CsrfGuard checks them all).
@ApiForbiddenResponse({
  type: ErrorResponseDto,
  description:
    'csrf_rejected: the Origin is not trusted, or a cross-origin request lacks `X-CSRF-Protection: 1`.',
})
@Controller('auth')
export class AuthController {
  private readonly logger = new Logger(AuthController.name);

  constructor(
    private readonly registration: RegistrationService,
    private readonly loginService: LoginService,
    private readonly cookies: AuthCookies,
    private readonly refreshService: RefreshService,
    private readonly loginConfirmation: LoginConfirmationService,
    private readonly loginResend: LoginResendService,
  ) {}

  /**
   * Guest-only operation, so @Public(). The body is validated and normalized by the global
   * ValidationPipe before this method runs; a bad body never reaches the service (400 bad_request).
   * Rate limit: REGISTRATION_RATE_LIMIT per minute per IP (mentor's doc §1.6) → 429 rate_limit_exceeded.
   *
   * Status depends on the outcome, so it can't be a static @HttpCode():
   * 201 Created (user is active) or 202 Accepted (user is pending, an email is on its way).
   * `passthrough: true` lets us set the status while Nest still serializes the return value.
   */
  @ApiOperation({
    summary: 'Register with email + password',
    description:
      'No session is created. Whether an email confirmation is required is a server setting ' +
      '(REGISTRATION_EMAIL_CONFIRMATION_ENABLED), so a client must handle both 201 and 202.',
  })
  @ApiCreatedResponse({
    type: RegisteredUserDto,
    description: 'Confirmation OFF: the user is active.',
  })
  @ApiAcceptedResponse({
    type: ConfirmationRequiredDto,
    description:
      'Confirmation ON: the user is pending, a code or link was emailed. The secret is never in the response.',
  })
  @ApiBadRequestResponse({
    type: ErrorResponseDto,
    description: 'Invalid email, password policy failed, or unknown fields.',
  })
  @ApiConflictResponse({
    type: ErrorResponseDto,
    description: 'Email already registered (active or pending).',
  })
  @ApiTooManyRequestsResponse({
    type: ErrorResponseDto,
    description:
      'More than REGISTRATION_RATE_LIMIT requests per minute from this IP.',
  })
  @ApiServiceUnavailableResponse({
    type: ErrorResponseDto,
    description:
      'Email not sent. The pending user and the attempt are kept: use resend.',
  })
  @Public()
  @RegistrationThrottle()
  @Post('register')
  async register(
    @Body() dto: RegisterDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<RegistrationResult> {
    const result = await this.registration.register(dto);

    if ('confirmationRequired' in result) {
      reply.status(HttpStatus.ACCEPTED);
    }
    return result;
  }

  /**
   * Body: `{ attemptId, code }` (OTP) or `{ token }` (magic link). The link in the email opens a page,
   * and that page POSTs the token: a GET must never change state, or mail scanners that prefetch
   * links would confirm accounts (spec §2 "Magic Link").
   * 200 `{ id, email, status: "active" }`, 400 for any invalid/expired/used secret, 429 when exhausted.
   */
  @ApiOperation({
    summary: 'Confirm a pending registration',
    description:
      'Send exactly one of `{ attemptId, code }` (OTP) or `{ token }` (magic link).',
  })
  @ApiBody({
    type: ConfirmRegistrationDto,
    examples: {
      otp: {
        summary: 'OTP code',
        value: {
          attemptId: '3f2b8c1e-9d4a-4c6b-8e7f-1a2b3c4d5e6f',
          code: '123456',
        },
      },
      magicLink: {
        summary: 'Magic-link token',
        value: { token: 'q3Jd0Yb8kC1xZr7mW2nE5tLp9sVa4uHf6gKi0oNyR8c' },
      },
    },
  })
  @ApiOkResponse({
    type: RegisteredUserDto,
    description: 'The user is now active.',
  })
  @ApiBadRequestResponse({
    type: ErrorResponseDto,
    description:
      'Wrong, expired, already used or unknown code/token. One generic answer for all of them.',
  })
  @ApiTooManyRequestsResponse({
    type: ErrorResponseDto,
    description:
      '5 wrong codes: even the right code is refused now. Request a new one via resend.',
  })
  @Public()
  @Post('register/confirm')
  @HttpCode(HttpStatus.OK)
  confirm(@Body() dto: ConfirmRegistrationDto): Promise<RegisteredUserDto> {
    return this.registration.confirm(dto);
  }

  /**
   * Body: `{ email }`. Replaces the code/link of a pending user's challenge and emails it again.
   * 202 (same body as register, same attemptId), 400 for an unknown / non-pending email,
   * 429 within 60 s of the last email, 503 if SMTP fails (rows kept, retry allowed right away).
   *
   * Two limits: the 60 s cooldown is per EMAIL (protects one inbox), this @Throttle is per IP
   * (one client can't cycle through many emails). A fixed number, so a static decorator is fine here.
   * It overrides the `default` throttler for this route only → 429 rate_limit_exceeded.
   */
  @ApiOperation({
    summary: 'Resend the confirmation email',
    description:
      'Replaces the previous code/link (it stops working), restarts the 10-minute TTL and resets the attempt counter.',
  })
  @ApiAcceptedResponse({
    type: ConfirmationRequiredDto,
    description: 'A new email is on its way. Same attemptId as before.',
  })
  @ApiTooManyRequestsResponse({
    type: ErrorResponseDto,
    description:
      'Too soon. Either an email was already sent to this address less than 60 s ago ' +
      '(wait for `resendAfterSeconds` from the previous response), or this IP sent more than ' +
      '10 resend requests in the last minute (wait for the `Retry-After` header).',
  })
  @ApiBadRequestResponse({
    type: ErrorResponseDto,
    description:
      'Nothing to resend: the email is invalid, unknown, or already confirmed. ' +
      'One generic answer for all of them. Show the user a neutral message or send them to login.',
  })
  @ApiServiceUnavailableResponse({
    type: ErrorResponseDto,
    description:
      'Email not sent. The attempt is kept and no cooldown applies, so the client may retry right away.',
  })
  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('register/resend')
  @HttpCode(HttpStatus.ACCEPTED)
  resend(@Body() dto: ResendRegistrationDto): Promise<ConfirmationRequiredDto> {
    return this.registration.resend(dto);
  }

  /**
   * Email + password → 204 with the access_token and refresh_token cookies, no body.
   * The JWTs never appear in JSON: page JavaScript can't read them (mentor 1.3.3).
   * Every failure is the same 401 invalid_credentials, so it can't reveal which emails exist.
   * The response is sent with cookies only after both tokens are signed: a signing failure is
   * 503 with no Set-Cookie at all.
   *
   * Confirmation ON (LOGIN_EMAIL_CONFIRMATION_ENABLED): 202 + `{ confirmationRequired, attemptId, … }`
   * and NO cookies; the session comes from POST /auth/login/confirm. @HttpCode sets 204 before the
   * handler runs, so `reply.status(202)` here overrides it (same trick as register's 201/202).
   */
  @ApiOperation({
    summary: 'Log in with email + password',
    description:
      'Confirmation OFF: the session is set as two HttpOnly cookies, the body is empty (204). ' +
      'Confirmation ON (server setting): a code or link is emailed, no cookies yet (202).',
  })
  @ApiNoContentResponse({
    description:
      'Logged in. Set-Cookie: access_token (15 min) and refresh_token (30 days, Path=/auth/refresh).',
  })
  @ApiAcceptedResponse({
    type: ConfirmationRequiredDto,
    description:
      'Password OK, an email step is required. A code or link was emailed; the secret is never in the response.',
  })
  @ApiBadRequestResponse({
    type: ErrorResponseDto,
    description:
      'Malformed body: invalid email, empty password, unknown fields.',
  })
  @ApiUnauthorizedResponse({
    type: ErrorResponseDto,
    description:
      'invalid_credentials: unknown email, wrong password or inactive account. One answer for all.',
  })
  @ApiTooManyRequestsResponse({
    type: ErrorResponseDto,
    description:
      'More than AUTH_RATE_LIMIT requests per minute from this IP, or 5 failed logins for this ' +
      'email from this IP in the last 15 minutes (refused even with the right password).',
  })
  @ApiServiceUnavailableResponse({
    type: ErrorResponseDto,
    description:
      'Tokens could not be issued (no cookies set), or the login email could not be sent. ' +
      'In the email case the body also has `confirmationRequired`, `method` and `attemptId`: ' +
      'the attempt is kept, retry via resend after `retryAfterSeconds`.',
  })
  @Public()
  @AuthThrottle()
  @Post('login')
  @HttpCode(HttpStatus.NO_CONTENT)
  async login(
    @Body() dto: LoginDto,
    // Fastify's request.ip: the TCP peer address. Behind a reverse proxy this would be the
    // proxy's IP for everyone until `trustProxy` is configured (out of scope, plan A6).
    @Ip() ip: string,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<ConfirmationRequiredDto | void> {
    const result = await this.loginService.login(dto, ip);

    if (result.kind === 'confirmation_required') {
      reply.status(HttpStatus.ACCEPTED);
      return result.body;
    }
    this.cookies.setAuthCookies(reply, result.tokens);
  }

  /**
   * The email step of a login: `{ attemptId, code }` or `{ token: "attemptId.secret" }` → 204 + both
   * cookies, no body (mentor 1.3.2). The cookies are set only after the attempt is committed as
   * `confirmed`; if signing or the commit fails → 503, no Set-Cookie, and the attempt can be retried.
   * No @AuthThrottle(): mentor 1.6 limits login and refresh by IP. Guessing here is capped by the
   * 5-attempt counter per attempt (plus the global default throttler).
   */
  @ApiOperation({
    summary: 'Confirm a login with the emailed code or link',
    description:
      'Send exactly one of `{ attemptId, code }` (OTP) or `{ token }` (magic link, `attemptId.secret`).',
  })
  @ApiBody({
    type: ConfirmLoginDto,
    examples: {
      otp: {
        summary: 'OTP code',
        value: {
          attemptId: '3f2b8c1e-9d4a-4c6b-8e7f-1a2b3c4d5e6f',
          code: '123456',
        },
      },
      magicLink: {
        summary: 'Magic-link token',
        value: {
          token:
            '3f2b8c1e-9d4a-4c6b-8e7f-1a2b3c4d5e6f.q3Jd0Yb8kC1xZr7mW2nE5tLp9sVa4uHf6gKi0oNyR8c',
        },
      },
    },
  })
  @ApiNoContentResponse({
    description:
      'Logged in. Set-Cookie: access_token (15 min) and refresh_token (30 days, Path=/auth/refresh).',
  })
  @ApiBadRequestResponse({
    type: ErrorResponseDto,
    description:
      'Malformed body, or a wrong, expired, replaced, already used or unknown code/link. One generic answer.',
  })
  @ApiUnauthorizedResponse({
    type: ErrorResponseDto,
    description:
      'invalid_credentials: the account stopped being active. The attempt is closed.',
  })
  @ApiTooManyRequestsResponse({
    type: ErrorResponseDto,
    description:
      '5 wrong codes for this attempt: even the right code is refused. Log in again with the password.',
  })
  @ApiServiceUnavailableResponse({
    type: ErrorResponseDto,
    description:
      'Database unavailable or tokens could not be issued. No cookies; the same code can be retried.',
  })
  @Public()
  @Post('login/confirm')
  @HttpCode(HttpStatus.NO_CONTENT)
  async confirmLogin(
    @Body() dto: ConfirmLoginDto,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<void> {
    const tokens = await this.loginConfirmation.confirm(dto);
    this.cookies.setAuthCookies(reply, tokens);
  }

  /**
   * Body: `{ attemptId }`. A new code/link for the SAME attempt and the same method; the old one stops
   * working, the 10-minute TTL and the attempt counter restart (mentor 1.3.2 "Логика resend").
   * An expired attempt can be resent; an exhausted one can not (429: the password is required again).
   * No extra throttle, like confirm: the 60 s cooldown per attempt caps the emails per inbox, and the
   * global default throttler caps requests per IP.
   */
  @ApiOperation({
    summary: 'Resend the login code or link',
    description:
      'Replaces the secret of the attempt (the previous code/link stops working), restarts the ' +
      '10-minute TTL and resets the attempt counter. Works for an expired attempt too.',
  })
  @ApiAcceptedResponse({
    type: ConfirmationRequiredDto,
    description:
      'A new email is on its way. Same attemptId and method as before.',
  })
  @ApiBadRequestResponse({
    type: ErrorResponseDto,
    description:
      'Malformed attemptId, or nothing to resend: unknown, replaced, already confirmed, or the account ' +
      'is no longer active. One generic answer. Send the user back to login.',
  })
  @ApiTooManyRequestsResponse({
    type: ErrorResponseDto,
    description:
      'Less than 60 s since the last email (`retryAfterSeconds` + `Retry-After`), or the attempt ' +
      'is exhausted after 5 wrong codes (log in again with the password).',
  })
  @ApiServiceUnavailableResponse({
    type: ErrorResponseDto,
    description:
      'Email not sent. The previous code no longer works; resend again after `Retry-After`.',
  })
  @Public()
  @Post('login/resend')
  @HttpCode(HttpStatus.ACCEPTED)
  resendLogin(@Body() dto: ResendLoginDto): Promise<ConfirmationRequiredDto> {
    return this.loginResend.resend(dto);
  }

  /**
   * Refresh cookie → a new access + refresh pair (both TTLs restart) → 204, no body.
   * @Public(): the access token is usually already expired when this is called, that's the point.
   * The refresh cookie has Path=/auth/refresh, so the browser sends it here and nowhere else.
   * Every failure is the same 401 invalid_session; a signing failure is 503 with no Set-Cookie.
   */
  @ApiOperation({
    summary: 'Rotate the session tokens',
    description:
      'Reads only the refresh_token cookie. Nothing is stored server-side: the previous refresh ' +
      'token stays valid until its own expiry (stateless contract).',
  })
  @ApiNoContentResponse({
    description:
      'New pair issued. Set-Cookie: access_token (15 min) and refresh_token (30 days, Path=/auth/refresh).',
  })
  @ApiUnauthorizedResponse({
    type: ErrorResponseDto,
    description:
      'invalid_session: missing, invalid or expired refresh token, or the account is no longer active.',
  })
  @ApiTooManyRequestsResponse({
    type: ErrorResponseDto,
    description: 'More than AUTH_RATE_LIMIT requests per minute from this IP.',
  })
  @ApiServiceUnavailableResponse({
    type: ErrorResponseDto,
    description:
      'Database unavailable or tokens could not be issued. No cookies were set.',
  })
  @ApiCookieAuth(REFRESH_TOKEN_COOKIE)
  @Public()
  @AuthThrottle()
  @Post('refresh')
  @HttpCode(HttpStatus.NO_CONTENT)
  async refresh(
    @Req() request: FastifyRequest,
    @Res({ passthrough: true }) reply: FastifyReply,
  ): Promise<void> {
    const tokens = await this.refreshService.refresh(
      request.cookies[REFRESH_TOKEN_COOKIE],
    );
    this.cookies.setAuthCookies(reply, tokens);
  }

  /**
   * Always 204 and always clears both cookies, with or without a session: logging out must work
   * even with an expired access token, and repeating it is harmless (idempotent).
   * Only this browser forgets the tokens; a copied token stays valid until `exp` (stateless contract).
   * A mutating POST, so the CSRF guard (step 9) will apply: a foreign site can't log the user out.
   */
  @ApiOperation({
    summary: 'Log out',
    description:
      'Clears the access_token and refresh_token cookies. No server-side state is changed.',
  })
  @ApiNoContentResponse({
    description:
      'Both cookies cleared (Set-Cookie with Max-Age=0 / past Expires).',
  })
  @Public()
  @Post('logout')
  @HttpCode(HttpStatus.NO_CONTENT)
  logout(@Res({ passthrough: true }) reply: FastifyReply): void {
    this.cookies.clearAuthCookies(reply);
    this.logger.log('logout');
  }
}
