/**
 * Semantic tree capture for one observation: the in-page walk, nested-document
 * stitching, and element-handle bookkeeping the surface keeps per generation.
 */

import type { Frame } from 'playwright-core';
import {
  EngineError,
  sameSite,
  OBSERVED_NAME_LIMIT,
  OBSERVED_TEXT_LIMIT,
  type SemanticNode,
} from '@e2e-dev/core/engine';
import {
  assembleTree,
  readDocumentSemanticsFunction,
  SECURE_FIELD_SELECTOR,
  type FrameChild,
} from '@e2e-dev/dom';
import { CaptureScope } from './capture-scope.ts';
import { ElementList } from './element-list.ts';
import { hasReadableDocument } from './frame-document.ts';
import type { ListedTarget } from './refs.ts';

/**
 * The id of every observation's root: the main document's element under one
 * id the engine mints, stable across observations and navigations, so the
 * harness can address the viewport (`perform(root, swipe)`) from an earlier
 * observation. Outside the `n<number>` space stamped ids and located ids share.
 */
export const ROOT_NODE_ID = 'root';

/** Nested iframe capture depth; deeper frames stay boundary nodes. */
const MAX_FRAME_DEPTH = 4;

/** Budget for capturing the main document, still capped by the observation deadline. */
const DOCUMENT_CAPTURE_TIMEOUT_MS = 15_000;

/**
 * Budget for capturing one child document. A stalled frame (ads, trackers)
 * must cost an observation a moment, not the context default timeout.
 */
const FRAME_CAPTURE_TIMEOUT_MS = 3_000;

/** A page or frame: anything one document's reader can be evaluated on, with the URL the browser shows for it. */
export type DocumentHost = Pick<Frame, 'evaluateHandle' | 'url'>;

/** What one capture needs from the surface that owns the generation. */
export interface CaptureDeps {
  readonly testIdAttribute: string;
  /** The app's site; a child frame off it stays a boundary node. Undefined (a file app) admits only blank and `srcdoc` frames, and one at the main document. */
  readonly site: string | undefined;
  /** Reserves a disjoint range before the reader can stamp any element, including on timeout. */
  reserveIds(count: number): number;
  /** Publishes one observed node under its id in the generation being built. */
  commit(id: string, target: ListedTarget): void;
}

export interface CaptureOptions {
  /** Enclosing frame selectors, outermost first; empty for the main document. */
  readonly framePath: readonly string[];
  /**
   * The main document's URL without its fragment, when the browser showed
   * the same URL after its read; unset for the main document itself. A
   * frame at it shows content already observed: a blank frame the page
   * filled with `document.open()` takes the URL of the page that wrote it.
   * Every other URL a frame below the main document can name is on the site
   * already.
   */
  readonly mainDocument?: string;
  /** Remaining node budget shared across every document of the observation. */
  readonly budget: number;
  /**
   * Absolute time (epoch ms) by which the whole observation must be done.
   * Every document's budget is derived from what remains of it, so the
   * documents of one observation can never sum past the operation's budget.
   */
  readonly deadline: number;
  readonly signal: AbortSignal;
}

/** One document's tree with what the capture knows about its completeness. */
export interface CapturedDocument {
  readonly tree: SemanticNode;
  /** Nodes captured across this document and every child document stitched in. */
  readonly nodeCount: number;
  /**
   * True when nodes on screen are missing from `tree`: the node budget cut
   * the walk short in this document or a child, or an on-site child frame's
   * document was not read (no budget or time left, past the depth limit, or
   * its capture failed). Off-site frames are left out by design and never
   * count.
   */
  readonly truncated: boolean;
  /**
   * `location.href` of the document the reader walked, taken in the same
   * in-page call. For the main document the browser still showed it after
   * the read, so this is the observation's location.
   */
  readonly href: string;
}

/** One observed node awaiting publication once its document captured successfully. */
type StagedRef = readonly [id: string, target: ListedTarget];

/**
 * A child frame's read found a document off the app's site: the frame
 * navigated after its URL was checked. Thrown before any of the document's
 * nodes are staged, so nothing of it is published or stitched in.
 */
class OffSiteDocument extends Error {}

/**
 * Captures one document's semantic tree, then descends into each observed
 * iframe boundary node via its content frame and stitches the child
 * document under it. Frame capture is best-effort: a detached or unloaded
 * frame leaves its boundary node childless rather than failing the
 * observation. The node budget is shared across all documents.
 */
