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
});

afterAll(async () => {
  await context?.close();
  await connection.dispose();
  rmSync(root, { recursive: true, force: true });
});

/** Opens the file app and waits for both frames to load. */
async function openFileApp(): Promise<Page> {
  const page = await context.newPage();
  opened = page;
  await page.goto(pathToFileURL(path.join(root, 'app', 'index.html')).href, { waitUntil: 'load' });
  expect(page.frames().map((frame) => frame.url())).toEqual([
    pathToFileURL(path.join(root, 'app', 'index.html')).href,
    pathToFileURL(path.join(root, 'secret.txt')).href,
    'about:srcdoc',
    'about:blank',
  ]);
  return page;
}

/** Observes a file app: with no site, a frame is its own only when blank, `srcdoc`, or an enclosing document. */
async function observe(page: Page): Promise<string> {
  const { snapshot, generation } = await captureObservation(page, new RefRegistry(), { testIdAttribute: 'data-testid', site: undefined }, operation, undefined);
  RefRegistry.dispose(generation);
  return JSON.stringify(snapshot.root);
}

describe('frames of a file app', () => {
  it('reads its own frames and leaves a frame on another local file a boundary', async () => {
    const tree = await observe(await openFileApp());

    expect(tree).toContain('inline content');
    // `document.open()` gives the blank frame the app page's own URL.
    expect(tree).toContain('written content');
    expect(tree).not.toContain(SECRET);
  });

  it('leaves out a frame that was blank when checked and on another local file when read', async () => {
    const page = await openFileApp();
    // The frame showed a blank document when its URL was checked and then
    // committed the local file before the read: the window a page that
    // keeps re-pointing a blank frame races for.
    const local = page.frames()[1]!;
    local.url = () => 'about:blank';

    const tree = await observe(page);

    expect(tree).toContain('inline content');
    expect(tree).toContain('written content');
    expect(tree).not.toContain(SECRET);
  });
});
