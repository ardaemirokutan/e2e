import { afterEach, expect, it, vi } from 'vitest';
import { mobile } from '../../src/engine.ts';
import { bindingsVariable, decodeBindings, encodeBindings, type SlotBinding } from '../../src/bindings.ts';
import { createFakeClient } from '../helpers/fake-client.ts';

const created = vi.hoisted(() => vi.fn());
vi.mock('agent-device', async (original) => ({
  ...await original<typeof import('agent-device')>(),
  createAgentDeviceClient: (config: unknown) => { created(config); return createFakeClient().client; },
}));
afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks(); });

it.each([false, true])('keeps an explicit provider binding when ambient daemon settings exist, remote=%s', async (remote) => {
  vi.stubEnv('AGENT_DEVICE_DAEMON_BASE_URL', 'http://127.0.0.1:1');
  vi.stubEnv('AGENT_DEVICE_DAEMON_AUTH_TOKEN', 'unrelated-token');
  vi.stubEnv('AGENT_DEVICE_DAEMON_TRANSPORT', 'http');
  const binding: SlotBinding = {
    client: { stateDir: '/leased-daemon', leaseId: 'lease-1' },
    ...(remote ? { daemon: { baseUrl: 'https://leased.example', authToken: 'lease-token' } } : {}),
  };
  const engine = mobile({ platform: 'ios', device: 'leased-device' });
  await engine.init!({
    runId: 'run', targetName: 'ios', projectRoot: '/project', app: {},
    env: { [bindingsVariable('ios')]: encodeBindings([binding]) },
    headed: false, workerSlot: 0, log() {}, signal: new AbortController().signal,
  });
  expect(created).toHaveBeenCalledWith({
    stateDir: '/leased-daemon', leaseId: 'lease-1', session: 'e2e-ios-0',
    daemonBaseUrl: remote ? 'https://leased.example' : '',
    daemonAuthToken: remote ? 'lease-token' : '',
    ...(remote ? {} : { daemonTransport: 'auto' }),
  });
  expect(process.env.AGENT_DEVICE_DAEMON_BASE_URL).toBe('http://127.0.0.1:1');
});

it.each([false, true])('resolves remote daemon settings once for prepare, init, and local state gating, fromProcessEnv=%s', async (fromProcessEnv) => {
  if (fromProcessEnv) {
    vi.stubEnv('AGENT_DEVICE_DAEMON_BASE_URL', 'https://ambient.example');
    vi.stubEnv('AGENT_DEVICE_DAEMON_AUTH_TOKEN', 'ambient-token');
  } else {
    // An unrelated ambient token must never leak to a daemon URL supplied via `info.env`.
    vi.stubEnv('AGENT_DEVICE_DAEMON_AUTH_TOKEN', 'ambient-secret-must-not-leak');
  }
  const env = fromProcessEnv
    ? {}
    : { AGENT_DEVICE_DAEMON_BASE_URL: 'https://env.example' };
  const expectedConfig = {
    session: 'e2e-android-0',
    daemonBaseUrl: fromProcessEnv ? 'https://ambient.example' : 'https://env.example',
    daemonAuthToken: fromProcessEnv ? 'ambient-token' : '',
  };
  const engine = mobile({ platform: 'android', device: 'R5CT1234ABC' });
  await engine.prepare!({
    runId: 'run', targetName: 'android', projectRoot: '/project', app: { bundleId: 'com.example.app' },
    env, slots: 1, headed: false, log() {}, signal: new AbortController().signal,
  });
  // Both device inventory listing and slot warming must resolve the same remote daemon.
  expect(created.mock.calls).toEqual([[expectedConfig], [expectedConfig]]);
  created.mockClear();
  await engine.init!({
    runId: 'run', targetName: 'android', projectRoot: '/project', app: { bundleId: 'com.example.app' },
    env,
    headed: false, workerSlot: 0, log() {}, signal: new AbortController().signal,
  });
  expect(created.mock.calls).toEqual([[expectedConfig]]);
  await engine.startAttempt!({
    attemptId: 'attempt-1', artifactsDir: '/tmp/artifacts',
    signal: new AbortController().signal,
    resolveSecret: async () => '',
    appLog: () => undefined,
    navigation: () => undefined,
    environment: () => undefined,
  });
  await expect(
    engine.state!.capture({
      runId: 'run', attemptId: 'attempt-1', origin: 'test',
      timeoutMs: 5_000, signal: new AbortController().signal,
    }),
  ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
});

it('carries a slot\'s kept session through the worker environment, and reads a binding with any other session as not its own', () => {
  const kept: SlotBinding[] = [{ deviceId: 'B', session: 'e2e-ios-1' }];
  expect(decodeBindings(encodeBindings(kept))).toEqual(kept);
  expect(decodeBindings(JSON.stringify([{ deviceId: 'B', session: 7 }]))).toBeUndefined();
});
