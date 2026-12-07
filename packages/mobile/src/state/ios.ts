/**
 * Local iOS simulator session state capture, restore, and post-attempt cleanup.
 *
 * Snapshots the app's data container, App Group containers, live `cfprefsd`
 * preferences, and an online SQLite backup of the simulator's keychain DB.
 */

import { existsSync } from 'node:fs';
import path from 'node:path';
import { EngineError, type EngineState } from '@e2e-dev/core/engine';
import { cancelled, invalidState, unsupported } from '../support.ts';
import {
  gunzipFromBase64,
  isValidGroupId,
  isValidSqliteDatabase,
  MAX_STATE_COMPRESSED_BYTES,
  MAX_STATE_UNCOMPRESSED_BYTES,
  MOBILE_STATE_FORMAT,
  MOBILE_STATE_VERSION,
} from './codec.ts';
import { packDirectory, parseTarArchive, unpackDirectory } from './archive.ts';
import { captureIosKeychain, resetIosKeychain, restoreIosKeychain, simulatorKeychainPath } from './ios-keychain.ts';
import {
  applyIosContainerPreferences,
  decodePlistMap,
  exportIosContainerPreferences,
  listContainerPlists,
  validatePlistMap,
} from './ios-prefs.ts';
import { installBeforeRestoreHint, type CommandExecOptions, type MobileStateContext, type StateCommandRunner } from './runner.ts';

/** Serialized iOS simulator app state inside `EngineState.data`. */
export interface IosAppStateData {
  readonly platform: 'ios';
  readonly appId: string;
  readonly containerArchiveGz: string;
  /** Live `cfprefsd` plists from `<container>/Library/Preferences/*.plist`, keyed by plist filename. */
  readonly preferences?: Readonly<Record<string, string>> | undefined;
  readonly appGroups?: Readonly<Record<string, string>> | undefined;
  /** Live `cfprefsd` plists per App Group, keyed by group id -> plist filename -> gzipped base64 plist. */
  readonly appGroupPreferences?: Readonly<Record<string, Readonly<Record<string, string>>>> | undefined;
  readonly keychainDbGz?: string | undefined;
}

const IOS_DATA_EXCLUDES: ReadonlySet<string> = new Set([
  '.com.apple.mobile_container_manager.metadata.plist',
  'SystemData',
  'tmp',
  'Library/Caches',
  // Preferences are captured and restored live through `cfprefsd`, not raw disk plists.
  'Library/Preferences',
]);
/** Top-level entries preserved on disk during `unpackDirectory`. */
const IOS_DATA_PRESERVE: ReadonlySet<string> = new Set([
  '.com.apple.mobile_container_manager.metadata.plist',
  'SystemData',
]);
const IOS_DATA_PROTECTED: ReadonlySet<string> = new Set([
  ...IOS_DATA_PRESERVE,
  // Preferences are managed exclusively through live `cfprefsd` import/delete, never raw archive entries.
  'Library/Preferences',
]);
/** Paths that must remain real directories so `cfprefsd` preference operations cannot be redirected by an archive symlink. */
const IOS_REQUIRED_DIRS: ReadonlySet<string> = new Set(['Library']);
const IOS_DATA_CLEAR_DIRS: readonly string[] = ['tmp'];
const IOS_DATA_ENSURE_DIRS: readonly string[] = ['Documents', 'Library', 'Library/Preferences', 'Library/Caches', 'tmp'];

const IOS_GROUP_EXCLUDES: ReadonlySet<string> = new Set([
  '.com.apple.mobile_container_manager.metadata.plist',
  'tmp',
  'Library/Caches',
  'Library/Preferences',
]);
const IOS_GROUP_PRESERVE: ReadonlySet<string> = new Set([
  '.com.apple.mobile_container_manager.metadata.plist',
]);
const IOS_GROUP_PROTECTED: ReadonlySet<string> = new Set([
  ...IOS_GROUP_PRESERVE,
  'Library/Preferences',
]);
const IOS_GROUP_CLEAR_DIRS: readonly string[] = ['tmp'];

