---
'e2e': patch
'@e2e-dev/core': patch
---

Secret values that span lines are now replaced with their markers in an app command's startup failure output (configured secrets, and `command.env` and `inheritEnv` values of at least 4 characters), in a failed test's `expect.soft` summary, and in what `run_code` logs or reports for a failed line. A startup failure reads at most 1 MiB from each end of a long log. A recorded container key also masks a secret learned after the screen was read.
