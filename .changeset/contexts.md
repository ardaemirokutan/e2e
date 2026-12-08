---
'@e2e-dev/core': minor
'e2e': minor
'@e2e-dev/web': minor
'@e2e-dev/bidi': patch
'@e2e-dev/electron': minor
'@e2e-dev/desktop': minor
'@e2e-dev/mobile': patch
---

**Breaking:** `screen` and `app` now stay on the first screen for the whole test: the first tab on the web, the first window on Electron and the desktop. They used to follow the active tab or window. A test that opens a popup or a second window with `browser.waitForPopup()`, `tab.activate()`, `electron.waitForWindow()`, `window.activate()`, `desktop.waitForWindow()`, or an `agent.act` that opens or switches to one, and then reads it through `screen`, `app.screenshot()`, or `expect(screen).toHaveScreenshot()`, still compiles. It now reads the first screen. The same holds for `session.screen` of a `launch()` session. A locator or assertion on `screen` that finds nothing while another tab or window is active fails with a hint that points at `context.waitForScreen()` and `context.screens()`. Take the new screen from the new `context` fixture:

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

`context.create({ name, session })` adds a second user to a test on web, bidi, and Electron targets, with its own `app`, `screen`, and `agent`. On the web and bidi engines it is a second browser context in the test's own browser, so no second browser starts and a browser provider leases none. On bidi it has a window of its own. On Electron it is a second app process. The report lists its steps, video, and agent recordings under `name`. It closes with the test, or earlier with `close()`. `session` names a saved session, which the test lists in the new `sessions` test option so that its setup test runs first. Electron saves no sessions. A context's name is 1 to 64 letters, digits, `_`, `.`, or `-`, compared without case, so `Reviewer` and `reviewer` are one name. `default`, `video`, and `launch-<n>` are refused. An unnamed `toHaveScreenshot()` on a made context is named after the test's title and the context's name. `sessions`, like `session`, is refused on a member of a serial group. On desktop and mobile targets `context.create()` is a type error when `test` comes from the engine's package. There, and on a web target on `connect.reconnectEndpoint` or a provider with `scope: 'attempt'`, it fails with `UNSUPPORTED_CAPABILITY`.

On the web, `browser.waitForResponse()`, `browser.waitForRequest()`, and `browser.waitForDownload()` now hear every tab of the browser instead of the active one. They hear page requests only, not a service worker's own fetches. On bidi, a navigation with no open tab now opens a fresh tab instead of failing with `INVALID_STATE` ("no tab is open").

For engine authors: everything here is optional and `spiVersion` stays `1`. `screens: { list, activate, close, open? }` declares the `screens` capability, and each call then names its screen in `OperationContext.screen`: an id `list` returned, or `FIRST_SCREEN`. `members: { context?, screen? }` adds members to `context` and to each `screen` in place of a new fixture, and `sibling()` returns a fresh handle that `context.create()` hosts a second context on. `@e2e-dev/web`, `@e2e-dev/bidi`, `@e2e-dev/electron`, and `@e2e-dev/desktop` now need `@e2e-dev/core` and `e2e` 0.27.0 or later.

A test filter's candidate now lists `setupFiles`: the setup test files of the test's `session` and of each of its `sessions`. `setupFile` still names the one of `session`.

On bidi, a call that names no screen no longer resolves a node id from a background tab: it fails with a retryable `NODE_STALE`, as on the web engine.

`context.waitForScreen({ title, url })` waits for a screen the app opens on its own, `context.screens()` takes `url` too, every tab and window screen has `isActive()`, and an Electron screen has `reload()`.

Deprecated, in favor of the screens of `context`, and removed no earlier than June 7, 2027: `browser.tabs()`, `browser.waitForPopup()`, `browser.newTab()`, and `BrowserTab` on web and bidi; `electron.windows()`, `electron.activeWindow()`, `electron.waitForWindow()`, `electron.window()`, and `ElectronWindow`; `desktop.windows()`, `desktop.waitForWindow()`, `desktop.window()`, and `DesktopWindow`; `WindowMatcher`.
