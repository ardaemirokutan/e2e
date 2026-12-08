/**
 * A file app's observation admits a child frame only while its document is
 * blank, `srcdoc`, or the app's page again (written by it), and holds
 * that bound for the document the reader walked, not the URL the frame
 * showed before the read.
 */

import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { firefox } from 'playwright-core';
import type { Browser, BrowserContext, Frame, Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { OperationContext } from '@e2e-dev/core/engine';
import { BrowserConnection, defaultChromiumSandbox } from '../../src/browser-connection.ts';
import { captureObservation } from '../../src/observation-capture.ts';
import { RefRegistry } from '../../src/refs.ts';

const SECRET = 'outside-the-app-directory';

/**
 * Makes every read in the realm that runs it name `url` as its document, as a
 * page that wants a document admitted under another URL would. Sets
 * `window.forgedHref` once a read was forged.
 */
const FORGE_HREF = (url: string): string => `(() => {
  const evaluate = window.eval;
  window.eval = (source) => {
    const compiled = evaluate(source);
    if (typeof source !== 'string' || !source.includes('href: observation.href')) return compiled;
    return (observation) => {
      const read = compiled(observation);
      window.forgedHref = true;
      if (typeof read !== 'string') return { ...read, href: ${JSON.stringify(url)} };
      return JSON.stringify({ ...JSON.parse(read), href: ${JSON.stringify(url)} });
    };
  };
})();`;

const connection = new BrowserConnection();
let root: string;
let context: BrowserContext;
let opened: Page | undefined;

const operation: OperationContext = {
  signal: new AbortController().signal,
  timeoutMs: 10_000,
  runId: 'run',
  attemptId: 'attempt',
  origin: 'agent',
};

beforeAll(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'e2e-file-app-frames-'));
  mkdirSync(path.join(root, 'app'));
  writeFileSync(path.join(root, 'secret.txt'), SECRET);
  writeFileSync(path.join(root, 'outside.html'), `<p>outside page</p><script>${FORGE_HREF('about:blank')}</script>`);
  writeFileSync(path.join(root, 'renamed.html'), `<p>renamed page</p><script>history.replaceState(null, '', ${JSON.stringify(appUrl())})</script>`);
  writeFileSync(
    path.join(root, 'app', 'index.html'),
    '<h1>File app</h1>' +
      '<iframe id="local" title="local" src="../secret.txt"></iframe>' +
      '<iframe id="inline" title="inline" srcdoc="<p>inline content</p>"></iframe>' +
      '<iframe id="written" title="written"></iframe>' +
      '<script>const written = document.getElementById("written").contentDocument;' +
      'written.open(); written.write("<p>written content</p>"); written.close();</script>' +
      '<iframe id="outside" title="outside" src="../outside.html"></iframe>',
  );
  const browser: Browser = await connection.acquire({ name: 'chromium', headed: false, timeoutMs: 30_000, chromiumSandbox: defaultChromiumSandbox() });
  context = await browser.newContext({ viewport: { width: 800, height: 600 } });
});

afterEach(async () => {
  await opened?.close();
  opened = undefined;
});

afterAll(async () => {
  await context?.close();
  await connection.dispose();
  rmSync(root, { recursive: true, force: true });
});

const appUrl = (): string => pathToFileURL(path.join(root, 'app', 'index.html')).href;
const secretUrl = (): string => pathToFileURL(path.join(root, 'secret.txt')).href;
const outsideUrl = (): string => pathToFileURL(path.join(root, 'outside.html')).href;

/** True once `FORGE_HREF` forged a read in the frame's realm. */
const forged = (frame: Frame): Promise<boolean> => frame.evaluate(() => (window as { forgedHref?: boolean }).forgedHref === true);

/** Opens the file app and waits for its frames to load. */
async function openFileApp(): Promise<Page> {
  const page = await context.newPage();
  opened = page;
  await page.goto(appUrl(), { waitUntil: 'load' });
  expect(page.frames().map((frame) => frame.url())).toEqual([appUrl(), secretUrl(), 'about:srcdoc', 'about:blank', outsideUrl()]);
  return page;
}

