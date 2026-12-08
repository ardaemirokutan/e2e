/**
 * The BiDi surface: one browser per worker, launched in `init`; one user
 * context per attempt, made in `startAttempt` and removed in `endAttempt`,
 * so every test starts with no cookies, storage, or tabs of an earlier one.
 * Its tabs are the attempt's top-level browsing contexts, in the order they
 * opened. A call reads and acts on the one its operation names
 * (`OperationContext.screen`), else on the one shown.
 *
 * Everything goes through the engine contract of `@e2e-dev/core/engine` and
 * WebDriver BiDi itself: the engine starts the browser and speaks the
 * protocol with no automation library between.
 */

import path from 'node:path';
import {
  Deadline,
  EngineError,
  FIRST_SCREEN,
  pollCondition,
  sleep,
  TestError,
  validateComputedStyleProperties,
  withTimeout,
  type ComputedStyleProperty,
  type ComputedStyleValues,
  type EngineAppInfo,
  type EngineAttemptContext,
  type EngineCleanupContext,
  type EngineDoctorCheck,
  type EngineDoctorInfo,
  type EngineInitInfo,
  type EngineObserveOptions,
  type EnginePrepareInfo,
  type EngineScreen,
  type EngineScreenshotOptions,
  type EngineSnapshot,
  type EngineState,
  type LocatorAction,
  type LocatorExpression,
  type NodeRef,
  type OperationContext,
  type PointerAction,
  type SemanticNode,
  type ViewportIntersection,
  type ViewportPoint,
  type ViewportSize,
} from '@e2e-dev/core/engine';
import { performAtPoint, performOnNode, pressKey, scrollTabTo, swipeTab, typeText, type ActionContext } from './actions.ts';
import { Budget, answerOr, answerWithin, withBudget } from './budget.ts';
import { screenshotFile, screenshotName, withPixels } from './capture.ts';
import { deleteCookies, storeCookies, storedCookies, type BrowserCookie } from './cookie-store.ts';
import { DialogRouter, type DialogHandler } from './dialogs.ts';
import type { LocalValue } from './evaluation.ts';
import { closedTab, invalidState, isGone, noTab, notActionable, stale, superseded, unreachable } from './errors.ts';
import { Foreground } from './foreground.ts';
import { traverseHistory } from './history.ts';
import { describeBrowser, ensureBrowser, installedExecutable, pinnedVersion } from './install/index.ts';
import { isExecutableFile } from './launch/executable.ts';
import { launchBrowser, type LaunchedBrowser } from './launch/launch.ts';
import { installPreloadScripts } from './page-lib.ts';
import { BidiError } from './protocol/connection.ts';
import { locateInTab, observeTab, type ReadContext } from './read.ts';
import { captureState, readState, restoreState } from './state.ts';
import type { ResolvedBidiOptions } from './options.ts';
import { ROOT_ID, Tab, type NodeHome } from './tab.ts';
import { NO_TAB_OPEN, TabSet } from './tab-set.ts';

/** How long launching the browser and opening its session may take. */
const LAUNCH_TIMEOUT_MS = 60_000;
/** How long the read that hands the trace an action's screen may take. */
const TRACE_READ_MS = 1_000;
/** How long a tab gets to say its document's title, as a window of `@e2e-dev/electron` does. */
const TITLE_MS = 1_000;

/** The events the surface follows, for every user context. */
const EVENTS: [string, ...string[]] = [
  'browsingContext.contextCreated',
  'browsingContext.contextDestroyed',
  'browsingContext.userPromptOpened',
  'browsingContext.navigationStarted',
  'browsingContext.load',
  'log.entryAdded',
];

export class BidiSurface {
  private projectRoot = process.cwd();
  private appInfo: EngineAppInfo = {};
  private browser: LaunchedBrowser | undefined;
  private attempt: EngineAttemptContext | undefined;
  private userContext: string | undefined;
  /** Set from an attempt's start to its end: a second start would replace the user context of the first and leave it running. */
  private inAttempt = false;
  private readonly tabs = new TabSet();
  private readonly foreground: Foreground;
  /**
   * How many tabs the engine is creating itself. The created event can come
   * before `browsingContext.create` answers, so while one is pending the
   * events wait in `heldCreations` and are judged once it answered.
   */
  private creating = 0;
  private heldCreations: { readonly context: string; readonly url: string; readonly userContext: string | undefined }[] = [];
  /** The tab being opened for a navigation that had none to go to, shared by the calls that wait for it. */
  private pendingTab: Promise<Tab> | undefined;
  /** Tabs the engine opened for itself (a restore's storage seeding): never the attempt's. */
  private readonly ownContexts = new Set<string>();
  private readonly dialogs = new DialogRouter();
  private nextId = 1;
  private artifactCounter = 0;
  private viewport: ViewportSize;
  private stopListening: (() => void)[] = [];
  /**
   * Bumped whenever the attempt's user context changes hands: an attempt's
   * start and end, and every replacement. Work that outlived its budget sees
   * a newer count and changes nothing of the surface's.
   */
  private generation = 0;
  /** User contexts asked to go that the browser has not confirmed gone: their tabs may still run, so every teardown asks again. One set for a browser: a second user is gone after its teardown, and the test's own asks for what it left. */
  private readonly unremoved: Set<string>;
  /** How `init` launched the browser, so an attempt can launch it again when it went away. */
  private relaunch: ((signal: AbortSignal) => Promise<LaunchedBrowser>) | undefined;

