---
'webevm': minor
---

webevm now runs on `@ethereumjs` 10.2 (`~10.2.0`, was `~10.1.2`). Execution, gas and dumps do not change, on any engine.

**The default entry is larger:** 527.8 KB raw / 160.9 KB gzipped, from 463.1 / 140.2. All of the growth is in the `@ethereumjs` packages and their `@noble` dependencies.

The node's state manager no longer depends on how `SimpleStateManager` implements checkpoints, which is what broke in 10.2.0.
