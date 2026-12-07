---
'@e2e-dev/mobile': patch
---

Add an optional `DeviceProvider.state` seam (`DeviceStateProvider`: `capture`, `restore`, `clear`) and attempt-scoped dirty-state scrubbing lifecycle so mobile device providers can support `test.setup`, `session.save()`, `{ session }`, and `@e2e-dev/core` session state.
