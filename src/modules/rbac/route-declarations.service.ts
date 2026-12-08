import { Injectable, Logger, OnModuleInit, Type } from '@nestjs/common';
import { PATH_METADATA } from '@nestjs/common/constants';
import { DiscoveryService, MetadataScanner, Reflector } from '@nestjs/core';

import { IS_PUBLIC_KEY } from '@/modules/auth/decorators/public.decorator';

import { RECEIPT_HEADER_KEY } from './decorators/receipt-header.decorator';
import {
  PermissionPair,
  REQUIRED_PERMISSIONS_KEY,
} from './decorators/require-permission.decorator';
import {
  RouteDeclaration,
  RouteDeclarationMeta,
  validateDeclaration,
} from './route-declarations';

/**
 * Startup scan of every controller route (authorization doc 1.3.2: "At startup the application
 * checks the declaration"). Builds a registry `handler function → RouteDeclaration` that
 * RouteDeclarationGuard reads per request, so no decorator metadata is parsed on the hot path.
 *
 * An invalid or missing declaration does NOT stop the app: the route is left out of the
 * registry (→ 503 at request time) and `allValid` turns false (→ readiness fails, Step 13).
 */
@Injectable()
export class RouteDeclarationsService implements OnModuleInit {
  private readonly logger = new Logger(RouteDeclarationsService.name);
  private readonly declarations = new Map<object, RouteDeclaration>();
  private invalidCount = 0;

  constructor(
    private readonly discovery: DiscoveryService,
    private readonly scanner: MetadataScanner,
    private readonly reflector: Reflector,
  ) {}

  onModuleInit(): void {
    for (const wrapper of this.discovery.getControllers()) {
      const controller = wrapper.metatype as Type | null;
      if (!controller) continue;

      const prototype = controller.prototype as Record<string, object>;
      for (const methodName of this.scanner.getAllMethodNames(prototype)) {
        const handler = prototype[methodName];
        // Only route handlers (@Get, @Post, …) carry a path on the method; helpers don't.
        if (Reflect.getMetadata(PATH_METADATA, handler) === undefined) continue;

        const check = validateDeclaration(this.readMeta(handler, controller));
        if (check.valid) {
          this.declarations.set(handler, check.declaration);
        } else {
          this.invalidCount++;
          this.logger.error(
            `route.declaration_invalid handler=${controller.name}.${methodName} reason=${check.reason}`,
          );
        }
      }
    }
  }

  /** The declaration of a handler, or undefined if it is missing or invalid. */
  find(handler: object): RouteDeclaration | undefined {
    return this.declarations.get(handler);
  }

  /** False if any route has a missing or invalid declaration. Feeds readiness (Step 13). */
  get allValid(): boolean {
    return this.invalidCount === 0;
  }

  /** Method-level metadata wins over controller-level, like `Reflector.getAllAndOverride`. */
  private readMeta(handler: object, controller: Type): RouteDeclarationMeta {
    const targets = [handler, controller] as Parameters<
      Reflector['getAllAndOverride']
    >[1];
    const methodPairs = Reflect.getMetadata(
      REQUIRED_PERMISSIONS_KEY,
      handler,
    ) as PermissionPair[] | undefined;
    const classPairs = Reflect.getMetadata(
      REQUIRED_PERMISSIONS_KEY,
      controller,
    ) as PermissionPair[] | undefined;

    return {
      isPublic:
        this.reflector.getAllAndOverride<boolean>(IS_PUBLIC_KEY, targets) ===
        true,
      pairs: methodPairs ?? classPairs ?? [],
      receiptHeader: this.reflector.getAllAndOverride<string | undefined>(
        RECEIPT_HEADER_KEY,
        targets,
      ),
    };
  }
}
