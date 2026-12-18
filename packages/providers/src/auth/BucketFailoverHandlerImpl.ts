/**
 * @license
 * Copyright 2025 Vybestack LLC
 * SPDX-License-Identifier: Apache-2.0
 *
 * @plan PLAN-20251213issue490
 * Implementation of BucketFailoverHandler for CLI package
 *
 * This class wraps OAuthManager to provide bucket failover capabilities
 * during API calls when rate limits or quota errors are encountered.
 */

import {
  type OAuthToken,
  type OAuthTokenRequestMetadata,
} from '@vybestack/llxprt-code-auth';
import { DebugLogger } from '@vybestack/llxprt-code-core/debug/DebugLogger.js';
import type {
  BucketFailoverHandler,
  FailoverContext,
} from '@vybestack/llxprt-code-core/config/configTypes.js';
import type { BucketFailureReason } from '@vybestack/llxprt-code-core/runtime/contracts/index.js';
import type { BucketFailoverOAuthManagerLike } from './types.js';
import { raceWithAbort } from '../utils/abortSignal.js';

const logger = new DebugLogger('llxprt:bucket:failover:handler');

type BucketSwitchStage =
  | 'pass-2 refresh'
  | 'pass-2 switch'
  | 'pass-3 token re-check switch'
  | 'final pass-3 token re-check switch'
  | 'pass-3 reauth'
  | 'transient revisit';

/**
 * Reasons that say nothing about whether the credential can serve: the send
 * failed in transit (connection error, timeout, server error) or waited on a
 * refresh lock. A throttle is not included: the slot already had its
 * same-slot retries, and #4149 limits a throttled request to one visit per
 * slot. Every other reason (quota, payment, auth, a missing or unrefreshable
 * credential) holds for the rest of the request.
 */
const TRANSIENT_BUCKET_FAILURES: ReadonlySet<BucketFailureReason> = new Set([
  'provider-failed',
  'lock-wait-failed',
]);

function isTransientBucketFailure(
  reason: BucketFailureReason | undefined,
): boolean {
  return reason !== undefined && TRANSIENT_BUCKET_FAILURES.has(reason);
}

type TriggerClassificationResult = {
  reason: BucketFailureReason;
  completed: boolean;
};

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/**
 * CLI implementation of BucketFailoverHandler
 *
 * Uses OAuthManager to:
 * - Track available buckets from profile configuration
 * - Switch between buckets on failover
 * - Refresh OAuth tokens when switching buckets
 */
export class BucketFailoverHandlerImpl implements BucketFailoverHandler {
  private buckets: string[];
  private currentBucketIndex: number;
  private readonly provider: string;
  private readonly oauthManager: BucketFailoverOAuthManagerLike;
  private readonly metadata?: OAuthTokenRequestMetadata;
  private triedBucketsThisSession: Set<string>;
  private readonly revisitedBuckets = new Set<string>();
  private readonly coolingBuckets: ReadonlySet<string>;
  private lastSwitchWasRevisit = false;
  /** Where this handler's cursor began; transient revisits start here. */
  private startBucketIndex = 0;
  private ensureBucketsAuthInFlight: Promise<void> | null = null;
  private foregroundReauthInFlightByBucket = new Map<
    string,
    Promise<boolean>
  >();

  /**
   * @plan PLAN-20260223-ISSUE1598.P05
   * @requirement REQ-1598-IC09
   * Record of failure reasons for buckets evaluated during last failover attempt
   */
  private lastFailoverReasons: Record<string, BucketFailureReason> = {};

  private readonly configuredAuthRetryTimeoutMs: number;
  /**
   * A request-local handler walks its own cursor and never reads or writes the
   * shared session bucket, so concurrent requests on one scope cannot move
   * each other's slot. Slot bindings come from the request, not from here.
   */
  private readonly requestLocal: boolean;

  static readonly DEFAULT_AUTH_RETRY_TIMEOUT_MS = 30000;