  /**
   * `host` is the surface whose browser this one borrows, for a second user
   * of a test (`context.create()`): a user context of its own in a window of
   * its own, so neither user's tabs hide the other's.
   */
  constructor(private readonly options: ResolvedBidiOptions, private readonly host?: BidiSurface) {
    this.viewport = options.viewport;
    this.foreground = host?.foreground ?? new Foreground();
    this.unremoved = host?.unremoved ?? new Set();
  }

  // --- run and worker lifecycle ---

  /** Installs the pinned browser build the run takes (Chromium's headless shell unless it is headed), unless `executablePath` names one. */
  async prepare(info: EnginePrepareInfo): Promise<void> {
    if (this.options.executablePath !== undefined || this.host !== undefined) return;
    await ensureBrowser(this.options.browser, info.headed, { env: info.env, log: info.log, signal: info.signal });
  }

  /** For `e2e doctor`: whether a run has a browser to start. */
  doctor(info: EngineDoctorInfo): Promise<readonly EngineDoctorCheck[]> {
    if (this.options.executablePath !== undefined) {
      const executable = path.resolve(info.projectRoot, this.options.executablePath);
      if (!isExecutableFile(executable)) {
        return Promise.resolve([{ id: 'browser', status: 'fail', message: `bidi({ executablePath }) names ${executable}, which is not an executable file` }]);
      }
      return Promise.resolve([{ id: 'browser', status: 'pass', message: `${this.options.browser} at ${executable}` }]);
    }
    const found = describeBrowser(this.options.browser, info.headed, info.env);
    return Promise.resolve([{ id: 'browser', status: found.status, message: found.message }]);
  }

  /** Launches the worker's browser. */
  async init(info: EngineInitInfo): Promise<void> {
    this.projectRoot = info.projectRoot;
    this.appInfo = info.app;
    if (this.host !== undefined) {
      const browser = this.host.browser;
      if (browser?.running !== true) throw invalidState('a second context opens on the browser of a running test, which has none');
      this.browser = browser;
      this.listen(browser);
      return;
    }
    const executable =
      this.options.executablePath !== undefined
        ? path.resolve(info.projectRoot, this.options.executablePath)
        : (installedExecutable(this.options.browser, info.headed, info.env) ?? (await ensureBrowser(this.options.browser, info.headed, { env: info.env, log: info.log, signal: info.signal })));
    const launch = (signal: AbortSignal): Promise<LaunchedBrowser> =>
      launchBrowser({
        browser: this.options.browser,
        executable,
        headed: info.headed,
        args: this.options.args,
        env: info.env,
        timeoutMs: LAUNCH_TIMEOUT_MS,
        signal,
      });
    this.relaunch = launch;
    const browser = await this.start(() => launch(info.signal));
    if (this.options.executablePath === undefined && !browser.version.startsWith(pinnedVersion(this.options.browser).split('.')[0]!)) {
      info.log(`${this.options.browser} reports version ${browser.version}`);
    }
  }

  /** Launches the browser and follows its events. */
  private async start(launch: () => Promise<LaunchedBrowser>): Promise<LaunchedBrowser> {
    const browser = await launch();
    this.browser = browser;
    try {
      await this.follow(browser);
    } catch (cause) {
      await browser.close();
      this.browser = undefined;
      throw cause;
    }
    return browser;
  }

  /**
   * A browser that went away (it crashed, or its connection closed) is
   * launched again for the next attempt; the attempt it took down failed with
   * it. A relaunch that failed left no browser, and the next attempt tries
   * again.
   */
  private async ensureRunning(): Promise<void> {
    const browser = this.browser;
    if (browser?.running === true || this.relaunch === undefined) return;
    for (const stop of this.stopListening) stop();
    this.stopListening = [];
    await browser?.close();
    this.browser = undefined;
    // The user contexts of the browser that went away went with it.
    this.unremoved.clear();
    this.foreground.windows.clear();
    const relaunch = this.relaunch;
    // The run's init signal is spent by now; the launch has its own timeout, and this bounds it as a whole.
    await this.start(() => relaunch(AbortSignal.timeout(LAUNCH_TIMEOUT_MS * 2)));
  }

  /** Ends the attempt that is still running and closes the browser, unless it is the host's. */
  async dispose(context: EngineCleanupContext): Promise<void> {
    await this.endAttempt(context);
    for (const stop of this.stopListening) stop();
    this.stopListening = [];
    const browser = this.browser;
    this.browser = undefined;
    if (this.host === undefined) await browser?.close();
  }

  /** Subscribes to the events the surface follows and routes them. */
  private async follow(browser: LaunchedBrowser): Promise<void> {
    const { connection } = browser;
    await connection.send('session.subscribe', { events: EVENTS });
    // A file chooser a control opens, which `setInputFiles` waits for; a browser without the event leaves such controls unsupported.
    await connection.send('session.subscribe', { events: ['input.fileDialogOpened'] }).catch(() => undefined);
    this.listen(browser);
  }

