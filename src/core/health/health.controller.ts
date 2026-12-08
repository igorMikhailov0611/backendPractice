import { Controller, Get } from '@nestjs/common';
import { HealthCheck } from '@nestjs/terminus';
import {
  ApiOkResponse,
  ApiServiceUnavailableResponse,
  ApiTags,
} from '@nestjs/swagger';

import { HealthService } from './health.service';
import { ConfigService } from '@/core/config/config.service';
import { ErrorResponseDto } from '@/core/http/error-response.dto';
import { Public } from '@/modules/auth/decorators/public.decorator';

/** @Public(): load balancers and uptime checks call it without a session. */
@Public()
@ApiTags('health')
@Controller('health')
export class HealthController {
  constructor(
    private readonly healthService: HealthService,
    private readonly configService: ConfigService,
  ) {}

  /** Liveness. Unchanged by RBAC (plan A6). */
  @Get()
  @HealthCheck()
  async check() {
    const healthCheckEnabled =
      String(this.configService.get('HEALTH_CHECK_ENABLED')) === 'true';

    if (!healthCheckEnabled) {
      return this.healthService.getEmptyResponse();
    }

    return this.healthService.checkHealth();
  }

  /**
   * Readiness (plan A6). Always runs the real checks: HEALTH_CHECK_ENABLED only gates liveness,
   * a readiness probe that always says "ok" would send traffic to a process that answers 503.
   *
   * Minimal body on purpose: Terminus' result names every dependency and its state, which is
   * useful to an attacker and useless to a load balancer (it reads the status code). A failure
   * becomes the standard `{ statusCode: 503, code: 'service_unavailable', message }` via the
   * global filter; the per-indicator details go to the server log only.
   */
  @Get('ready')
  @ApiOkResponse({
    schema: { type: 'object', properties: { status: { example: 'ok' } } },
  })
  @ApiServiceUnavailableResponse({ type: ErrorResponseDto })
  async ready(): Promise<{ status: 'ok' }> {
    await this.healthService.checkReadiness();
    return { status: 'ok' };
  }
}
