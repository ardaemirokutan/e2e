import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FIRST_SCREEN, type OperationContext } from '@e2e-dev/core/engine';
import { afterEach, describe, expect, it } from 'vitest';
import { desktop } from '../../src/engine.ts';
import { resolveOptions } from '../../src/options.ts';
import { DesktopSurface } from '../../src/surface.ts';
import { failure, fakeDriver, killSpawned, snapshotAnswer, type Answer, type FakeDriver, type Scenario } from '../helpers/fake-driver.ts';

const signal = new AbortController().signal;
const surfaces: DesktopSurface[] = [];

afterEach(async () => {
  for (const surface of surfaces.splice(0)) await surface.dispose({ signal, timeoutMs: 2_000 }).catch(() => undefined);
  killSpawned();
});

/** An operation, on the window `screen` names when it is given. */
function operation(screen?: string): OperationContext {
  return { signal, timeoutMs: 10_000, runId: 'run', attemptId: 'attempt', origin: 'test', ...(screen === undefined ? {} : { screen }) };
}

const ok = (data: unknown): Answer => ({ ok: true, data });
const testId = (value: string) => ({ kind: 'query', query: { kind: 'testId', value: { kind: 'string', value, exact: true } } }) as const;
const ROOT = { id: 'root', revision: '' };

type Window = Record<string, unknown> & { readonly id: string };

const MAIN: Window = { id: '101', title: 'Main', is_focused: true, bounds: { x: 100, y: 100, width: 400, height: 300 } };
const PANEL: Window = { id: '102', title: 'Panel', bounds: { x: 600, y: 100, width: 300, height: 200 } };

/**
 * A scripted app whose windows a test changes as it goes: every listing
 * answers with `open`, every snapshot is the form in the window asked for,
 * and bringing a window forward gives it the keyboard unless `keepsKeyboard`.
 */
function scriptedApp(initial: readonly Window[], { keepsKeyboard = false }: { keepsKeyboard?: boolean } = {}) {
  const app = { open: initial };
  const scenario: Scenario = {
    listWindows: [(fake) => ok(app.open.map((window) => ({ pid: fake.pid, ...window })))],
    snapshot: [(_fake, args) => JSON.parse(JSON.stringify(snapshotAnswer('macos/appkit-form')).replaceAll('w-8032', (args[0] as { windowId: string }).windowId)) as Answer],
    focusWindow: [
      (_fake, args) => {
        if (!keepsKeyboard) app.open = app.open.map((window) => ({ ...window, is_focused: window.id === args[1] }));
        return ok({});
      },
    ],
  };
  return { app, scenario };
}

/** A surface with the scripted app launched. */
async function launched(initial: readonly Window[], { physicalInput = false, keepsKeyboard = false }: { physicalInput?: boolean; keepsKeyboard?: boolean } = {}) {
  const { app, scenario } = scriptedApp(initial, { keepsKeyboard });
  const fake = fakeDriver(scenario);
  const surface = new DesktopSurface(resolveOptions({ settle: false, physicalInput }), 'macos', () => fake);
  surfaces.push(surface);
  await surface.init({ runId: 'run', targetName: 'macos', projectRoot: process.cwd(), app: { bundleId: 'dev.e2e.spike.form' }, env: {}, headed: false, workerSlot: 0, signal, log: () => undefined });
  await surface.restart(operation());
  return { surface, fake, app, scenario };
}

/** The window the newest snapshot read. */
const read = (fake: FakeDriver): string | undefined => (fake.of('snapshot').at(-1)?.args[0] as { windowId: string } | undefined)?.windowId;

/** The input the surface sent: actions, keys, pointer input, and windows brought forward. */
function inputs(fake: FakeDriver): string[] {
  return fake.calls.flatMap((call) => {
    if (call.method === 'act') return [(call.args[0] as { action: string }).action];
    if (call.method === 'press') return [`press ${(call.args[0] as { combo: string; windowId: string }).combo} in ${(call.args[0] as { windowId: string }).windowId}`];
    if (call.method === 'focusWindow') return [`raise ${String(call.args[1])}`];
    if (call.method === 'pointer') return ['pointer'];
    return [];
  });
}

const active = async (surface: DesktopSurface): Promise<string | undefined> => (await surface.windows(operation())).find((window) => window.active)?.id;

