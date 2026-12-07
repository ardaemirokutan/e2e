/**
 * Built-in local mobile session state coordinator and Zod envelope validator.
 *
 * Dispatches local iOS simulator and local Android emulator/device capture,
 * restore, and cleanup while validating the `mobile-app-state@1` envelope.
 * Hosted `DeviceProvider` implementations plug into `DeviceProvider.state`
 * directly rather than calling these local host-tool backends.
 */

import type { EngineState } from '@e2e-dev/core/engine';
import { z } from 'zod';
import type { MobilePlatform } from '../options.ts';
import { invalidState, unsupported } from '../support.ts';
import { captureAndroidState, clearAndroidState, restoreAndroidState, type AndroidAppStateData } from './android.ts';
import {
  isValidGroupId,
  isValidPlistName,
  MOBILE_STATE_FORMAT,
  MOBILE_STATE_VERSION,
} from './codec.ts';
import { captureIosState, clearIosState, restoreIosState, type IosAppStateData } from './ios.ts';
import { isValidAppId, type StateBackend } from './lifecycle.ts';
import { defaultStateCommandRunner, type MobileStateContext, type StateCommandRunner } from './runner.ts';

export type { StateCommandRunner } from './runner.ts';

const appIdSchema = z.string().refine(isValidAppId, 'invalid appId');
const groupIdSchema = z.string().refine(isValidGroupId, 'invalid groupId');
const plistNameSchema = z.string().refine(isValidPlistName, 'invalid plist filename');
const plistMapSchema = z.record(plistNameSchema, z.string());

const iosStateDataSchema = z.strictObject({
  platform: z.literal('ios'),
  appId: appIdSchema,
  containerArchiveGz: z.string().min(1),
  preferences: plistMapSchema.optional(),
  appGroups: z.record(groupIdSchema, z.string()).optional(),
  appGroupPreferences: z.record(groupIdSchema, plistMapSchema).optional(),
  keychainDbGz: z.string().optional(),
});

const androidStateDataSchema = z.strictObject({
  platform: z.literal('android'),
  appId: appIdSchema,
  dataTarGz: z.string(),
});

const mobileStateDataSchema = z.discriminatedUnion('platform', [iosStateDataSchema, androidStateDataSchema]);

/** Wraps the built-in local iOS/Android backends into the unified `StateBackend` seam used by `MobileStateLifecycle`. */
export function createLocalStateBackend(options: {
  readonly platform: MobilePlatform;
  readonly deviceId: string;
  readonly deviceKind?: string | undefined;
  readonly hasAppPath: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly runner?: StateCommandRunner | undefined;
}): StateBackend {
  const baseContext = (appId: string, hooks?: { readonly onMutate?: () => void; readonly onCaptureStart?: () => void }): MobileStateContext => ({
    platform: options.platform,
    deviceId: options.deviceId,
    deviceKind: options.deviceKind,
    appId,
    hasAppPath: options.hasAppPath,
    env: options.env,
    ...(hooks?.onMutate === undefined ? {} : { onMutate: hooks.onMutate }),
    ...(hooks?.onCaptureStart === undefined ? {} : { onCaptureStart: hooks.onCaptureStart }),
    ...(options.runner === undefined ? {} : { runner: options.runner }),
  });
  return {
    capture: (call) =>
      captureMobileState(
        baseContext(call.appId, call.onMutate === undefined ? undefined : { onCaptureStart: call.onMutate }),
        call.signal,
      ),
    restore: (state, call) =>
      restoreMobileState(
        state,
        baseContext(call.appId, call.onMutate === undefined ? undefined : { onMutate: call.onMutate }),
        call.signal,
      ),
    clear: (call) => clearMobileState(baseContext(call.appId), call.signal),
  };
}

/** Captures the persisted app state of a local iOS simulator or Android device. */
async function captureMobileState(context: MobileStateContext, signal: AbortSignal): Promise<EngineState> {
  const runner = context.runner ?? defaultStateCommandRunner;
  assertSafeAppId(context.appId);
  return context.platform === 'ios'
    ? captureIosState(context, runner, signal)
    : captureAndroidState(context, runner, signal);
}

/** Replaces the persisted app state of a local iOS simulator or Android device from `state`. */
async function restoreMobileState(state: EngineState, context: MobileStateContext, signal: AbortSignal): Promise<void> {
  const runner = context.runner ?? defaultStateCommandRunner;
  assertSafeAppId(context.appId);
  const data = parseMobileAppState(state, context.platform, context.appId);
  return data.platform === 'ios'
    ? restoreIosState(data, context, runner, signal)
    : restoreAndroidState(data, context, runner, signal);
}

/**
 * Clears persisted app state (and simulator keychain on iOS) after an attempt
 * that captured or restored a session, so credentials cannot leak into a
 * subsequent sessionless attempt on the same worker.
 */
async function clearMobileState(context: MobileStateContext, signal: AbortSignal): Promise<void> {
  const runner = context.runner ?? defaultStateCommandRunner;
  assertSafeAppId(context.appId);
  return context.platform === 'ios'
    ? clearIosState(context, runner, signal)
    : clearAndroidState(context, runner, signal);
}

/** Validates an `EngineState` envelope with Zod and checks platform/appId match. */
function parseMobileAppState(
  state: EngineState,
  expectedPlatform: MobilePlatform,
  expectedAppId: string,
): IosAppStateData | AndroidAppStateData {
  if (state.format !== MOBILE_STATE_FORMAT || state.version !== MOBILE_STATE_VERSION) {
    throw invalidState(`unsupported state format ${state.format}@${String(state.version)}`);
  }
  const parsed = mobileStateDataSchema.safeParse(state.data);
  if (!parsed.success) {
    throw invalidState('invalid mobile session state payload');
  }
  const data = parsed.data;
  if (data.platform !== expectedPlatform) {
    throw invalidState(`saved session is for platform "${data.platform}", not "${expectedPlatform}"`);
  }
  if (data.appId !== expectedAppId) {
    throw invalidState(`saved session is for app "${data.appId}", not "${expectedAppId}"`);
  }
  return data;
}

function assertSafeAppId(appId: string): void {
  if (!isValidAppId(appId)) {
    throw unsupported(
      `mobile session state requires a bundle id or Android package name (for example, "com.example.app"), got ${JSON.stringify(appId)}`,
    );
  }
}