  constructor(
    buckets: string[],
    provider: string,
    oauthManager: BucketFailoverOAuthManagerLike,
    metadata?: OAuthTokenRequestMetadata,
    options?: {
      authRetryTimeoutMs?: number;
      requestLocalStart?: string;
      /**
       * Slots out of quota until a known reset, soonest reset first. They are
       * tried only after every other slot, in this order.
       */
      coolingSlots?: readonly string[];
    },
  ) {
    this.coolingBuckets = new Set(options?.coolingSlots);
    this.buckets = buckets;
    this.currentBucketIndex = 0;
    this.provider = provider;
    this.oauthManager = oauthManager;
    this.metadata = metadata;
    this.triedBucketsThisSession = new Set<string>();
    this.configuredAuthRetryTimeoutMs =
      options?.authRetryTimeoutMs ??
      BucketFailoverHandlerImpl.DEFAULT_AUTH_RETRY_TIMEOUT_MS;
    this.requestLocal = options?.requestLocalStart !== undefined;

    if (options?.requestLocalStart !== undefined) {
      const start = this.buckets.indexOf(options.requestLocalStart);
      this.currentBucketIndex = start >= 0 ? start : 0;
    } else {
      this.alignWithSessionBucket();
    }
    this.startBucketIndex = this.currentBucketIndex;

    logger.debug('BucketFailoverHandler initialized', {
      provider,
      bucketCount: buckets.length,
      buckets,
    });
  }

  /** Align the handler state with any existing session override. */
  private alignWithSessionBucket(): void {
    const sessionBucket = this.oauthManager.getSessionBucket(
      this.provider,
      this.metadata,
    );
    if (sessionBucket) {
      const existingIndex = this.buckets.indexOf(sessionBucket);
      if (existingIndex >= 0) {
        this.currentBucketIndex = existingIndex;
      }
    } else if (this.buckets.length > 0) {
      // Default to the first configured bucket for this session.
      this.writeAttemptBucket(this.buckets[0]);
    }
  }

  /**
   * Internal slot writes go through the owner's attempt channel when it has
   * one, so they are never mistaken for a user's manual starting slot.
   */
  private writeAttemptBucket(bucket: string): void {
    if (this.requestLocal) return;
    const owner = this.oauthManager;
    if (owner.setAttemptBucket !== undefined) {
      owner.setAttemptBucket(this.provider, bucket, this.metadata);
      return;
    }
    owner.setSessionBucket(this.provider, bucket, this.metadata);
  }

  /**
   * Get the list of available buckets
   */
  getBuckets(): string[] {
    return [...this.buckets];
  }

  /**
   * Get the currently active bucket
   */
  getCurrentBucket(): string | undefined {
    if (this.currentBucketIndex >= this.buckets.length) {
      return undefined;
    }
    return this.buckets[this.currentBucketIndex];
  }

  getRequestMetadata(): OAuthTokenRequestMetadata | undefined {
    return this.metadata;
  }

  /**
   * Try to failover to the next bucket
   *
   * @plan PLAN-20260223-ISSUE1598.P05
   * @requirement REQ-1598-FL01, CL01, CL02, CL03, CL04, CL07, CL09, FL12
   * @pseudocode failover-handler.md lines 1-58
   *
   * This method implements the three-pass failover algorithm:
   * Pass 1: Classify the triggering bucket based on context and token state
   * Pass 2: Find next candidate with valid/refreshable token
   * Pass 3: Attempt foreground reauth for expired/missing tokens
   */
  async tryFailover(context?: FailoverContext): Promise<boolean> {
    const signal = context?.signal;
    if (isAborted(signal)) {
      return raceWithAbort(Promise.resolve(false), signal);
    }
    return raceWithAbort(this.tryFailoverInternal(context), signal);
  }

  private async tryFailoverInternal(
    context?: FailoverContext,
  ): Promise<boolean> {
    // A slot that already rejected this request keeps the reason it failed
    // with; only a slot nobody classified is reported as skipped.
    this.lastFailoverReasons = this.reasonsOfTriedBuckets();
    const authRetryTimeoutMs =
      context?.authRetryTimeoutMs ?? this.configuredAuthRetryTimeoutMs;
    this.syncCursorFromSession(context?.signal);

    const currentBucket = this.getCurrentBucket();
    if (!currentBucket) {
      logger.debug('No current bucket to classify');
      return false;
    }

    if (this.requestLocal)
      return this.rotateRequestSlot(currentBucket, context);

    const classification = await this.classifyTriggeringBucket(
      currentBucket,
      context,
    );
    const signal = context?.signal;
    if (isAborted(signal)) return false;
    if (classification.completed) return true;
    this.recordTriggeringBucket(currentBucket, classification.reason);

    if (await this.tryPassTwoFailover(currentBucket, signal)) {
      return true;
    }
    if (isAborted(signal)) return false;

    const candidateBucket = this.findPassThreeCandidate(currentBucket);
    if (candidateBucket !== undefined) {
      return this.tryForegroundReauth(
        currentBucket,
        candidateBucket,
        authRetryTimeoutMs,
        signal,
      );
    }

    this.logAllBucketsExhausted(currentBucket);
    return false;
  }