  /** Routes the browser's events to this surface. Every surface on a browser hears them all, and takes the ones of its own user context and tabs. */
  private listen({ connection }: LaunchedBrowser): void {
    this.stopListening.push(
      connection.on('browsingContext.contextCreated', (info) => {
        if (info.parent !== null && info.parent !== undefined) {
          this.topLevelOf(info.parent)?.addFrame(info.context);
          return;
        }
        const created = { context: info.context, url: info.url, userContext: info.userContext };
        if (this.creating > 0) this.heldCreations.push(created);
        else this.adoptPopup(created);
      }),
      connection.on('browsingContext.contextDestroyed', (info) => {
        this.heldCreations = this.heldCreations.filter((held) => held.context !== info.context);
        this.ownContexts.delete(info.context);
        const tab = this.tabs.open.find((each) => each.context === info.context);
        if (tab === undefined) {
          this.topLevelOf(info.context)?.dropFrame(info.context);
          return;
        }
        this.tabs.drop(tab);
      }),
      connection.on('browsingContext.userPromptOpened', (info) => {
        if (this.topLevelOf(info.context) === undefined) return;
        this.dialogs.dispatch({
          type: info.type,
          message: info.message,
          defaultValue: info.defaultValue ?? '',
          answer: async (accept, text) => {
            await connection.send('browsingContext.handleUserPrompt', { context: info.context, accept, ...(text === undefined ? {} : { userText: text }) });
          },
        });
      }),
      connection.on('browsingContext.navigationStarted', (info) => {
        this.tabs.open.find((tab) => tab.context === info.context)?.navigationStarted(info.navigation);
      }),
      connection.on('browsingContext.load', (info) => {
        const tab = this.tabs.open.find((each) => each.context === info.context);
        if (tab === undefined) {
          // A frame's load, as @e2e-dev/web tells it; a blank or data: document is no place.
          if (this.topLevelOf(info.context) !== undefined && info.url !== 'about:blank' && info.url !== 'about:srcdoc' && !info.url.startsWith('data:')) this.attempt?.navigation(`frame loaded ${info.url}`);
          return;
        }
        if (!tab.loaded(info.navigation, info.url)) return;
        this.attempt?.navigation(tab === this.tabs.shown ? `navigated to ${info.url}` : `a background tab navigated to ${info.url}`);
      }),
      connection.on('log.entryAdded', (entry) => {
        if (this.attempt === undefined || this.topLevelOf(entry.source.context ?? '') === undefined) return;
        const level = entry.level === 'error' ? 'error' : entry.level === 'warn' ? 'warning' : 'info';
        this.attempt.appLog({ source: entry.type === 'javascript' ? 'error' : 'console', level, text: entry.text ?? '' });
      }),
    );
  }

  /** A top-level context nothing of the engine's created: a tab the app opened (window.open, a link with a target), the attempt's, shown only when asked. */
  private adoptPopup(info: { readonly context: string; readonly url: string; readonly userContext: string | undefined }): void {
    if (info.userContext !== this.userContext || this.ownContexts.has(info.context)) return;
    if (this.tabs.open.some((tab) => tab.context === info.context)) return;
    const tab = new Tab(this.connection(), info.context);
    this.tabs.add(tab, 'app');
    void this.sizeTab(tab).catch(() => undefined);
    this.attempt?.navigation(`the app opened a new tab${info.url === '' || info.url === 'about:blank' ? '' : ` at ${info.url}`}`);
  }

  /** Creates a top-level context in the attempt's user context, holding the created events until it answered so it is not taken for a popup. */
  private async createContext(background: boolean): Promise<string> {
    if (this.userContext === undefined) throw invalidState('a tab is opened inside a test: no attempt is running');
    this.creating += 1;
    let context: string | undefined;
    try {
      ({ context } = await this.connection().send('browsingContext.create', { ...this.placement(), userContext: this.userContext, background }));
      this.ownContexts.add(context);
      return context;
    } finally {
      this.creating -= 1;
      if (this.creating === 0) {
        const held = this.heldCreations;
        this.heldCreations = [];
        for (const info of held) this.adoptPopup(info);
      }
    }
  }

  /** Where a new tab goes: the browser's window, or once a second user has one of its own, beside a tab of this surface (Firefox opens a tab that names none in the window used last), in a new window when it has none. */
  private placement(): { readonly type: 'tab' | 'window'; readonly referenceContext?: string } {
    if (this.host === undefined && this.foreground.windows.size === 0) return { type: 'tab' };
    const beside = this.tabs.open.find((tab) => !tab.closed);
    return beside === undefined ? { type: 'window' } : { type: 'tab', referenceContext: beside.context };
  }

  /** The attempt's tab a browsing context belongs to, its own or a frame's. */
  private topLevelOf(context: string): Tab | undefined {
    return this.tabs.open.find((tab) => tab.holds(context));
  }

  private connection(): LaunchedBrowser['connection'] {
    if (this.browser === undefined) throw invalidState('the bidi engine was not initialized');
    if (!this.browser.running) throw new EngineError('INVALID_STATE', `the browser is no longer running${this.browser.lostReason === undefined ? '' : `: ${this.browser.lostReason}`}`, { retryable: false });
    return this.browser.connection;
  }

  /** Opens the attempt's user context and its first tab, launching the browser again if it went away. */
  async startAttempt(context: EngineAttemptContext): Promise<void> {
    if (this.inAttempt) throw invalidState('an attempt is already running');
    this.inAttempt = true;
    const generation = (this.generation += 1);
    await this.ensureRunning();
    // A relaunch that outlived the launch timeout: the harness has ended this attempt, so nothing of it is installed.
    if (generation !== this.generation || context.signal.aborted) throw superseded();
    this.attempt = context;
    this.artifactCounter = 0;
    this.dialogs.reset();
    this.viewport = this.options.viewport;
    await this.openUserContext(generation);
    if (this.browser !== undefined) context.environment({ browser: `${this.browser.name} ${this.browser.version}` });
  }

  /** Removes the attempt's user context with its tabs, and asks again for every one an earlier removal left. */
  async endAttempt(context: EngineCleanupContext): Promise<void> {
    this.generation += 1;
    this.inAttempt = false;
    const userContext = this.userContext;
    this.userContext = undefined;
    this.tabs.endAttempt();
    this.ownContexts.clear();
    this.attempt = undefined;
    this.dialogs.reset();
    if (userContext !== undefined) this.unremoved.add(userContext);
    if (this.unremoved.size === 0 || this.browser?.running !== true) return;
    const removals = Promise.allSettled([...this.unremoved].map((each) => this.removeUserContext(each)));
    await withTimeout(removals, Math.max(1, context.timeoutMs), () => new Error('removing the user context timed out')).catch(() => undefined);
  }

