/**
 * Attempt-scoped session state lifecycle for `AgentDeviceSurface`.
 *
 * Coordinates one attached `StateBackend` (a hosted `DeviceProvider.state` or,
 * when registered, a built-in local backend), tracks in-flight state hooks so
 * cleanup drains them before checking dirty apps, and bounds multi-app cleanup
 * under a single operation budget.
 */

import {
  EngineError,
  raceAbort,
  type EngineCleanupContext,
  type EngineState,
  type OperationContext,
} from '@e2e-dev/core/engine';
import type { MobilePlatform } from '../options.ts';
import {
  captureLeaseState,
  clearLeaseState,
  restoreLeaseState,
  type DeviceLease,
  type StatefulDeviceProvider,
} from '../provider.ts';
import { cancelled, unsupported } from '../support.ts';

/**
 * Budget for retrying a failed post-attempt scrub inside `startAttempt`, which
 * receives an `EngineAttemptContext` with no `timeoutMs` field.
 */
const RETRY_SCRUB_TIMEOUT_MS = 30_000;

const SAFE_BUNDLE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** True when `value` is a safe reverse-DNS bundle id or Android package name. */
export function isValidAppId(value: string): boolean {
  return SAFE_BUNDLE_ID.test(value) && value.includes('.') && !value.includes('..');
}

/** Per-operation inputs passed to a `StateBackend` hook. */
export interface StateBackendCall {
  readonly appId: string;
  readonly timeoutMs: number;
  readonly signal: AbortSignal;
  readonly onMutate?: () => void;
}

/** Unified capture/restore/clear backend driven by `MobileStateLifecycle`. */
export interface StateBackend {
  capture(call: StateBackendCall): Promise<EngineState>;
  restore(state: EngineState, call: StateBackendCall): Promise<void>;
  clear(call: StateBackendCall): Promise<void>;
}

/** Bounds a session state operation by its timeout and caller abort signal, even if a hook ignores `signal`. */
async function withOperationBudget<T>(
  operation: Pick<OperationContext, 'timeoutMs' | 'signal'>,
  label: string,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (operation.signal.aborted) throw cancelled(`${label} cancelled`);
  const timeout = new AbortController();
  let didTimeout = false;
  const timer = setTimeout(() => {
    didTimeout = true;
    timeout.abort();
  }, Math.max(1, operation.timeoutMs));
  const combined = AbortSignal.any([operation.signal, timeout.signal]);
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(
        didTimeout
          ? new EngineError('OPERATION_TIMEOUT', `${label} timed out after ${operation.timeoutMs}ms`, { retryable: false })
          : cancelled(`${label} cancelled`),
      );
    };
    combined.addEventListener('abort', onAbort, { once: true });
  });
  try {
    const work = run(combined);
    void work.catch(() => undefined);
    return await Promise.race([work, aborted]);
  } catch (cause) {
    if (didTimeout) {
      throw new EngineError('OPERATION_TIMEOUT', `${label} timed out after ${operation.timeoutMs}ms`, { retryable: false });
    }
    if (operation.signal.aborted) throw cancelled(`${label} cancelled`);
    throw cause;
  } finally {
    if (onAbort !== undefined) combined.removeEventListener('abort', onAbort);
    clearTimeout(timer);
  }
}