  unvisitedAlternativeCount(): number {
    const current = this.getCurrentBucket();
    return this.buckets.filter(
      (slot) => slot !== current && !this.triedBucketsThisSession.has(slot),
    ).length;
  }

  /** Whether the most recent switch went back to a slot this request already tried. */
  lastSwitchRevisited(): boolean {
    return this.lastSwitchWasRevisit;
  }

  private rotateRequestSlot(
    current: string,
    context?: FailoverContext,
  ): boolean {
    this.recordTriggeringBucket(
      current,
      context?.triggeringReason ?? 'no-token',
    );
    this.lastSwitchWasRevisit = false;
    const fresh =
      this.nextUntriedSlot((slot) => !this.coolingBuckets.has(slot)) ??
      [...this.coolingBuckets].find(
        (slot) => !this.triedBucketsThisSession.has(slot),
      );
    if (fresh !== undefined)
      return this.switchToBucket(fresh, 'pass-2 switch', context?.signal);
    return this.revisitTransientSlot(current, context?.signal);
  }

  private nextUntriedSlot(
    eligible: (slot: string) => boolean,
  ): string | undefined {
    for (let offset = 1; offset < this.buckets.length; offset++) {
      const candidate =
        this.buckets[(this.currentBucketIndex + offset) % this.buckets.length];
      if (!this.triedBucketsThisSession.has(candidate) && eligible(candidate))
        return candidate;
    }
    return undefined;
  }

  /**
   * Every slot has been tried. A slot that failed only transiently (a
   * connection error, a server error, a lock wait) gets one more send in this
   * request, starting from the slot the request began on, so a live
   * credential is not written off because of a blip while the others are
   * out of quota. Each slot is revisited at most once, which keeps the
   * request from bouncing between slots.
   */
  private revisitTransientSlot(
    current: string,
    signal: AbortSignal | undefined,
  ): boolean {
    for (let offset = 0; offset < this.buckets.length; offset++) {
      const candidate =
        this.buckets[(this.startBucketIndex + offset) % this.buckets.length];
      if (
        candidate !== current &&
        !this.revisitedBuckets.has(candidate) &&
        isTransientBucketFailure(this.lastFailoverReasons[candidate])
      ) {
        this.revisitedBuckets.add(candidate);
        this.lastSwitchWasRevisit = true;
        return this.switchToBucket(candidate, 'transient revisit', signal);
      }
    }
    return false;
  }

  private reasonsOfTriedBuckets(): Record<string, BucketFailureReason> {
    const retained: Record<string, BucketFailureReason> = {};
    for (const [bucket, reason] of Object.entries(this.lastFailoverReasons)) {
      if (this.triedBucketsThisSession.has(bucket) && reason !== 'skipped') {
        retained[bucket] = reason;
      }
    }
    return retained;
  }

  private syncCursorFromSession(signal: AbortSignal | undefined): void {
    if (this.requestLocal) return;
    const sessionBucket = this.oauthManager.getSessionBucket(
      this.provider,
      this.metadata,
    );
    if (sessionBucket) {
      const idx = this.buckets.indexOf(sessionBucket);
      if (idx >= 0 && !isAborted(signal)) {
        this.currentBucketIndex = idx;
      }
    }
  }

  private async classifyTriggeringBucket(
    currentBucket: string,
    context?: FailoverContext,
  ): Promise<TriggerClassificationResult> {
    if (this.isQuotaStatus(context)) {
      logger.debug('Classified triggering bucket as quota-exhausted', {
        provider: this.provider,
        bucket: currentBucket,
        status: context?.triggeringStatus,
      });
      return { reason: 'quota-exhausted', completed: false };
    }

    const storedToken = await this.readStoredToken(currentBucket);
    if (storedToken === null) return { reason: 'no-token', completed: false };
    return this.classifyStoredToken(currentBucket, storedToken, context);
  }

