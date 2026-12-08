---
'@e2e-dev/desktop': patch
---

`desktop({ attach: true })` fails `app.open()` on a locked screen with the same `the screen is locked` error a launch gives, instead of leaving `open_session` hanging for hours. A read that finds the screen locked now fails at once rather than retrying until the timeout, and an attached copy whose window stays unreadable fails the open: it has 10 s to show a window accessibility can read.
