/**
 * The devices one target drives: one simulator or emulator per worker slot,
 * each under its own agent-device session. A named `device` is a pool of one
 * and a list a pool of many; with no `device` the pool is every booted device
 * of the platform no other agent-device session holds, discovered in
 * `prepare`; a `DeviceProvider` leases one hosted device per slot instead.
 * Each is a `DeviceSource`; `prepare` binds
 * one `SlotBinding` per slot from it, warms each once per run before any
 * worker exists, and hands the bindings to the workers through the run's
 * environment. The worker that owns a slot then resumes its session in
 * `init`, and `finish` releases what the source acquired.
 */

import type { DeviceBootOptions } from 'agent-device';
import {
  ConfigurationError,
  EngineError,
  obj,
  withinCleanupBudget,
  type EngineFinishInfo,
  type EnginePrepareInfo,
  type EnginePrepareResult,
} from '@e2e-dev/core/engine';
import { bindingsVariable, connectionWithRemoteDaemon, decodeBindings, deviceLabel, deviceSelection, encodeBindings, pinnedApp, readsAsDeviceId, resolveRemoteDaemon, type DeviceSelection, type DeviceSource, type SlotBinding } from './bindings.ts';
import { deviceHolder, isNoSession, isRunnerFailure, isShortLivedClaim, message, runCommand } from './errors.ts';
import type { AgentDeviceClient, MobileOptions, MobilePlatform, ClientFactory } from './options.ts';
import { asDeviceProvider, LeasedDevices, type RecordingDeviceProvider, type StatefulDeviceProvider } from './provider.ts';

/**
 * The request `boot` takes for a selection. One that names no device asks
 * agent-device to pick among several shut-down matches (mobile over TV, newest
 * OS, then name order) instead of failing with `AMBIGUOUS_MATCH`; several
 * booted matches still fail.
 */
export function bootRequest(selection: DeviceSelection): DeviceSelection & Pick<DeviceBootOptions, 'pick'> {
  const named = selection.device ?? selection.udid ?? selection.serial;
  return named === undefined ? { ...selection, pick: 'newest' } : selection;
}

/** What names a slot's session: the target, and the `launch()` host holding it, if one does. */
export interface SessionOwner {
  readonly targetName: string;
  readonly hostId?: string | undefined;
}

/** The agent-device session slot `slot` of a target drives; see `DevicePool.session`. */
type SessionNamer = (owner: SessionOwner, slot: number) => string;

/** A device as agent-device's inventory lists it, with the agent-device session that holds it, when one does. */
interface ListedDevice {
  readonly id: string;
  readonly name: string;
  readonly booted: boolean;
  readonly claimedBy?: string | undefined;
}

/** Lists the platform's devices, booted or not, in agent-device's inventory order. */
type DeviceInventory = (info: EnginePrepareInfo) => Promise<ListedDevice[]>;

/**
 * The inventory of one platform, read through the slot 0 session of the
 * owner. A device's `id` is a simulator UDID, a physical device's hardware
 * UDID, or an adb serial while it is booted; agent-device lists a shut-down
 * Android AVD under its AVD name, which is no serial.
 */
function deviceInventory(platform: MobilePlatform, createClient: ClientFactory, session: SessionNamer): DeviceInventory {
  return (info) =>
    listDevices(
      createClient(session(info, 0), connectionWithRemoteDaemon(undefined, resolveRemoteDaemon(undefined, info.env))),
      platform,
      info.signal,
    );
}

/** The devices of `platform` agent-device's inventory lists through `client`, in its order. */
export async function listDevices(client: AgentDeviceClient, platform: MobilePlatform, signal: AbortSignal): Promise<ListedDevice[]> {
  const inventory: unknown = await runCommand('devices', () => client.devices.list({ platform }), signal);
  if (!Array.isArray(inventory)) return [];
  return inventory
    .filter(
      (device): device is { id: string; name?: unknown; booted?: unknown; claimedBy?: { session?: unknown } } =>
        typeof device === 'object' &&
        device !== null &&
        (device as { platform?: unknown }).platform === platform &&
        typeof (device as { id?: unknown }).id === 'string',
    )
    .map((device) => {
      const claimedBy = device.claimedBy?.session;
      return obj({
        id: device.id,
        name: typeof device.name === 'string' ? device.name : device.id,
        booted: device.booted === true,
        claimedBy: typeof claimedBy === 'string' ? claimedBy : undefined,
      });
    });
}

