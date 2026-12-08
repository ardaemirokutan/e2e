---
'e2e': patch
---

`e2e mcp`'s instructions and `open_session` description now say a session can open a desktop app on this computer with no project, `open_session {engine: "@e2e-dev/desktop", app: {bundleId: "<app>"}}`, so a coding agent asked to use a desktop app reaches for the server. The new `desktop-computer-use` skill (`npx skills add e2e-inc/e2e --skill desktop-computer-use`, or the e2e plugin) walks an agent through it.
