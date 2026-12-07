/** Unit tests for local iOS simulator session state capture, restore, and cleanup. */

import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import type { EngineState } from '@e2e-dev/core/engine';
import { parseTarArchive } from '../../src/state/archive.ts';
import { SQLITE_HEADER } from '../../src/state/codec.ts';
import { captureIosState, restoreIosState, type IosAppStateData } from '../../src/state/ios.ts';
import {
  bootStateHarness,
  cleanupTempDirs,
  createIosRunner,
  endAttempt,
  listTarPaths,
  makeFakeSqlite,
  makeSimulatorLayout,
  makeTarGz,
  makeTempDir,
  operation,
} from '../helpers/state-fixtures.ts';

afterEach(cleanupTempDirs);

describe('iOS simulator state capture and restore', () => {
  it('captures container, SQLite WAL backup, live preferences, App Groups, and keychain, restores across simulators, and scrubs both attempts', async () => {
    const groupId = 'group.com.example.shared';
    const simA = makeSimulatorLayout('UDID-A', 'APP-UUID-A', groupId);
    const simB = makeSimulatorLayout('UDID-B', 'APP-UUID-B', groupId);

    writeFileSync(path.join(simA.dataDir, 'Documents', 'session.json'), '{"user":"alice"}');
    writeFileSync(path.join(simA.dataDir, 'Library', 'Preferences', 'stale-disk-only.plist'), 'skip');
    const dbPath = path.join(simA.dataDir, 'Library', 'Application Support', 'app.sqlite');
    writeFileSync(dbPath, makeFakeSqlite('base-page'));
    writeFileSync(`${dbPath}-wal`, '+wal-commit');
    writeFileSync(`${dbPath}-shm`, 'stale-shm');
    symlinkSync('session.json', path.join(simA.dataDir, 'Documents', 'current.json'));
    symlinkSync('/etc/hosts', path.join(simA.dataDir, 'Documents', 'outside-link'));
    writeFileSync(path.join(simA.dataDir, 'Library', 'Caches', 'big.bin'), 'cache');
    writeFileSync(path.join(simA.groupDir!, 'shared-token.txt'), 'group-alice');
    writeFileSync(simA.keychainPath, makeFakeSqlite('kc-alice'));
    writeFileSync(`${simA.keychainPath}-wal`, '+kc-wal');

    writeFileSync(path.join(simB.dataDir, 'Documents', 'stale-bob.json'), 'bob');
    writeFileSync(path.join(simB.dataDir, 'tmp', 'old.tmp'), 'old-tmp');
    writeFileSync(path.join(simB.groupDir!, 'stale-group.txt'), 'group-bob');
    writeFileSync(simB.keychainPath, makeFakeSqlite('kc-bob'));
    writeFileSync(`${simB.keychainPath}-wal`, 'bob-wal');

    const plistA = '<?xml version="1.0"?><plist version="1.0"><dict><key>loggedIn</key><true/></dict></plist>';
    const groupPlistA = '<?xml version="1.0"?><plist version="1.0"><dict><key>org</key><string>acme</string></dict></plist>';
    const defaultsA = new Map([['com.example.app.plist', plistA], [`${groupId}.plist`, groupPlistA]]);
    const defaultsB = new Map([['stale-suite.plist', '<plist><dict/></plist>']]);
    writeFileSync(path.join(simB.dataDir, 'Library', 'Preferences', 'stale-suite.plist'), 'stale');

    const { runner, calls, sqliteBackups } = createIosRunner(
      new Map([
        ['UDID-A', { dataDir: simA.dataDir, keychainPath: simA.keychainPath, groups: new Map([[groupId, simA.groupDir!]]), defaults: defaultsA }],
        ['UDID-B', { dataDir: simB.dataDir, keychainPath: simB.keychainPath, groups: new Map([[groupId, simB.groupDir!]]), defaults: defaultsB }],
      ]),
    );

    const hA = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-A', runner });
    const captured = await hA.engine.state!.capture(operation());
    expect(captured.format).toBe('mobile-app-state');
    expect(calls.some((c) => c.includes(`defaults export ${path.join(realpathSync(simA.dataDir), 'Library', 'Preferences', 'com.example.app.plist')} -`))).toBe(true);
    expect(sqliteBackups).toEqual(expect.arrayContaining([dbPath, simA.keychainPath]));
    const containerTar = await parseTarArchive((captured.data as { containerArchiveGz: string }).containerArchiveGz);
    expect((await listTarPaths(containerTar)).some((p) => p.startsWith('Library/Preferences'))).toBe(false);

    // Ending setup scrubs Worker 0.
    await endAttempt(hA);
    expect(existsSync(path.join(simA.dataDir, 'Documents', 'session.json'))).toBe(false);
    expect(existsSync(simA.keychainPath)).toBe(false);
    expect(defaultsA.size).toBe(0);

    // Restore onto Simulator B.
    const hB = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-B', slot: 1, runner });
    await hB.engine.state!.restore(captured, operation());

    expect(calls).toContain('xcrun simctl terminate UDID-B com.example.app');
    expect(calls.some((c) => c.includes('cfprefsd'))).toBe(false);
    expect(calls.some((c) => c.includes('launchctl kickstart -k user/foreground/com.apple.securityd'))).toBe(true);

    expect(readFileSync(path.join(simB.dataDir, 'Documents', 'session.json'), 'utf8')).toBe('{"user":"alice"}');
    expect(existsSync(path.join(simB.dataDir, 'Documents', 'stale-bob.json'))).toBe(false);
    expect(existsSync(path.join(simB.dataDir, 'Documents', 'outside-link'))).toBe(false);
    expect(existsSync(path.join(simB.dataDir, 'tmp', 'old.tmp'))).toBe(false);
    expect(lstatSync(path.join(simB.dataDir, 'Documents', 'current.json')).isSymbolicLink()).toBe(true);
    expect(readlinkSync(path.join(simB.dataDir, 'Documents', 'current.json'))).toBe('session.json');
    expect(readFileSync(path.join(simB.dataDir, 'Library', 'Application Support', 'app.sqlite')).toString('utf8', 200, 211)).toBe('+wal-commit');
    expect(readFileSync(path.join(simB.dataDir, '.com.apple.mobile_container_manager.metadata.plist'), 'utf8')).toBe('meta-APP-UUID-B');
    expect(readFileSync(path.join(simB.groupDir!, 'shared-token.txt'), 'utf8')).toBe('group-alice');
    expect(defaultsB.get('com.example.app.plist')).toBe(plistA);
    expect(defaultsB.get(`${groupId}.plist`)).toBe(groupPlistA);
    expect(defaultsB.has('stale-suite.plist')).toBe(false);
    expect(readFileSync(simB.keychainPath).toString('utf8', 200, 207)).toBe('+kc-wal');
    expect(existsSync(`${simB.keychainPath}-wal`)).toBe(false);

    // Ending restored attempt scrubs Simulator B.
    await endAttempt(hB);
    expect(existsSync(path.join(simB.dataDir, 'Documents', 'session.json'))).toBe(false);
    expect(existsSync(path.join(simB.groupDir!, 'shared-token.txt'))).toBe(false);
    expect(calls).toContain('xcrun simctl keychain UDID-B reset');
  });

  it('rejects symlinked Preferences, malformed plists, truncated keychains, and oversized paths before mutating', async () => {
    const outside = makeTempDir('e2e-outside-prefs-');
    writeFileSync(path.join(outside, 'secret.plist'), '<plist><dict/></plist>');

    const sim = makeSimulatorLayout('UDID-PREFS', 'APP-P');
    symlinkSync(path.join(outside, 'secret.plist'), path.join(sim.dataDir, 'Library', 'Preferences', 'secret.plist'));
    const { runner, calls } = createIosRunner(new Map([['UDID-PREFS', { dataDir: sim.dataDir }]]));
    const hCap = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-PREFS', runner });
    await hCap.engine.state!.capture(operation());
    expect(calls.some((c) => c.includes('secret.plist'))).toBe(false);

    rmSync(path.join(sim.dataDir, 'Library'), { recursive: true, force: true });
    symlinkSync(outside, path.join(sim.dataDir, 'Library'));
    const callsBefore = calls.length;
    await hCap.engine.state!.capture(operation());
    expect(calls.slice(callsBefore).some((c) => c.includes('defaults export'))).toBe(false);

    // Pre-mutation restore rejections must leave keep.txt intact and never call simctl terminate.
    const simR = makeSimulatorLayout('UDID-R', 'APP-R');
    writeFileSync(path.join(simR.dataDir, 'Documents', 'keep.txt'), 'precious');
    const r = createIosRunner(new Map([['UDID-R', { dataDir: simR.dataDir, keychainPath: simR.keychainPath }]]));
    const hR = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-R', runner: r.runner });

    const empty = await makeTarGz([]);
    const validPlistGz = gzipSync(Buffer.from('<?xml version="1.0"?><plist version="1.0"><dict><key>a</key><true/></dict></plist>')).toString('base64');
    const badStates: EngineState[] = [
      { format: 'mobile-app-state', version: 1, data: { platform: 'ios', appId: 'com.example.app', containerArchiveGz: await makeTarGz([{ name: 'Documents', type: 'directory' }, { name: 'Library', type: 'symlink', linkname: 'Documents' }]) } },
      { format: 'mobile-app-state', version: 1, data: { platform: 'ios', appId: 'com.example.app', containerArchiveGz: empty, preferences: { [`${'p'.repeat(260)}.plist`]: validPlistGz } } },
      { format: 'mobile-app-state', version: 1, data: { platform: 'ios', appId: 'com.example.app', containerArchiveGz: empty, preferences: { 'com.example.app.plist': gzipSync(Buffer.from('<plist><broken')).toString('base64') } } },
      { format: 'mobile-app-state', version: 1, data: { platform: 'ios', appId: 'com.example.app', containerArchiveGz: empty, keychainDbGz: gzipSync(Buffer.concat([SQLITE_HEADER, Buffer.from('short')])).toString('base64') } },
    ];
    for (const bad of badStates) {
      await expect(hR.engine.state!.restore(bad, operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
    }
    expect(r.calls.some((c) => c.includes('terminate') || c.includes('defaults'))).toBe(false);
    expect(readFileSync(path.join(simR.dataDir, 'Documents', 'keep.txt'), 'utf8')).toBe('precious');
  });

  it('clears destination App Groups, resets keychain, and deletes stale preferences when restoring an empty snapshot', async () => {
    const groupId = 'group.com.example.shared';
    const simA = makeSimulatorLayout('UDID-A', 'APP-A');
    const simB = makeSimulatorLayout('UDID-B', 'APP-B', groupId);
    writeFileSync(path.join(simB.groupDir!, 'stale.txt'), 'secret');
    writeFileSync(simB.keychainPath, makeFakeSqlite('stale-kc'));
    const defaultsB = new Map([['com.example.app.plist', 'stale']]);
    writeFileSync(path.join(simB.dataDir, 'Library', 'Preferences', 'com.example.app.plist'), 'stale');

    const { runner, calls } = createIosRunner(
      new Map([
        ['UDID-A', { dataDir: simA.dataDir, keychainPath: simA.keychainPath }],
        ['UDID-B', { dataDir: simB.dataDir, keychainPath: simB.keychainPath, groups: new Map([[groupId, simB.groupDir!]]), defaults: defaultsB }],
      ]),
    );
    const hA = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-A', runner });
    const emptySnapshot = await hA.engine.state!.capture(operation());

    const hB = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-B', slot: 1, runner });
    await hB.engine.state!.restore(emptySnapshot, operation());

    expect(existsSync(path.join(simB.groupDir!, 'stale.txt'))).toBe(false);
    expect(existsSync(path.join(simB.groupDir!, 'Library', 'Preferences'))).toBe(false);
    expect(defaultsB.size).toBe(0);
    expect(calls).toContain('xcrun simctl keychain UDID-B reset');
  });

  it('fails closed on missing App Group, keychain backup failure, securityd kickstart failure, physical devices, non-macOS, and missing apps', async () => {
    const groupId = 'group.com.example.shared';
    const simA = makeSimulatorLayout('UDID-A', 'APP-A', groupId);
    const simB = makeSimulatorLayout('UDID-B', 'APP-B');
    writeFileSync(path.join(simA.groupDir!, 'shared.txt'), 'tok');
    writeFileSync(simA.keychainPath, makeFakeSqlite('kc'));

    const failBackup = createIosRunner(new Map([['UDID-A', { dataDir: simA.dataDir }]]), { backupReturnsUndefined: true });
    const hFail = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-A', runner: failBackup.runner });
    await expect(hFail.engine.state!.capture(operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });

    const good = createIosRunner(
      new Map([
        ['UDID-A', { dataDir: simA.dataDir, keychainPath: simA.keychainPath, groups: new Map([[groupId, simA.groupDir!]]) }],
        ['UDID-B', { dataDir: simB.dataDir }],
      ]),
    );
    const hA = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-A', runner: good.runner });
    const captured = await hA.engine.state!.capture(operation());

    const hB = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-B', slot: 1, runner: good.runner });
    await expect(hB.engine.state!.restore(captured, operation())).rejects.toMatchObject({ code: 'INVALID_STATE', message: expect.stringContaining(groupId) });

    // Kickstart falls back to system/com.apple.securityd; failing both throws ENGINE_FAILURE.
    const fb = createIosRunner(new Map([['UDID-A', { dataDir: simA.dataDir, keychainPath: simA.keychainPath, groups: new Map([[groupId, simA.groupDir!]]) }]]), { kickstartFgFails: true });
    const hFb = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-A', runner: fb.runner });
    await hFb.engine.state!.restore(captured, operation());
    expect(fb.calls.some((c) => c.includes('launchctl kickstart -k system/com.apple.securityd'))).toBe(true);

    const bothFail = createIosRunner(new Map([['UDID-A', { dataDir: simA.dataDir, keychainPath: simA.keychainPath, groups: new Map([[groupId, simA.groupDir!]]) }]]), { kickstartFgFails: true, kickstartSysFails: true });
    const hBoth = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceId: 'UDID-A', runner: bothFail.runner });
    await expect(hBoth.engine.state!.restore(captured, operation())).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });

    const empty = createIosRunner(new Map());
    const hPhysical = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', deviceKind: 'device', runner: empty.runner });
    await expect(hPhysical.engine.state!.capture(operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

    const linux = createIosRunner(new Map(), { hostPlatform: 'linux' });
    const hLinux = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.app', runner: linux.runner });
    await expect(hLinux.engine.state!.capture(operation())).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });

    const hMissing = await bootStateHarness({ platform: 'ios', bundleId: 'com.example.missing', runner: empty.runner });
    await expect(hMissing.engine.state!.capture(operation())).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('enforces cumulative compressed and uncompressed limits across iOS capture and restore payloads', async () => {
    const groupId = 'group.com.example.shared';
    const sim = makeSimulatorLayout('UDID-LIM', 'APP-LIM', groupId);
    writeFileSync(path.join(sim.dataDir, 'Documents', 'a.bin'), Buffer.alloc(600, 0x41));
    writeFileSync(path.join(sim.groupDir!, 'b.bin'), Buffer.alloc(600, 0x42));
    const plist = `<?xml version="1.0"?><plist version="1.0"><dict><key>k</key><string>${'v'.repeat(400)}</string></dict></plist>`;
    const defaults = new Map([['com.example.app.plist', plist]]);
    const { runner, calls } = createIosRunner(
      new Map([['UDID-LIM', { dataDir: sim.dataDir, groups: new Map([[groupId, sim.groupDir!]]), defaults }]]),
    );
    const context = {
      platform: 'ios' as const,
      deviceId: 'UDID-LIM',
      appId: 'com.example.app',
      env: {},
      operation: operation(),
    };
    const signal = new AbortController().signal;

    // Capture succeeds when limits exceed the combined payloads.
    const captured = await captureIosState(context, runner, signal);
    const data = captured.data as IosAppStateData;

    // Capture rejects when container + App Group + preferences together exceed the cumulative uncompressed cap.
    await expect(
      captureIosState(context, runner, signal, { maxUncompressedBytes: 1300 }),
    ).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });

    // Capture rejects when container + App Group + preferences together exceed the cumulative compressed cap,
    // even though each individual payload is below it.
    const maxSingleEncoded = Math.max(
      data.containerArchiveGz.length,
      data.appGroups![groupId]!.length,
      data.preferences!['com.example.app.plist']!.length,
    );
    const aggregateCompressedLimit = Math.ceil((maxSingleEncoded * 3) / 4) + 16;
    await expect(
      captureIosState(context, runner, signal, { maxCompressedBytes: aggregateCompressedLimit }),
    ).rejects.toMatchObject({ code: 'ENGINE_FAILURE' });

    // Restore rejects before mutating when combined payloads exceed either cumulative limit.
    const callsBefore = calls.length;
    await expect(
      restoreIosState(data, context, runner, signal, { maxCompressedBytes: aggregateCompressedLimit }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });
    const containerTarBytes = (await parseTarArchive(data.containerArchiveGz)).length;
    await expect(
      restoreIosState(data, context, runner, signal, { maxUncompressedBytes: containerTarBytes + 64 }),
    ).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(calls.slice(callsBefore).some((c) => c.includes('terminate'))).toBe(false);
  });
});
