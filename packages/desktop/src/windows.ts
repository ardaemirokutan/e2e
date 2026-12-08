/**
 * The app's windows as the surface tells them apart: which one a call with no
 * screen reads, which one `FIRST_SCREEN` names, the order they opened in, and
 * the sheet that held a window's focus when a point was taken in it.
 */

import { EngineError, FIRST_SCREEN, TestError } from '@e2e-dev/core/engine';
import type { RawWindow } from './driver.ts';
import type { ProjectedScreen } from './nodes.ts';

/**
 * The app's windows in the order a command reads them when the test chose
 * none: the focused one, the main one (an app in the background may have no
 * focused window), the visible ones, the rest. A dialog macOS adds (Siri's,
 * which macOS 27 shows over an app after a press in a SwiftUI sheet, and
 * lists first) is left out, though it may take focus: read in place of an
 * unreadable window of the app, it would let a negative assertion pass.
 * `activate()` on its window still picks it.
 */
export function byPreference(windows: readonly RawWindow[]): RawWindow[] {
  const rank = (window: RawWindow): number => (window.is_focused === true ? 0 : window.is_main === true ? 1 : window.visible !== false ? 2 : 3);
  return windows.filter((window) => window.system !== true).toSorted((a, b) => rank(a) - rank(b));
}

/** Whether a window is one of the app's own that accessibility reads: not a dialog macOS put over the app, nor one only the window server lists. */
export function isReadable(window: RawWindow): boolean {
  return window.system !== true && window.accessible !== false;
}

/** The window a screen was read from, and the sheet that held its focus then: where a point taken in it was taken. */
export interface PointWindow {
  readonly id: string;
  readonly sheet: string | undefined;
}

export function pointIn(screen: ProjectedScreen): PointWindow | undefined {
  return screen.windowId === undefined ? undefined : { id: screen.windowId, sheet: screen.sheet };
}

/**
 * Where a call goes among the app's windows: the active one for a call that
 * names no screen, the window a screen id names, or `pendingFirst` for
 * `FIRST_SCREEN` while the app has no window, where the next one to open is it.
 */
export type CallWindow = { readonly kind: 'active' } | { readonly kind: 'window'; readonly id: string } | { readonly kind: 'pendingFirst' };

/**
 * Where a point is measured: the window of the newest screen handed to the
 * harness, by observe or locate, and the sheet that held its focus then (one
 * that opened since was not where the point was taken). Kept once for calls
 * that name no screen, and per window for calls that name one.
 */
export class PointWindows {
  private active: PointWindow | undefined;
  private readonly named = new Map<string, string | undefined>();

  /** Records the window a read of `call` handed to the harness; a call that named a screen records it under the window read, which is the one it named. */
  taken(call: CallWindow, point: PointWindow | undefined): void {
    if (call.kind === 'active') this.active = point;
    else if (point !== undefined) this.named.set(point.id, point.sheet);
  }

  /** Where the last read of a call's window took its points; undefined before any. */
  observed(call: CallWindow): PointWindow | undefined {
    switch (call.kind) {
      case 'active':
        return this.active;
      case 'window':
        return this.named.has(call.id) ? { id: call.id, sheet: this.named.get(call.id) } : undefined;
      case 'pendingFirst':
        return undefined;
    }
  }

  /** A point of a call that names no screen is no longer in the coordinates of the window in use. */
  forgetActive(): void {
    this.active = undefined;
  }

  /** Drops the windows a listing no longer has, so windows opened and closed one after another do not pile up. */
  keep(open: ReadonlySet<string>): void {
    for (const id of this.named.keys()) if (!open.has(id)) this.named.delete(id);
  }

  clear(): void {
    this.active = undefined;
    this.named.clear();
  }
}

/** Stands for a sheet the driver gave no key: it is never known to be the same sheet as another. */
export const UNKNOWN_SHEET = '?';

/** The sheet that holds a window's focus: its key, `UNKNOWN_SHEET` when the driver gave none, undefined for no sheet. */
export function sheetKey(window: RawWindow): string | undefined {
  if (window.sheet_focused !== true) return undefined;
  return window.sheet_id ?? UNKNOWN_SHEET;
}

/** Whether two sheet keys name the same sheet: both none, or both sheets with the same key. A sheet with no key matches none. */
export function sameSheet(a: string | undefined, b: string | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return a !== UNKNOWN_SHEET && a === b;
}

/** Marks a failure as a read that could tell nothing of the app's windows, rather than one that found none. */
export const UNREADABLE = new Error('no window of the app could be read');

/**
 * A locked screen: macOS then lists the app's windows as unreadable, or none
 * of them, which must not read as a window that closed or an app with none
 * open. It is no race a read gets past: only the user can unlock it, so it is
 * never retryable, or a read would wait out its whole deadline, which in an
 * `e2e mcp` session is the session's lifetime.
 */
