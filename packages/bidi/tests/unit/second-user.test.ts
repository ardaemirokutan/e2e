/**
 * A second user of a test (`context.create()`): a surface on the browser of
 * the test's own, with a user context and a window of its own.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { launchBrowser } from '../../src/launch/launch.ts';
import { resolveOptions, type BidiOptions } from '../../src/options.ts';
import { BidiSurface } from '../../src/surface.ts';
import { attempt, cleanup, fakeBrowser, initInfo, operation, started, type Answer } from './support/fake-browser.ts';

vi.mock('../../src/launch/launch.ts', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/launch/launch.ts')>()), launchBrowser: vi.fn() }));

afterEach(() => {
  vi.mocked(launchBrowser).mockReset();
});

type Fake = ReturnType<typeof fakeBrowser>;

const contextOf = (params: Record<string, unknown>): string => String((params['target'] as { context?: unknown } | undefined)?.context ?? params['context']);

/** Each user's one tab is visible in its own window, and the window of the tab the fake has in front has the focus: only a read that asks for the focus tells them apart. */
function withFocus(fake: Fake): void {
  fake.answers.set('script.evaluate', (params): Answer => ({ result: { type: 'success', realm: 'r', result: { type: 'string', value: !String(params['expression']).includes('hasFocus()') || fake.front() === contextOf(params) ? 'visible' : 'hidden' } } }));
}

async function secondUser(host: BidiSurface, options: BidiOptions = {}): Promise<BidiSurface> {
  const second = new BidiSurface(resolveOptions({ executablePath: process.execPath, ...options }), host);
  await second.init(initInfo);
  await second.startAttempt(attempt);
  return second;
}

describe('a second user on the browser of a test', () => {
  it('starts no browser: a user context and a window of its own, and tabs beside its first one', async () => {
    const fake = fakeBrowser();
    const host = await started(fake);
    const closed = vi.spyOn(fake.browser, 'close');
    const second = await secondUser(host);
    expect(vi.mocked(launchBrowser)).toHaveBeenCalledTimes(1);
    const [own, made] = fake.calls('browser.createUserContext');
    expect(own).toBeDefined();
    expect(made).toBeDefined();
    const window = fake.calls('browsingContext.create').at(-1)!.params;
    expect(window).toMatchObject({ type: 'window', userContext: 'uc3' });
    const first = second.openTabs()[0]!.context;
    await second.openScreen(operation());
    expect(fake.calls('browsingContext.create').at(-1)!.params).toMatchObject({ type: 'tab', referenceContext: first, userContext: 'uc3', background: true });
    // A tab of the test's own names its first tab: Firefox would open one that names none in the window used last, the second user's.
    await host.openScreen(operation());
    expect(fake.calls('browsingContext.create').at(-1)!.params).toEqual({ type: 'tab', referenceContext: host.openTabs()[0]!.context, userContext: 'uc1', background: true });

    await second.dispose(cleanup);
    expect(closed).not.toHaveBeenCalled();
    expect(fake.calls('browser.removeUserContext').map((each) => each.params['userContext'])).toEqual(['uc3']);
    expect(host.openTabs()).toHaveLength(2);
  });

  it('takes the tabs the app opens for its own user, and none of the other', async () => {
    const fake = fakeBrowser();
    const host = await started(fake);
    const second = await secondUser(host);
    fake.emit('browsingContext.contextCreated', { context: 'popup-a', url: 'about:blank', parent: null, userContext: 'uc3' });
    fake.emit('browsingContext.contextCreated', { context: 'popup-b', url: 'about:blank', parent: null, userContext: 'uc1' });
    expect(second.openTabs().map((tab) => tab.context)).toEqual(['tab4', 'popup-a']);
    expect(host.openTabs().map((tab) => tab.context)).toEqual(['tab2', 'popup-b']);
    fake.emit('browsingContext.contextDestroyed', { context: 'popup-a', parent: null });
    expect(second.openTabs().map((tab) => tab.context)).toEqual(['tab4']);
    expect(host.openTabs()).toHaveLength(2);
  });

  it('leaves a user context the browser would not remove to the teardown of the test', async () => {
    const fake = fakeBrowser();
    const host = await started(fake);
    const second = await secondUser(host);
    fake.answers.set('browser.removeUserContext', (): Answer => ({ error: 'unknown error' }));
    await second.dispose(cleanup);
    // Its window is still open, so the test's own tabs keep naming one of theirs.
    await host.openScreen(operation());
    expect(fake.calls('browsingContext.create').at(-1)!.params).toMatchObject({ referenceContext: host.openTabs()[0]!.context });
    fake.answers.delete('browser.removeUserContext');
    await host.endAttempt(cleanup);
    // The second user's, asked twice, and the test's own.
    expect(fake.calls('browser.removeUserContext').map((each) => each.params['userContext'])).toEqual(['uc3', 'uc3', 'uc1']);
    await host.startAttempt(attempt);
    expect(fake.calls('browsingContext.create').at(-1)!.params).not.toHaveProperty('referenceContext');
  });

  it('refuses a browser that is not running', async () => {
    const fake = fakeBrowser();
    vi.mocked(launchBrowser).mockResolvedValue(fake.browser);
    const host = new BidiSurface(resolveOptions({ executablePath: process.execPath }));
    const second = new BidiSurface(resolveOptions({ executablePath: process.execPath }), host);
    await expect(second.init(initInfo)).rejects.toMatchObject({ code: 'INVALID_STATE' });
  });

  it('on Firefox brings the window of each user forward for its input, one user at a time', async () => {
    const fake = fakeBrowser('firefox');
    withFocus(fake);
    const host = await started(fake, { browser: 'firefox' });
    const second = await secondUser(host, { browser: 'firefox' });
    const [mine, theirs] = [host.openTabs()[0]!.context, second.openTabs()[0]!.context];
    const from = fake.sent.length;
    await Promise.all([
      host.performAt({ x: 1, y: 1 }, { kind: 'tap' }, operation()),
      second.performAt({ x: 2, y: 2 }, { kind: 'tap' }, operation()),
    ]);
    const moves = fake.sent.slice(from).filter((each) => each.method === 'browsingContext.activate' || each.method === 'input.performActions').map((each) => [each.method, contextOf(each.params)]);
    // The second user's window opened last and has the focus: the test's own comes forward for its tap, and the second after it.
    expect(moves.filter(([method]) => method === 'browsingContext.activate')).toEqual([['browsingContext.activate', mine], ['browsingContext.activate', theirs]]);
    expect(moves.findIndex(([method, context]) => method === 'browsingContext.activate' && context === theirs)).toBeGreaterThan(moves.findLastIndex(([method, context]) => method === 'input.performActions' && context === mine));
    // Every input reached the tab it was sent to.
    expect(fake.sent.slice(from).filter((each) => each.method === 'input.performActions').map((each) => contextOf(each.params))).toEqual(fake.landed.slice(-fake.sent.slice(from).filter((each) => each.method === 'input.performActions').length));
    await second.dispose(cleanup);
    const after = fake.sent.length;
    await host.performAt({ x: 1, y: 1 }, { kind: 'tap' }, operation());
    // With the second user gone the test's only tab is asked nothing before its input.
    expect(fake.sent.slice(after).some((each) => each.method === 'browsingContext.activate')).toBe(false);
  });
});