/**
 * The bindings for device strings from the config, in order. agent-device
 * matches a `device` name against device names only, so an entry equal to a
 * listed device's id (case aside) binds as that id: a physical iPhone's
 * hardware UDID or an Android phone's adb serial, which tells apart two
 * phones of the same model and name. Every other entry stays a name. A
 * shut-down Android AVD is listed under its AVD name, so its id is no serial
 * and it stays a name that agent-device boots. Entries that already read as
 * a simulator UDID or an emulator serial need no listing, so `list` is not
 * called for them.
 */
export async function bindConfiguredDevices(
  devices: readonly string[],
  platform: MobilePlatform,
  list: () => Promise<readonly ListedDevice[]>,
): Promise<SlotBinding[]> {
  if (devices.every(readsAsDeviceId)) return devices.map((device) => ({ device }));
  const ids = new Map(
    (await list())
      .filter((device) => device.booted || platform !== 'android')
      .map((device) => [device.id.toLowerCase(), device.id]),
  );
  return devices.map((device) => {
    const id = ids.get(device.toLowerCase());
    return id === undefined ? { device } : { deviceId: id };
  });
}

/** Whether the `device` option names a pool of devices rather than one device or a provider. */
export function isDeviceList(device: unknown): device is readonly string[] {
  return Array.isArray(device);
}

/** The source the `device` option names: a configured pool, the booted devices, or a provider's leases. */
function sourceFor(options: MobileOptions, inventory: DeviceInventory, session: SessionNamer): DeviceSource {
  const { device } = options;
  if (device === undefined) return new BootedDevices(options.platform, inventory, session);
  if (typeof device === 'string') return new ConfiguredDevices([namedDevice(device)], options.platform, inventory);
  if (isDeviceList(device)) {
    if (device.length === 0) {
      throw new ConfigurationError(
        'INVALID_CONFIG',
        'mobile: `device` is an empty pool; name at least one simulator or emulator, or omit it to use every booted one',
      );
    }
    return new ConfiguredDevices(device.map(namedDevice), options.platform, inventory);
  }
  return new LeasedDevices(asDeviceProvider(device), options);
}

/** A device name from the `device` option; a blank one would select no device, and the daemon would refuse several booted ones as ambiguous. */
function namedDevice(device: unknown): string {
  if (typeof device !== 'string' || device.trim() === '') {
    throw new ConfigurationError('INVALID_CONFIG', 'mobile: `device` names a simulator, emulator, or phone by name, UDID, or serial, and must not be blank; omit it to use every booted one');
  }
  return device;
}

/**
 * The devices named in the config, bound in order, as many as the run has
 * slots, each a name or the id `bindConfiguredDevices` resolves it to. A
 * failed listing fails `prepare`, as discovery does.
 */
class ConfiguredDevices implements DeviceSource {
  readonly size: number;
  readonly fallback: readonly SlotBinding[];

  constructor(
    private readonly devices: readonly string[],
    private readonly platform: MobilePlatform,
    private readonly inventory: DeviceInventory,
  ) {
    this.size = devices.length;
    this.fallback = devices.map((device) => ({ device }));
  }

  async bind(info: EnginePrepareInfo): Promise<readonly SlotBinding[]> {
    const devices = this.devices.slice(0, Math.min(info.slots, this.size));
    return bindConfiguredDevices(devices, this.platform, () => this.inventory(info));
  }
}

/**
 * Every booted device of the platform no other agent-device session holds, as
 * many as the run has slots; with none booted, one slot that boots a shut-down
 * simulator or emulator agent-device picks. A device held by one of this
 * target's own slot sessions stays in the pool.
 */
class BootedDevices implements DeviceSource {
  constructor(
    private readonly platform: MobilePlatform,
    private readonly inventory: DeviceInventory,
    private readonly session: SessionNamer,
  ) {}