function assertIosSimulator(context: MobileStateContext, runner: StateCommandRunner): void {
  if (runner.hostPlatform !== 'darwin') {
    throw unsupported('mobile session state on iOS requires a local iOS simulator on macOS');
  }
  if (context.deviceKind === 'device') {
    throw unsupported('mobile session state on iOS is supported on local simulators only, not physical devices');
  }
}

function totalIosEncodedLength(data: IosAppStateData): number {
  return (
    data.containerArchiveGz.length +
    (data.keychainDbGz?.length ?? 0) +
    Object.values(data.preferences ?? {}).reduce((sum, v) => sum + v.length, 0) +
    Object.values(data.appGroups ?? {}).reduce((sum, v) => sum + v.length, 0) +
    Object.values(data.appGroupPreferences ?? {}).reduce(
      (sum, group) => sum + Object.values(group).reduce((inner, v) => inner + v.length, 0),
      0,
    )
  );
}

/** Captures the persisted app state of a local iOS simulator. */
export async function captureIosState(
  context: MobileStateContext,
  runner: StateCommandRunner,
  signal: AbortSignal,
  limits?: { readonly maxUncompressedBytes?: number; readonly maxCompressedBytes?: number },
): Promise<EngineState> {
  assertIosSimulator(context, runner);
  const execOpts: CommandExecOptions = { env: context.env, signal };
  const maxUncompressed = limits?.maxUncompressedBytes ?? MAX_STATE_UNCOMPRESSED_BYTES;
  const maxCompressed = limits?.maxCompressedBytes ?? MAX_STATE_COMPRESSED_BYTES;
  let remainingUncompressed = maxUncompressed;
  const consumeUncompressed = (bytes: number): void => {
    remainingUncompressed -= bytes;
    if (remainingUncompressed < 0) {
      throw new EngineError('ENGINE_FAILURE', 'iOS session state exceeds the session state limit', {
        retryable: false,
      });
    }
  };
  const dataDir = await resolveIosDataContainer(context.deviceId, context.appId, runner, execOpts, false);
  context.onCaptureStart?.();
  const groups = await resolveIosAppGroups(context.deviceId, context.appId, runner, execOpts);

  const snapshotSqlite = async (filePath: string, remainingBytes: number): Promise<Buffer | undefined> => {
    const backup = await runner.backupSqlite(filePath, { ...execOpts, maxBytes: Math.max(0, remainingBytes) });
    if (backup === undefined && existsSync(filePath)) {
      throw new EngineError('ENGINE_FAILURE', `could not back up SQLite database "${path.basename(filePath)}"`, {
        retryable: false,
      });
    }
    return backup;
  };

  const containerArchiveGz = await packDirectory(dataDir, {
    exclude: IOS_DATA_EXCLUDES,
    snapshotSqlite,
    maxUncompressedBytes: remainingUncompressed,
    maxCompressedBytes: maxCompressed,
    onUncompressedBytes: consumeUncompressed,
  });

  // Read live NSUserDefaults through cfprefsd by exact sandboxed plist path (no cfprefsd restart needed).
  const preferences = await exportIosContainerPreferences(
    context.deviceId,
    dataDir,
    `${context.appId}.plist`,
    runner,
    execOpts,
    {
      maxUncompressedBytes: remainingUncompressed,
      maxCompressedBytes: maxCompressed,
      onUncompressedBytes: consumeUncompressed,
    },
  );

  const appGroups: Record<string, string> = {};
  const appGroupPreferences: Record<string, Record<string, string>> = {};
  for (const [groupId, groupDir] of groups) {
    if (!existsSync(groupDir)) continue;
    appGroups[groupId] = await packDirectory(groupDir, {
      exclude: IOS_GROUP_EXCLUDES,
      snapshotSqlite,
      maxUncompressedBytes: remainingUncompressed,
      maxCompressedBytes: maxCompressed,
      onUncompressedBytes: consumeUncompressed,
    });
    const groupPrefs = await exportIosContainerPreferences(
      context.deviceId,
      groupDir,
      `${groupId}.plist`,
      runner,
      execOpts,
      {
        maxUncompressedBytes: remainingUncompressed,
        maxCompressedBytes: maxCompressed,
        onUncompressedBytes: consumeUncompressed,
      },
    );
    if (groupPrefs !== undefined) appGroupPreferences[groupId] = groupPrefs;
  }

  const keychainDbGz = await captureIosKeychain(context.deviceId, dataDir, runner, execOpts, {
    maxUncompressedBytes: remainingUncompressed,
    maxCompressedBytes: maxCompressed,
    onUncompressedBytes: consumeUncompressed,
  });

  const data: IosAppStateData = {
    platform: 'ios',
    appId: context.appId,
    containerArchiveGz,
    ...(preferences === undefined ? {} : { preferences }),
    ...(Object.keys(appGroups).length === 0 ? {} : { appGroups }),
    ...(Object.keys(appGroupPreferences).length === 0 ? {} : { appGroupPreferences }),
    ...(keychainDbGz === undefined ? {} : { keychainDbGz }),
  };
  if (totalIosEncodedLength(data) > Math.ceil(maxCompressed / 3) * 4) {
    throw new EngineError('ENGINE_FAILURE', 'iOS session state exceeds the compressed session state limit', {
      retryable: false,
    });
  }
  return { format: MOBILE_STATE_FORMAT, version: MOBILE_STATE_VERSION, data };
}

