/**
 * The wire types of the in-page semantic reader and the document walk
 * assembled from its source for page.evaluate. The reader itself lives in
 * `in-page/read-semantics.ts`; it is serialized into the page, so the page
 * function here is built from its source with `new Function` and stays free
 * of module-scope captures. The web engine's locator reads run it inside its
 * selector engines (`read-selector.ts`, `label-selector.ts`).
 */

import { readSemanticsFunction } from './in-page/read-semantics.ts';

/**
 * The one definition of a secure field.
 *
 * It is a selector rather than a predicate because it has to be applied from
 * two sides that cannot share code: the in-page reader matches elements
 * against it to mark nodes `secure`, and the engine hands the same string to
 * the screenshot masker. One string means the tree's redaction and the image's
 * redaction cannot describe different sets of elements, which is what the
 * runner's pixel-clearance check relies on.
 */
export const SECURE_FIELD_SELECTOR = 'input[type="password" i]';

/** The `Symbol.for` key an engine passes as a read's `registry`, and resolves node ids under. */
export const REGISTRY_KEY = 'e2e.dom.refs';

export interface RawNodeData {
  role: string | null;
  name: string | null;
  /**
   * Every label a person or a tool may call this control by: its `aria-label`,
   * each `aria-labelledby` target, and each associated `<label>`, read as an
   * accessible name (aria-hidden dropped). Null for a node with none. An exact
   * label query matches any one of them, as Playwright's `getByLabel` does,
   * rather than the combined or overridden `name`.
   */
  labels: string[] | null;
  text: string | null;
  value: string | null;
  /** Text selected inside the focused field or editing host; null when unfocused, collapsed, or secure. */
  selection: string | null;
  inputPurpose: 'username' | 'password' | 'one-time-code' | 'generic-secret' | 'none';
  states: {
    checked: boolean | null;
    disabled: boolean;
    selected: boolean | null;
    expanded: boolean | null;
    pressed: boolean | null;
    focused: boolean;
    hidden: boolean;
    secure: boolean;
    /** Read-only, as Playwright's `getReadonly` decides; null on a node that cannot be read-only. */
    readonly: boolean | null;
    /** Whether the element holds nothing, as Playwright's `toBeEmpty` reads it; null in a tree read and on a secure field. */
    empty: boolean | null;
  };
  /** A heading's level: the digit of `h1` through `h6`, else `aria-level`. A list item's, row's, or tree item's `aria-level`. Null for anything else. */
  level: number | null;
  attributes: Record<string, string>;
  /** Value of the project's test-id attribute, when the element carries one. */
  testId: string | null;
  /** The element's box in its document's viewport; null when it lays out no box (`display: none`). */
  rect: { x: number; y: number; width: number; height: number } | null;
  /** The element's padding-box corner in the same viewport, when a border puts it past `rect`'s; null otherwise. */
  origin: { x: number; y: number } | null;
}

/** Where an iframe's content box, the box its document's viewport fills, sits inside its border box. */
export interface FrameInset {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** One observed node plus its position in the flattened depth-first tree. */
export interface RawObservedNode extends RawNodeData {
  /** Index of the nearest included ancestor, or -1 for the root. */
  parent: number;
  /** Unique CSS selector of this `<iframe>` element; set only for iframes. */
  frameSelector?: string;
  /** This iframe's index into the read's `frames`; set only for iframes of a registry read. */
  frame?: number;
  /** Where this iframe's content box sits inside its border box (`rect`); set only for iframes. */
  frameInset?: FrameInset;
  /** Under `aria-hidden`, so out of the accessibility tree though it may paint; set only in an `all` read. */
  ariaHidden?: true;
}

interface ObservedDocument {
  nodes: RawObservedNode[];
  /** True when the node budget stopped the walk before the document was read whole. */
  truncated: boolean;
  /**
   * Node ids positionally aligned with `nodes`. An id is stamped on the element
   * the first time an observation includes it and read back on every later
   * one, so the same element keeps the same id for as long as it lives in the
   * document: two looks at an unchanged screen name its nodes identically, and
   * an update can list exactly what changed. A re-created element (a framework
   * re-mount, a new document) is a new node and gets a fresh id.
   */
  ids: string[];
}

/** One walked document, for an engine that holds element handles. */
export interface HandleObservation extends ObservedDocument {
  /** Live element handles positionally aligned with `nodes`. */
  elements: Element[];
}

/** One walked document, for an engine that addresses a node by its id: the read kept the elements in the registry. */
export interface RegistryObservation extends ObservedDocument {
  /** Each listed iframe's window, by `RawObservedNode.frame`. */
  frames: (Window | null)[];
}

export type RawObservation = HandleObservation | RegistryObservation;

export type SemanticMode =
  | { kind: 'node' }
  /** The element's `states.hidden` alone, for the `visible` narrowing a selector engine applies. */
  | { kind: 'hidden' }
  /** An iframe element's `FrameInset` alone, for an engine that reached the frame without reading the document around it. */
  | { kind: 'frameInset' }
  | {
      kind: 'tree';
      maxNodes: number;
      /**
       * First numeric id available to nodes seen for the first time. The caller
       * reserves maxNodes ids before execution, so an abandoned reader cannot
       * collide with later captures or locator resolution.
       */
      idSeed: number;
      /** Cuts each node's name at this length; the caller owns the contract value. */
      nameLimit: number;
      /** Cuts each node's text at this length; the caller owns the contract value. */
      textLimit: number;
    }
  /** Every element under the root, hidden ones too, each read as `node` reads it, for locator resolution. */
  | {
      kind: 'all';
      maxNodes: number;
      idSeed: number;
    };

/** Result of one read, selected by the mode discriminant and by whether the read named a registry. */
export type SemanticResult<Mode extends SemanticMode, Registry extends string | undefined = undefined> = Mode extends { kind: 'node' }
  ? RawNodeData
  : Mode extends { kind: 'hidden' }
    ? boolean
    : Mode extends { kind: 'frameInset' }
      ? FrameInset
      : Registry extends string
        ? RegistryObservation
        : HandleObservation;

/** Options for one document's tree walk. */
interface TreeReadOptions {
  readonly testIdAttribute: string;
  readonly secureFieldSelector: string;
  readonly mode: Extract<SemanticMode, { kind: 'tree' }>;
}

/**
 * One walked document with the URL of the document the walk read. It has no
 * prototype, so a `then` the page puts on `Object.prototype` does not make it
 * a thenable Playwright would hand to the page.
 */
interface DocumentObservation extends HandleObservation {
  /**
   * `location.href` of the document read, taken in the same call as the walk.
   * A frame can navigate between a caller's check of its URL and the read, so
   * this, not the frame's URL before the read, says whose content `nodes` is.
   */
  href: string;
}

/**
 * Walks a whole document from its root element in one in-page call. Built
 * from the reader's source, so the caller
 * evaluates it directly on a page or frame instead of first resolving a
 * `:root` locator - one fewer protocol round trip per document per capture.
 */
export const readDocumentSemanticsFunction = new Function(
  'options',
  `return { __proto__: null, ...(${readSemanticsFunction.toString()})(document.documentElement, options), href: location.href };`,
) as (options: TreeReadOptions) => DocumentObservation;