  /**
   * Removes a user context with its tabs. It stays in `unremoved` until the
   * browser confirms, so a removal that failed or timed out is asked again at
   * the next teardown instead of leaving its tabs running unseen.
   */
  private async removeUserContext(userContext: string): Promise<void> {
    this.unremoved.add(userContext);
    try {
      await this.connection().send('browser.removeUserContext', { userContext });
    } catch (cause) {
      if (!(cause instanceof BidiError && cause.error === 'no such user context')) throw cause;
    }
    this.unremoved.delete(userContext);
    this.foreground.windows.delete(userContext);
  }

  /** A dialog the test's last step opened has no next step to fail: the attempt fails with it, as a step would. */
  async settleAttempt(context: EngineCleanupContext): Promise<void> {
    await answerWithin(this.dialogs.settled(), context.timeoutMs);
    this.failOnDialog();
  }

  /**
   * Makes the attempt's user context, with the preload script, and its first
   * tab, for `generation`: once a newer one took over (the attempt ended, or
   * its state was cleared again), it removes what it made and changes nothing.
   */
  private async openUserContext(generation: number): Promise<void> {
    const connection = this.connection();
    if (generation !== this.generation) throw superseded();
    const { userContext } = await connection.send('browser.createUserContext', {});
    if (generation !== this.generation) {
      await this.removeUserContext(userContext).catch(() => undefined);
      throw superseded();
    }
    // From here the context is the surface's: whoever takes over removes it.
    this.userContext = userContext;
    if (this.host !== undefined) this.foreground.windows.add(userContext);
    await installPreloadScripts(connection, userContext);
    const tab = await this.newTab(generation);
    if (generation !== this.generation) throw superseded();
    this.tabs.startOver(tab);
  }

  /** Opens a blank tab in the attempt's user context, while `generation` holds it; behind the others in the browser when `background`. */
  private async newTab(generation = this.generation, background = false): Promise<Tab> {
    if (generation !== this.generation) throw superseded();
    const context = await this.createContext(background);
    if (generation !== this.generation) throw superseded();
    const tab = new Tab(this.connection(), context);
    this.tabs.add(tab, background ? 'blank' : 'attempt');
    try {
      await this.sizeTab(tab);
      // Firefox starts a new tab's pointer where the previous attempt left it, so the first page it loads sees a hover there; a move puts it at the corner, where `Mouse` says it is. A tab behind the others gets it when it comes to the front (`Foreground`): until then Firefox would move the pointer of the tab in front.
      if (!background) await tab.mouse.move(0, 0);
    } catch (cause) {
      // A tab that could not be set up is no tab of the attempt: left open it would be listed, and could be the first, with nothing shown.
      this.tabs.drop(tab);
      await this.closeContext(tab).catch(() => undefined);
      throw cause;
    }
    // A teardown while the tab was set up closed it; a later attempt holds the surface now.
    if (generation !== this.generation) throw superseded();
    return tab;
  }

  private async sizeTab(tab: Tab): Promise<void> {
    await this.connection().send('browsingContext.setViewport', { context: tab.context, viewport: { width: this.viewport.width, height: this.viewport.height } });
  }

  // --- the app ---

  /** `app.open(url)`: the operation's tab navigates there and the step ends once it loaded. */
  async open(url: string, operation: OperationContext): Promise<void> {
    await this.navigate(url, 'complete', operation, 'navigation');
  }

  /** `app.back()`: the previous history entry of the operation's tab, once it loaded. */
  async back(operation: OperationContext): Promise<void> {
    const tab = this.tabFor(operation);
    await withBudget(operation, 'back', (budget) => tab.exclusive(() => tab.navigating(() => traverseHistory(() => this.connection(), tab, -1, budget))));
  }

  /** `app.restart()`: closes every tab of the attempt and opens a blank one, keeping cookies and storage. */
  async restart(operation: OperationContext): Promise<void> {
    this.failOnDialog();
    await withBudget(operation, 'app.restart', async (budget) => {
      const { generation } = this;
      const old = [...this.tabs.open];
      // Each command goes through the budget: once the step ended, nothing more reaches the browser.
      const tab = await budget.send(() => this.newTab(generation));
      // A teardown can land between the tab's last check and here: then a later attempt holds the surface.
      if (generation !== this.generation) throw superseded();
      try {
        // The step may have ended while the tab opened: then it shows nothing and keeps no tab the step did not finish.
        budget.check();
      } catch (cause) {
        this.tabs.drop(tab);
        await this.closeContext(tab).catch(() => undefined);
        throw cause;
      }
      this.tabs.startOver(tab);
      for (const each of old) await budget.send(() => this.closeContext(each));
    });
  }

  /** `app.clearState()`: a fresh user context, with nothing of the attempt's cookies, storage, or tabs. */
  async reset(operation: OperationContext): Promise<void> {
    this.failOnDialog();
    await withBudget(operation, 'app.clearState', () => this.replaceUserContext());
  }

  /** Removes the attempt's user context with its tabs and opens a fresh one in its place. */
  private async replaceUserContext(): Promise<void> {
    const generation = (this.generation += 1);
    const old = this.userContext;
    this.tabs.dropAll();
    this.ownContexts.clear();
    this.userContext = undefined;
    // A removal that fails stays in `unremoved`, which the attempt's teardown asks again.
    if (old !== undefined) await this.removeUserContext(old).catch(() => undefined);
    await this.openUserContext(generation);
  }