/** Validates and replaces a local iOS simulator's persisted app state from `data`. */
export async function restoreIosState(
  data: IosAppStateData,
  context: MobileStateContext,
  runner: StateCommandRunner,
  signal: AbortSignal,
  limits?: { readonly maxUncompressedBytes?: number; readonly maxCompressedBytes?: number },
): Promise<void> {
  assertIosSimulator(context, runner);
  const execOpts: CommandExecOptions = { env: context.env, signal };
  const maxUncompressed = limits?.maxUncompressedBytes ?? MAX_STATE_UNCOMPRESSED_BYTES;
  const maxCompressed = limits?.maxCompressedBytes ?? MAX_STATE_COMPRESSED_BYTES;

  if (totalIosEncodedLength(data) > Math.ceil(maxCompressed / 3) * 4) {
    throw invalidState('iOS session state exceeds the compressed session state limit');
  }

  // Validate and decode every payload within one cumulative uncompressed budget before mutating the simulator.
  let remainingUncompressed = maxUncompressed;
  const containerTar = await parseTarArchive(data.containerArchiveGz, {
    protectedPaths: IOS_DATA_PROTECTED,
    requireDirs: IOS_REQUIRED_DIRS,
    maxUncompressedBytes: remainingUncompressed,
    maxCompressedBytes: maxCompressed,
  });
  remainingUncompressed -= containerTar.length;
  const parsedPreferences = await decodePlistMap(
    data.preferences,
    'iOS preferences',
    remainingUncompressed,
    maxCompressed,
  );
  for (const buf of parsedPreferences.values()) remainingUncompressed -= buf.length;
  const parsedGroups = new Map<string, Buffer>();
  if (data.appGroups !== undefined) {
    for (const [groupId, archiveGz] of Object.entries(data.appGroups)) {
      const groupTar = await parseTarArchive(archiveGz, {
        protectedPaths: IOS_GROUP_PROTECTED,
        requireDirs: IOS_REQUIRED_DIRS,
        maxUncompressedBytes: remainingUncompressed,
        maxCompressedBytes: maxCompressed,
      });
      remainingUncompressed -= groupTar.length;
      parsedGroups.set(groupId, groupTar);
    }
  }
  const parsedGroupPrefs = new Map<string, Map<string, Buffer>>();
  if (data.appGroupPreferences !== undefined) {
    for (const [groupId, prefsMap] of Object.entries(data.appGroupPreferences)) {
      const decodedGroupPrefs = await decodePlistMap(
        prefsMap,
        `iOS App Group preferences (${groupId})`,
        remainingUncompressed,
        maxCompressed,
      );
      for (const buf of decodedGroupPrefs.values()) remainingUncompressed -= buf.length;
      parsedGroupPrefs.set(groupId, decodedGroupPrefs);
    }
  }
  let keychainDb: Buffer | undefined;
  if (data.keychainDbGz !== undefined) {
    keychainDb = await gunzipFromBase64(
      data.keychainDbGz,
      'iOS simulator keychain',
      remainingUncompressed,
      maxCompressed,
    );
    if (!isValidSqliteDatabase(keychainDb)) {
      throw invalidState('iOS simulator keychain snapshot is not a valid SQLite database');
    }
  }

  // Validate every decoded plist before terminating the app or wiping destination files.
  await validatePlistMap(parsedPreferences, 'iOS preferences', runner, execOpts);
  for (const [groupId, prefs] of parsedGroupPrefs) {
    await validatePlistMap(prefs, `iOS App Group preferences (${groupId})`, runner, execOpts);
  }

  const dataDir = await resolveIosDataContainer(context.deviceId, context.appId, runner, execOpts, context.hasAppPath);
  const destGroups = await resolveIosAppGroups(context.deviceId, context.appId, runner, execOpts);

  for (const groupId of new Set([...parsedGroups.keys(), ...parsedGroupPrefs.keys()])) {
    const destDir = destGroups.get(groupId);
    if (destDir === undefined || !existsSync(destDir)) {
      throw invalidState(
        `saved session includes App Group "${groupId}", which is not configured for "${context.appId}" on simulator ${context.deviceId}`,
      );
    }
  }

  if (signal.aborted) throw cancelled('restoring mobile session state cancelled');
  context.onMutate?.();

  // Stop the app first so open file handles and cached UserDefaults do not overwrite restored files.
  await terminateIosApp(context.deviceId, context.appId, runner, execOpts);
  if (signal.aborted) throw cancelled('restoring mobile session state cancelled');

  const existingContainerPlists = listContainerPlists(dataDir, `${context.appId}.plist`);
  await unpackDirectory(dataDir, containerTar, {
    preserve: IOS_DATA_PRESERVE,
    clearDirs: IOS_DATA_CLEAR_DIRS,
    ensureDirs: IOS_DATA_ENSURE_DIRS,
  });
  await applyIosContainerPreferences(context.deviceId, dataDir, existingContainerPlists, parsedPreferences, runner, execOpts);

  for (const [groupId, groupDir] of destGroups) {
    if (!existsSync(groupDir)) continue;
    const existingGroupPlists = listContainerPlists(groupDir, `${groupId}.plist`);
    await unpackDirectory(groupDir, parsedGroups.get(groupId), {
      preserve: IOS_GROUP_PRESERVE,
      clearDirs: IOS_GROUP_CLEAR_DIRS,
    });
    await applyIosContainerPreferences(
      context.deviceId,
      groupDir,
      existingGroupPlists,
      parsedGroupPrefs.get(groupId) ?? new Map(),
      runner,
      execOpts,
    );
  }

  await restoreIosKeychain(context.deviceId, dataDir, keychainDb, runner, execOpts);
}