  private isQuotaStatus(context?: FailoverContext): boolean {
    return (
      context?.triggeringStatus === 429 || context?.triggeringStatus === 402
    );
  }

  private async readStoredToken(bucket: string): Promise<OAuthToken | null> {
    try {
      return await this.oauthManager
        .getTokenStore()
        .getToken(this.provider, bucket);
    } catch (error) {
      logger.warn(`Token read failed for ${this.provider}/${bucket}:`, error);
      return null;
    }
  }

  private async classifyStoredToken(
    bucket: string,
    storedToken: OAuthToken,
    context?: FailoverContext,
  ): Promise<TriggerClassificationResult> {
    const nowSec = Math.floor(Date.now() / 1000);
    const remainingSec = storedToken.expiry - nowSec;

    if (remainingSec <= 0) {
      const completed = await this.refreshTriggeringBucket(bucket, nowSec);
      return { reason: 'expired-refresh-failed', completed };
    }
    if (
      context?.triggeringStatus === 401 ||
      context?.triggeringStatus === 403
    ) {
      return { reason: 'expired-refresh-failed', completed: false };
    }
    return { reason: 'skipped', completed: false };
  }

  private async refreshTriggeringBucket(
    bucket: string,
    nowSec: number,
  ): Promise<boolean> {
    try {
      const refreshedToken = await this.oauthManager.getOAuthToken(
        this.provider,
        bucket,
      );
      if (refreshedToken && refreshedToken.expiry > nowSec) {
        logger.debug(
          'Refresh succeeded for triggering bucket — no failover needed',
          {
            provider: this.provider,
            bucket,
          },
        );
        return true;
      }
    } catch (refreshError) {
      logger.debug(`Refresh failed for triggering bucket:`, refreshError);
    }
    return false;
  }

  private recordTriggeringBucket(
    currentBucket: string,
    reason: BucketFailureReason,
  ): void {
    this.lastFailoverReasons[currentBucket] = reason;
    this.triedBucketsThisSession.add(currentBucket);
    logger.debug('Pass 1 complete: triggering bucket classified', {
      provider: this.provider,
      bucket: currentBucket,
      reason,
    });
  }

  /**
   * PASS 2: FIND NEXT CANDIDATE WITH VALID/REFRESHABLE TOKEN
   * @plan PLAN-20260223-ISSUE1598.P11
   * @requirement REQ-1598-FL03, FL04, FL05, FL06, FL13, FL14, FL17, FL18, CL05
   * @pseudocode failover-handler.md lines 60-121
   */

  private async tryPassTwoFailover(
    currentBucket: string,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    for (const bucket of this.buckets) {
      if (isAborted(signal)) return false;
      if (await this.tryPassTwoBucket(bucket, currentBucket, signal))
        return true;
    }
    return false;
  }

  private async tryPassTwoBucket(
    bucket: string,
    currentBucket: string,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    if (this.triedBucketsThisSession.has(bucket)) {
      this.lastFailoverReasons[bucket] ??= 'skipped';
      return false;
    }

    const storedToken = await this.readPassTwoToken(bucket, signal);
    if (isAborted(signal) || storedToken === null) return false;

    const nowSec = Math.floor(Date.now() / 1000);
    if (storedToken.expiry - nowSec <= 0) {
      return this.tryRefreshCandidate(bucket, currentBucket, nowSec, signal);
    }
    return this.tryValidCandidate(bucket, currentBucket, signal);
  }

  private async readPassTwoToken(
    bucket: string,
    signal: AbortSignal | undefined,
  ): Promise<OAuthToken | null> {
    const storedToken = await this.readStoredToken(bucket);
    if (storedToken === null && !isAborted(signal)) {
      this.lastFailoverReasons[bucket] = 'no-token';
    }
    return storedToken;
  }