/** Adapts a hosted `DeviceProvider.state` and its travelled `DeviceLease` into a `StateBackend`. */
export function createLeaseStateBackend(options: {
  readonly provider: StatefulDeviceProvider;
  readonly lease: DeviceLease;
  readonly platform: MobilePlatform;
  readonly runId: string;
  readonly targetName: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): StateBackend {
  const { provider, lease, platform, runId, targetName, env } = options;
  return {
    capture: (call) =>
      captureLeaseState(provider, lease, {
        platform,
        appId: call.appId,
        runId,
        targetName,
        env,
        timeoutMs: call.timeoutMs,
        signal: call.signal,
        ...(call.onMutate === undefined ? {} : { onMutate: call.onMutate }),
      }),
    restore: (state, call) =>
      restoreLeaseState(provider, lease, state, {
        platform,
        appId: call.appId,
        runId,
        targetName,
        env,
        timeoutMs: call.timeoutMs,
        signal: call.signal,
        ...(call.onMutate === undefined ? {} : { onMutate: call.onMutate }),
      }),
    clear: (call) =>
      clearLeaseState(provider, lease, {
        platform,
        appId: call.appId,
        runId,
        targetName,
        env,
        timeoutMs: call.timeoutMs,
        signal: call.signal,
      }),
  };
}

/**
 * Owns session state capture, restore, dirty-app tracking, in-flight draining,
 * and post-attempt scrubbing for one worker surface.
 */
export class MobileStateLifecycle {
  private backend: StateBackend | undefined;
  private unsupportedReason = 'mobile session state requires a device provider that implements `state`';
  private readonly dirtyAppIds = new Set<string>();
  private readonly inflight = new Set<Promise<unknown>>();

  constructor(
    private readonly trackDeviceCommand: <T>(pending: Promise<T>) => Promise<T>,
    private readonly onScreenMutated: () => void,
  ) {}

  /** Binds the active worker's state backend (or explains why session state is unavailable). */
  attach(backend: StateBackend | undefined, unsupportedReason?: string): void {
    this.backend = backend;
    this.unsupportedReason =
      unsupportedReason ?? 'mobile session state requires a device provider that implements `state`';
  }

  /** Drops the attached backend and dirty markers during `dispose` after cleanup has run. */
  detach(): void {
    this.backend = undefined;
    this.dirtyAppIds.clear();
  }

  /** Registers one state promise in both the surface's command set and `inflight` until it settles. */
  private trackState<T>(pending: Promise<T>): Promise<T> {
    this.trackDeviceCommand(pending);
    this.inflight.add(pending);
    pending.then(
      () => this.inflight.delete(pending),
      () => this.inflight.delete(pending),
    );
    return pending;
  }

  /** Captures `appId`'s persisted state through the attached backend and marks the app dirty. */
  async capture(appId: string, operation: OperationContext): Promise<EngineState> {
    const backend = this.requireBackend();
    let mutated = false;
    const markDirty = (): void => {
      mutated = true;
      if (this.backend !== undefined) this.dirtyAppIds.add(appId);
    };
    try {
      return await withOperationBudget(operation, 'capturing mobile session state', (budgetSignal) =>
        this.trackState(
          backend
            .capture({
              appId,
              timeoutMs: operation.timeoutMs,
              signal: budgetSignal,
              onMutate: markDirty,
            })
            .then((result) => {
              if (this.backend !== undefined) this.dirtyAppIds.add(appId);
              return result;
            }),
        ),
      );
    } finally {
      if (mutated) this.onScreenMutated();
    }
  }

  /** Restores `state` for `appId` through the attached backend and marks the app dirty. */
  async restore(appId: string, state: EngineState, operation: OperationContext): Promise<void> {
    const backend = this.requireBackend();
    let mutated = false;
    const markMutated = (): void => {
      mutated = true;
      if (this.backend !== undefined) this.dirtyAppIds.add(appId);
    };
    try {
      await withOperationBudget(operation, 'restoring mobile session state', (budgetSignal) =>
        this.trackState(
          backend
            .restore(state, {
              appId,
              timeoutMs: operation.timeoutMs,
              signal: budgetSignal,
              onMutate: markMutated,
            })
            .then(() => {
              markMutated();
            }),
        ),
      );
    } finally {
      if (mutated) this.onScreenMutated();
    }
  }

  /** Retries any dirty-app cleanup that failed in an earlier attempt before starting the next test. */
  async scrubOnRetry(signal: AbortSignal, drainDeviceInflight: (signal: AbortSignal) => Promise<void>): Promise<void> {
    if (this.dirtyAppIds.size === 0) return;
    await this.scrubDirty({ timeoutMs: RETRY_SCRUB_TIMEOUT_MS, signal }, drainDeviceInflight);
  }

  /** Drains any timed-out state hooks, then clears every dirty app under one shared cleanup budget. */
  async drainAndScrub(
    context: EngineCleanupContext,
    drainDeviceInflight: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    const deadline = Date.now() + Math.max(1, context.timeoutMs);
    if (this.inflight.size > 0) {
      await withOperationBudget(
        { timeoutMs: Math.max(1, deadline - Date.now()), signal: context.signal },
        'settling in-flight mobile session state',
        async (budgetSignal) => {
          while (this.inflight.size > 0) {
            await raceAbort(Promise.allSettled(this.inflight), budgetSignal, 'settling in-flight mobile session state');
          }
        },
      );
    }
    if (this.dirtyAppIds.size === 0) return;
    await this.scrubDirty({ timeoutMs: Math.max(1, deadline - Date.now()), signal: context.signal }, drainDeviceInflight);
  }

  private async scrubDirty(
    context: EngineCleanupContext,
    drainDeviceInflight: (signal: AbortSignal) => Promise<void>,
  ): Promise<void> {
    const backend = this.backend;
    if (this.dirtyAppIds.size === 0 || backend === undefined) return;
    const deadline = Date.now() + Math.max(1, context.timeoutMs);
    try {
      await withOperationBudget(context, 'clearing restored mobile session state', async (budgetSignal) => {
        await drainDeviceInflight(budgetSignal);
        for (const dirtyApp of this.dirtyAppIds) {
          if (budgetSignal.aborted) return;
          await this.trackState(
            backend.clear({
              appId: dirtyApp,
              timeoutMs: Math.max(1, deadline - Date.now()),
              signal: budgetSignal,
            }),
          );
          this.dirtyAppIds.delete(dirtyApp);
        }
      });
    } finally {
      this.onScreenMutated();
    }
  }

  private requireBackend(): StateBackend {
    if (this.backend === undefined) throw unsupported(this.unsupportedReason);
    return this.backend;
  }
}