export function lockedScreen(appName: string | undefined): EngineError {
  return new EngineError('ENGINE_FAILURE', `the screen is locked, so no window of ${appName ?? 'the app'} can be read through accessibility; unlock it and run again`, { retryable: false });
}

/** What `OpenWindows` asks of the OS: whether its screen is locked, and the app's name for the failure that says so. */
export interface ScreenLock {
  locked(): boolean;
  appName(): string | undefined;
}

/**
 * What a listing of the app's windows comes to when there is none to give.
 * `lenient`: none, for an app that quit and for a listing that failed.
 * `appMustRun`, for a read of the screen: an app that quit is
 * `INVALID_STATE`, never an empty screen. `whileRunning`: an app that quit
 * has none. The last two take no failed listing of a running app for none.
 */
export type WindowListing = 'lenient' | 'appMustRun' | 'whileRunning';

/** The failure of a call that names a window no longer open: never a read of another window, nor an empty screen. */
export function closedWindow(screen: string): TestError {
  return new TestError('ACTION_FAILED', `${screen === FIRST_SCREEN ? 'the first screen, the one `screen` stays on,' : 'the screen'} has closed; context.screens() lists the open ones`);
}

/**
 * What the listings of the app's windows have shown since it launched: the
 * first window, and the order the others came in. macOS keeps no such record,
 * so it is kept here, from every listing the surface makes.
 */
export class OpenWindows {
  private first: string | undefined;
  /** Whether the first window closed while another stayed open: it then names no window until the app has none and opens one. */
  private firstClosed = false;
  /** When each open window was first listed, as a rank. */
  private readonly ranks = new Map<string, number>();
  private rank = 0;

  constructor(private readonly lock: ScreenLock) {}

  /** After a launch or a quit: the next window listed is the first. */
  reset(): void {
    this.first = undefined;
    this.firstClosed = false;
    this.ranks.clear();
  }

  /** The window a launch showed, which is the first whatever a listing made while the app was still opening took for it (a splash window). */
  launched(id: string): void {
    this.first = id;
    this.firstClosed = false;
  }

  /**
   * Takes in one listing of the app's windows. The lock is asked only of a
   * listing with no window of the app's own: a locked screen lists none of
   * the windows it hides, which is no proof that they closed.
   */
  see(windows: readonly RawWindow[]): void {
    if (windows.every((window) => window.system === true)) {
      if ((this.first !== undefined || this.firstClosed || this.ranks.size > 0) && !this.lock.locked()) this.reset();
      return;
    }
    const open = new Set(windows.map((window) => window.id));
    for (const id of this.ranks.keys()) if (!open.has(id)) this.ranks.delete(id);
    // The window server numbers windows as they open, which orders the ones one listing shows for the first time.
    const fresh = windows.filter((window) => !this.ranks.has(window.id)).toSorted((a, b) => Number(a.id) - Number(b.id) || 0);
    for (const window of fresh) this.ranks.set(window.id, (this.rank += 1));
    if (this.first !== undefined && !open.has(this.first)) {
      this.first = undefined;
      this.firstClosed = true;
    }
    // A window no test can name, a helper the app keeps, is not another one open beside the first: with only such left, the next
    // window to open is the first. A locked screen lists the app's windows as unreadable, which is no proof that they closed.
    if (this.firstClosed && !windows.some(isReadable) && !this.lock.locked()) this.firstClosed = false;
    if (this.first === undefined && !this.firstClosed) this.first = byPreference(windows).find(isReadable)?.id;
  }

  /** The id of the first window; undefined once it closed, and while the app has shown none. */
  get firstId(): string | undefined {
    return this.first;
  }

  /**
   * Where a call goes, in a listing made for it. A named window that closed
   * is `ACTION_FAILED`, never another window or an empty screen in its place:
   * `FIRST_SCREEN` once the first window closed with another still open, and
   * an id the listing lacks. A locked screen lists no window, which is no
   * proof that one closed: it is `lockedScreen`.
   */
  resolve(screen: string | undefined, windows: readonly RawWindow[]): CallWindow {
    if (screen === undefined) return { kind: 'active' };
    if (screen === FIRST_SCREEN && this.first === undefined) {
      if (this.firstClosed) throw closedWindow(screen);
      return { kind: 'pendingFirst' };
    }
    const id = screen === FIRST_SCREEN ? this.first : screen;
    if (id !== undefined && windows.some((window) => window.id === id)) return { kind: 'window', id };
    if (this.lock.locked()) throw lockedScreen(this.lock.appName());
    throw closedWindow(screen);
  }

  /** The windows a test can name, the first one first and the rest in the order they opened. */
  inOrder(windows: readonly RawWindow[]): RawWindow[] {
    const rank = (window: RawWindow): number => (window.id === this.first ? 0 : (this.ranks.get(window.id) ?? Number.MAX_SAFE_INTEGER));
    return windows.filter(isReadable).toSorted((a, b) => rank(a) - rank(b));
  }
}