  private async tryRefreshCandidate(
    bucket: string,
    currentBucket: string,
    nowSec: number,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    try {
      const refreshedToken = await this.oauthManager.getOAuthToken(
        this.provider,
        bucket,
      );
      if (
        refreshedToken &&
        refreshedToken.expiry > nowSec &&
        this.switchToBucket(bucket, 'pass-2 refresh', signal)
      ) {
        logger.warn(
          () =>
            `Bucket failover: switched to ${bucket} after refresh from ${currentBucket}`,
        );
        return true;
      }
    } catch (refreshError) {
      logger.debug(`Refresh failed for ${bucket}:`, refreshError);
    }
    if (isAborted(signal)) return false;
    this.lastFailoverReasons[bucket] = 'expired-refresh-failed';
    return false;
  }

  private async tryValidCandidate(
    bucket: string,
    currentBucket: string,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    let token: OAuthToken | null = null;
    try {
      token = await this.oauthManager.getOAuthToken(this.provider, bucket);
    } catch (error) {
      logger.warn(`Failed to get token for ${this.provider}/${bucket}:`, error);
      if (!isAborted(signal)) {
        this.lastFailoverReasons[bucket] = 'no-token';
      }
      return false;
    }

    if (token === null) {
      if (!isAborted(signal)) {
        this.lastFailoverReasons[bucket] = 'no-token';
      }
      return false;
    }

    if (!this.switchToBucket(bucket, 'pass-2 switch', signal)) return false;
    logger.warn(
      () => `Bucket failover: switched from ${currentBucket} to ${bucket}`,
    );
    return true;
  }

  private switchToBucket(
    bucket: string,
    stage: BucketSwitchStage,
    signal: AbortSignal | undefined,
  ): boolean {
    if (isAborted(signal)) return false;
    const bucketIndex = this.buckets.indexOf(bucket);
    if (bucketIndex >= 0) {
      this.currentBucketIndex = bucketIndex;
    }
    this.triedBucketsThisSession.add(bucket);
    try {
      this.writeAttemptBucket(bucket);
    } catch (setError) {
      logger.warn(`Failed to set session bucket during ${stage}: ${setError}`);
    }
    return true;
  }

  private findPassThreeCandidate(currentBucket: string): string | undefined {
    for (const bucket of this.buckets) {
      const bucketReason = this.lastFailoverReasons[bucket];
      const reauthEligible =
        bucketReason === 'expired-refresh-failed' ||
        bucketReason === 'no-token';
      if (reauthEligible && !this.triedBucketsThisSession.has(bucket)) {
        return bucket;
      }
    }
    if (this.isTriggeringBucketReauthEligible(currentBucket))
      return currentBucket;
    return undefined;
  }

  private isTriggeringBucketReauthEligible(currentBucket: string): boolean {
    const reason = this.lastFailoverReasons[currentBucket];
    return reason === 'expired-refresh-failed' || reason === 'no-token';
  }

  private async tryForegroundReauth(
    currentBucket: string,
    candidateBucket: string,
    authRetryTimeoutMs: number,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    const existingForegroundReauth =
      this.foregroundReauthInFlightByBucket.get(candidateBucket);
    if (existingForegroundReauth) return existingForegroundReauth;

    const pass3Promise = this.runPassThreeReauth(
      authRetryTimeoutMs,
      currentBucket,
      candidateBucket,
      signal,
    );
    this.foregroundReauthInFlightByBucket.set(candidateBucket, pass3Promise);
    try {
      return await pass3Promise;
    } finally {
      const current =
        this.foregroundReauthInFlightByBucket.get(candidateBucket);
      if (current === pass3Promise) {
        this.foregroundReauthInFlightByBucket.delete(candidateBucket);
      }
    }
  }
  /**
   * PASS 3: FOREGROUND REAUTH FOR EXPIRED/MISSING TOKENS
   * @plan PLAN-20260223-ISSUE1598.P11
   * @requirement REQ-1598-FL07, FL08, FL09, FL10, FL14, FR01, FR03
   * @pseudocode failover-handler.md lines 123-170
   */