describe('DesktopSurface: the screen a call names', () => {
  it('keeps reading the first window as FIRST_SCREEN after a test made another one active', async () => {
    const { surface, fake } = await launched([MAIN, PANEL]);
    await surface.activateWindow('102', operation());
    await surface.observe(operation(FIRST_SCREEN), undefined);
    expect(read(fake)).toBe('101');
    await surface.locate(testId('sign-in'), operation(FIRST_SCREEN));
    expect(read(fake)).toBe('101');
    // A call that names no screen still goes to the active window.
    await surface.observe(operation(), undefined);
    expect(read(fake)).toBe('102');
  });

  it('reads and acts on a named background window through accessibility, without making it active or bringing it forward', async () => {
    const { surface, fake } = await launched([MAIN, PANEL]);
    const [username] = await surface.locate(testId('username'), operation('102'));
    const [remember] = await surface.locate(testId('remember'), operation('102'));
    expect(read(fake)).toBe('102');
    await surface.perform(username!.ref, { kind: 'tap' }, operation('102'));
    await surface.perform(username!.ref, { kind: 'fill', value: 'ada', sensitive: false }, operation('102'));
    await surface.perform(remember!.ref, { kind: 'check' }, operation('102'));
    expect(inputs(fake)).toEqual(['click', 'setValue', 'check']);
    expect(await active(surface)).toBe('101');
    await surface.observe(operation(), undefined);
    expect(read(fake)).toBe('101');
  });

  it('sends a root action to the named window', async () => {
    const { surface, fake } = await launched([MAIN, PANEL]);
    await surface.observe(operation(), undefined);
    await surface.perform(ROOT, { kind: 'scrollIntoView' }, operation('102'));
    expect(read(fake)).toBe('102');
    // The form has nothing that scrolls: the swipe still read the window it was sent to.
    await surface.observe(operation(), undefined);
    await expect(surface.perform(ROOT, { kind: 'swipe', direction: 'down' }, operation('102'))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/nothing that scrolls/) });
    expect(read(fake)).toBe('102');
  });

  it('measures a point in the named window, whichever window a call with no screen read last', async () => {
    const { surface, fake } = await launched([MAIN, PANEL], { physicalInput: true });
    await surface.observe(operation(), undefined);
    await surface.performAt({ x: 10, y: 20 }, { kind: 'tap' }, operation('102'));
    expect(fake.of('focusWindow').at(-1)?.args[1]).toBe('102');
    expect(fake.of('pointer').at(-1)?.args).toEqual([610, 120, 'tap']);
    expect(fake.pointerOptions.at(-1)?.target).toMatchObject({ windowId: '102' });
  });

  it('refuses a point in a named window once a sheet opened over it since that window was read', async () => {
    const { surface, fake, app } = await launched([MAIN, PANEL], { physicalInput: true });
    await surface.observe(operation('102'), undefined);
    // Another window's read in between does not stand in for this one's.
    await surface.observe(operation(), undefined);
    app.open = [MAIN, { ...PANEL, sheet_focused: true, sheet_id: 'sheet-1' }];
    await expect(surface.performAt({ x: 10, y: 20 }, { kind: 'tap' }, operation('102'))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/a sheet opened over the window/) });
    expect(fake.of('pointer')).toHaveLength(0);
  });

  it('captures the named window in a screenshot, and fails for one that closed', async () => {
    const { surface, fake, app, scenario } = await launched([MAIN, PANEL]);
    const form = (windowId: string) => JSON.parse(JSON.stringify(snapshotAnswer('macos/sign-in-form')).replaceAll('w-8321', windowId).replaceAll('"secure"', '"required"')) as { ok: true; data: { tree: { bounds: { width: number; height: number } } } };
    const { width, height } = form('102').data.tree.bounds;
    fake.rescript({
      ...scenario,
      snapshot: [(_fake, args) => form((args[0] as { windowId: string }).windowId)],
      screenshot: [{ ok: true, writePng: { width, height }, data: { scale_factor: 1 } }],
    });
    const artifactsDir = mkdtempSync(path.join(tmpdir(), 'artifacts-'));
    await surface.startAttempt({ attemptId: 'a', artifactsDir, resolveSecret: async () => '', signal, appLog: () => undefined, navigation: () => undefined, environment: () => undefined });
    try {
      await surface.screenshot('panel', operation('102'));
      expect(fake.of('screenshot').map((call) => (call.args[0] as { windowId: string }).windowId)).toEqual(['102']);
      app.open = [MAIN];
      await expect(surface.screenshot('panel', operation('102'))).rejects.toMatchObject({ code: 'ACTION_FAILED' });
      expect(fake.of('screenshot')).toHaveLength(1);
    } finally {
      rmSync(artifactsDir, { recursive: true, force: true });
    }
  });

  it('refuses a node read in one window when the call names another', async () => {
    const { surface, fake } = await launched([MAIN, PANEL]);
    const [inMain] = await surface.locate(testId('sign-in'), operation(FIRST_SCREEN));
    await expect(surface.perform(inMain!.ref, { kind: 'tap' }, operation('102'))).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true, message: expect.stringMatching(/another window than the one the call names/) });
    expect(inputs(fake)).toEqual([]);
    await surface.perform(inMain!.ref, { kind: 'tap' }, operation(FIRST_SCREEN));
    expect(inputs(fake)).toEqual(['click']);
  });

  it('fails a call that names a closed window, and never reads another window or an empty screen in its place', async () => {
    const { surface, fake, app } = await launched([MAIN, PANEL]);
    const [inPanel] = await surface.locate(testId('sign-in'), operation('102'));
    app.open = [MAIN];
    const snapshots = fake.of('snapshot').length;
    const closed = { code: 'ACTION_FAILED', message: 'the screen has closed; context.screens() lists the open ones' };
    await expect(surface.observe(operation('102'), undefined)).rejects.toMatchObject(closed);
    await expect(surface.locate(testId('nowhere'), operation('102'))).rejects.toMatchObject(closed);
    await expect(surface.perform(inPanel!.ref, { kind: 'tap' }, operation('102'))).rejects.toMatchObject(closed);
    await expect(surface.perform(ROOT, { kind: 'swipe', direction: 'down' }, operation('102'))).rejects.toMatchObject(closed);
    await expect(surface.pressKey('Enter', operation('102'))).rejects.toMatchObject(closed);
    await expect(surface.typeText('ada', { replace: false }, operation('102'))).rejects.toMatchObject(closed);
    expect(fake.of('snapshot')).toHaveLength(snapshots);
    expect(inputs(fake)).toEqual([]);
  });

  it('keeps the first window closed while another is open, and names the next one once the app had none', async () => {
    const { surface, fake, app } = await launched([MAIN, PANEL]);
    app.open = [PANEL];
    const closed = { code: 'ACTION_FAILED', message: 'the first screen, the one `screen` stays on, has closed; context.screens() lists the open ones' };
    await expect(surface.observe(operation(FIRST_SCREEN), undefined)).rejects.toMatchObject(closed);
    await expect(surface.locate(testId('nowhere'), operation(FIRST_SCREEN))).rejects.toMatchObject(closed);
    expect((await surface.screens(operation())).map((screen) => [screen.id, screen.first])).toEqual([['102', false]]);
    // A call that names no screen follows the windows that are left, as before.
    await surface.observe(operation(), undefined);
    expect(read(fake)).toBe('102');
    app.open = [];
    expect(await surface.locate(testId('nowhere'), operation(FIRST_SCREEN))).toEqual([]);
    app.open = [{ id: '103', title: 'Again' }, { id: '104', title: 'Later' }];
    await surface.observe(operation(FIRST_SCREEN), undefined);
    expect(read(fake)).toBe('103');
    expect((await surface.screens(operation())).map((screen) => [screen.id, screen.first])).toEqual([['103', true], ['104', false]]);
  });

  it('does not take a locked screen, which lists no window, for the first window closing', async () => {
    const { surface, fake, app } = await launched([MAIN, PANEL]);
    app.open = [];
    fake.locked = true;
    await expect(surface.observe(operation(FIRST_SCREEN), undefined)).rejects.toMatchObject({ code: 'ENGINE_FAILURE', retryable: false, message: expect.stringMatching(/screen is locked/) });
    fake.locked = false;
    app.open = [PANEL, MAIN];
    await surface.observe(operation(FIRST_SCREEN), undefined);
    expect(read(fake)).toBe('101');
  });

  it('names the first window of the new launch as FIRST_SCREEN after a relaunch, which a named screen never redirects', async () => {
    const { surface, fake, app } = await launched([MAIN, PANEL]);
    app.open = [PANEL];
    await expect(surface.observe(operation(FIRST_SCREEN), undefined)).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    app.open = [{ id: '201', title: 'Tools' }, { id: '202', title: 'Main', is_focused: true }];
    // `app.open()` from the test's `app` carries the first screen, which a launch does not read by.
    await surface.restart(operation(FIRST_SCREEN));
    await surface.observe(operation(FIRST_SCREEN), undefined);
    expect(read(fake)).toBe('202');
    expect((await surface.screens(operation())).map((screen) => [screen.id, screen.first])).toEqual([['202', true], ['201', false]]);
  });

  it('takes the window the launch read for the first one, not a splash window that closed while the app opened', async () => {
    const { app, scenario } = scriptedApp([{ id: '1', title: 'Splash', is_focused: true }]);
    const fake = fakeDriver({
      ...scenario,
      snapshot: [
        (inner, args) => {
          const { windowId } = args[0] as { windowId: string };
          if (windowId !== '1') return (scenario.snapshot![0] as (fake: FakeDriver, args: readonly unknown[]) => Answer)(inner, args);
          app.open = [{ id: '2', title: 'Main', is_focused: true }];
          return failure('WINDOW_NOT_FOUND', 'not_delivered');
        },
      ],
    });
    const surface = new DesktopSurface(resolveOptions({ settle: false }), 'macos', () => fake);
    surfaces.push(surface);
    await surface.init({ runId: 'run', targetName: 'macos', projectRoot: process.cwd(), app: { bundleId: 'dev.e2e.spike.form' }, env: {}, headed: false, workerSlot: 0, signal, log: () => undefined });
    await surface.restart(operation());
    expect(await surface.screens(operation())).toEqual([{ id: '2', title: 'Main', location: 'SpikeForm › Main', active: true, first: true }]);
    await surface.observe(operation(FIRST_SCREEN), undefined);
    expect(read(fake)).toBe('2');
  });
});

