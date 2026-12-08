---
'@e2e-dev/desktop': patch
---

On macOS without `physicalInput`, `press` now fails with `ACTION_FAILED` when the shortcut's menu item is disabled because the app is in the background, as Bold, Close, and Save are in a document app. The error names the menu item and says to bring the app to the front. Before, the key was sent, did nothing, and `press` succeeded.