  /** `resize`: the viewport of every open tab, and of each one that opens after it. */
  async resize(size: ViewportSize, operation: OperationContext): Promise<void> {
    this.viewport = size;
    await withBudget(operation, 'resize', async (budget) => {
      for (const tab of this.tabs.open) await budget.send(() => this.sizeTab(tab));
    });
  }

  /** Closes a tab, which stays one of the attempt's when the browser refused: a close that did not happen is not reported as one. */
  private async closeContext(tab: Tab): Promise<void> {
    await this.connection()
      .send('browsingContext.close', { context: tab.context, promptUnload: false })
      .catch((cause: unknown) => {
        if (!closedTab(cause)) throw cause;
      });
    this.tabs.drop(tab);
  }

  // --- saved sessions ---

  /** `session.save`: the attempt's cookies and the storage of the origins its tabs show. */
  async captureState(operation: OperationContext): Promise<EngineState> {
    const userContext = this.requireUserContext();
    return await withBudget(operation, 'state capture', () => captureState(this.connection(), userContext, this.tabs.open.filter((tab) => !tab.closed).map((tab) => tab.context)));
  }

  /** A restored session: a fresh user context with the snapshot's cookies and storage, replacing everything of the attempt's. */
  async restoreState(state: EngineState, operation: OperationContext): Promise<void> {
    const data = readState(state);
    await withBudget(operation, 'state restore', async () => {
      await this.replaceUserContext();
      const generation = this.generation;
      const userContext = this.requireUserContext();
      await restoreState(this.connection(), userContext, data, {
        // A restore that outlived its budget opens no seed tab in a later attempt's context.
        open: async () => {
          if (generation !== this.generation) throw superseded();
          return await this.createContext(true);
        },
        close: async (context) => {
          await this.connection()
            .send('browsingContext.close', { context, promptUnload: false })
            .catch(() => undefined);
          this.ownContexts.delete(context);
        },
      });
    });
  }

  // --- reading ---

  private readContext(): ReadContext {
    return {
      testIdAttribute: this.options.testIdAttribute,
      site: this.appInfo.site,
      reserveIds: (count) => {
        const first = this.nextId;
        this.nextId += count;
        return first;
      },
    };
  }

  private tabsFact(tab: Tab): EngineSnapshot['tabs'] {
    const { open } = this.tabs;
    const active = open.indexOf(tab);
    return open.length > 1 && active >= 0 ? { count: open.length, active } : undefined;
  }

  /** The tab a read goes to: the one its operation names, else the shown one, which may be none. */
  private readTab(operation: OperationContext): Tab | undefined {
    if (operation.screen !== undefined) return this.tabs.named(operation.screen);
    return this.tabs.shown?.closed === false ? this.tabs.shown : undefined;
  }

  /** Reads the screen of the operation's tab, with its pixels when asked. */
  async observe(operation: OperationContext, options?: EngineObserveOptions): Promise<EngineSnapshot> {
    return await withBudget(operation, 'observe', async (budget) => {
      const tab = this.readTab(operation);
      if (tab === undefined) return { root: { ref: { id: ROOT_ID, revision: '' }, role: 'document' }, viewport: this.viewport };
      const snapshot = await observeTab(tab, this.readContext(), Date.now() + budget.deadline.remaining(), this.tabsFact(tab));
      return options?.pixels === true ? await withPixels(tab, snapshot, options.fullPage === true) : snapshot;
    });
  }

  /** Finds the nodes a locator matches in the operation's tab, handing the trace the screen it read. */
  async locate(expression: LocatorExpression, operation: OperationContext): Promise<readonly SemanticNode[]> {
    this.failOnDialog();
    return await withBudget(operation, 'locate', async (budget) => {
      const tab = this.readTab(operation);
      if (tab === undefined) return [];
      const { nodes, screen } = await locateInTab(tab, this.readContext(), expression, Date.now() + budget.deadline.remaining());
      const sink = this.attempt?.screen;
      if (sink !== undefined) {
        try {
          sink(screen);
        } catch {
          // The trace is evidence; a sink that throws never fails the step.
        }
      }
      return nodes;
    });
  }

  /** Hands the trace the screen an action left: bounded to a second, and never failing the action. */
  private async traceScreen(tab: Tab): Promise<void> {
    const sink = this.attempt?.screen;
    if (sink === undefined || tab.closed) return;
    try {
      const snapshot = await answerWithin(observeTab(tab, this.readContext(), Date.now() + TRACE_READ_MS), TRACE_READ_MS);
      if (snapshot !== undefined) sink(snapshot);
    } catch {
      // The trace is evidence; a read that fails or a sink that throws never fails the step.
    }
  }

  // --- acting ---

  private actions(operation: OperationContext): ActionContext {
    return { projectRoot: this.projectRoot, home: (ref) => this.home(ref, operation) };
  }

  /**
   * Where a node lives in the tab the call goes to (`tabFor`); stale when
   * that tab does not have it. A call never acts on a node of another tab:
   * not one that names a screen, and not one that names none after the shown
   * tab changed, where a node id read earlier would reach a background tab.
   */
  private home(ref: { readonly id: string }, operation: OperationContext): NodeHome {
    const tab = this.tabFor(operation);
    if (ref.id !== ROOT_ID && !tab.owns(ref.id)) {
      throw stale(`node ${ref.id} is not in the tab the call ${operation.screen === undefined ? 'goes to, the shown one' : 'names'}`);
    }
    return tab.home(ref.id);
  }

  /** Fails the step that follows a dialog nothing answered, or whose handler failed. */
  failOnDialog(): void {
    const unhandled = this.dialogs.take();
    if (unhandled !== undefined) throw unhandled;
  }

