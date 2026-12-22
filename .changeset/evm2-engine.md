---
'webevm': minor
---

New opt-in engine: `createEvm2Engine()` from `webevm/evm2` runs the node on [evm2](https://github.com/alloy-rs/evm2), the revm authors' rewrite of revm. Install its artifact with `npm install evm2-wasm`; webevm does not depend on it.

```ts
import {createEvm2Engine} from 'webevm/evm2';
import {wasmUrl} from 'evm2-wasm/wasm-url';

const node = await createNode({engine: await createEvm2Engine({wasm: wasmUrl})});
node.engine.id; // 'evm2-wasm'
```

It charges the same gas as the other engines, admits the same hardforks as `webevm/revm`, and passes the same tests. See ADR 0020.

`webevm/revm` behaves as before. It now uses `revm-wasm` 0.7, and refuses an artifact that is not revm.
