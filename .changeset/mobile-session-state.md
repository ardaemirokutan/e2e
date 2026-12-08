---
'@e2e-dev/mobile': patch
---

Add built-in local session state capture, restore, and post-attempt scrubbing for local iOS simulators (app container, App Groups, live `cfprefsd` preferences, and simulator keychain) and local Android emulators/devices (`/data/data/<package>` via `run-as` or root shell without `pm clear`). Local mobile runs also now resolve `AGENT_DEVICE_DAEMON_BASE_URL` and `AGENT_DEVICE_DAEMON_AUTH_TOKEN` from the run's `env` first across pool preparation and worker init (sending an empty token when `env` supplies a URL without a token rather than inheriting an ambient `process.env` token).