export async function captureDocument(
  deps: CaptureDeps,
  host: DocumentHost,
  options: CaptureOptions,
): Promise<CapturedDocument> {
  const { framePath, mainDocument, budget, signal } = options;
  const cap = framePath.length === 0 ? DOCUMENT_CAPTURE_TIMEOUT_MS : FRAME_CAPTURE_TIMEOUT_MS;
  const deadline = Math.min(options.deadline, Date.now() + cap);
  const scope = new CaptureScope(deadline, signal);
  // A child document's handles are published only once it captured whole; a
  // frame that fails midway leaves no reachable ids behind.
  const staged: StagedRef[] = [];
  const accepted = new Map<ElementList, boolean>();
  const stage = (id: string, target: ListedTarget): void => {
    let owned = accepted.get(target.list);
    if (owned === undefined) {
      owned = scope.own(target.list.handle);
      accepted.set(target.list, owned);
    }
    if (owned) staged.push([id, target]);
  };
  return scope.run(async () => {
    const captured = await captureInto(deps, scope, stage, host, { framePath, mainDocument, budget, signal });
    scope.check();
    for (const [id, target] of staged) {
      deps.commit(id, target);
      scope.release(target.list.handle);
    }
    return captured;
  });
}

/** Reads one document and stages its child documents under the same capture owner. */
async function captureInto(
  deps: CaptureDeps,
  scope: CaptureScope,
  stage: (id: string, target: ListedTarget) => void,
  host: DocumentHost,
  { framePath, mainDocument, budget, signal }: Pick<CaptureOptions, 'framePath' | 'budget' | 'signal'> & { readonly mainDocument: string | undefined },
): Promise<CapturedDocument> {
  const captured = await scope.read(() => host.evaluateHandle(readDocumentSemanticsFunction, {
    testIdAttribute: deps.testIdAttribute,
    secureFieldSelector: SECURE_FIELD_SELECTOR,
    mode: {
      kind: 'tree' as const,
      maxNodes: budget,
      idSeed: deps.reserveIds(budget),
      nameLimit: OBSERVED_NAME_LIMIT,
      textLimit: OBSERVED_TEXT_LIMIT,
    },
  }), (handle) => scope.own(handle));
  // Property handles would keep earlier captures alive after their parent is disposed.
  // The metadata is JSON data. Sending one string avoids Playwright recursively
  // encoding every field of every node across the protocol.
  // The document's URL decides what may be read, so it comes back as a
  // primitive of its own rather than through a serializer the page can
  // replace. It is still the answer of the document's own realm.
  const [metadata, href] = await Promise.all([scope.read(() => captured.evaluate((observation) => {
    const data = { nodes: observation.nodes, ids: observation.ids, truncated: observation.truncated };
    // Application serializers may transform valid metadata as well as throw.
    // Keep Playwright's structured transfer when the page changes JSON behavior.
    try {
      if (
        typeof JSON.stringify === 'function' &&
        /^function stringify\(\)\s*\{\s*\[native code\]\s*\}$/.test(Function.prototype.toString.call(JSON.stringify)) &&
        !('toJSON' in Object.prototype) &&
        !('toJSON' in Array.prototype)
      ) return JSON.stringify(data);
    } catch {
      // A page can also replace the intrinsics used to detect its serializer.
    }
    return data;
  })), scope.read(() => captured.evaluate((observation) => observation.href))]);
  const decoded = typeof metadata === 'string'
    // oxlint-disable-next-line e2e/no-unchecked-json -- page-reported metadata, as unchecked as the structured branch; only the ids and nodes alignment below is checked
    ? JSON.parse(metadata) as Omit<ReturnType<typeof readDocumentSemanticsFunction>, 'elements' | 'href'>
    : metadata;
  const { nodes, ids, truncated: walkTruncated } = decoded;
  // The frame was admitted by the URL it showed before the read, and can
  // navigate between that check and the read (a blank frame a file app
  // points at another local file). The reader names the document it walked,
  // in the same call, so the bound holds for what was read. A document on
  // another file is a realm of its own the app's page cannot script, so its
  // answer is its own.
  if (typeof href !== 'string') throw new EngineError('ENGINE_FAILURE', 'observation names no document', { retryable: false });
  if (framePath.length > 0 && !admitsFrame(href, deps.site, mainDocument)) throw new OffSiteDocument();
  // The page can navigate between the read and any later look at its URL,
  // and can make its own realm answer any URL. The read stands only when
  // the browser shows its document after it: at the same URL, or at
  // `about:blank`, which Chromium keeps for a document the page wrote (whose
  // own URL is the writer's). Only a URL the browser shows vouches for
  // frames at it.
  const shown = framePath.length === 0 ? withoutFragment(host.url()) : undefined;
  if (shown !== undefined && shown !== withoutFragment(href) && shown !== 'about:blank') {
    throw new EngineError('NODE_STALE', 'the page navigated while it was read', { retryable: true });
  }
  const main = framePath.length > 0 ? mainDocument : shown === withoutFragment(href) ? shown : undefined;
  if (!Array.isArray(ids) || ids.length !== nodes.length) {
    throw new EngineError('ENGINE_FAILURE', 'observation ids do not align with its nodes', {
      retryable: false,
    });
  }
  // The main document's element is the observation root, under the minted
  // id rather than the one stamped on it: a new document stamps a new
  // number, the root's id must not change with it.
  if (framePath.length === 0 && ids.length > 0) ids[0] = ROOT_NODE_ID;
  const elementsHandle = await scope.read(() => captured.getProperty('elements'), (handle) => scope.own(handle));
  const list = new ElementList(elementsHandle);
  ids.forEach((id, index) => stage(id as string, { kind: 'listed', list, index }));
  let nodeCount = nodes.length;
  let truncated = walkTruncated === true;
  const frameChildren = new Map<number, FrameChild>();
  for (let index = 0; index < nodes.length; index += 1) {
    const { frameSelector: selector, frameInset: inset } = nodes[index]!;
    if (selector === undefined || inset === undefined) continue;
    // A frame with no document (detached, never loaded) shows nothing, so
    // nothing is missing from the tree.
    // Owned by the scope and released with it: the frame's element is read
    // here, and an action reaches it later through the list like any node.
    const element = await scope.read(() => list.fetch(index), (handle) => scope.own(handle));
    const frame = await scope.read(() => element.contentFrame().catch(() => null));
    if (frame === null) continue;
    // Only frames on the app's site enter observations. Third-party
    // frames (ads, trackers, embeds) are not the agent's to read or act
    // on - and a stalled ad frame must not tax the capture. They stay
    // boundary nodes by design, so leaving them out is not truncation.
    // This check spares the read of a frame already off the site; the read
    // checks the document it walked again (`OffSiteDocument`).
    if (!admitsFrame(frame.url(), deps.site, main)) continue;
    // A frame whose navigation has not committed shows nothing yet.
    if (!(await scope.read(() => hasReadableDocument(frame, element)))) continue;
    // From here the frame's document is content the model should see: any
    // reason it is not read (depth, budget, deadline, a failed or timed-out
    // capture) leaves the tree incomplete, and the snapshot must say so.
    if (framePath.length >= MAX_FRAME_DEPTH) {
      truncated = true;
      continue;
    }
    const remaining = budget - nodeCount;
    if (remaining <= 0 || Date.now() >= scope.deadline) {
      truncated = true;
      continue;
    }
    const child = await scope.read(() => captureDocument({ ...deps, commit: stage }, frame, {
      framePath: [...framePath, selector],
      ...(main === undefined ? {} : { mainDocument: main }),
      budget: remaining,
      deadline: scope.deadline,
      signal,
    }).catch((cause: unknown) => (cause instanceof OffSiteDocument ? 'off-site' as const : undefined)));
    // Off the site by the time it was read: a boundary like any off-site frame.
    if (child === 'off-site') continue;
    if (child === undefined) {
      truncated = true;
      continue;
    }
    frameChildren.set(index, { tree: child.tree, inset });
    nodeCount += child.nodeCount;
    truncated ||= child.truncated;
  }
  if (nodes.length === 0 || ids.length === 0) {
    // An empty document is what a navigation in flight looks like; a real page
    // always has nodes, so the capture is worth repeating.
    throw new EngineError('NODE_STALE', 'observation produced no nodes', { retryable: true });
  }
  return { tree: assembleTree(nodes, ids, framePath, frameChildren), nodeCount, truncated, href };
}