  /**
   * The tab a call reads or acts on: the one its operation names
   * (`OperationContext.screen`), else the shown one. Naming a tab never
   * shows it.
   */
  tabFor(operation: Pick<OperationContext, 'screen'>): Tab {
    this.failOnDialog();
    if (operation.screen !== undefined) return this.tabs.named(operation.screen);
    const tab = this.tabs.shown;
    if (tab === undefined) throw invalidState(NO_TAB_OPEN);
    return tab;
  }

  /**
   * The tab a navigation goes to: `tabFor`, but a call with none to go to
   * (it names no screen and none is shown, or names the first and none is
   * open) opens a blank one, shown, and the first where `TabSet.add` says so.
   */
  private async tabToNavigate(operation: OperationContext, budget: Budget): Promise<Tab> {
    const none = operation.screen === undefined ? this.tabs.shown === undefined : operation.screen === FIRST_SCREEN && !this.tabs.anyOpen;
    if (!none) return this.tabFor(operation);
    if (this.pendingTab !== undefined) return await this.pendingTab;
    const pending = budget.send(() => this.newTab()).then((tab) => {
      this.tabs.show(tab);
      return tab;
    });
    const settled = (): void => {
      if (this.pendingTab === pending) this.pendingTab = undefined;
    };
    this.pendingTab = pending;
    pending.then(settled, settled);
    return await pending;
  }

  /**
   * Every action goes through here: its input within the operation's budget,
   * one gesture at a time per tab, with the tab in front where the browser
   * needs it there, then time for the UI to settle when an agent acts, then
   * the screen it left for the trace.
   */
  private async act(operation: OperationContext, label: string, tab: Tab, input: (budget: Budget) => Promise<void>): Promise<void> {
    await withBudget(operation, label, (budget) => tab.exclusive(() => this.foreground.hold(tab, this.options.browser === 'firefox' && (this.tabs.open.length > 1 || this.foreground.windows.size > 0), budget, () => this.tabs.shown, () => input(budget))));
    if (operation.origin === 'agent' && this.options.settleMs > 0) await sleep(Math.min(this.options.settleMs, operation.timeoutMs), operation.signal);
    await this.traceScreen(tab);
  }

  /** Runs one action on a node, or on the page for its root. */
  async perform(ref: NodeRef, action: LocatorAction, operation: OperationContext): Promise<void> {
    this.failOnDialog();
    if (ref.id === ROOT_ID) {
      const tab = this.tabFor(operation);
      if (action.kind === 'scrollIntoView') return;
      if (action.kind === 'swipe') return await this.act(operation, 'swipe', tab, (budget) => swipeTab(tab, action, budget));
      if (action.kind === 'scrollTo') return await this.act(operation, 'scrollTo', tab, (budget) => scrollTabTo(tab, action.edge, budget));
      throw notActionable(`the page takes swipe, scrollTo, and scrollIntoView only, not ${action.kind}; act on a node`);
    }
    const home = this.home(ref, operation);
    await this.act(operation, action.kind, home.tab, (budget) => performOnNode(this.actions(operation), home, action, budget));
  }

  /** Runs one pointer action at a point of the viewport of the operation's tab. */
  async performAt(point: ViewportPoint, action: PointerAction, operation: OperationContext): Promise<void> {
    const tab = this.tabFor(operation);
    await this.act(operation, action.kind, tab, (budget) => performAtPoint(tab, point, action, budget));
  }

  /** Types text into the focused element of the operation's tab. */
  async typeText(text: string, options: { readonly replace: boolean }, operation: OperationContext): Promise<void> {
    const tab = this.tabFor(operation);
    await this.act(operation, 'keyboard.type', tab, (budget) => typeText(tab, text, options.replace, budget));
  }

  /** Presses one key chord in the operation's tab. */
  async pressKey(key: string, operation: OperationContext): Promise<void> {
    const tab = this.tabFor(operation);
    await this.act(operation, 'keyboard.press', tab, (budget) => pressKey(tab, key, budget));
  }

  /** The fixture's keyboard and mouse: input to the operation's tab, taking its turn after the gestures before it. */
  async input(label: string, send: (tab: Tab, budget: Budget) => Promise<void>, operation: OperationContext): Promise<void> {
    const tab = this.tabFor(operation);
    await this.act(operation, label, tab, (budget) => send(tab, budget));
  }

  // --- reads of one node ---

  /** Reads computed style properties of a node. */
  async readStyle(ref: NodeRef, properties: readonly ComputedStyleProperty[], operation: OperationContext): Promise<ComputedStyleValues> {
    const requested = validateComputedStyleProperties(properties);
    const home = this.home(ref, operation);
    return await withBudget(operation, 'read computed style', () => home.tab.op(home, 'readStyle', requested) as Promise<ComputedStyleValues>);
  }

  /** Measures how much of a node is inside its tab's viewport. */
  async viewportIntersection(ref: NodeRef, operation: OperationContext): Promise<ViewportIntersection> {
    const home = this.home(ref, operation);
    return await withBudget(operation, 'measure viewport intersection', () => home.tab.op(home, 'viewportIntersection'));
  }

  // --- tabs ---

  /** Shows the tab at `index`. */
  async switchTab(index: number, operation: OperationContext): Promise<void> {
    const tab = this.tabs.open[index];
    if (tab === undefined) throw noTab(index, this.tabs.open.length);
    await this.show(tab, operation, `tab ${String(index + 1)}`);
  }

