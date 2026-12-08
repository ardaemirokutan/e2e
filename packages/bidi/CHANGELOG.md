# @e2e-dev/bidi

## 0.0.1

### Patch Changes

- [#2681](https://github.com/e2e-inc/e2e/pull/2681) [`64b5902`](https://github.com/e2e-inc/e2e/commit/64b590249c880266d8784273120182be5cccc951) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `browser.cookies()` on a `bidi()` target no longer reports `sameSite: 'None'` for a cookie set with no SameSite. On Chromium it reads `'Lax'`, as on `@e2e-dev/web`; on Firefox the field is left out, so `browser.setCookies(await browser.cookies())` no longer fails there.

- [#2680](https://github.com/e2e-inc/e2e/pull/2680) [`cb99963`](https://github.com/e2e-inc/e2e/commit/cb99963f5ee2edfd5e302307152a833ed8b40b53) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `dragTo` and `swipeTo` on a `bidi()` target now drag with the pointer when the app cancels `dragstart`, as a list sorted by pointer does. Before, the action resolved after moving the pointer without pressing it, so the app saw no drag.

- [#2652](https://github.com/e2e-inc/e2e/pull/2652) [`94f688b`](https://github.com/e2e-inc/e2e/commit/94f688b6c7688e25989bb137d1233f2ab3426e42) Thanks [@kdy1](https://github.com/kdy1)! - New package: `@e2e-dev/bidi`, an experimental browser engine that drives Chromium or Firefox over the W3C WebDriver BiDi protocol. `engine: bidi()` (Chromium) or `engine: bidi({ browser: 'firefox' })` launches a pinned Chrome for Testing (its headless shell for a headless run) or Firefox build it downloads and checks against its SHA-256 (or `executablePath`), runs the chromium-bidi mapper in a child process for Chromium, and gives each attempt its own user context. It reads pages with its own in-page reader, so the `screen` locators and actions, frames, `agent` steps, and masked screenshots work as on `@e2e-dev/web`, and its `browser` fixture is a subset of web's with the same names: navigation, `locator`, `frameLocator`, `evaluate`, keyboard and mouse, cookies, `setViewport`, tabs, `onDialog`, and `expect(browser)`. Saved sessions keep cookies and `localStorage`. Routes, the clock, video, downloads, permissions, and providers are not supported yet. It imports only the public engine contract and no automation library.

- [#2682](https://github.com/e2e-inc/e2e/pull/2682) [`8cec56d`](https://github.com/e2e-inc/e2e/commit/8cec56d3c341c9e7c2323606caa35cea537de9c1) Thanks [@okwasniewski](https://github.com/okwasniewski)! - An agent's `typeText` with `replace` on a `bidi()` target now clears a field inside an iframe before it types. Before, the new text was added after the old.

- [#2683](https://github.com/e2e-inc/e2e/pull/2683) [`08f1edb`](https://github.com/e2e-inc/e2e/commit/08f1edbb8fecdaefc30e8f487d0969e7fa0743e5) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A step that timed out no longer sends one more input to the app. The timeout and the check before each input read different clocks, so the next input could get through.

- [#2689](https://github.com/e2e-inc/e2e/pull/2689) [`9f760ec`](https://github.com/e2e-inc/e2e/commit/9f760ece90a135543056889a4f86aa10f5d55a93) Thanks [@okwasniewski](https://github.com/okwasniewski)! - **Breaking:** `screen` and `app` now stay on the first screen for the whole test: the first tab on the web, the first window on Electron and the desktop. They used to follow the active tab or window. A test that opens a popup or a second window with `browser.waitForPopup()`, `tab.activate()`, `electron.waitForWindow()`, `window.activate()`, `desktop.waitForWindow()`, or an `agent.act` that opens or switches to one, and then reads it through `screen`, `app.screenshot()`, or `expect(screen).toHaveScreenshot()`, still compiles. It now reads the first screen. The same holds for `session.screen` of a `launch()` session. A locator or assertion on `screen` that finds nothing while another tab or window is active fails with a hint that points at `context.waitForScreen()` and `context.screens()`. Take the new screen from the new `context` fixture:
  
  ```ts
  // Before: `screen` followed the popup.
  test('pays in the popup', async ({ app, screen, browser }) => {
    await app.open('/cart');
    await browser.waitForPopup(() => screen.getByRole('button', 'Pay').tap());
    await screen.getByRole('button', 'Confirm').tap();
  });
  
  // After: the popup is a screen of its own.
  test('pays in the popup', async ({ app, screen, context }) => {
    await app.open('/cart');
    const popup = await context.waitForScreen(() => screen.getByRole('button', 'Pay').tap());
    await popup.getByRole('button', 'Confirm').tap();
  });
  ```
  
  `context.waitForScreen()` does not make the new screen active. The agent and the engine fixtures (`browser`, `electron`, `desktop`) still act on the active tab or window, so call `popup.activate()` before an `agent.act` that works in the popup.
  
  Three more things to change:
  
  - A test that opens a window in `beforeEach` and then uses `screen` needs that window's screen: `const [settings] = await context.screens({ title: 'Settings' })`.
  - On the desktop, `screen` no longer reads a dialog that opens in a window of its own. Pick it from `context.screens()`.
  - `context` is now a built-in fixture name. Rename a `test.extend()` fixture called `context`: TypeScript reports its type as `never`. It is reserved for engines too: `defineEngine` fails for an engine that contributes a `context` fixture.
  
  The `context` fixture is one isolated client of the app, holding its `name`, `target`, `app`, `screen`, and `agent`. A test's `app`, `screen`, and `agent` are the ones of its `context`.
  
  A screen is a tab on the web, a window on Electron and the desktop, and the app on a phone. On web, bidi, Electron, and desktop targets, `context.screens({ title })` lists the open screens and `context.waitForScreen(() => trigger)` returns the one a step opens. Each screen has the whole `screen` API plus `title()`, `isClosed()`, `activate()`, and `close()`, and is driven in the background without becoming the active one. Web and bidi add `context.newScreen()` and `url()`, `goto()`, `locator()`, and `evaluate()` on each screen. Electron adds `url()`, `locator()`, and `evaluate()`.
  
  `screen.keyboard.type()` and `screen.keyboard.press()` send keys to whatever has focus on that screen, on every engine. On the desktop the window comes to the front first, since the OS sends keys to the front window. On mobile, `screen.keyboard.dismiss()` hides the on-screen keyboard.
  
  `context.create({ name, session })` adds a second user to a test on web, bidi, and Electron targets, with its own `app`, `screen`, and `agent`. On the web engine it is a second browser context in the test's own browser, so no second browser starts and a browser provider leases none. On bidi it is a second browser, and on Electron a second app process. The report lists its steps, video, and agent recordings under `name`. It closes with the test, or earlier with `close()`. `session` names a saved session, which the test lists in the new `sessions` test option so that its setup test runs first. Electron saves no sessions. A context's name is 1 to 64 letters, digits, `_`, `.`, or `-`, compared without case, so `Reviewer` and `reviewer` are one name. `default`, `video`, and `launch-<n>` are refused. An unnamed `toHaveScreenshot()` on a made context is named after the test's title and the context's name. `sessions`, like `session`, is refused on a member of a serial group. On desktop and mobile targets `context.create()` is a type error when `test` comes from the engine's package. There, and on a web target on `connect.reconnectEndpoint` or a provider with `scope: 'attempt'`, it fails with `UNSUPPORTED_CAPABILITY`.
  
  On the web, `browser.waitForResponse()`, `browser.waitForRequest()`, and `browser.waitForDownload()` now hear every tab of the browser instead of the active one. They hear page requests only, not a service worker's own fetches. On bidi, a navigation with no open tab now opens a fresh tab instead of failing with `INVALID_STATE` ("no tab is open").
  
  For engine authors: everything here is optional and `spiVersion` stays `1`. `screens: { list, activate, close, open? }` declares the `screens` capability, and each call then names its screen in `OperationContext.screen`: an id `list` returned, or `FIRST_SCREEN`. `members: { context?, screen? }` adds members to `context` and to each `screen` in place of a new fixture, and `sibling()` returns a fresh handle that `context.create()` hosts a second context on. `@e2e-dev/web`, `@e2e-dev/bidi`, `@e2e-dev/electron`, and `@e2e-dev/desktop` now need `@e2e-dev/core` and `e2e` 0.27.0 or later.
  
  A test filter's candidate now lists `setupFiles`: the setup test files of the test's `session` and of each of its `sessions`. `setupFile` still names the one of `session`.
  
  On bidi, a call that names no screen no longer resolves a node id from a background tab: it fails with a retryable `NODE_STALE`, as on the web engine.
  
  `context.waitForScreen({ title, url })` waits for a screen the app opens on its own, `context.screens()` takes `url` too, every tab and window screen has `isActive()`, and an Electron screen has `reload()`.
  
  Deprecated, in favor of the screens of `context`, and removed no earlier than June 7, 2027: `browser.tabs()`, `browser.waitForPopup()`, `browser.newTab()`, and `BrowserTab` on web and bidi; `electron.windows()`, `electron.activeWindow()`, `electron.waitForWindow()`, `electron.window()`, and `ElectronWindow`; `desktop.windows()`, `desktop.waitForWindow()`, `desktop.window()`, and `DesktopWindow`; `WindowMatcher`.

- [#2719](https://github.com/e2e-inc/e2e/pull/2719) [`137e3a6`](https://github.com/e2e-inc/e2e/commit/137e3a6c042971a4306f9c14c0116118a4602064) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `@e2e-dev/electron` reads a window with the in-page reader `web()` and `bidi()` use, so an Electron window has the roles, names, and values a web page has, except inside iframes, which Electron still does not enter. To read, the engine runs its scripts in the page's own world, beside the app's.
  
  Observations and locators can change for an existing test, and a recording made before this change can miss on replay: record again a test that then fails as `REPLAY_STALE` under `cache.strict`.
  
  - Roles and names follow the web engines' rules where Chromium's accessibility tree named a node differently.
  - A locator finds content behind a modal dialog or under `inert`; acting on it is still refused.
  - A text query answers with the element that holds the text, not the control around it, and no longer matches text that sits beside other elements with no element of its own.
  - A role set through `ElementInternals` is not read.
  - A control in a declarative closed shadow root (`<template shadowrootmode="closed">`) is not read, as on `web()`.
  - `electron.locator()` also searches a closed shadow root a script attached.
  - Matches come in document order, also for an element `aria-owns` names; a shadow host's own children come before its shadow tree, for a CSS selector as for a role query.
  - A `display: none` checkbox or radio is hidden, also when its label draws it; one with no size that a visible label draws still reads as shown.
  - A locator fails, rather than answer from a partial read, in a window with more than 50,000 elements.
  - An observation lists up to 3,000 nodes, down from 5,000.
  - A page script that replaces a built-in the reader calls, such as `Element.prototype.matches`, can make a password field read as a plain one, value included, as on `web()`.
  
  On every web engine, the level a node reads follows Playwright's role selector: a heading tag's level wins over its `aria-level` (`<h2 aria-level="3">` is level 2), a list item, row, or tree item has the level its `aria-level` states, and a `role="heading"` element with no `aria-level` has no level. The observation shows it, and on `bidi()` and `electron()` a role query's `level` matches it.
  
  On `bidi()`:
  
  - A role query no longer matches a control under `aria-hidden`.
  - A role query finds a checkbox or radio that has no box and is drawn by its label, which the observation already listed.
  - A CSS selector or test id finds an element the observation never lists, such as `<title>`, `<meta>`, or `<col>`.
  
  On every web engine, a control a slot draws under an `aria-hidden` or hidden element of the shadow tree is no longer listed, and a form control named `children` no longer hides the rest of its form.
  
  `@e2e-dev/electron` and `@e2e-dev/bidi` now need `@e2e-dev/core` 0.27.0 or later.
  
  `resolveExpression` in `@e2e-dev/core/engine` takes an `offTree` option: the nodes a role query leaves out though they render.
- Updated dependencies [[`d7091af`](https://github.com/e2e-inc/e2e/commit/d7091af2878c8562d5c416ff85b7bbd47126910f), [`8a91324`](https://github.com/e2e-inc/e2e/commit/8a9132469505fa27e35c905da2b6de782de59086), [`2543b90`](https://github.com/e2e-inc/e2e/commit/2543b901b78afddd79fbb7fff7273b44302fd062), [`52dd889`](https://github.com/e2e-inc/e2e/commit/52dd889f73080f7f5f004490d44903b7ce3de193), [`137e3a6`](https://github.com/e2e-inc/e2e/commit/137e3a6c042971a4306f9c14c0116118a4602064)]:
  - @e2e-dev/dom@0.0.1