  private async runPassThreeReauth(
    authRetryTimeoutMs: number,
    currentBucket: string,
    candidateBucket: string,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    await this.waitForEagerAuth(
      candidateBucket,
      'Foreground reauth waiting for in-flight eager auth',
      'In-flight eager auth failed before pass-3 reauth',
    );
    if (isAborted(signal)) return false;
    if (
      await this.tryPassThreeTokenRecheck(
        currentBucket,
        candidateBucket,
        signal,
      )
    ) {
      return true;
    }

    await this.waitForEagerAuth(
      candidateBucket,
      'Foreground reauth detected late in-flight eager auth',
      'Late in-flight eager auth failed before pass-3 reauth',
    );
    if (isAborted(signal)) return false;
    if (
      await this.tryFinalPassThreeTokenRecheck(
        currentBucket,
        candidateBucket,
        signal,
      )
    ) {
      return true;
    }

    return this.performForegroundReauth(
      authRetryTimeoutMs,
      currentBucket,
      candidateBucket,
      signal,
    );
  }

  private async waitForEagerAuth(
    candidateBucket: string,
    waitingMessage: string,
    failureMessage: string,
  ): Promise<void> {
    const eagerAuthInFlight = this.ensureBucketsAuthInFlight;
    if (!eagerAuthInFlight) return;

    logger.debug(
      `${waitingMessage} (provider=${this.provider}, bucket=${candidateBucket})`,
    );
    try {
      await eagerAuthInFlight;
    } catch (error) {
      logger.debug(`${failureMessage} for ${candidateBucket}:`, error);
    }
  }

  private async tryPassThreeTokenRecheck(
    currentBucket: string,
    candidateBucket: string,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    return this.tryTokenRecheckSwitch(
      currentBucket,
      candidateBucket,
      'pass-3 token re-check switch',
      `Token re-check failed before pass-3 reauth for ${candidateBucket}:`,
      `Bucket failover: switched from ${currentBucket} to ${candidateBucket} after token became available`,
      signal,
    );
  }

  private async tryFinalPassThreeTokenRecheck(
    currentBucket: string,
    candidateBucket: string,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    return this.tryTokenRecheckSwitch(
      currentBucket,
      candidateBucket,
      'final pass-3 token re-check switch',
      `Final token re-check failed before pass-3 reauth for ${candidateBucket}:`,
      `Bucket failover: switched from ${currentBucket} to ${candidateBucket} after final token re-check`,
      signal,
    );
  }

  private async tryTokenRecheckSwitch(
    currentBucket: string,
    candidateBucket: string,
    stage: BucketSwitchStage,
    failureMessage: string,
    successMessage: string,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    let token: OAuthToken | null = null;
    try {
      token = await this.oauthManager.getOAuthToken(
        this.provider,
        candidateBucket,
      );
    } catch (error) {
      logger.debug(failureMessage, error);
    }
    if (token === null) return false;

    if (!this.switchToBucket(candidateBucket, stage, signal)) return false;
    logger.warn(() => successMessage);
    return true;
  }

  private async performForegroundReauth(
    authRetryTimeoutMs: number,
    currentBucket: string,
    candidateBucket: string,
    signal: AbortSignal | undefined,
  ): Promise<boolean> {
    try {
      logger.debug(
        `Attempting foreground reauth for bucket: ${candidateBucket}`,
      );
      const authResult = await this.authenticateWithTimeout(
        candidateBucket,
        authRetryTimeoutMs,
      );
      if (isAborted(signal)) return false;
      if (authResult === 'timeout') {
        logger.debug(
          `Foreground reauth timed out after ${authRetryTimeoutMs}ms for bucket: ${candidateBucket}`,
        );
        this.lastFailoverReasons[candidateBucket] = 'reauth-timeout';
        this.triedBucketsThisSession.add(candidateBucket);
        return false;
      }

      const token = await this.oauthManager.getOAuthToken(
        this.provider,
        candidateBucket,
      );
      if (isAborted(signal)) return false;
      if (token === null) {
        this.recordReauthFailure(candidateBucket);
        return false;
      }

      if (!this.switchToBucket(candidateBucket, 'pass-3 reauth', signal)) {
        return false;
      }
      logger.warn(
        () =>
          `Bucket failover: switched from ${currentBucket} to ${candidateBucket} after reauth`,
      );

      // @fix issue1658
      // Prepare the remaining buckets now so later failovers do not trigger
      // additional mid-turn browser prompts. Best-effort: a failure here must
      // not block the already-successful primary reauth.
      if (isAborted(signal)) return true;
      try {
        await this.ensureBucketsAuthenticated();
      } catch (eagerAuthError) {
        logger.warn(
          `Eager bucket authentication after pass-3 reauth failed (continuing with successful reauth):`,
          eagerAuthError,
        );
      }

      return true;
    } catch (reauthError) {
      logger.warn(
        `Foreground reauth failed for bucket ${candidateBucket}:`,
        reauthError,
      );
      if (!isAborted(signal)) {
        this.lastFailoverReasons[candidateBucket] = 'reauth-failed';
        this.triedBucketsThisSession.add(candidateBucket);
      }
      return false;
    }
  }