  async bind(info: EnginePrepareInfo): Promise<readonly SlotBinding[]> {
    const booted = await this.booted(info);
    const held = this.held(booted, info, new Set());
    const chosen = booted.filter((device) => !held.includes(device)).slice(0, info.slots);
    const heldBy = held.map((device) => `${device.name} by session "${device.claimedBy}"`).join(', ');
    if (chosen.length === 0 && held.length > 0) {
      throw new EngineError(
        'ENGINE_FAILURE',
        `every booted ${this.platform} device is held by another agent-device session (${heldBy}); boot another one, close a holding session, or name the device in the target's \`device\` option`,
        { retryable: false },
      );
    }
    if (chosen.length === 0) {
      info.log(`no booted ${this.platform} device; agent-device boots a shut-down one (iPhone over iPad over Apple TV on iOS, phone or tablet over TV on Android, then newest OS, then name)`);
      return [{}];
    }
    const skipped = held.length === 0 ? '' : `, skipping ${held.length} held by another agent-device session (${heldBy})`;
    info.log(`${booted.length} booted ${this.platform} device(s)${skipped}; driving ${chosen.length}: ${chosen.map((device) => device.name).join(', ')}`);
    return chosen.map((device) => ({ deviceId: device.id }));
  }

  /**
   * The next free booted device for `slot` once agent-device refused its
   * device with `refusal`. Every refused device in `taken` counts as held,
   * also when the inventory does not show the claim yet, or shows it under
   * one of this target's own session names from another project. `siblings`
   * are the devices the run's other slots drive. `undefined` when none is
   * left; a failed inventory throws.
   */
  async replace(info: EnginePrepareInfo, slot: number, taken: ReadonlySet<string>, siblings: readonly SlotBinding[]): Promise<SlotBinding | undefined> {
    const booted = await this.booted(info);
    const held = this.held(booted, info, taken);
    const driven = new Set(siblings.map((binding) => binding.deviceId));
    const next = booted.find((device) => !held.includes(device) && !driven.has(device.id));
    if (next === undefined) return undefined;
    info.log(`slot ${slot} drives ${next.name} (${next.id}) instead`);
    return { deviceId: next.id };
  }

  /** The error when a slot's device was refused and no other is free: the refusal, with its holder, workspace and recovery advice. */
  exhausted(slot: number, refusal: Error): EngineError {
    return new EngineError(
      'ENGINE_FAILURE',
      `${refusal.message.replace(/\.$/, '')}; no other booted ${this.platform} device is free for worker slot ${slot}: boot another one`,
      { retryable: false, cause: refusal },
    );
  }

  /** The booted devices another session holds: claimed under a session that is not one of this target's slots, or refused by agent-device. */
  private held(booted: readonly ListedDevice[], info: EnginePrepareInfo, taken: ReadonlySet<string>): ListedDevice[] {
    const own = new Set(Array.from({ length: info.slots }, (_, slot) => this.session(info, slot)));
    return booted.filter((device) => taken.has(device.id) || (device.claimedBy !== undefined && !own.has(device.claimedBy)));
  }

  /** Every booted device of the platform, in agent-device's inventory order. */
  private async booted(info: EnginePrepareInfo): Promise<ListedDevice[]> {
    return (await this.inventory(info)).filter((device) => device.booted);
  }
}

/**
 * A discovered slot device another live agent-device session claimed between
 * the inventory and the warm-up: two hosts that prepare at once read the same
 * device as free. `prepare` moves that slot to the next free device, or drops
 * it when none is free and other slots remain.
 */
class TakenDevice extends Error {
  constructor(
    readonly deviceId: string,
    readonly holder: string,
    readonly refusal: Error,
    /** Refused at the runner start or the open by a short-lived command: the slot may keep its device when none is free. */
    readonly passing: boolean,
  ) {
    super(`device ${deviceId} is held by agent-device session "${holder}"`, { cause: refusal });
  }
}

export class DevicePool {
  private readonly source: DeviceSource;
  /** What this process's `prepare` bound, per target: a handle may serve several targets and runs. */
  private readonly bound = new Map<string, readonly SlotBinding[]>();
  /**
   * The clients `warm` opened sessions with, per target and session name, held
   * for `finish` to close whatever `warm` got to. A slot moved to another device
   * keeps its session name, and so does a later slot that takes a dropped
   * slot's number, so the last client of a name is the one closed.
   */
  private readonly warmed = new Map<string, Map<string, AgentDeviceClient>>();
  /** The platform's device inventory, shared by the configured and the discovered pool. */
  private readonly inventory: DeviceInventory;

  constructor(
    private readonly options: MobileOptions,
    private readonly createClient: ClientFactory,
  ) {
    const session: SessionNamer = (owner, slot) => this.session(owner, slot);
    this.inventory = deviceInventory(options.platform, createClient, session);
    this.source = sourceFor(options, this.inventory, session);
  }

