/** Unit tests for the DeviceProvider.state seam and surface dirty-state scrubbing lifecycle. */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EngineError, type EngineState, type OperationContext } from '@e2e-dev/core/engine';
import type { DeviceLease, DeviceProvider, DeviceStateContext } from '../../src/provider.ts';
import { boot, harness, type Harness } from '../helpers/harness.ts';

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

function operation(timeoutMs = 10_000, signal = new AbortController().signal): OperationContext {
  return { runId: 'run-1', attemptId: 'att-1', timeoutMs, signal, origin: 'test' };
}

async function startAttempt(h: Harness, attemptId = 'att-1'): Promise<void> {
  const dir = mkdtempSync(path.join(tmpdir(), 'e2e-mobile-state-seam-'));
  tempDirs.push(dir);
  await h.engine.startAttempt!({
    attemptId,
    artifactsDir: dir,
    signal: new AbortController().signal,
    resolveSecret: async () => '',
    appLog: () => undefined,
    navigation: () => undefined,
    environment: () => undefined,
  });
}

async function endAttempt(h: Harness): Promise<void> {
  await h.engine.endAttempt!({ timeoutMs: 10_000, signal: new AbortController().signal });
}

describe('DeviceProvider.state seam', () => {
  it('enables session state on hosted providers with state, passes travelled lease fields only, and scrubs dirty state', async () => {
    const events: string[] = [];
    let seenLease: DeviceLease | undefined;
    let seenContext: DeviceStateContext | undefined;

    const provider: DeviceProvider = {
      name: 'cloud-farm',
      async acquire() {
        return { id: 'lease-42', daemon: { baseUrl: 'https://farm.example.test' }, device: 'Pixel Cloud', secretToken: 'runner-only' } as DeviceLease;
      },
      async release() {},
      state: {
        async capture(lease, context) {
          seenLease = lease;
          seenContext = context;
          events.push(`capture:${lease.id}`);
          return { format: 'cloud-farm-state', version: 1, data: { token: 'remote-alice' } };
        },
        async restore(lease, _state, context) {
          context.onMutate?.();
          events.push(`restore:${lease.id}`);
        },
        async clear(lease) {
          events.push(`clear:${lease.id}`);
        },
      },
    };

    const h = harness({ platform: 'android', device: provider, bundleId: 'com.example.cloud' });
    expect(h.engine.capabilities.has('state')).toBe(true);
    const prepared = await h.prepare({ runId: 'run-cloud', targetName: 'cloud', slots: 1, projectRoot: '/project', env: { CLOUD_KEY: 'k' }, headed: false, log: () => undefined, signal: new AbortController().signal });
    h.fake.respond('devices.boot', () => ({ platform: 'android', target: 'mobile', device: 'Pixel Cloud', id: 'remote-1', kind: 'emulator', booted: true }));
    await boot(h, 'cloud', 0, { CLOUD_KEY: 'k', ...prepared?.env });

    await startAttempt(h, 'setup-1');
    const captured = await h.engine.state!.capture(operation());
    expect(seenLease).toEqual({ id: 'lease-42', daemon: { baseUrl: 'https://farm.example.test' }, device: 'Pixel Cloud' });
    expect((seenLease as unknown as Record<string, unknown>)['secretToken']).toBeUndefined();
    expect(seenContext?.env['CLOUD_KEY']).toBe('k');
    await endAttempt(h);

    await startAttempt(h, 'test-1');
    await h.engine.state!.restore(captured, operation());
    await endAttempt(h);
    expect(events).toEqual(['capture:lease-42', 'clear:lease-42', 'restore:lease-42', 'clear:lease-42']);
  });

  it('retries failed clear on startAttempt and dispose, and honors cancellation/timeout', async () => {
    let failClearsRemaining = 2;
    let clearCalls = 0;
    let releaseRestore: (() => void) | undefined;

    const provider: DeviceProvider = {
      name: 'flaky-clear-farm',
      acquire: async () => ({ id: 'lease-retry', daemon: { baseUrl: 'https://farm.example.test' } }),
      release: async () => {},
      state: {
        capture: async (_lease, ctx) => {
          if (ctx.signal.aborted) throw new Error('aborted');
          return { format: 'farm', version: 1, data: { ok: true } };
        },
        restore: async () =>
          new Promise<void>((resolve) => {
            releaseRestore = resolve;
          }),
        clear: async () => {
          clearCalls += 1;
          if (failClearsRemaining > 0) {
            failClearsRemaining -= 1;
            throw new Error('temporary clear error');
          }
        },
      },
    };

    const h = harness({ platform: 'ios', device: provider, bundleId: 'com.example.cloud' });
    const prepared = await h.prepare({ runId: 'run-retry', targetName: 'cloud', slots: 1, projectRoot: '/project', env: {}, headed: false, log: () => undefined, signal: new AbortController().signal });
    h.fake.respond('devices.boot', () => ({ platform: 'ios', target: 'mobile', device: 'iPhone', id: 'r-1', kind: 'simulator', booted: true }));
    await boot(h, 'cloud', 0, prepared?.env ?? {});

    await startAttempt(h, 'att-1');
    await h.engine.state!.capture(operation());
    await expect(endAttempt(h)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await expect(startAttempt(h, 'att-2')).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await startAttempt(h, 'att-3');
    expect(clearCalls).toBe(3);

    const abort = new AbortController();
    abort.abort();
    await expect(h.engine.state!.capture(operation(5_000, abort.signal))).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(h.engine.state!.restore({ format: 'farm', version: 1, data: {} }, operation(25))).rejects.toMatchObject({
      code: 'OPERATION_TIMEOUT',
    });
    releaseRestore?.();

    // Failed endAttempt retries clear during dispose; if dispose scrub still fails, session reuse is revoked.
    failClearsRemaining = 2;
    let closedSessions = 0;
    h.fake.respond('sessions.close', () => {
      closedSessions += 1;
      return { closed: true };
    });
    await h.engine.state!.capture(operation());
    await expect(endAttempt(h)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    const reuse = new AbortController();
    await expect(
      h.engine.dispose!({ timeoutMs: 10_000, signal: new AbortController().signal, reuseSignal: reuse.signal }),
    ).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    expect(clearCalls).toBe(5);
    expect(closedSessions).toBe(1);
  });

  it('validates provider.state shape, rejects invalid returned EngineState, preserves INVALID_STATE without clearing, and rejects invalid bundleIds', async () => {
    const badShape = { name: 'broken', acquire: async () => ({ id: 'l', daemon: { baseUrl: 'https://x' } }), release: async () => {}, state: { capture: async () => ({}) } };
    expect(() => harness({ platform: 'ios', device: badShape as unknown as DeviceProvider })).toThrow(/state must implement restore/i);

    const stateless: DeviceProvider = { name: 'stateless', acquire: async () => ({ id: 'l', daemon: { baseUrl: 'https://x' } }), release: async () => {} };
    expect(harness({ platform: 'ios', device: stateless }).engine.capabilities.has('state')).toBe(false);

    let clearCalls = 0;
    const badCaptures: unknown[] = [
      { format: '', version: 1, data: {} },
      { format: 'farm', version: 1, data: undefined },
      { format: 'farm', version: 1, data: {}, expiresAt: 'not-a-timestamp' },
    ];
    let captureIdx = 0;
    const provider: DeviceProvider = {
      name: 'bad-payload-farm',
      acquire: async () => ({ id: 'lease-bad', daemon: { baseUrl: 'https://farm.example.test' } }),
      release: async () => {},
      state: {
        capture: async () => badCaptures[captureIdx++] as EngineState,
        restore: async () => {
          throw new EngineError('INVALID_STATE', 'snapshot rejected before mutation', { retryable: false });
        },
        clear: async () => {
          clearCalls += 1;
        },
      },
    };

    const h = harness({ platform: 'ios', device: provider, bundleId: 'com.example.cloud' });
    const prepared = await h.prepare({ runId: 'run-bad', targetName: 'cloud', slots: 1, projectRoot: '/project', env: {}, headed: false, log: () => undefined, signal: new AbortController().signal });
    h.fake.respond('devices.boot', () => ({ platform: 'ios', target: 'mobile', device: 'iPhone', id: 'r-1', kind: 'simulator', booted: true }));
    await boot(h, 'cloud', 0, prepared?.env ?? {});
    await startAttempt(h);

    for (let i = 0; i < badCaptures.length; i++) {
      await expect(h.engine.state!.capture(operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    }
    await expect(h.engine.state!.restore({ format: 'bad', version: 1, data: {} }, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    await endAttempt(h);
    expect(clearCalls).toBe(0);

    // Display-name bundleId is rejected with UNSUPPORTED_CAPABILITY.
    const hDisplay = harness({ platform: 'ios', device: provider, bundleId: 'Settings' });
    const prep2 = await hDisplay.prepare({ runId: 'run-disp', targetName: 'cloud', slots: 1, projectRoot: '/project', env: {}, headed: false, log: () => undefined, signal: new AbortController().signal });
    hDisplay.fake.respond('devices.boot', () => ({ platform: 'ios', target: 'mobile', device: 'iPhone', id: 'r-2', kind: 'simulator', booted: true }));
    await boot(hDisplay, 'cloud', 0, prep2?.env ?? {});
    await startAttempt(hDisplay);
    await expect(hDisplay.engine.state!.capture(operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('drains timed-out restore before scrubbing late onMutate and blocks reuse if dispose cannot drain it', async () => {
    const events: string[] = [];
    let releaseLateRestore: (() => void) | undefined;
    let restoreCall = 0;

    const provider: DeviceProvider = {
      name: 'slow-restore-farm',
      acquire: async () => ({ id: 'lease-slow', daemon: { baseUrl: 'https://farm.example.test' } }),
      release: async () => {},
      state: {
        capture: async () => ({ format: 'farm', version: 1, data: {} }),
        restore: async (_lease, _state, context) => {
          restoreCall += 1;
          if (restoreCall === 1) {
            await new Promise<void>((resolve) => {
              releaseLateRestore = () => {
                context.onMutate?.();
                events.push('restore-late-mutate');
                resolve();
              };
            });
            return;
          }
          // Second restore never settles within dispose cleanup budget.
          await new Promise<void>(() => undefined);
        },
        clear: async () => {
          events.push('clear');
        },
      },
    };

    const h = harness({ platform: 'ios', device: provider, bundleId: 'com.example.cloud' });
    const prepared = await h.prepare({ runId: 'run-slow', targetName: 'cloud', slots: 1, projectRoot: '/project', env: {}, headed: false, log: () => undefined, signal: new AbortController().signal });
    h.fake.respond('devices.boot', () => ({ platform: 'ios', target: 'mobile', device: 'iPhone', id: 'r-slow', kind: 'simulator', booted: true }));
    let closedSessions = 0;
    h.fake.respond('sessions.close', () => {
      closedSessions += 1;
      return { closed: true };
    });
    await boot(h, 'cloud', 0, prepared?.env ?? {});

    // 1. Restore times out BEFORE calling onMutate; endAttempt waits for it to settle,
    // observes the late onMutate, and runs clear() strictly after restore finishes.
    await startAttempt(h, 'att-late');
    await expect(h.engine.state!.restore({ format: 'farm', version: 1, data: {} }, operation(20))).rejects.toMatchObject({
      code: 'OPERATION_TIMEOUT',
    });
    const ending = endAttempt(h);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(events).toEqual([]);
    releaseLateRestore?.();
    await ending;
    expect(events).toEqual(['restore-late-mutate', 'clear']);

    // 2. Restore times out and never settles; dispose fails to drain and revokes session reuse.
    await startAttempt(h, 'att-stuck');
    await expect(h.engine.state!.restore({ format: 'farm', version: 1, data: {} }, operation(20))).rejects.toMatchObject({
      code: 'OPERATION_TIMEOUT',
    });
    const reuse = new AbortController();
    await expect(
      h.engine.dispose!({ timeoutMs: 30, signal: new AbortController().signal, reuseSignal: reuse.signal }),
    ).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
    expect(closedSessions).toBe(1);
    expect(events).toEqual(['restore-late-mutate', 'clear']);
  });

  it('drains in-flight device commands before clearing and clears every app touched in an attempt', async () => {
    const events: string[] = [];
    let releaseOpen: (() => void) | undefined;

    const provider: DeviceProvider = {
      name: 'multi-app-farm',
      acquire: async () => ({ id: 'lease-multi', daemon: { baseUrl: 'https://farm.example.test' } }),
      release: async () => {},
      state: {
        capture: async (_lease, ctx) => ({ format: 'farm', version: 1, data: { appId: ctx.appId } }),
        restore: async (_lease, _state, ctx) => {
          ctx.onMutate?.();
        },
        clear: async (_lease, ctx) => {
          events.push(`clear:${ctx.appId}`);
        },
      },
    };

    const h = harness({ platform: 'ios', device: provider, appPath: '/builds/app.app' }, false);
    const prepared = await h.prepare({ runId: 'run-multi', targetName: 'cloud', slots: 1, projectRoot: '/project', env: {}, headed: false, log: () => undefined, signal: new AbortController().signal });
    h.fake.respond('devices.boot', () => ({ platform: 'ios', target: 'mobile', device: 'iPhone', id: 'r-multi', kind: 'simulator', booted: true }));
    let installCount = 0;
    h.fake.respond('apps.install', () => {
      installCount += 1;
      return { packageName: installCount === 1 ? 'com.example.a' : 'com.example.b', bundleId: installCount === 1 ? 'com.example.a' : 'com.example.b' };
    });
    h.fake.respond('apps.open', () =>
      new Promise((resolve) => {
        releaseOpen = () => {
          events.push('open-settled');
          resolve({ appName: 'A', bundleId: 'com.example.a' });
        };
      }),
    );
    await boot(h, 'cloud', 0, prepared?.env ?? {});
    await startAttempt(h, 'att-multi');

    // Touch app A (restore), then install a different build from appPath (app B) and capture app B.
    await h.surface.installApp('/builds/app.app', {}, new AbortController().signal);
    await h.engine.state!.restore({ format: 'farm', version: 1, data: {} }, operation());
    await h.surface.installApp('/builds/app.app', {}, new AbortController().signal);
    await h.engine.state!.capture(operation());

    // Leave a timed-out device command in `inflight`.
    const openAbort = new AbortController();
    const pendingOpen = h.surface.openApp('com.example.b', {}, openAbort.signal);
    openAbort.abort();
    await expect(pendingOpen).rejects.toMatchObject({ code: 'CANCELLED' });

    // endAttempt waits for the in-flight device command before clearing BOTH com.example.a and com.example.b.
    const ending = endAttempt(h);
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(events).toEqual([]);
    releaseOpen?.();
    await ending;
    expect(events).toEqual(['open-settled', 'clear:com.example.a', 'clear:com.example.b']);
  });

  it('keeps raw third-party provider error text in cause only and never echoes it into EngineError.message', async () => {
    const provider: DeviceProvider = {
      name: 'leaky-error-farm',
      acquire: async () => ({ id: 'lease-secret', daemon: { baseUrl: 'https://farm.example.test' } }),
      release: async () => {},
      state: {
        capture: async () => ({ format: 'farm', version: 1, data: {} }),
        restore: async () => {
          throw new Error('token=abc123');
        },
        clear: async () => {},
      },
    };

    const h = harness({ platform: 'ios', device: provider, bundleId: 'com.example.cloud' });
    const prepared = await h.prepare({ runId: 'run-secret', targetName: 'cloud', slots: 1, projectRoot: '/project', env: {}, headed: false, log: () => undefined, signal: new AbortController().signal });
    h.fake.respond('devices.boot', () => ({ platform: 'ios', target: 'mobile', device: 'iPhone', id: 'r-secret', kind: 'simulator', booted: true }));
    await boot(h, 'cloud', 0, prepared?.env ?? {});
    await startAttempt(h, 'att-secret');

    const caught = await h.engine.state!.restore({ format: 'farm', version: 1, data: {} }, operation()).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(EngineError);
    const err = caught as EngineError;
    expect(err.code).toBe('ENGINE_FAILURE');
    expect(err.message).not.toContain('abc123');
    expect(err.cause).toBeInstanceOf(Error);
    expect((err.cause as Error).message).toContain('abc123');
  });
});