/** Clears persisted app state, App Groups, preferences, and simulator keychain after a dirty attempt. */
export async function clearIosState(
  context: MobileStateContext,
  runner: StateCommandRunner,
  signal: AbortSignal,
): Promise<void> {
  assertIosSimulator(context, runner);
  const execOpts: CommandExecOptions = { env: context.env, signal };
  let dataDir: string;
  try {
    dataDir = await resolveIosDataContainer(context.deviceId, context.appId, runner, execOpts, false);
  } catch (cause) {
    if (cause instanceof EngineError && cause.code === 'INVALID_STATE') {
      // The test uninstalled the app; still reset the simulator keychain so no restored credentials remain.
      await resetIosKeychain(context.deviceId, runner, execOpts);
      return;
    }
    throw cause;
  }

  const destGroups = await resolveIosAppGroups(context.deviceId, context.appId, runner, execOpts);
  await terminateIosApp(context.deviceId, context.appId, runner, execOpts);

  const existingContainerPlists = listContainerPlists(dataDir, `${context.appId}.plist`);
  await unpackDirectory(dataDir, undefined, {
    preserve: IOS_DATA_PRESERVE,
    clearDirs: IOS_DATA_CLEAR_DIRS,
    ensureDirs: IOS_DATA_ENSURE_DIRS,
  });
  await applyIosContainerPreferences(context.deviceId, dataDir, existingContainerPlists, new Map(), runner, execOpts);

  for (const [groupId, groupDir] of destGroups) {
    if (!existsSync(groupDir)) continue;
    const existingGroupPlists = listContainerPlists(groupDir, `${groupId}.plist`);
    await unpackDirectory(groupDir, undefined, {
      preserve: IOS_GROUP_PRESERVE,
      clearDirs: IOS_GROUP_CLEAR_DIRS,
    });
    await applyIosContainerPreferences(context.deviceId, groupDir, existingGroupPlists, new Map(), runner, execOpts);
  }

  if (existsSync(simulatorKeychainPath(dataDir, context.deviceId))) {
    await resetIosKeychain(context.deviceId, runner, execOpts);
  }
}

