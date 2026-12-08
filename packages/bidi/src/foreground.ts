/**
 * Which tab is in front of the browser's window while input goes to one.
 * The engine names a tab by its browsing context, and Chromium sends input
 * to that tab wherever it is (measured on the headless shell and on a headed
 * Chrome). Firefox sends a pointer action to the tab in front, whichever
 * context the command names: a tap on a tab behind another one lands in the
 * other one. So on Firefox a tab that is hidden comes to the front before
 * its gesture, and the shown tab takes the front back when the gesture
 * ends: a document left hidden paints no frame and runs no animation frame,
 * so a wait for it to settle, and every call that names no screen, would
 * read a page that stands still.
 *
 * A second user of a test has a window of its own on the same browser
 * (`context.create()`). Firefox sends keys to the window that has the
 * focus, so there a tab also comes forward when its window lost it, and the
 * users take turns: one `Foreground` serves every window of a browser.
 */

import { EngineError, withTimeout } from '@e2e-dev/core/engine';
import type { Budget } from './budget.ts';
import type { Tab } from './tab.ts';

/** The sandbox the visibility read runs in, where the page cannot have replaced `document.visibilityState`. */
const SANDBOX = 'e2e-foreground';

export class Foreground {
  private turn: Promise<unknown> = Promise.resolve();
  /** The user contexts with a window of their own, beyond the browser's first: a second user's, until the browser confirms it removed. */
  readonly windows = new Set<string>();

  /**
   * Runs `work` once everything that took a turn before it has ended,
   * however it ended. A gesture that moves the front and a call that shows
   * another tab each take one, so neither moves the front under the other.
   */
  inTurn<T>(work: () => Promise<T>): Promise<T> {
    const run = this.turn.then(work, work);
    this.turn = run.catch(() => undefined);
    return run;
  }

  /**
   * Runs a gesture on `tab`. Where another tab can take its input (`shared`:
   * Firefox, with more than one tab open) the gesture takes its turn after
   * the gestures on every other tab, with its tab in front; else it runs as
   * it is. A tab the gesture took the front for gives it back to the tab
   * `shown` answers. The gesture's result is its caller's as the gesture
   * ends: giving the front back is the turn's, not the step's, and the next
   * turn starts once the browser answered it. A browser still moving one tab
   * forward sends the next gesture's input there.
   */
  hold<T>(tab: Tab, shared: boolean, budget: Budget, shown: () => Tab | undefined, gesture: () => Promise<T>): Promise<T> {
    if (!shared) return gesture();
    let fronting: Promise<void> | undefined;
    const run = this.inTurn(async () => {
      // A gesture whose step ended while it waited its turn takes the front from no one.
      budget.check();
      // The timers and the deadline read different clocks: a wait that gave up says so itself, or the tab could still come forward within the same millisecond.
      let waiting = true;
      const sendable = (): boolean => waiting && budget.live;
      const forward = async (): Promise<void> => {
        if (!(await hidden(tab, this.windows.size > 0)) || !sendable()) return;
        fronting = toFront(tab, sendable);
        await fronting;
      };
      await withTimeout(forward(), Math.max(1, budget.deadline.remaining()), () => {
        waiting = false;
        return new EngineError('OPERATION_TIMEOUT', `${budget.label} timed out before its tab came to the front`, { retryable: false });
      });
      budget.check();
      return await gesture();
    });
    this.turn = this.turn.then(async () => {
      if (fronting === undefined) return;
      // A step that ended before its tab came forward left the browser moving it: the front goes back once that is answered.
      await fronting.catch(() => undefined);
      const back = shown();
      // The gesture's outcome stands whether or not the browser gives the front back: the next gesture on that tab asks again.
      if (back !== undefined && back !== tab && !back.closed) await toFront(back, () => !back.closed).catch(() => undefined);
    });
    return run;
  }
}

/**
 * Puts a tab in front, with its pointer where `Mouse` says it is: the
 * window's pointer was last moved in another tab. The pointer is placed
 * while `sendable` only: once the caller stopped waiting, another tab may
 * be in front, and Firefox would move the pointer there.
 */
async function toFront(tab: Tab, sendable: () => boolean): Promise<void> {
  await tab.connection.send('browsingContext.activate', { context: tab.context });
  if (!sendable()) return;
  const { x, y } = tab.mouse.position;
  await tab.mouse.move(x, y);
}

/** Whether a tab's document is hidden, or with `focus` in a window without the focus. One that cannot say (a navigation is replacing it) counts as hidden: bringing a tab forward twice changes nothing. */
async function hidden(tab: Tab, focus: boolean): Promise<boolean> {
  try {
    const answer = await tab.connection.send('script.evaluate', {
      expression: focus ? "document.hasFocus() ? document.visibilityState : 'hidden'" : 'document.visibilityState',
      target: { context: tab.context, sandbox: SANDBOX },
      awaitPromise: false,
      resultOwnership: 'none',
    });
    return !(answer.type === 'success' && answer.result.type === 'string' && answer.result.value === 'visible');
  } catch {
    return true;
  }
}