  /**
   * The device provider when its service records the devices it leases,
   * in every process: the pool is built from the options in the runner and
   * in each worker alike. `undefined` for a local pool, or a provider
   * without `record`.
   */
  get recorder(): RecordingDeviceProvider | undefined {
    return this.source instanceof LeasedDevices ? this.source.recorder : undefined;
  }

  /**
   * The device provider when its service supports session state capture,
   * restore, and cleanup on its leased devices. `undefined` for a local pool,
   * or a provider without `state`.
   */
  get stateProvider(): StatefulDeviceProvider | undefined {
    return this.source instanceof LeasedDevices ? this.source.stateProvider : undefined;
  }

  /**
   * Workers the engine serves per target, one per device: known up front for
   * a configured pool, and `undefined` for a discovered or leased one until
   * `prepare` reports it, which lets the run plan with its own cap meanwhile.
   */
  get size(): number | undefined {
    return this.source.size;
  }

  /** Whether the pool drives local simulators/emulators rather than hosted `DeviceProvider` leases. */
  private get isLocal(): boolean {
    return !(this.source instanceof LeasedDevices);
  }

  /**
   * Whether `e2e run --device` can name the device: a local pool can bind
   * any device by name or id, and a provider's leases have none to name.
   */
  get selectsDevice(): boolean {
    return this.isLocal;
  }

  /**
   * Whether the pool can capture and restore app session state: local
   * simulators and emulators use the built-in local backend, and a
   * `DeviceProvider` opts in by implementing `state`.
   */
  get supportsState(): boolean {
    return this.isLocal || this.stateProvider !== undefined;
  }

  /**
   * The agent-device session a worker slot drives its device under: the
   * `session` option or `e2e-<target>`, then `-<slot>`. A `launch()` host's
   * id follows the target, since every unnamed host's target is named alike.
   */
  session(owner: SessionOwner, slot: number): string {
    const host = owner.hostId === undefined ? '' : `-${owner.hostId}`;
    return `${this.options.session ?? `e2e-${owner.targetName}${host}`}-${slot}`;
  }

  /** The session a worker slot warms and resumes under: the one its binding kept after a dropped slot, else the slot's own. */
  slotSession(owner: SessionOwner, slot: number, binding: SlotBinding | undefined): string {
    return binding?.session ?? this.session(owner, slot);
  }

  /**
   * What a worker slot drives, for a worker's `init`: what this process's
   * `prepare` bound for the target (an in-process run), else what `prepare`
   * left in the environment (a child worker), else the source's fallback
   * for a run without `prepare`. With none, the choice stays with the local
   * daemon, which picks a booted device. A slot beyond the pool is a broken
   * invariant: the runner caps the target at the workers this engine
   * declared or reported.
   */
  binding({ targetName, hostId }: SessionOwner, slot: number, env: Readonly<Record<string, string | undefined>>): SlotBinding | undefined {
    const bindings = this.bound.get(targetName) ?? decodeBindings(env[bindingsVariable(targetName, hostId)]) ?? this.source.fallback;
    if (bindings === undefined) return undefined;
    const binding = bindings[slot];
    if (binding === undefined) {
      throw new EngineError(
        'ENGINE_FAILURE',
        `worker slot ${slot} is outside a device pool of ${bindings.length}; the runner must cap the target at the engine's declared workers`,
        { retryable: false },
      );
    }
    return binding;
  }

