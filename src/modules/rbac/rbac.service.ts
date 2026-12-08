import { HttpStatus, Injectable, Logger } from '@nestjs/common';

import { ApiException } from '@/core/http/api-exception';

import { PolicyLoader } from './policy-loader.service';
import { isAllowed, PolicySnapshot } from './policy-snapshot';

export interface AuthorizationDecision {
  allowed: boolean;
  /** The policy version the decision was made on. For audit logs only, never for responses. */
  version: number;
}

/**
 * Owns the current snapshot and answers "may this user do permission@action?" (plan B steps 5–7).
 *
 * Per call:
 * 1. read the DB version → failure is 503 (`rbac_version`);
 * 2. same as the snapshot's → decide on the snapshot;
 * 3. different → full reload, shared by all concurrent callers (single-flight), then one
 *    assignment swaps the reference (atomic: a request holds either the old object or the new one);
 * 4. reload failed → the snapshot is DROPPED and the call is 503 (`rbac_snapshot`): stale rules are
 *    never used (RBAC doc 1.3.6). The next call simply tries again.
 */
@Injectable()
export class RbacService {
  private readonly logger = new Logger(RbacService.name);
  private snapshot: PolicySnapshot | null = null;
  /** The reload in progress, if any. Every caller that needs one awaits this same promise. */
  private reloading: Promise<PolicySnapshot> | null = null;

  constructor(private readonly loader: PolicyLoader) {}

  async authorize(
    userId: string,
    permission: string,
    action: string,
  ): Promise<AuthorizationDecision> {
    const snapshot = await this.currentSnapshot();
    return {
      allowed: isAllowed(snapshot, userId, permission, action),
      version: snapshot.version,
    };
  }

  /**
   * The startup load, run by RbacBootstrapService after the seed (plan B "Bootstrap").
   * Never throws: a failure is already logged by `reload()` and leaves the snapshot null, so
   * readiness stays false and every protected request retries (and answers 503 until it works).
   * Crashing the boot instead would turn a short DB hiccup into a restart loop.
   */
  async loadInitialSnapshot(): Promise<boolean> {
    try {
      await this.reload();
      return true;
    } catch {
      return false;
    }
  }

  /** For readiness (Step 13): false before the first load and after a failed reload. */
  get isSnapshotLoaded(): boolean {
    return this.snapshot !== null;
  }

  /**
   * The same version check + (single-flight) reload a protected request runs, without a user.
   * Never throws: true = a snapshot matching the DB version is in memory now; false = the version
   * could not be read or the reload failed (both already logged by currentSnapshot/reload).
   */
  async refreshSnapshot(): Promise<boolean> {
    try {
      await this.currentSnapshot();
      return true;
    } catch {
      return false;
    }
  }

  private async currentSnapshot(): Promise<PolicySnapshot> {
    let dbVersion: number;
    try {
      dbVersion = await this.loader.readVersion();
    } catch {
      this.logger.error('rbac.unavailable dependency=rbac_version');
      throw unavailable();
    }

    if (this.snapshot?.version === dbVersion) {
      return this.snapshot;
    }

    const loaded = await this.reload();
    // We may have joined a reload that started BEFORE `dbVersion` was committed, so it can be older
    // than what we just read. A request that saw version N must not be answered on N-1, so start a
    // fresh one: it begins after our read, so it sees at least N.
    return loaded.version >= dbVersion ? loaded : this.reload();
  }

  private reload(): Promise<PolicySnapshot> {
    this.reloading ??= this.loader
      .load()
      .then(
        (snapshot) => {
          this.snapshot = snapshot;
          this.logger.log(`rbac.snapshot_reloaded version=${snapshot.version}`);
          return snapshot;
        },
        (error: unknown) => {
          this.snapshot = null;
          // Name only: the message of an integrity error is ours, but a driver error could echo SQL.
          const reason = error instanceof Error ? error.name : 'unknown';
          this.logger.error(`rbac.snapshot_failed reason=${reason}`);
          this.logger.error('rbac.unavailable dependency=rbac_snapshot');
          throw unavailable();
        },
      )
      .finally(() => {
        this.reloading = null;
      });
    return this.reloading;
  }
}

const unavailable = (): ApiException =>
  new ApiException(
    HttpStatus.SERVICE_UNAVAILABLE,
    'authorization_unavailable',
    'Authorization is temporarily unavailable',
  );
