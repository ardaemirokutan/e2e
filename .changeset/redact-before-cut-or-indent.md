---
'e2e': patch
'@e2e-dev/core': patch
---

Secret values that span lines are now replaced with their markers in an app command's startup failure output and in what `run_code` logs or reports for a failed line. A recorded container key cut at its length limit also masks a secret learned after the screen was read.
