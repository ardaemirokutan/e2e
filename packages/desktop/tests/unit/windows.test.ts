import { FIRST_SCREEN } from '@e2e-dev/core/engine';
import { describe, expect, it } from 'vitest';
import type { RawWindow } from '../../src/driver.ts';
import { OpenWindows, PointWindows } from '../../src/windows.ts';

const MAIN: RawWindow = { id: '101', title: 'Main', is_focused: true };
const PANEL: RawWindow = { id: '102', title: 'Panel' };
const ACTIVE = { kind: 'active' } as const;
const window = (id: string) => ({ kind: 'window', id }) as const;

/** The windows of an app, behind a screen a test locks. */
function openWindows() {
  const screen = { locked: false };
  return { screen, open: new OpenWindows({ locked: () => screen.locked, appName: () => 'Form' }) };
}

describe('OpenWindows', () => {
  it('takes the preferred readable window of the first listing for the first one, and keeps it', () => {
    const { open } = openWindows();
    expect(open.firstId).toBeUndefined();
    open.see([{ id: '50', system: true, is_focused: true }, { id: '60', accessible: false }, PANEL, MAIN]);
    expect(open.firstId).toBe('101');
    open.see([{ ...PANEL, is_focused: true }, { ...MAIN, is_focused: false }]);
    expect(open.firstId).toBe('101');
  });

  it('takes the window a launch showed for the first one, over the one a listing took', () => {
    const { open } = openWindows();
    open.see([MAIN, PANEL]);
    open.launched('102');
    expect(open.firstId).toBe('102');
  });

  it('orders the first window first, then the others as they were first listed, by id within one listing', () => {
    const { open } = openWindows();
    open.see([MAIN, { id: '300' }, { id: '200' }]);
    const later = [{ id: '150' }, { id: '300' }, { id: '60', accessible: false }, { id: '200' }, MAIN];
    open.see(later);
    expect(open.inOrder(later).map(({ id }) => id)).toEqual(['101', '200', '300', '150']);
  });

  it('resolves a call to the active window, a window by id, and the first window', () => {
    const { open } = openWindows();
    const listed = [MAIN, PANEL];
    open.see(listed);
    expect(open.resolve(undefined, listed)).toEqual(ACTIVE);
    expect(open.resolve('102', listed)).toEqual(window('102'));
    expect(open.resolve(FIRST_SCREEN, listed)).toEqual(window('101'));
  });

  it('names the next window to open as the first while the app has shown none', () => {
    const { open } = openWindows();
    expect(open.resolve(FIRST_SCREEN, [])).toEqual({ kind: 'pendingFirst' });
    open.see([PANEL]);
    expect(open.resolve(FIRST_SCREEN, [PANEL])).toEqual(window('102'));
  });

  it('fails a call that names a window the listing lacks', () => {
    const { open } = openWindows();
    open.see([MAIN]);
    expect(() => open.resolve('102', [MAIN])).toThrow(expect.objectContaining({ code: 'ACTION_FAILED', message: 'the screen has closed; context.screens() lists the open ones' }));
  });

  it('keeps the first window closed while another is open, until the app has none', () => {
    const { open } = openWindows();
    open.see([MAIN, PANEL]);
    open.see([PANEL]);
    expect(open.firstId).toBeUndefined();
    expect(() => open.resolve(FIRST_SCREEN, [PANEL])).toThrow(expect.objectContaining({ code: 'ACTION_FAILED', message: 'the first screen, the one `screen` stays on, has closed; context.screens() lists the open ones' }));
    open.see([]);
    expect(open.resolve(FIRST_SCREEN, [])).toEqual({ kind: 'pendingFirst' });
    open.see([{ id: '103' }]);
    expect(open.firstId).toBe('103');
  });

  it('takes the next window for the first once the first closed with only an unreadable window left', () => {
    const { screen, open } = openWindows();
    const helper: RawWindow = { id: '60', accessible: false };
    open.see([MAIN, helper]);
    open.see([helper]);
    expect(open.resolve(FIRST_SCREEN, [helper])).toEqual({ kind: 'pendingFirst' });
    open.see([helper, PANEL]);
    expect(open.resolve(FIRST_SCREEN, [helper, PANEL])).toEqual(window('102'));

    // A locked screen lists the windows as unreadable: the first stays closed while another was open beside it.
    open.see([helper, PANEL, { id: '103' }]);
    open.see([helper, { id: '103' }]);
    screen.locked = true;
    open.see([helper, { id: '103', accessible: false }]);
    screen.locked = false;
    expect(() => open.resolve(FIRST_SCREEN, [helper, { id: '103' }])).toThrow(expect.objectContaining({ code: 'ACTION_FAILED' }));
  });

  it('does not take the empty listing of a locked screen for windows that closed', () => {
    const { open, screen } = openWindows();
    open.see([MAIN, PANEL]);
    screen.locked = true;
    open.see([]);
    expect(open.firstId).toBe('101');
    for (const named of [FIRST_SCREEN, '102']) {
      expect(() => open.resolve(named, [])).toThrow(expect.objectContaining({ code: 'ENGINE_FAILURE', retryable: false, message: expect.stringMatching(/screen is locked, so no window of Form/) }));
    }
    // A call that names no screen is not the listing's to refuse.
    expect(open.resolve(undefined, [])).toEqual(ACTIVE);
    screen.locked = false;
    open.see([PANEL, MAIN]);
    expect(open.inOrder([PANEL, MAIN]).map(({ id }) => id)).toEqual(['101', '102']);
  });

  it('forgets the windows after a reset', () => {
    const { open } = openWindows();
    open.see([MAIN, PANEL]);
    open.reset();
    expect(open.firstId).toBeUndefined();
    open.see([PANEL]);
    expect(open.firstId).toBe('102');
  });
});

describe('PointWindows', () => {
  it('keeps the window of a call that names no screen apart from the windows calls named', () => {
    const points = new PointWindows();
    points.taken(ACTIVE, { id: '101', sheet: undefined });
    points.taken(window('102'), { id: '102', sheet: 'sheet-1' });
    expect(points.observed(ACTIVE)).toEqual({ id: '101', sheet: undefined });
    expect(points.observed(window('102'))).toEqual({ id: '102', sheet: 'sheet-1' });
    expect(points.observed(window('101'))).toBeUndefined();
    expect(points.observed({ kind: 'pendingFirst' })).toBeUndefined();
  });

  it('forgets the active window on a read that found none, and keeps a named one', () => {
    const points = new PointWindows();
    points.taken(ACTIVE, { id: '101', sheet: undefined });
    points.taken(window('102'), { id: '102', sheet: undefined });
    points.taken(ACTIVE, undefined);
    points.taken(window('102'), undefined);
    expect(points.observed(ACTIVE)).toBeUndefined();
    expect(points.observed(window('102'))).toEqual({ id: '102', sheet: undefined });
  });

  it('forgets the active window alone, the windows a listing no longer has, and all of them', () => {
    const points = new PointWindows();
    points.taken(ACTIVE, { id: '101', sheet: undefined });
    points.taken(window('102'), { id: '102', sheet: undefined });
    points.taken(window('103'), { id: '103', sheet: undefined });
    points.forgetActive();
    expect(points.observed(ACTIVE)).toBeUndefined();
    points.keep(new Set(['102']));
    expect(points.observed(window('102'))).toBeDefined();
    expect(points.observed(window('103'))).toBeUndefined();
    points.taken(ACTIVE, { id: '101', sheet: undefined });
    points.clear();
    expect(points.observed(ACTIVE)).toBeUndefined();
    expect(points.observed(window('102'))).toBeUndefined();
  });
});