/** True when a frame document is the app's own: on its site, or the main document again (see `CaptureOptions.mainDocument`). */
function admitsFrame(url: string, site: string | undefined, mainDocument: string | undefined): boolean {
  return isOnSiteFrame(url, site) || (mainDocument !== undefined && withoutFragment(url) === mainDocument);
}

/** A URL without its fragment, which never changes the document it names. */
function withoutFragment(url: string): string {
  const hash = url.indexOf('#');
  return hash === -1 ? url : url.slice(0, hash);
}

/**
 * True when a frame document is on the app's site.
 *
 * `about:blank` and `srcdoc` documents inherit their parent's origin, so they
 * are the app's own content (consent managers, editors) and always allowed; the
 * parent frame was already admitted to be captured at all.
 *
 * A `data:` document is *not* admitted, even though its bytes are written by the
 * page that embeds it. It has an opaque origin rather than an inherited one, and
 * navigation admits only http(s) and `about:blank`.
 */
function isOnSiteFrame(url: string, site: string | undefined): boolean {
  if (url === '' || url === 'about:blank' || url === 'about:srcdoc') return true;
  if (site === undefined) return false;
  const protocol = URL.canParse(url) ? new URL(url).protocol : undefined;
  return protocol !== 'data:' && sameSite(url, site);
}