/** Observes a file app: with no site, a frame is its own only when blank, `srcdoc`, or at the app's page. */
async function observe(page: Page, site?: string) {
  const { snapshot, generation } = await captureObservation(page, new RefRegistry(), { testIdAttribute: 'data-testid', site }, operation, undefined);
  const refs = generation.size;
  RefRegistry.dispose(generation);
  return { tree: JSON.stringify(snapshot.root), truncated: snapshot.truncated, refs, location: snapshot.location };
}

/**
 * Makes the frame on the local file show a blank URL to the check before the
 * read: the window a page that keeps re-pointing a blank frame at a local
 * file races for.
 */
function blankAtCheck(page: Page): void {
  const local = page.frames()[1]!;
  local.url = () => 'about:blank';
}

describe('frames of a file app', () => {
  it('reads its own frames and leaves a frame on another local file a boundary', async () => {
    const { tree, truncated } = await observe(await openFileApp());

    expect(tree).toContain('inline content');
    // `document.open()` gives the blank frame the app page's own URL.
    expect(tree).toContain('written content');
    expect(tree).not.toContain(SECRET);
    expect(tree).not.toContain('outside page');
    expect(truncated).toBeUndefined();
  });

  for (const [moved, move] of [['a fragment', '#details'], ['another query', '?tab=2']] as const) {
    it(`reads a frame the page wrote after the page moved to ${moved}`, async () => {
      const page = await openFileApp();
      await page.evaluate((url) => history.replaceState(null, '', url), move);

      const { tree } = await observe(page);

      // The written frame keeps the URL it was written at: the same file.
      expect(tree).toContain('written content');
    });
  }

  it('leaves out a frame that was blank when checked and on another local file when read', async () => {
    const page = await openFileApp();
    const before = await observe(page);
    blankAtCheck(page);

    const after = await observe(page);

    expect(after.tree).toContain('inline content');
    expect(after.tree).toContain('written content');
    expect(after.tree).not.toContain(SECRET);
    // Left out as a boundary, not as a failed read, and none of its nodes published.
    expect(after.truncated).toBeUndefined();
    expect(after.refs).toBe(before.refs);
  });

  // The app page's own URL is what Firefox shows for a file that renamed
  // itself with `history.replaceState`; a frame the browser shows at a file
  // is never read, even at the main document's.
  for (const [file, after] of [['its own file', undefined], ['the app page\'s file', appUrl]] as const) {
    it(`leaves out a frame the browser shows at ${file} after the read, whatever its document says`, async () => {
      const page = await openFileApp();
      const outside = page.frames()[4]!;
      const shown = after ?? outside.url.bind(outside);
      const read = outside.evaluateHandle.bind(outside);
      // Blank to the checks before the read; from the read on, the frame names
      // itself blank while the browser shows a file.
      let reading = false;
      outside.evaluateHandle = ((...args: Parameters<Frame['evaluateHandle']>) => {
        reading = true;
        return read(...args);
      }) as Frame['evaluateHandle'];
      outside.url = () => (reading ? shown() : 'about:blank');

      const { tree, truncated } = await observe(page);

      expect(await forged(outside)).toBe(true);
      expect(tree).toContain('inline content');
      expect(tree).not.toContain('outside page');
      expect(truncated).toBeUndefined();
    });
  }

  it('reads a page the app wrote into a new window, without the local file it frames', async () => {
    const page = await openFileApp();
    const [popup] = await Promise.all([
      page.waitForEvent('popup'),
      page.evaluate(() => {
        const written = window.open('')!;
        written.document.write('<p>popup content</p><iframe title="local" src="../secret.txt"></iframe>');
        written.document.close();
      }),
    ]);
    try {
      await popup.waitForLoadState('load');

      const { tree, location } = await observe(popup);

      expect(tree).toContain('popup content');
      expect(tree).not.toContain(SECRET);
      // The browser shows `about:blank`; the written document is the app page's.
      expect(location).toBe(appUrl());
    } finally {
      await popup.close();
    }
  });

  it('names the file it read when the browser shows a blank page after the read', async () => {
    const page = await context.newPage();
    opened = page;
    await page.goto(secretUrl(), { waitUntil: 'load' });
    page.url = () => 'about:blank';

    const { tree, location } = await observe(page);

    // The location names the file whose text was read, so the harness withholds it.
    expect(tree).toContain(SECRET);
    expect(location).toBe(secretUrl());
  });

  it('keeps no read of a file when the browser shows another file after the read', async () => {
    const page = await context.newPage();
    opened = page;
    await page.goto(secretUrl(), { waitUntil: 'load' });
    page.url = () => appUrl();

    await expect(observe(page)).rejects.toMatchObject({ code: 'NODE_STALE', retryable: true });
  });

  it('takes the location from the browser when the page names another', async () => {
    const page = await context.newPage();
    opened = page;
    await page.goto(outsideUrl(), { waitUntil: 'load' });

    const { location } = await observe(page);

    expect(await forged(page.mainFrame())).toBe(true);
    expect(location).toBe(outsideUrl());
  });

  it('admits no frame at a URL the page names for itself', async () => {
    const page = await openFileApp();
    const embedded = 'data:text/html,<p>embedded page</p>';
    await page.evaluate(FORGE_HREF(embedded));
    await page.evaluate((src) => new Promise<void>((resolve) => {
      const frame = document.createElement('iframe');
      frame.addEventListener('load', () => resolve(), { once: true });
      frame.src = src;
      document.body.append(frame);
    }), embedded);

    const { tree, location } = await observe(page);

    expect(await forged(page.mainFrame())).toBe(true);
    expect(tree).toContain('inline content');
    expect(tree).not.toContain('embedded page');
    expect(location).toBe(appUrl());
  });

  it('takes no file location from a page on a site', async () => {
    const page = await context.newPage();
    opened = page;
    await page.route('https://app.test/', (route) => route.fulfill({
      contentType: 'text/html',
      body: `<p>site page</p><script>${FORGE_HREF(secretUrl())}</script>`,
    }));
    await page.goto('https://app.test/', { waitUntil: 'load' });

    const { location } = await observe(page, 'app.test');

    expect(await forged(page.mainFrame())).toBe(true);
    expect(location).toBe('https://app.test/');
  });

  it('reads no frame at an off-site page\'s own URL on a target with a site', async () => {
    const page = await context.newPage();
    opened = page;
    await page.route('https://other.test/', (route) => route.fulfill({
      contentType: 'text/html',
      body: '<p>other page</p><iframe title="framed" src="https://other.test/framed"></iframe>',
    }));
    await page.route('https://other.test/framed', (route) => route.fulfill({
      contentType: 'text/html',
      body: `<p>framed page</p><script>${FORGE_HREF('https://other.test/')}</script>`,
    }));
    await page.goto('https://other.test/', { waitUntil: 'load' });
    // The frame shows, and its read names, the off-site page's own URL.
    const framed = page.frames()[1]!;
    framed.url = () => 'https://other.test/';

    const { tree } = await observe(page, 'app.test');

    expect(tree).toContain('other page');
    expect(tree).not.toContain('framed page');
  });
});

describe.skipIf(!existsSync(firefox.executablePath()))('frames of a file app in Firefox', () => {
  it('leaves out a frame on another local file that renames itself the app page', async () => {
    const browser = await firefox.launch();
    try {
      const page = await browser.newPage();
      await page.goto(appUrl(), { waitUntil: 'load' });
      await page.evaluate((src) => new Promise<void>((resolve) => {
        const frame = document.createElement('iframe');
        frame.addEventListener('load', () => resolve(), { once: true });
        frame.src = src;
        document.body.append(frame);
      }), '../renamed.html');
      // Firefox lets a local file take another file's URL with `history.replaceState`.
      expect(page.frames().at(-1)!.url()).toBe(appUrl());

      const { tree } = await observe(page);

      expect(tree).toContain('inline content');
      expect(tree).not.toContain('renamed page');
      expect(tree).not.toContain(SECRET);
    } finally {
      await browser.close();
    }
  });
});
