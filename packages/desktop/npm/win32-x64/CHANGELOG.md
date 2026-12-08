# @e2e-dev/desktop-win32-x64

## 0.2.0

### Patch Changes

- [#2625](https://github.com/e2e-inc/e2e/pull/2625) [`b6b2a67`](https://github.com/e2e-inc/e2e/commit/b6b2a67855c5efecd89b4f333211a314f012fd60) Thanks [@kdy1](https://github.com/kdy1)! - `desktop()` drives Windows apps on Windows x64, as experimental as on macOS. Name an `.exe` in `app.appPath`, or an installed app's executable name in `app.bundleId`. The engine reads and drives the app through UI Automation, with the app in the background, and npm installs the driver as `@e2e-dev/desktop-win32-x64`. The engine's platform label is now the OS the config loads on, `macos` or `windows`, so a test's `platforms` picks the OS it runs on. On Windows, `ControlOrMeta` is Control and `Meta` is the Windows key. [Desktop](https://e2e.com/docs/desktop)