  private async show(tab: Tab, operation: OperationContext, name: string): Promise<void> {
    // In turn with the gestures: one on a hidden tab gives the front back to the tab shown as it ends, which must not be decided while this is moving both.
    await withBudget(operation, 'switch tab', (budget) => this.foreground.inTurn(async () => {
      budget.check();
      // The engine acts on a tab by its context, so one the browser could not bring to the front can still be shown; one that closed cannot.
      const fronted = await answerWithin(this.connection().send('browsingContext.activate', { context: tab.context }).then(() => true), budget.deadline.remaining());
      // A tab the browser put in front is the one shown, however late in the step it said so.
      if (fronted !== true) budget.check();
      if (tab.closed) throw new TestError('ACTION_FAILED', `${name} closed while it was being shown`);
      this.tabs.show(tab);
    }));
  }

  /** Closes the tab at `index`; the one before it is shown next. */
  async closeTab(index: number, operation: OperationContext): Promise<void> {
    const tab = this.tabs.open[index];
    if (tab === undefined) throw noTab(index, this.tabs.open.length);
    if (this.tabs.open.length === 1) throw new TestError('ACTION_FAILED', 'the last open tab cannot be closed');
    await this.closeOne(tab, operation);
  }

  /** The attempt's open tabs, in the order they opened. */
  openTabs(): readonly Tab[] {
    return this.tabs.open;
  }

  /** The tab a call that names no screen reads. */
  shownTab(): Tab {
    return this.tabFor({});
  }

  /** Shows one of the attempt's tabs. */
  async showTab(tab: Tab, operation: OperationContext): Promise<void> {
    const index = this.tabs.open.indexOf(tab);
    if (index < 0) throw new TestError('ACTION_FAILED', 'the tab has closed');
    await this.switchTab(index, operation);
  }

  /** Opens a blank tab and shows it. */
  async openTab(operation: OperationContext): Promise<Tab> {
    return await withBudget(operation, 'new tab', async () => {
      const { generation } = this;
      const tab = await this.newTab(generation);
      // As in `restart`: a teardown after the tab's last check leaves nothing to show.
      if (generation !== this.generation) throw superseded();
      this.tabs.show(tab);
      return tab;
    });
  }

  /** Closes one tab, any one: the shown one next is the one before it. */
  async closeOne(tab: Tab, operation: OperationContext): Promise<void> {
    if (tab.closed) return;
    await withBudget(operation, 'close tab', () => this.closeContext(tab));
  }

  /** Runs `trigger` and waits for a tab the app opens, then shows it. */
  async waitForPopup(trigger: () => Promise<void>, operation: OperationContext): Promise<Tab> {
    const before = new Set(this.tabs.open);
    const deadline = new Deadline(operation.timeoutMs);
    await trigger();
    let opened: Tab | undefined;
    await pollCondition({
      deadline,
      signal: operation.signal,
      negated: false,
      evaluate: () => {
        opened = this.tabs.open.find((tab) => !before.has(tab));
        return Promise.resolve(opened !== undefined);
      },
      onTimeout: () => new TestError('ACTION_FAILED', `no tab opened within ${operation.timeoutMs}ms`),
    });
    if (opened === undefined) throw invalidState('the tab was lost');
    this.tabs.show(opened);
    return opened;
  }

  // --- screens: the tabs as the engine contract names them ---

  /** The open tabs as screens, in the order they opened. A tab that closes while it is read is left out. */
  async listScreens(operation: OperationContext): Promise<readonly EngineScreen[]> {
    this.failOnDialog();
    return await withBudget(operation, 'screens', async () => {
      const read = await Promise.all(this.tabs.open.map((tab) => this.describe(tab, operation)));
      return read.filter((screen) => screen !== undefined);
    });
  }

  /** One tab as a screen, or undefined once it closed. A document a navigation is replacing has no title to read yet. */
  private async describe(tab: Tab, operation: OperationContext): Promise<EngineScreen | undefined> {
    const id = this.tabs.idOf(tab);
    try {
      // A tab whose page is busy does not say its title, and holds back no listing of the others: its title is empty, as a window's of `@e2e-dev/electron` is.
      const said = this.readTitle(tab).catch((cause: unknown) => (isGone(cause) ? '' : Promise.reject(cause)));
      const [location, title] = await Promise.all([this.urlOf(tab), answerOr(said, Math.min(TITLE_MS, operation.timeoutMs), '')]);
      if (tab.closed) return undefined;
      return { id, title, location, active: this.tabs.shown === tab, first: this.tabs.isFirst(tab) };
    } catch (cause) {
      if (tab.closed || closedTab(cause)) return undefined;
      throw cause;
    }
  }

  /** `screen.activate()`: shows the tab an id names. */
  async activateScreen(id: string, operation: OperationContext): Promise<void> {
    await this.show(this.tabFor({ screen: id }), operation, 'the tab');
  }

  /** `screen.close()`: closes the tab an id names, the last open one too. */
  async closeScreen(id: string, operation: OperationContext): Promise<void> {
    await this.closeOne(this.tabFor({ screen: id }), operation);
  }

  /** `context.newScreen()`: a blank tab behind the others, which no call goes to until one names it. With no tab shown a first, shown tab opens before it, so the new one is never the tab `screen` stays on. */
  async openScreen(operation: OperationContext): Promise<EngineScreen> {
    this.failOnDialog();
    return await withBudget(operation, 'new screen', async (budget) => {
      if (this.tabs.shown === undefined) {
        const { screen: _named, ...unnamed } = operation;
        await this.tabToNavigate(unnamed, budget);
      }
      const tab = await this.newTab(this.generation, true);
      return { id: this.tabs.idOf(tab), title: '', location: 'about:blank', active: this.tabs.shown === tab, first: this.tabs.isFirst(tab) };
    });
  }

  // --- what the fixture asks ---

