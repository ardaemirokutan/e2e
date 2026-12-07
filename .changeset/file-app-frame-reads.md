---
'@e2e-dev/web': patch
'@e2e-dev/dom': patch
---

An observation decides whether a child frame is the app's own by the document it read, not by the frame's URL before the read. On a target whose `app.url` is a file, a frame is read only while the browser shows it blank or `srcdoc`, which includes a blank frame the page wrote into. An observation that read a local file the browser no longer shows reports that file as its location.
