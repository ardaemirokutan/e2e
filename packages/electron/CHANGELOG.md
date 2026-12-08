# @e2e-dev/electron

## 0.2.0

### Minor Changes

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

### Patch Changes

- [#2683](https://github.com/e2e-inc/e2e/pull/2683) [`08f1edb`](https://github.com/e2e-inc/e2e/commit/08f1edbb8fecdaefc30e8f487d0969e7fa0743e5) Thanks [@okwasniewski](https://github.com/okwasniewski)! - A step that timed out no longer sends one more input to the app. The timeout and the check before each input read different clocks, so the next input could get through.

- [#2692](https://github.com/e2e-inc/e2e/pull/2692) [`8a91324`](https://github.com/e2e-inc/e2e/commit/8a9132469505fa27e35c905da2b6de782de59086) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `@e2e-dev/electron` masks a screenshot with the implementation in `@e2e-dev/dom`, which it now depends on at an exact version and shares with `@e2e-dev/bidi`. A masked screenshot on an `electron()` target hides the text caret inside a shadow root that resets inherited styles.

- [#2514](https://github.com/e2e-inc/e2e/pull/2514) [`a00156c`](https://github.com/e2e-inc/e2e/commit/a00156ca6189d67bf90453ea82fb9873363c6114) Thanks [@kdy1](https://github.com/kdy1)! - `fill`, `check`, `selectOption`, and `setInputFiles` reach more of a real app's forms: `fill` and `check` on the text of a label act on the control it names, `fill` works on an element inside a contenteditable, `check` reads a switch Chromium knows through `ElementInternals`, a role list, or an upper-case `aria-checked`, and `selectOption` looks for the option after the select takes focus, so a select that reorders its options on focus gets the one asked for. An element that a focus handler replaced is no longer edited after it left the page: the action fails with `ACTION_MAY_HAVE_COMMITTED`, since the focus reached the app. An in-memory file keeps the `mimeType` the test gave, and a directory or a path the file system cannot look up is refused as a file to upload, except one directory alone for an input with `webkitdirectory`, which gets the files under it and refuses files, as on `web()`. An in-memory file is now made in the page and has no path on disk, so an app that reads its path with `webUtils.getPathForFile()` gets an empty string: use a file path when the Electron app needs a disk-backed file.

- [#2472](https://github.com/e2e-inc/e2e/pull/2472) [`abbbce7`](https://github.com/e2e-inc/e2e/commit/abbbce71c0445ee9d0597b2c21aaa45b90c028ba) Thanks [@michal-e2e](https://github.com/michal-e2e)! - Keys and mouse buttons held with `electron.keyboard.down()` and `electron.mouse.down()` carry across the app's windows until `up()` releases them, whichever window is active, or every window where they went down closes or crashes, and `mouse.wheel()` sends the buttons held. An `up()` whose window closes before its event is sent still releases, a long press or drag releases a held button as a tap does, and releasing `ShiftLeft` keeps `Shift` held while `ShiftRight` is. Launch checks also refuse engine-owned switches spelled with one dash (or `/` on Windows), in any letter case, or with surrounding whitespace, `--inspect-brk-node`, `--inspect-port`, `--debug-port`, `--inspect-publish-uid`, and empty or `=`-containing environment variable names.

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

- [#2589](https://github.com/e2e-inc/e2e/pull/2589) [`7951a6b`](https://github.com/e2e-inc/e2e/commit/7951a6b6a0ad3eb641cc0b4d15d54f677e8e12fe) Thanks [@satya164](https://github.com/satya164)! - Released with the engine contract change that requires `platform` on every engine. Each of these engines already declares it.

- [#2405](https://github.com/e2e-inc/e2e/pull/2405) [`31a814a`](https://github.com/e2e-inc/e2e/commit/31a814ad9364f81e4a797531c6ae52b913e75918) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `app.screenshot(label, { fullPage, clip })` captures the whole scrollable page or one rectangle of it, and `expect(screen).toHaveScreenshot({ fullPage, clip })` compares them, as Playwright's `page.screenshot` and `toHaveScreenshot` do. A `clip` of the viewport needs no new capability: e2e cuts it from the engine's screenshot on any engine that observes and writes PNG screenshots. `fullPage` needs an engine that declares the new `fullPageScreenshots` capability: the engine then receives `{ fullPage, clip }` in `artifacts.screenshot` and `fullPage` beside `pixels` in `observe`, and reports where the viewport sits in full-page pixels as `ObservationPixels.scroll`. The web and Electron engines declare it and mask secure fields across the whole page. On any other engine, `fullPage` fails with `UNSUPPORTED_CAPABILITY` before anything is captured. A locator's `toHaveScreenshot` takes neither option.
- Updated dependencies [[`d7091af`](https://github.com/e2e-inc/e2e/commit/d7091af2878c8562d5c416ff85b7bbd47126910f), [`8a91324`](https://github.com/e2e-inc/e2e/commit/8a9132469505fa27e35c905da2b6de782de59086), [`2543b90`](https://github.com/e2e-inc/e2e/commit/2543b901b78afddd79fbb7fff7273b44302fd062), [`52dd889`](https://github.com/e2e-inc/e2e/commit/52dd889f73080f7f5f004490d44903b7ce3de193), [`137e3a6`](https://github.com/e2e-inc/e2e/commit/137e3a6c042971a4306f9c14c0116118a4602064)]:
  - @e2e-dev/dom@0.0.1

## 0.1.1

### Patch Changes

- [#2505](https://github.com/e2e-inc/e2e/pull/2505) [`8fcd857`](https://github.com/e2e-inc/e2e/commit/8fcd857f537cfcd098ff35d0f56803ee5f4fafdf) Thanks [@kdy1](https://github.com/kdy1)! - `app.back()` returns once the window shows the page before: the document that loaded, or for an entry of the same document (a fragment or `pushState`, at the same URL too), the navigation to it. It used to return as the navigation started, so the next step could read the page it was leaving. With no page to go back to it fails with `NOT_ACTIONABLE`, as the reference now says. When the step's timeout runs out after the window was sent back, for example while the page before is still loading, it fails with `ACTION_MAY_HAVE_COMMITTED`.

- [#2568](https://github.com/e2e-inc/e2e/pull/2568) [`1619883`](https://github.com/e2e-inc/e2e/commit/161988329ee9dca3fb7348cca503464f135f0efc) Thanks [@21prnv](https://github.com/21prnv)! - `dragTo` drops on its target when the target is not next to the source. Before, an HTML drag to a target further away started but never dropped, and the step still passed.

- [#2599](https://github.com/e2e-inc/e2e/pull/2599) [`32d8043`](https://github.com/e2e-inc/e2e/commit/32d8043efcfdc8dfabce9372c00f74218b9a3352) Thanks [@KrzysztofMoch](https://github.com/KrzysztofMoch)! - `electron()` types its platform as `'electron'`, so a test typed from a config with an Electron target can narrow its fixtures on `platform`.

- [#2512](https://github.com/e2e-inc/e2e/pull/2512) [`c182e1f`](https://github.com/e2e-inc/e2e/commit/c182e1fdbe79ba620d8d51383e37835216877ced) Thanks [@kdy1](https://github.com/kdy1)! - Text behind a modal dialog is found by `getByText`, as text behind inert content already was. A scoped query reaches the controls inside a `display: contents` wrapper. Node boxes sit where the page draws them under a page zoom, and a relative link reads against the page's `<base href>`.

- [#2506](https://github.com/e2e-inc/e2e/pull/2506) [`83a6319`](https://github.com/e2e-inc/e2e/commit/83a6319ffc857487641edc9c6735431c25ff535e) Thanks [@kdy1](https://github.com/kdy1)! - `electron.window({ url })` finds a window by its URL without reading the other windows' titles, and `electron.window({ title })` reads them in the order `electron.windows()` lists them, each within the lookup's time, so one busy window no longer holds up the match after it. A lookup that finds no window lists the open windows' titles or URLs. `electron.window()` refuses a matcher with no `title` or `url`, or one that is not a string or a RegExp, as `INVALID_ARGUMENT` (a RegExp from another realm is accepted), and every `electron` call reports a bad argument as the test's own mistake. `electron.evaluate()` and `window.evaluate()` refuse an argument that is not plain JSON as `INVALID_ARGUMENT`, as the web engine's `evaluate` does, instead of passing the app a different value. Arguments that used to pass and now fail: an object property that is `undefined` (`{ id, extra: undefined }`), a `Date`, a class instance, a non-finite number such as `Infinity`, and a function. Pass `undefined` properties left out, and a `Date` as `date.toISOString()`.

## 0.1.0

### Minor Changes

- [#2552](https://github.com/e2e-inc/e2e/pull/2552) [`10ab7c9`](https://github.com/e2e-inc/e2e/commit/10ab7c970f70784b10b4f7276f5e85d3f012e4fb) Thanks [@okwasniewski](https://github.com/okwasniewski)! - **Release:** First public release of the Electron engine. It is experimental: the `electron()` options, the `electron` fixture, and how the engine behaves can change in any release, so pin an exact version.

### Patch Changes

- [#2237](https://github.com/e2e-inc/e2e/pull/2237) [`73ea77e`](https://github.com/e2e-inc/e2e/commit/73ea77e22a78fd55b7b0e7bbbff12c347c09be27) Thanks [@kdy1](https://github.com/kdy1)! - New package: `@e2e-dev/electron`, the Electron engine. `engine: electron()` launches an Electron app (the project's `electron` package running `app.appPath`, or a packaged app through `executablePath`) on an empty user-data directory per attempt, and reads its windows through Chromium's accessibility tree over the DevTools protocol: observation, the `screen` locators and actions, test ids, masked screenshots, the app's windows as tabs, and the `electron` fixture with `evaluate` in the main process, `windows`, `waitForWindow`, `window`, `waitForDownload`, `onDialog`, and `locator`. It records video (the shown window's screencast, encoded with an ffmpeg it downloads on the first recording when the machine has none), and supports `app.back()`, `toBeInViewport`, computed-style reads, and in-memory `setInputFiles`. It uses only the public engine contract and has no runtime dependency: it starts the app and speaks the DevTools protocol itself, the windows over a pipe that opens no port. A window that has loaded no page does not hold up the launch, and a packaged app built with the `EnableNodeCliInspectArguments` fuse off launches too, without `electron.evaluate`. The app is started with only the variables a process needs to start and draw, plus `electron({ env })`, never the run's whole environment. `electron.onDialog('accept' | 'dismiss' | handler)` answers the app's `alert` and `confirm` dialogs, as `browser.onDialog` does on the web; one no handler takes is dismissed and fails the test's next step. A window that shows a local file outside the app's directory is not observed, traced, or captured. `electron` is a required peer: the fixture's types come from it.

- [#2439](https://github.com/e2e-inc/e2e/pull/2439) [`d12ffed`](https://github.com/e2e-inc/e2e/commit/d12ffed96bb63eef96604c53e7400c1aab279467) Thanks [@okwasniewski](https://github.com/okwasniewski)! - `expect(electron)` asserts on the active window and retries, as `expect(browser)` does on the web: `toHaveURL`, `toHaveTitle`, and `toHaveClass(locator, cls)`, each with `.not` and `{ timeout }`. `electron.waitForURL(url)` waits for the window's URL. [Wait and assert on the window](https://e2e.com/docs/electron#wait-and-assert-on-the-window)

- [#2502](https://github.com/e2e-inc/e2e/pull/2502) [`c2e9494`](https://github.com/e2e-inc/e2e/commit/c2e9494d1713f1d0d22bb6a627350b213c1caa32) Thanks [@kdy1](https://github.com/kdy1)! - A failed download of ffmpeg for video fails with `ELECTRON_INSTALL_FAILED`, as a failed Electron download does, instead of `ENGINE_FAILURE`. A machine with no ffmpeg on its `PATH` is checked once per process, not once per recording, and an app's `package.json` that starts with a byte order mark passes the `app.appPath` check.

- [#2508](https://github.com/e2e-inc/e2e/pull/2508) [`04bfd41`](https://github.com/e2e-inc/e2e/commit/04bfd4143bdf5a4a4ec598daf175cc74ba80d5fc) Thanks [@kdy1](https://github.com/kdy1)! - A control the page hides and draws another way (a checkbox under a styled label, a switch behind a custom track, a custom widget) reads with the state the web engine gives it: disabled through a disabled `<fieldset>` when both are in the document's tree (around the host of a shadow tree it is slotted into, too), a disabled `<optgroup>`, its own `aria-disabled`, or an `aria-disabled` ancestor for a role it applies to (a widget, a link, a table row), its slot's included; checked by its own state when it is indeterminate, and by `aria-checked` for a tree item or an option too; an option selected by its own state; and its value, for a roleless editor (a hidden one by its text) and an option. A checkbox is shown through its label only when that label is in the same tree and draws it.

- [#2470](https://github.com/e2e-inc/e2e/pull/2470) [`3f81c69`](https://github.com/e2e-inc/e2e/commit/3f81c69f925b327e18188ed0f0fb4c88fbab9c48) Thanks [@michal-e2e](https://github.com/michal-e2e)! - Runs that need the Electron binary at the same time, in one project or in projects that link to one `electron` package, now wait for one download. Each used to extract it over the other, so a run failed with `ELECTRON_INSTALL_FAILED` or went on with a half-written binary.
  
  A run whose `ELECTRON_OVERRIDE_DIST_PATH` points back to the package's own `dist` also waits for extraction to finish and can recover an interrupted download.

- [#2500](https://github.com/e2e-inc/e2e/pull/2500) [`8b379eb`](https://github.com/e2e-inc/e2e/commit/8b379ebacae60754aea7e0bb67ddb00e0c1b088e) Thanks [@kdy1](https://github.com/kdy1)! - A failed `app.open()` says why it failed instead of `TEST_TIMEOUT`: the launch keeps a moment of the operation's time to ask the app and end it. A launch whose window loaded just as the wait ran out still sets the app up. On macOS the engine starts the app with `-ApplePersistenceIgnoreState YES`, so an app the engine killed in an earlier test no longer stalls its next launch behind a "reopen windows?" alert. A launch failure quotes a stderr line over 500 characters by its length only, a dialog handler from one attempt never answers the next one's dialogs, and an attempt ends cleanly when its user-data directory cannot be removed.

- [#2406](https://github.com/e2e-inc/e2e/pull/2406) [`36683ed`](https://github.com/e2e-inc/e2e/commit/36683edb31e75a9668244d4dc230bd11d72b2a82) Thanks [@okwasniewski](https://github.com/okwasniewski)! - The `electron` fixture covers what a real app's suite needs beside `screen`:
  
  - `electron.launch({ launchArguments, env, cwd })` launches the app with arguments, environment variables, and a working directory of one test (`electron({ cwd })` sets the directory for every test), and `electron.userDataDir` is there before the launch, so a test can put data in it first. [Per-test arguments](https://e2e.com/docs/electron#launch-with-per-test-arguments)
  - `electron.keyboard` and `electron.mouse` send input to the active window, wherever its focus is: `await electron.keyboard.press('Escape')`. [Keyboard and mouse](https://e2e.com/docs/electron#keyboard-and-mouse)
  - `electron.activeWindow()` returns the window `screen` reads, and a window has `evaluate(fn, arg)`, which runs in its page, and `reload()`. [Run code in a window](https://e2e.com/docs/electron#run-code-in-a-window)
  
  Fixes:
  
  - A button drawn as an icon font's glyph and text, such as `<button><i class="fa fa-search"></i> Scan</button>`, is named `Scan`, as on the web. The glyph was part of its name, so `getByRole('button', 'Scan')` found nothing.
  - `getByText` on text in a container such as a toolbar, inside elements the accessibility tree leaves out, taps the text. It tapped the middle of the container, which could miss the element that handles the click.
  - A step that starts while the active window closes, such as a sign-in popup that closes itself, reads the window active after it instead of failing with `APP_NOT_OPEN`.
  - `locator.focus()` succeeds when the element hands focus to a part of itself, as a grid row does to its editor. It failed with `ACTION_FAILED`.

- [#2237](https://github.com/e2e-inc/e2e/pull/2237) [`73ea77e`](https://github.com/e2e-inc/e2e/commit/73ea77e22a78fd55b7b0e7bbbff12c347c09be27) Thanks [@kdy1](https://github.com/kdy1)! - `electron.evaluate` types the `electron` module its function receives with the project's own `electron` package, a required peer, in place of `any`.

- [#2503](https://github.com/e2e-inc/e2e/pull/2503) [`4fb6cef`](https://github.com/e2e-inc/e2e/commit/4fb6cefd2294d838ed67437011f24171fdd0e905) Thanks [@kdy1](https://github.com/kdy1)! - A video recording ends in its close time when ffmpeg stops reading frames, a window never answers the start of its screencast, or the app's main process is too busy to answer the end of it; each used to hold the end of the test for good. A recording whose ffmpeg fails before it writes any video fails with `ENGINE_FAILURE` and leaves no empty file, and a capture of a window that loaded a page outside the app's directory while it was taken is dropped.

- [#2504](https://github.com/e2e-inc/e2e/pull/2504) [`c04c8e1`](https://github.com/e2e-inc/e2e/commit/c04c8e1bb16a2f9a1ce6aeed224e36e8c37de318) Thanks [@kdy1](https://github.com/kdy1)! - `electron.waitForWindow()` and `electron.waitForDownload()` count their trigger's time in their timeout, as `browser.waitForPopup()` and `browser.waitForDownload()` do: a trigger that hangs fails the wait at its timeout, and a window or download that arrives after it is not taken. A wait whose step is cancelled ends as `CANCELLED` at once, runs no trigger when cancelled before it starts, and shows no window it opened. A download wait also ends in its time while the app's main process is too busy to answer. A download the engine saves is numbered around a file of that name the app wrote in the downloads folder itself, rather than replacing it.

- [#2408](https://github.com/e2e-inc/e2e/pull/2408) [`727071e`](https://github.com/e2e-inc/e2e/commit/727071ea3e063208cf60033b6358134c68d80f6f) Thanks [@okwasniewski](https://github.com/okwasniewski)! - On Windows, `electron({ executablePath })` must name the app's `.exe`. A shortcut, a script, a folder, a path without `.exe`, or the launcher a Squirrel installer leaves beside the app now fails the config check and `e2e doctor`, with the file to name instead.

- [#2412](https://github.com/e2e-inc/e2e/pull/2412) [`5a2adf1`](https://github.com/e2e-inc/e2e/commit/5a2adf15f23715044959de5f37263f21c157eb0b) Thanks [@okwasniewski](https://github.com/okwasniewski)! - On Windows and Linux, screenshots and video of a window the app showed and then hid with `hide()` work. A screenshot used to wait out the whole timeout, and a recording wrote no video. The engine now starts every window with `backgroundThrottling` off.

- [#2367](https://github.com/e2e-inc/e2e/pull/2367) [`b70181b`](https://github.com/e2e-inc/e2e/commit/b70181b8a925733c9166b56a04b72d44878ffca0) Thanks [@okwasniewski](https://github.com/okwasniewski)! - **Breaking:** `getByText` on a device or a desktop app no longer matches a node by its accessible name when the node shows text of its own. It matches the text the node shows, and the name only of a node that shows none, such as an icon button. Replace `getByText(name)` with `getByLabel(name)`, or query the text the node shows. This affects a text an app names otherwise, an Android text or filled field with a content description (`<Text accessibilityLabel="Total price">$5</Text>` answers `getByText('$5')` and `getByLabel('Total price')`), and an empty Android field with a description, which `getByText` finds by its hint. A value named by the label beside it (a `5` named `Words`) no longer makes `getByText('Words')` ambiguous. `filter({ hasText })` still reads names, text, and values. `resolveExpression` from `@e2e-dev/core/engine` follows the same rule, and `shownText(node)` is exported beside it for an engine that matches text itself. On the desktop engine a row or a cell reads the text inside it as its text, without the text scrolled out of it while the row itself is on screen, and a web view's heading reads its title as its text and its level from the number it reports as its value. `@e2e-dev/mobile` and `@e2e-dev/desktop` now need `@e2e-dev/core` and `e2e` 0.26.0 or newer. The web and Electron engines are released with it and read text as before.
