/** Unit tests for session state lifecycle, dirty-state scrubbing, core launch() round-trip, and DeviceProvider.state. */

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { launch, SessionState } from '@e2e-dev/core';
import { EngineError, type EngineState } from '@e2e-dev/core/engine';
import type { DeviceLease, DeviceProvider, DeviceStateContext } from '../../src/provider.ts';
import type { StateCommandRunner } from '../../src/state/index.ts';
import { boot, harness } from '../helpers/harness.ts';
import {
  bootStateHarness,
  cleanupTempDirs,
  createIosRunner,
  endAttempt,
  makeFakeSqlite,
  makeSimulatorLayout,
  operation,
  startAttempt,
} from '../helpers/state-fixtures.ts';

afterEach(cleanupTempDirs);

describe('mobile session state lifecycle', () => {
  it('retries failed cleanup on startAttempt, scrubs after failed capture, and scrubs on dispose', async () => {
    const sim = makeSimulatorLayout('UDID-RETRY', 'APP-RETRY');
    writeFileSync(path.join(sim.dataDir, 'Documents', 'token.txt'), 'alice-secret');
    writeFileSync(sim.keychainPath, makeFakeSqlite('kc-alice'));

    const { runner } = createIosRunner(
      new Map([['UDID-RETRY', { dataDir: sim.dataDir, keychainPath: sim.keychainPath }]]),
      { failKeychainResetCount: { remaining: 2 } },
    );
    const h = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-RETRY', runner });
    await h.engine.state!.capture(operation());

    await expect(endAttempt(h)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await expect(startAttempt(h, 'att-2')).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await startAttempt(h, 'att-3');
    expect(existsSync(sim.keychainPath)).toBe(false);

    // Failed capture still scrubs on endAttempt, and failed endAttempt retries on dispose.
    writeFileSync(path.join(sim.dataDir, 'Documents', 'token.txt'), 'bob-secret');
    writeFileSync(sim.keychainPath, makeFakeSqlite('kc-bob'));
    const failCap = createIosRunner(new Map([['UDID-RETRY', { dataDir: sim.dataDir, keychainPath: sim.keychainPath }]]), { backupReturnsUndefined: true });
    const hCap = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-RETRY', runner: failCap.runner });
    await expect(hCap.engine.state!.capture(operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await endAttempt(hCap);
    expect(existsSync(sim.keychainPath)).toBe(false);

    writeFileSync(sim.keychainPath, makeFakeSqlite('kc-carol'));
    const failOnce = createIosRunner(new Map([['UDID-RETRY', { dataDir: sim.dataDir, keychainPath: sim.keychainPath }]]), { failKeychainResetCount: { remaining: 1 } });
    const hDisp = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-RETRY', runner: failOnce.runner });
    await hDisp.engine.state!.capture(operation());
    await expect(endAttempt(hDisp)).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });
    await hDisp.engine.dispose!({ timeoutMs: 10_000, signal: new AbortController().signal });
    expect(existsSync(sim.keychainPath)).toBe(false);
  });

  it('rejects bad envelopes, remote daemon env, display-name bundleIds, and unpinned apps without mutating', async () => {
    const sim = makeSimulatorLayout('UDID-1', 'APP-1');
    writeFileSync(path.join(sim.dataDir, 'Documents', 'keep.txt'), 'original');
    const { runner, calls } = createIosRunner(new Map([['UDID-1', { dataDir: sim.dataDir }]]));
    const h = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', runner });

    const badStates: EngineState[] = [
      { format: 'playwright-storage-state', version: 1, data: {} },
      { format: 'mobile-app-state', version: 99, data: {} },
      { format: 'mobile-app-state', version: 1, data: { platform: 'android', appId: 'com.example.app', dataTarGz: '' } },
      { format: 'mobile-app-state', version: 1, data: { platform: 'ios', appId: 'com.example.other', containerArchiveGz: 'AA==' } },
      { format: 'mobile-app-state', version: 1, data: { platform: 'ios', appId: 'com.example.app', containerArchiveGz: 'AA==', secretKeyName: 1 } },
    ];
    for (const bad of badStates) {
      await expect(h.engine.state!.restore(bad, operation())).rejects.toMatchObject({
        code: 'INVALID_STATE',
        message: expect.not.stringContaining('secretKeyName'),
      });
    }
    await endAttempt(h);
    expect(calls).toEqual([]);
    expect(readFileSync(path.join(sim.dataDir, 'Documents', 'keep.txt'), 'utf8')).toBe('original');

    const hRemote = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', env: { AGENT_DEVICE_DAEMON_BASE_URL: 'https://daemon.example.test' }, runner });
    await expect(hRemote.engine.state!.capture(operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

    const hDisplay = await bootStateHarness({ platform: 'ios', bundleId: 'Settings', runner });
    await expect(hDisplay.engine.state!.capture(operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

    const hUnpinned = await bootStateHarness({ platform: 'ios', appPath: './build/MyApp.app', pinned: false, runner });
    await expect(hUnpinned.engine.state!.capture(operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
  });

  it('round-trips encrypted SessionState through @e2e-dev/core launch() and honors cancellation/timeout', async () => {
    const sim = makeSimulatorLayout('UDID-CORE', 'APP-CORE');
    writeFileSync(path.join(sim.dataDir, 'Documents', 'auth.txt'), 'signed-in-user');
    writeFileSync(sim.keychainPath, makeFakeSqlite('kc-signed-in'));
    const defaults = new Map([['com.example.core.plist', '<?xml version="1.0"?><plist version="1.0"><dict><key>user</key><string>alice</string></dict></plist>']]);
    const { runner } = createIosRunner(new Map([['UDID-CORE', { dataDir: sim.dataDir, keychainPath: sim.keychainPath, defaults }]]));

    const h = harness({ platform: 'ios', bundleId: 'com.example.core' }, true, runner);
    h.fake.respond('devices.boot', () => ({ platform: 'ios', target: 'mobile', device: 'iPhone', id: 'UDID-CORE', kind: 'simulator', booted: true }));
    h.fake.respond('devices.list', () => [{ platform: 'ios', target: 'mobile', kind: 'simulator', id: 'UDID-CORE', name: 'iPhone', booted: true, identifiers: {} }]);
    h.fake.respond('command.prepare', () => ({ action: 'ios-runner', platform: 'ios', deviceId: 'UDID-CORE', deviceName: 'iPhone', kind: 'simulator', durationMs: 1, runner: {}, connectMs: 1, healthCheckMs: 1, timing: { totalMs: 1, additiveParts: { connectAfterBuildMs: 1, healthCheckMs: 1 }, containment: { healthCheckMs: [] }, note: '' }, message: 'ok' }));

    await using host = await launch(h.engine, { app: { bundleId: 'com.example.core' } });
    const first = await host.newSession();
    const state = await first.saveState();
    await first.close();
    expect(existsSync(path.join(sim.dataDir, 'Documents', 'auth.txt'))).toBe(false);

    const key = randomBytes(32);
    const imported = await SessionState.import(await state.export({ key }), { key });
    const second = await host.newSession({ state: imported });
    expect(readFileSync(path.join(sim.dataDir, 'Documents', 'auth.txt'), 'utf8')).toBe('signed-in-user');
    expect(defaults.get('com.example.core.plist')).toContain('alice');
    await second.close();
    expect(existsSync(path.join(sim.dataDir, 'Documents', 'auth.txt'))).toBe(false);

    // Cancellation and timeout.
    const hangingRunner: StateCommandRunner = {
      hostPlatform: 'darwin',
      execText: (_f, _a, { signal }) => new Promise((_res, rej) => signal.addEventListener('abort', () => rej(new Error('aborted')), { once: true })),
      execBuffer: async () => ({ exitCode: 1, stdout: Buffer.alloc(0), stderr: '' }),
      execWithStdin: async () => ({ exitCode: 1, stdout: '', stderr: '' }),
      backupSqlite: async () => undefined,
    };
    const hHang = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', runner: hangingRunner });
    const abort = new AbortController();
    abort.abort();
    await expect(hHang.engine.state!.capture(operation(5_000, abort.signal))).rejects.toMatchObject({ code: 'CANCELLED' });
    await expect(hHang.engine.state!.capture(operation(25))).rejects.toMatchObject({ code: 'OPERATION_TIMEOUT' });
  });
});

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

  it('validates provider.state shape, rejects invalid returned EngineState, preserves INVALID_STATE without clearing, and omits state when absent', async () => {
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
