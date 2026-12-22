---
'webevm': patch
---

Fix webevm on a fresh install. `@ethereumjs/statemanager` 10.2.0 (2026-12-17) rewrote a class the node's state manager extends, and webevm's `^10.1.2` range let it in, which broke reads, transactions and both wasm engines. webevm now depends on `~10.1.2` of the `@ethereumjs` packages, the versions it is tested on.

If your lockfile already holds `@ethereumjs` 10.1.x you were not affected. If you are, update webevm to this version.
