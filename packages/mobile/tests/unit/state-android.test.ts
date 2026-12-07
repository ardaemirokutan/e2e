/** Unit tests for local Android emulator/device session state capture, restore, and cleanup. */

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { EngineState } from '@e2e-dev/core/engine';
import {
  bootStateHarness,
  cleanupTempDirs,
  createAndroidRunner,
  endAttempt,
  makeTar,
  makeTempDir,
  operation,
} from '../helpers/state-fixtures.ts';

afterEach(cleanupTempDirs);

describe('Android state capture and restore', () => {
  it('captures via adb shell -T with safe ./ prefixes, drops external symlinks, and restores via run-as without pm clear', async () => {
    const sampleTar = await makeTar([
      { name: './shared_prefs', type: 'directory', mode: 0o755 },
      { name: './shared_prefs/auth.xml', mode: 0o4644, content: '<map><string name="token">abc</string></map>' },
      { name: './files/ext-link', type: 'symlink', linkname: '/system/etc/hosts' },
    ]);
    const mock = createAndroidRunner({ captureStdout: sampleTar });
    const h = await bootStateHarness({ platform: 'android', bundleId: 'com.example.app', runner: mock.runner });

    const state = await h.engine.state!.capture(operation());
    const stopIdx = mock.calls.findIndex((c) => c.includes('am force-stop --user 0 com.example.app'));
    const captureIdx = mock.calls.findIndex((c) => c.includes('tar -cf -'));
    expect(stopIdx).toBeGreaterThanOrEqual(0);
    expect(captureIdx).toBeGreaterThan(stopIdx);
    const captureCall = mock.calls[captureIdx]!;
    expect(captureCall).toContain('shell -T');
    expect(captureCall).toContain('./$e');
    expect(captureCall).toContain('--exclude="*-shm"');

    const callsBeforeRestore = mock.calls.length;
    await h.engine.state!.restore(state, operation());
    const restoreCalls = mock.calls.slice(callsBeforeRestore);
    expect(mock.getRestoredTar()?.includes(Buffer.from('ext-link'))).toBe(false);
    expect(mock.getRestoredTar()?.includes(Buffer.from('shared_prefs/auth.xml'))).toBe(true);
    const restoreStopIdx = restoreCalls.findIndex((c) => c.includes('am force-stop --user 0 com.example.app'));
    const restoreClearIdx = restoreCalls.findIndex((c) => c.includes('rm -rf'));
    const restoreExtractIdx = restoreCalls.findIndex((c) => c.includes('shell -T run-as com.example.app tar -xof -'));
    expect(restoreStopIdx).toBeGreaterThanOrEqual(0);
    expect(restoreClearIdx).toBeGreaterThan(restoreStopIdx);
    expect(restoreExtractIdx).toBeGreaterThan(restoreClearIdx);
    expect(mock.calls.some((c) => c.includes('pm clear'))).toBe(false);

    const clearsBeforeEnd = mock.calls.filter((c) => c.includes('rm -rf')).length;
    await endAttempt(h);
    expect(mock.calls.filter((c) => c.includes('rm -rf')).length).toBe(clearsBeforeEnd + 1);
  });

  it('supports direct root and su 0 with cd || exit 1 guards, chown, and restorecon', async () => {
    const sampleTar = await makeTar([{ name: 'files/session.json', content: '{"ok":true}' }]);
    for (const access of ['root', 'su-root'] as const) {
      const mock = createAndroidRunner({ access, captureStdout: sampleTar });
      const h = await bootStateHarness({ platform: 'android', bundleId: 'com.example.release', runner: mock.runner });

      const state = await h.engine.state!.capture(operation());
      await h.engine.state!.restore(state, operation());

      const extractCall = mock.calls.find((c) => c.includes('tar -xof -'));
      expect(extractCall).toContain(access === 'root' ? "sh -c '" : "su 0 sh -c '");
      expect(extractCall).toContain('cd "$DIR" || exit 1;');
      expect(mock.calls.some((c) => c.includes('chown -hR 10214:10214 -- "./$e" || exit $?') && c.includes('restorecon -RD .'))).toBe(true);
    }
  });

  it('handles empty data, resolves ANDROID_SDK_ROOT, and distinguishes offline, missing, unrooted, and corrupted tar errors', async () => {
    const fakeSdk = makeTempDir('e2e-android-sdk-');
    const adbPath = path.join(fakeSdk, 'platform-tools', 'adb');
    mkdirSync(path.dirname(adbPath), { recursive: true });
    writeFileSync(adbPath, '');

    const emptyMock = createAndroidRunner({ captureStdout: Buffer.alloc(0) });
    const hEmpty = await bootStateHarness({ platform: 'android', bundleId: 'com.example.app', env: { ANDROID_SDK_ROOT: fakeSdk }, runner: emptyMock.runner });
    const emptyState = await hEmpty.engine.state!.capture(operation());
    await hEmpty.engine.state!.restore(emptyState, operation());
    expect(emptyMock.executables.every((file) => file === adbPath)).toBe(true);
    expect(emptyMock.getRestoredTar()).toBeUndefined();

    const hOffline = await bootStateHarness({ platform: 'android', bundleId: 'com.example.app', runner: createAndroidRunner({ offline: true }).runner });
    await expect(hOffline.engine.state!.capture(operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });

    const hMissing = await bootStateHarness({ platform: 'android', bundleId: 'com.example.missing', runner: createAndroidRunner({ installed: false }).runner });
    await expect(hMissing.engine.state!.capture(operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });

    const hNoAccess = await bootStateHarness({ platform: 'android', bundleId: 'com.example.release', runner: createAndroidRunner({ access: 'none' }).runner });
    await expect(hNoAccess.engine.state!.capture(operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

    const secret = 'SUPER_SECRET_SESSION_TOKEN_999';
    const hCorrupt = await bootStateHarness({ platform: 'android', bundleId: 'com.example.app', runner: createAndroidRunner({ captureStdout: Buffer.from(`not-a-tar ${secret}`) }).runner });
    await expect(hCorrupt.engine.state!.capture(operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE', message: expect.not.stringContaining(secret) });

    const badRestore: EngineState = { format: 'mobile-app-state', version: 1, data: { platform: 'android', appId: 'com.example.app', dataTarGz: Buffer.from(secret).toString('base64') } };
    await expect(hCorrupt.engine.state!.restore(badRestore, operation())).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.not.stringContaining(secret) });
  });
});
