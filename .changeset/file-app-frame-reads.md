---
'@e2e-dev/web': patch
'@e2e-dev/dom': patch
---

An observation decides whether a child frame is the app's own by the document it read, not by the frame's URL before the read. On a target whose `app.url` is a file, a frame is read only while its document is blank, `srcdoc`, or written by the page, and an observation of a file reports that file's location even when the page navigated before it finished.