async function resolveIosDataContainer(
  udid: string,
  appId: string,
  runner: StateCommandRunner,
  options: CommandExecOptions,
  hasAppPath: boolean | undefined,
): Promise<string> {
  const result = await runner.execText('xcrun', ['simctl', 'get_app_container', udid, appId, 'data'], options);
  const containerPath = result.stdout.trim();
  if (result.exitCode !== 0 || containerPath === '' || !existsSync(containerPath)) {
    const detail = result.stderr.trim();
    if (/no such file|not found|not installed|found nothing/i.test(detail)) {
      throw invalidState(`app "${appId}" is not installed on iOS simulator ${udid}${installBeforeRestoreHint(hasAppPath)}`);
    }
    throw new EngineError(
      'ENGINE_FAILURE',
      `could not locate iOS data container for "${appId}" on simulator ${udid}${detail === '' ? '' : `: ${detail}`}`,
      { retryable: false },
    );
  }
  return containerPath;
}

async function resolveIosAppGroups(
  udid: string,
  appId: string,
  runner: StateCommandRunner,
  options: CommandExecOptions,
): Promise<Map<string, string>> {
  const result = await runner.execText('xcrun', ['simctl', 'get_app_container', udid, appId, 'groups'], options);
  const groups = new Map<string, string>();
  if (result.exitCode !== 0) {
    const detail = result.stderr.trim();
    if (/no such file|not found|no groups|found nothing/i.test(detail)) {
      return groups;
    }
    throw new EngineError(
      'ENGINE_FAILURE',
      `could not inspect App Groups for "${appId}" on simulator ${udid}${detail === '' ? '' : `: ${detail}`}`,
      { retryable: false },
    );
  }
  for (const line of result.stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    const tab = trimmed.indexOf('\t');
    if (tab === -1) continue;
    const groupId = trimmed.slice(0, tab).trim();
    const groupPath = trimmed.slice(tab + 1).trim();
    if (isValidGroupId(groupId) && groupPath !== '') {
      groups.set(groupId, groupPath);
    }
  }
  return groups;
}

async function terminateIosApp(
  udid: string,
  appId: string,
  runner: StateCommandRunner,
  options: CommandExecOptions,
): Promise<void> {
  const result = await runner.execText('xcrun', ['simctl', 'terminate', udid, appId], options);
  if (result.exitCode === 0 || result.exitCode === 3) return;
  const detail = result.stderr.trim();
  if (/found nothing to terminate|not running|no matching/i.test(detail)) return;
  throw new EngineError(
    'ENGINE_FAILURE',
    `could not terminate iOS app "${appId}" on simulator ${udid}${detail === '' ? '' : `: ${detail}`}`,
    { retryable: false },
  );
}