  private recordReauthFailure(candidateBucket: string): void {
    logger.warn(
      `Foreground reauth succeeded but token is null for bucket: ${candidateBucket}`,
    );
    this.lastFailoverReasons[candidateBucket] = 'reauth-failed';
    this.triedBucketsThisSession.add(candidateBucket);
  }

  private async authenticateWithTimeout(
    candidateBucket: string,
    authRetryTimeoutMs: number,
  ): Promise<'completed' | 'timeout'> {
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    const timeoutPromise = new Promise<'timeout'>((resolve) => {
      timeoutId = setTimeout(() => resolve('timeout'), authRetryTimeoutMs);
    });

    try {
      return await Promise.race([
        this.oauthManager
          .authenticate(this.provider, candidateBucket, {
            signalAuthCompletion: false,
          })
          .then(() => 'completed' as const),
        timeoutPromise,
      ]);
    } finally {
      if (timeoutId !== undefined) {
        clearTimeout(timeoutId);
      }
    }
  }

  private logAllBucketsExhausted(currentBucket: string): void {
    logger.error(
      () =>
        `Bucket failover: all buckets exhausted for provider ${this.provider}`,
    );
    logger.debug('No more buckets available for failover', {
      provider: this.provider,
      currentBucket,
      attemptedAll: true,
    });
  }

  /**
   * Check if bucket failover is enabled
   * Returns true if there are multiple buckets configured
   */
  isEnabled(): boolean {
    return this.buckets.length > 1;
  }

  /**
   * @fix issue1616
   * Eagerly authenticate all unauthenticated buckets at turn boundaries.
   * Delegates to OAuthManager.authenticateMultipleBuckets which respects
   * auth-bucket-prompt/delay ephemerals and skips already-authenticated buckets.
   * No-op for single-bucket profiles (no failover needed).
   */
  async ensureBucketsAuthenticated(): Promise<void> {
    if (this.buckets.length <= 1) {
      return;
    }

    if (this.ensureBucketsAuthInFlight) {
      await this.ensureBucketsAuthInFlight;
      return;
    }

    const authPromise = this.oauthManager
      .authenticateMultipleBuckets(this.provider, this.buckets, this.metadata)
      .finally(() => {
        if (this.ensureBucketsAuthInFlight === authPromise) {
          this.ensureBucketsAuthInFlight = null;
        }
      });

    this.ensureBucketsAuthInFlight = authPromise;
    await authPromise;
  }

  /**
   * Reset the session tracking so failover can try buckets again in a new request.
   * Call this at the start of each new request to prevent infinite cycling.
   */
  resetSession(): void {
    this.triedBucketsThisSession.clear();
    this.revisitedBuckets.clear();
    this.lastSwitchWasRevisit = false;
    logger.debug('Bucket failover session reset', {
      provider: this.provider,
    });
  }

  /**
   * Reset to the first bucket (useful for new sessions)
   */
  reset(): void {
    this.currentBucketIndex = 0;
    this.startBucketIndex = 0;
    this.triedBucketsThisSession.clear();
    this.revisitedBuckets.clear();
    this.lastSwitchWasRevisit = false;
    if (this.buckets.length > 0) {
      this.writeAttemptBucket(this.buckets[0]);
    }
    logger.debug('Bucket failover handler reset', {
      provider: this.provider,
    });
  }

  /**
   * @plan PLAN-20260223-ISSUE1598.P05
   * @requirement REQ-1598-IC09
   * Get the failure reasons for buckets that were skipped during last failover
   * Returns a shallow copy to prevent external mutation
   */
  getLastFailoverReasons(): Record<string, BucketFailureReason> {
    return { ...this.lastFailoverReasons };
  }

  getAuthRetryTimeoutMs(): number {
    return this.configuredAuthRetryTimeoutMs;
  }
}
