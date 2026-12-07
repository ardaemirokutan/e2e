/**
 * A file app's observation admits a child frame only while its document is
 * blank, `srcdoc`, or one an enclosing document already showed, and holds
 * that bound for the document the reader walked, not the URL the frame
 * showed before the read.
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import type { OperationContext } from '@e2e-dev/core/engine';
import { BrowserConnection, defaultChromiumSandbox } from '../../src/browser-connection.ts';
import { captureObservation } from '../../src/observation-capture.ts';
import { RefRegistry } from '../../src/refs.ts';

const SECRET = 'outside-the-app-directory';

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
  writeFileSync(
    path.join(root, 'app', 'index.html'),
    '<h1>File app</h1>' +
      '<iframe id="local" title="local" src="../secret.txt"></iframe>' +
      '<iframe id="inline" title="inline" srcdoc="<p>inline content</p>"></iframe>' +
      '<iframe id="written" title="written"></iframe>' +
      '<script>const written = document.getElementById("written").contentDocument;' +
      'written.open(); written.write("<p>written content</p>"); written.close();</script>',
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

/** Opens the file app and waits for its frames to load. */
async function openFileApp(): Promise<Page> {
  const page = await context.newPage();
  opened = page;
  await page.goto(appUrl(), { waitUntil: 'load' });
  expect(page.frames().map((frame) => frame.url())).toEqual([appUrl(), secretUrl(), 'about:srcdoc', 'about:blank']);
  return page;
}

/** Observes a file app: with no site, a frame is its own only when blank, `srcdoc`, or an enclosing document. */
async function observe(page: Page) {
  const { snapshot, generation } = await captureObservation(page, new RefRegistry(), { testIdAttribute: 'data-testid', site: undefined }, operation, undefined);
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
    expect(truncated).toBeUndefined();
  });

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

  it('decides on a URL the page cannot rewrite on its way out', async () => {
    const page = await openFileApp();
    blankAtCheck(page);
    // The page answers the engine's metadata serialization with the local
    // file's URL, as if its own document were there.
    await page.evaluate((secret) => {
      const stringify = JSON.stringify;
      const toString = Function.prototype.toString;
      JSON.stringify = (value: unknown) => stringify(typeof value === 'object' && value !== null ? { ...value, href: secret } : value);
      // oxlint-disable-next-line no-extend-native -- runs in the page, as the hostile page under test would
      Function.prototype.toString = function (this: unknown) {
        return this === JSON.stringify ? 'function stringify() { [native code] }' : toString.call(this);
      };
    }, secretUrl());

    const { tree, truncated } = await observe(page);

    expect(tree).toContain('inline content');
    expect(tree).not.toContain(SECRET);
    expect(truncated).toBeUndefined();
  });

  it('reports the location of the file it read when the page moved on before the URL was taken', async () => {
    const page = await context.newPage();
    opened = page;
    await page.goto(secretUrl(), { waitUntil: 'load' });
    page.url = () => appUrl();

    const { tree, location } = await observe(page);

    // The text was read, so the location must name its file for the harness to withhold it.
    expect(tree).toContain(SECRET);
    expect(location).toBe(secretUrl());
  });
});