  /** The browser's name and version. */
  identity(): { readonly name: string; readonly version: string } {
    if (this.browser === undefined) throw invalidState('the bidi engine was not initialized');
    return { name: this.browser.name, version: this.browser.version };
  }

  /** The URL a tab shows, as the browser reports it. */
  async urlOf(tab: Tab): Promise<string> {
    const { contexts } = await this.connection().send('browsingContext.getTree', { root: tab.context, maxDepth: 0 });
    return contexts[0]?.url ?? '';
  }

  /** `goto()` and `app.open()`: the operation's tab navigates to `url` and the step named `label` ends once the page loaded (`complete`) or its DOM is parsed (`interactive`). */
  async navigate(url: string, wait: 'complete' | 'interactive', operation: OperationContext, label: string): Promise<void> {
    this.failOnDialog();
    await withBudget(operation, label, async (budget) => {
      const tab = await this.tabToNavigate(operation, budget);
      await tab.exclusive(() =>
        tab.navigating(async () => {
          try {
            await budget.send(() => this.connection().send('browsingContext.navigate', { context: tab.context, url, wait }));
          } catch (cause) {
            throw unreachable(cause);
          }
          tab.keyboard.reset();
          tab.mouse.reset();
        }),
      );
    });
  }

  /** The title of the tab's document. */
  async titleOf(tab: Tab, operation: OperationContext): Promise<string> {
    return await withBudget(operation, 'title', (budget) => budget.send(() => this.readTitle(tab)));
  }

  private async readTitle(tab: Tab): Promise<string> {
    const answer = await this.connection().send('script.evaluate', { expression: 'document.title', target: { context: tab.context }, awaitPromise: false, resultOwnership: 'none' });
    return answer.type === 'success' && answer.result.type === 'string' ? answer.result.value : '';
  }

  /** The URL the tab shows, within the operation's budget. */
  async currentUrl(tab: Tab, operation: OperationContext): Promise<string> {
    return await withBudget(operation, 'url', () => this.urlOf(tab));
  }

  /** `browser.reload()`: the tab's document loaded again. */
  async reload(tab: Tab, operation: OperationContext): Promise<void> {
    this.failOnDialog();
    await withBudget(operation, 'browser.reload', (budget) => tab.exclusive(() => tab.navigating(() => budget.send(() => this.connection().send('browsingContext.reload', { context: tab.context, wait: 'complete' })))));
  }

  /** `browser.back()` and `browser.forward()`: the tab's history entry `delta` away, once it loaded. */
  async traverse(tab: Tab, delta: number, operation: OperationContext): Promise<void> {
    this.failOnDialog();
    await withBudget(operation, delta < 0 ? 'browser.back' : 'browser.forward', (budget) => tab.exclusive(() => tab.navigating(() => traverseHistory(() => this.connection(), tab, delta, budget))));
  }

  /**
   * Runs test code in the tab's page behind the boundary of
   * `evaluationDeclaration` and answers the JSON text it resolved to, which
   * `decodeEvaluation` reads. `api` names the call in its failures.
   */
  async evaluate(tab: Tab, declaration: string, arg: LocalValue, operation: OperationContext, api: string): Promise<string> {
    this.failOnDialog();
    return await withBudget(operation, api, async (budget) => {
      const answer = await budget.send(() =>
        this.connection().send('script.callFunction', {
          functionDeclaration: declaration,
          target: { context: tab.context },
          arguments: [arg],
          awaitPromise: true,
          resultOwnership: 'none',
          userActivation: true,
        }),
      );
      if (answer.type === 'exception') throw new TestError('EVALUATE_FAILED', `${api}: ${answer.exceptionDetails.text}`);
      const { result } = answer;
      if (result.type !== 'string') throw new TestError('EVALUATE_FAILED', 'page evaluation returned an unreadable result');
      return result.value;
    });
  }

  /** The attempt's cookies, as the browser stores them for its user context. */
  async cookies(operation: OperationContext): Promise<readonly BrowserCookie[]> {
    const userContext = this.requireUserContext();
    return await withBudget(operation, 'browser.cookies', () => storedCookies(this.connection(), userContext, this.options.browser));
  }

  /** Sets cookies in the attempt's user context. */
  async setCookies(cookies: readonly BrowserCookie[], operation: OperationContext): Promise<void> {
    const userContext = this.requireUserContext();
    await withBudget(operation, 'browser.setCookies', (budget) => storeCookies(this.connection(), userContext, cookies, budget));
  }

  /** Deletes cookies of the attempt's user context: every one, or those listed. */
  async clearCookies(only: readonly BrowserCookie[] | undefined, operation: OperationContext): Promise<void> {
    const userContext = this.requireUserContext();
    await withBudget(operation, 'browser.clearCookies', (budget) => deleteCookies(this.connection(), userContext, only, budget));
  }

  private requireUserContext(): string {
    if (this.userContext === undefined) throw invalidState('the browser is used inside a test: no attempt is running');
    return this.userContext;
  }

  /** `browser.onDialog()`: answers the page's dialogs from now on, until what it returns is called. */
  onDialog(handler: DialogHandler): () => void {
    return this.dialogs.add(handler);
  }

  // --- pixels ---

  /** Writes the screenshot of the operation's tab into the attempt's artifacts. */
  async screenshot(label: string | undefined, operation: OperationContext, options?: EngineScreenshotOptions): Promise<string> {
    const tab = this.tabFor(operation);
    const attempt = this.attempt;
    if (attempt === undefined) throw invalidState('a screenshot is taken inside a test');
    return await withBudget(operation, 'screenshot', async () => {
      this.artifactCounter += 1;
      return await screenshotFile(tab, attempt.artifactsDir, screenshotName(this.artifactCounter, label), options);
    });
  }
}
