# evm2 is a second opt-in wasm engine, beside revm

[evm2](https://github.com/alloy-rs/evm2), the revm authors' rewrite of revm, is offered as `createEvm2Engine()` from a new `webevm/evm2` entry point. revm stays, unchanged, as `webevm/revm`. evm2 charges the same gas and passes the same tests. It is about 1.4x faster on arithmetic and no faster on small reads or keccak, so the reason to offer it is that the revm team's development is moving there, not speed. It is opt-in because 1.0.0 is three weeks old.

This supersedes the earlier decision in `docs/spikes/evm2-and-kingfisher-as-wasm-engines/measurements.md` to wait for Amsterdam. That folder has the measurements.

## Considered Options

- **`evm2.wasm` inside `revm-wasm`.** Rejected: every revm user would install evm2, from a package named after the other engine.
- **Replace revm.** Rejected: it moves every consumer to a new engine with no way to opt out.
- **A package of its own, `evm2-wasm`, on a shared `evm-wasm-loader`.** Chosen, by the maintainer (revm-wasm ADR 0008).

## Consequences

- **One implementation, two entries.** `src/wasm-engine.ts` is the engine. `src/revm.ts` and `src/evm2.ts` choose the artifact, the engine id and the name that errors use. A rule fixed for one is fixed for both.
- **`node.engine.id` is checked, not assumed.** It is `'revm-wasm'` or `'evm2-wasm'`, the npm package the artifact came from. Both artifacts speak one ABI, so the wrong one would run without complaint. `evm2.wasm` therefore names its engine, an artifact that names none is taken for revm (which predates engine names), and each entry refuses the other's artifact.
- **`evm2-wasm` is not a dependency of webevm**, unlike `revm-wasm`. Consumers of `webevm/evm2` install it themselves, so nobody else pays 1.4 MB of install size. `evm-wasm-loader`, which contains no EVM, is a dependency.
- **evm2 is held to the revm suite itself.** `WASM_ENGINE=evm2` swaps the engine when the test page is bundled and runs every `revm-*.spec.ts`. CI runs it on Chromium and WebKit, and the benchmark's gas gate has two evm2 rows. A new revm spec covers evm2 by being named `revm-*`.
- **Both engines admit the same hardforks** (ADR 0008), from one table. If they ever come to differ on a fork, as they may at Amsterdam, the table has to be split.
- Upstream tests wasm on pushes to its `main` only, not on pull requests (alloy-rs/evm2#1211). The suites here are what stands between an evm2 bump and a consumer.