  /**
   * Binds a device to every worker slot the run will use and warms each,
   * once per run and outside every launch budget, so `init` finds a booted
   * device. The bindings are reported back as the target's worker cap and
   * left in the environment for the workers. A target nothing runs on binds
   * nothing: a hosted session is billed from the moment it starts.
   */
  async prepare(info: EnginePrepareInfo): Promise<EnginePrepareResult> {
    if (info.slots === 0) return {};
    const source = info.device === undefined ? this.source : new ConfiguredDevices([namedDevice(info.device)], this.options.platform, this.inventory);
    const bindings = [...(await source.bind(info))];
    // Only a device the pool found may move: a named device (the config's or `e2e run --device`'s) or a provider's lease is what the run asked for.
    const found = source instanceof BootedDevices ? source : undefined;
    const taken = new Set<string>();
    // Each refusal adds a device `replace` never returns, so a slot runs out of devices rather than looping.
    let slot = 0;
    while (slot < bindings.length) {
      try {
        await this.warm(slot, bindings, info, found !== undefined);
        slot++;
      } catch (cause) {
        if (!(cause instanceof TakenDevice) || found === undefined) throw cause;
        taken.add(cause.deviceId);
        info.log(`${cause.deviceId} is held by agent-device session "${cause.holder}"; trying the next free device`);
        const next = await found.replace(info, slot, taken, bindings.filter((_, other) => other !== slot));
        if (next !== undefined) {
          const kept = bindings[slot]!.session;
          bindings[slot] = kept === undefined ? next : { ...next, session: kept };
        } else if (cause.passing) {
          info.log(`slot ${slot} keeps ${cause.deviceId}: no other booted device is free, and the claim ends with its command, so the worker's start tries it again`);
          slot++;
        } else if (bindings.length > 1) {
          // The slots after this one have not warmed yet: each takes the number below and keeps its own session, which
          // a device may already hold for this target from an earlier run.
          for (let later = slot + 1; later < bindings.length; later++) bindings[later] = { ...bindings[later]!, session: this.slotSession(info, later, bindings[later]) };
          bindings.splice(slot, 1);
          info.log(`no other booted device is free for slot ${slot}; the run goes on with ${bindings.length} worker(s)`);
        } else {
          throw found.exhausted(slot, cause.refusal);
        }
      }
    }
    this.bound.set(info.targetName, bindings);
    return { workers: bindings.length, env: { [bindingsVariable(info.targetName, info.hostId)]: encodeBindings(bindings) } };
  }

  /**
   * Closes every engine session `warm` opened for the target and releases
   * what the source acquired. This is the normal run-end close for leased
   * slots and a fallback for local sessions or a failed `prepare`. Session
   * closes and source release run concurrently under the hook's cleanup
   * budget, so a hung close does not delay lease release. A `launch()`
   * host's session that stays open fails the hook: no later host or run
   * shares its name, so nothing would take its device back.
   */
  async finish(info: EngineFinishInfo): Promise<void> {
    const sessions = [...(this.warmed.get(info.targetName) ?? [])];
    this.warmed.delete(info.targetName);
    // A released lease's daemon must not serve a later init, and an engine reused across hosts must not pile up their bindings.
    this.bound.delete(info.targetName);
    const open = new Map<string, string>(sessions.map(([session]) => [session, 'the close did not finish in time']));
    const closing = withinCleanupBudget(
      Promise.all(sessions.map(async ([session, client]) => {
        try {
          await client.sessions.close();
          open.delete(session);
        } catch (cause) {
          // A session that is gone was closed by its worker first.
          if (isNoSession(cause)) open.delete(session);
          else open.set(session, message(cause));
        }
      })),
      info,
    );
    await Promise.all([closing, this.source.finish?.(info)]);
    if (info.hostId === undefined || this.options.session !== undefined || open.size === 0) return;
    const held = Array.from(open, ([session, why]) => `"${session}" (${why})`).join(', ');
    throw new EngineError(
      'ENGINE_FAILURE',
      `agent-device session ${held} did not close, so its device stays held; close it with \`agent-device close --session <name>\``,
      { retryable: false },
    );
  }