describe('DesktopSurface: keys to a named window', () => {
  it('brings a named window that is not the key window forward before a key or text goes to it', async () => {
    const { surface, fake } = await launched([MAIN, PANEL]);
    await surface.pressKey('Enter', operation('102'));
    expect(inputs(fake)).toEqual(['raise 102', 'press return in 102']);
    // It is the key window now: the next key needs nothing brought forward.
    await surface.typeText('ada', { replace: false }, operation('102'));
    expect(inputs(fake)).toEqual(['raise 102', 'press return in 102', 'type']);
    expect(read(fake)).toBe('102');
  });

  it('types into a named window only once it is the key window', async () => {
    const { surface, fake } = await launched([MAIN, PANEL]);
    await surface.typeText('ada', { replace: false }, operation('102'));
    expect(inputs(fake)).toEqual(['raise 102', 'type']);
    expect(read(fake)).toBe('102');
  });

  it('brings the window of a control forward for a locator press that names it', async () => {
    const { surface, fake } = await launched([MAIN, PANEL]);
    const [username] = await surface.locate(testId('username'), operation('102'));
    await surface.perform(username!.ref, { kind: 'press', key: 'Enter' }, operation('102'));
    expect(inputs(fake)).toEqual(['raise 102', 'focus', 'press return in 102']);
  });

  it('sends no key to a named window that did not become the key window', async () => {
    const { surface, fake } = await launched([MAIN, PANEL], { keepsKeyboard: true });
    const unmade = { code: 'NOT_ACTIONABLE', message: expect.stringMatching(/did not become the app's key window.*nothing was sent/) };
    await expect(surface.pressKey('Enter', operation('102'))).rejects.toMatchObject(unmade);
    await expect(surface.typeText('ada', { replace: false }, operation('102'))).rejects.toMatchObject(unmade);
    const [username] = await surface.locate(testId('username'), operation('102'));
    await expect(surface.perform(username!.ref, { kind: 'press', key: 'Enter' }, operation('102'))).rejects.toMatchObject(unmade);
    expect(inputs(fake)).toEqual(['raise 102', 'raise 102', 'raise 102']);
  });

  it('reports a window the driver could not bring forward, and sends no key', async () => {
    const { surface, fake, scenario } = await launched([MAIN, PANEL]);
    fake.rescript({ ...scenario, focusWindow: [failure('ACTION_FAILED', 'not_delivered', 'the window could not be brought forward')] });
    await expect(surface.pressKey('Enter', operation('102'))).rejects.toMatchObject({ code: 'NOT_ACTIONABLE', message: expect.stringMatching(/could not be brought forward/) });
    expect(fake.of('press')).toHaveLength(0);
  });

  it('brings nothing forward for a named window that is the key window, nor for a call that names none', async () => {
    const { surface, fake } = await launched([MAIN, PANEL]);
    await surface.pressKey('Enter', operation(FIRST_SCREEN));
    await surface.pressKey('Enter', operation());
    expect(inputs(fake)).toEqual(['press return in 101', 'press return in 101']);
  });
});

describe('DesktopSurface: screens', () => {
  it('lists the readable windows with the first one first and the rest in the order they opened', async () => {
    const { surface, app } = await launched([{ ...PANEL, id: '99' }, MAIN, { id: '50', title: 'Siri', system: true }, { id: '60', title: 'Ghost', accessible: false }]);
    const main = { id: '101', title: 'Main', location: 'SpikeForm › Main', active: true, first: true };
    const panel = { id: '99', title: 'Panel', location: 'SpikeForm › Panel', active: false, first: false };
    expect(await surface.screens(operation())).toEqual([main, panel]);
    // A window that opens later comes last whatever its place in the listing, and the others keep theirs.
    app.open = [{ id: '103' }, { ...PANEL, id: '99' }, MAIN];
    expect(await surface.screens(operation())).toEqual([main, panel, { id: '103', title: '', location: 'SpikeForm', active: false, first: false }]);
  });

  it('orders windows one listing shows for the first time by their window server ids', async () => {
    const { surface } = await launched([MAIN, { id: '300', title: 'C' }, { id: '200', title: 'B' }]);
    expect((await surface.screens(operation())).map((screen) => screen.id)).toEqual(['101', '200', '300']);
  });

  it('activates a screen by id or as FIRST_SCREEN, which the list then marks active', async () => {
    const { surface, fake } = await launched([MAIN, PANEL]);
    await surface.activateScreen('102', operation());
    expect((await surface.screens(operation())).map((screen) => [screen.id, screen.active, screen.first])).toEqual([['101', false, true], ['102', true, false]]);
    await surface.observe(operation(), undefined);
    expect(read(fake)).toBe('102');
    await surface.activateScreen(FIRST_SCREEN, operation());
    expect(await active(surface)).toBe('101');
    await expect(surface.activateScreen('404', operation())).rejects.toMatchObject({ code: 'ACTION_FAILED', message: 'the screen has closed; context.screens() lists the open ones' });
  });

  it('closes a screen by id or as FIRST_SCREEN, and fails for one that is not open', async () => {
    const { surface, fake, app } = await launched([MAIN, PANEL]);
    await surface.closeScreen('102', operation());
    await surface.closeScreen(FIRST_SCREEN, operation());
    expect(fake.of('closeWindow').map((call) => call.args[1])).toEqual(['102', '101']);
    app.open = [MAIN];
    await expect(surface.closeScreen('102', operation())).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    app.open = [];
    await expect(surface.closeScreen(FIRST_SCREEN, operation())).rejects.toMatchObject({ code: 'ACTION_FAILED' });
    expect(fake.of('closeWindow')).toHaveLength(2);
  });

  it('fails a listing that could not be made while the app runs, and never answers that no window is open', async () => {
    const { surface, fake, scenario } = await launched([MAIN, PANEL]);
    const unlisted = { code: 'NODE_STALE', retryable: true, message: expect.stringMatching(/could not be listed while it runs/) };
    for (const code of ['WINDOW_NOT_FOUND', 'APP_NOT_FOUND']) {
      fake.rescript({ ...scenario, listWindows: [failure(code, 'not_delivered')] });
      await expect(surface.screens(operation())).rejects.toMatchObject(unlisted);
    }
    fake.rescript(scenario);
    expect((await surface.screens(operation())).map((screen) => screen.id)).toEqual(['101', '102']);
  });

  it('fails while a locked screen hides every window, listed as none or as unreadable', async () => {
    const { surface, fake, app } = await launched([MAIN, PANEL]);
    const locked = { code: 'ENGINE_FAILURE', retryable: false, message: expect.stringMatching(/screen is locked/) };
    fake.locked = true;
    app.open = [];
    await expect(surface.screens(operation())).rejects.toMatchObject(locked);
    app.open = [{ ...MAIN, accessible: false }, { ...PANEL, accessible: false }];
    await expect(surface.screens(operation())).rejects.toMatchObject(locked);
    fake.locked = false;
    app.open = [MAIN, PANEL];
    expect((await surface.screens(operation())).map((screen) => [screen.id, screen.first])).toEqual([['101', true], ['102', false]]);
  });

  it('lists no screen for an app with no window, and for one that is not running, even behind a locked screen', async () => {
    const { surface, fake, app } = await launched([MAIN]);
    app.open = [];
    expect(await surface.screens(operation())).toEqual([]);
    await surface.closeApp(signal, 2_000);
    fake.locked = true;
    expect(await surface.screens(operation())).toEqual([]);
  });

  it('declares screens with no open, since only the app opens a window', () => {
    const { screens } = desktop();
    expect(screens).toBeDefined();
    expect(screens?.open).toBeUndefined();
  });
});