  /**
   * Boots a slot's bound device, starts the iOS automation runner on it, and
   * opens the pinned app on it once, so a test that starts without
   * `app.open()` finds it on screen. A plain foreground open, with none of the engine's
   * launch options: an app still running from an earlier run keeps its
   * process either way, and a test's `app.open()` relaunches it with them.
   * `prepare` warms one slot after another, on purpose: workers
   * booting at once in `init` contend for the host and the daemon, and one
   * cold boot pushes the others past `launchTimeout`. Each slot warms under
   * the session its worker resumes. A device that cannot boot ends the run
   * here; an app that does not open is logged and left to the first attempt,
   * unless another session refused a device the pool found, which `prepare`
   * then swaps for the next free one. With none free, it keeps the device
   * when the refusal was a short-lived command's, else drops the slot while
   * other slots remain.
   * An automation runner that is busy or wedged from an earlier run ends it
   * here too: the first attempt could only meet the same runner and fail
   * its first observation with the app blamed, and the message names the
   * recovery, which a wait of up to the runner's recycle window would only
   * hide. A runner that did not start leaves the slot unopened: the open
   * would start it again under a shorter budget. A build `appPath` installs in `init` is
   * not on the device yet, so that slot boots and starts the runner only,
   * unless a lease says the build is already there. Each slot logs one line
   * of how long its boot, runner start, and open took, a failed step included.
   */
  private async warm(slot: number, bindings: readonly SlotBinding[], info: EnginePrepareInfo, discovered: boolean): Promise<void> {
    const binding = bindings[slot]!;
    // A refusal moves only a device the pool found by its id; any other is left to the first attempt, as before.
    const movable = discovered && binding.deviceId !== undefined;
    const label = deviceLabel(binding) ?? `a booted ${this.options.platform} device`;
    const where = deviceSelection(this.options.platform, binding);
    const session = this.slotSession(info, slot, binding);
    const at = `session ${session} on ${label}`;
    const client = this.createClient(session, connectionWithRemoteDaemon(binding, resolveRemoteDaemon(binding, info.env)));
    this.retain(info.targetName, session, client);
    info.log(`booting ${label} (${slot + 1} of ${bindings.length})`);
    const took: string[] = [];
    let booted = false;
    try {
      await timed(took, 'boot', () => runCommand('boot', () => client.devices.boot(bootRequest(where)), info.signal, at));
      booted = true;
      const runnerUp = this.options.platform !== 'ios' || (await timed(took, 'iOS runner', () => prepareRunner(client, where, info, at, movable)));
      const app = pinnedApp(info.app, binding.installedApp);
      if (app === undefined || !runnerUp) return;
      // A build the suite installs itself is not on the device yet, so there
      // is nothing to open: the first attempt installs it.
      if (info.app.appPath !== undefined && binding.installedApp === undefined) {
        info.log(`${label}: ${app} awaits the suite's device.installApp()`);
        return;
      }
      try {
        await timed(took, `open ${app}`, () => runCommand(`open ${app}`, () => client.apps.open({ app, ...where }), info.signal, at));
      } catch (cause) {
        if (info.signal.aborted || isRunnerFailure(cause) || (movable && deviceHolder(cause) !== undefined)) throw cause;
        info.log(`${label}: ${app} did not open (${message(cause)}); the first attempt opens it`);
      }
    } catch (cause) {
      const holder = movable ? deviceHolder(cause) : undefined;
      if (holder === undefined || binding.deviceId === undefined || !(cause instanceof Error)) throw cause;
      // A short-lived command's claim after the boot ends with that command, so the worker's start may try the device again.
      throw new TakenDevice(binding.deviceId, holder, cause, booted && isShortLivedClaim(cause));
    } finally {
      info.log(`${label}: ${took.join(', ')}`);
    }
  }

  /** Holds a warm-up client for `finish`, before its first command: a boot that fails still opened the session. */
  private retain(targetName: string, session: string, client: AgentDeviceClient): void {
    const clients = this.warmed.get(targetName) ?? new Map<string, AgentDeviceClient>();
    clients.set(session, client);
    this.warmed.set(targetName, clients);
  }
}

/**
 * Runs one warm-up step and appends `<name> <seconds>s` to `took`, also when
 * the step throws, so the line `warm` logs for the slot says where a slow or
 * failed prepare spent its time.
 */
async function timed<T>(took: string[], name: string, step: () => Promise<T>): Promise<T> {
  const start = performance.now();
  try {
    return await step();
  } finally {
    took.push(`${name} ${((performance.now() - start) / 1000).toFixed(1)}s`);
  }
}

/**
 * Starts the slot's iOS automation runner under `prepare ios-runner`, whose
 * startup budget covers a cold simulator. Left to the first `open`, the
 * start runs inside that request's 90 s envelope, which a cold runner on a
 * loaded CI Mac outlasts. A runner that is busy or wedged ends the run
 * here, like a warm-up open that meets one; any other failure is logged and
 * left to the first attempt. True when the runner is up.
 */
async function prepareRunner(client: AgentDeviceClient, where: DeviceSelection, info: EnginePrepareInfo, at: string, movable: boolean): Promise<boolean> {
  try {
    await runCommand('prepare ios-runner', () => client.command.prepare({ action: 'ios-runner', ...where }), info.signal, at);
    return true;
  } catch (cause) {
    if (info.signal.aborted || isRunnerFailure(cause) || (movable && deviceHolder(cause) !== undefined)) throw cause;
    info.log(`${at}: automation runner not prepared (${message(cause)}); the first attempt starts it`);
    return false;
  }
}
