# evm2 and Kingfisher as wasm engines: can either replace revm behind `webevm/revm`?

Two new EVMs were announced in December 2026: **evm2** (alloy-rs/evm2, v1.0.0 released 2026-12-03, "rebuilt revm, up to 2x faster") and **Kingfisher** (the EVM inside refcell/needlefish, a zero-dependency Base client in Zig, which claims 2.1x to 9.6x over evm2 and revm natively). This folder records whether either one can be used the way revm is today: compiled to `wasm32-unknown-unknown` and installed through `createRevmEngine({wasm})` (ADR 0003, ADR 0006, ADR 0010).

Short answer: **evm2 can replace revm, fully, today.** Behind revm-wasm's unchanged ABI it passes every test webevm, `@webevm/devnode` and revm-wasm have (webevm 140/140 and devnode 27/27 on Chromium and WebKit, revm-wasm 108/108 plus its browser suite), matches the recorded native-revm corpus byte for byte, and charges identical gas on the benchmark, with no change to webevm's `src/`. **Speed is not the argument for it:** about 1.4x faster on ADD-heavy compute, the same on the 100-read frame this package advertises, and slightly slower on keccak in WebKit. The argument is where the revm team's development now happens (see the verdict). Kingfisher is the fastest interpreter of the three in wasm, but it only builds for wasm64, which Safari and iOS cannot run, so it is not usable here without a port.

Earlier context: evm2 was first looked at on 2026-08-31 (embedded-eth-node session, "spike support for alloy-rs/evm2"), before its first release. That look concluded the seam fitted; this one actually builds and measures it.

## Part 1: raw probes (both engines, no node)

Throwaway crates in `/tmp`, not kept: each engine compiled to wasm with a no-op host, running one contract through Node 24 (V8). Same rustc (nightly-2026-11-25, 1.102) for evm2 and revm, `opt-level=3`, fat LTO, `panic=abort`, no wasm-opt. Median of 7.

| engine | target | size | countdown loop, 500k iters (13,021,003 gas) | keccak + MSTORE + TSTORE loop, 50k iters (9,021,006 gas) |
| --- | --- | ---: | ---: | ---: |
| revm (`640eafa`, the revision revm-wasm pins) | wasm32 | 1.30 MB | 17.1 ms | 32.8 ms |
| evm2 1.0.0, `default-features = false` | wasm32 | 1.56 MB | 12.6 ms | 43.5 ms |
| Kingfisher (needlefish `main`, Zig 0.17.1), patched | wasm64 | 13.1 MB (2.2 MB at ReleaseSmall) | 3.8 ms | 29.2 ms |

Gas was identical across all three on both workloads. Kingfisher's countdown figure is flattering: it has fused handlers for exactly the opcode pairs that loop is made of (`h_push_swap1_sub`, `h_dup1_jumpi_static`, both visible in its stack traces).

### evm2 in wasm

- `cargo build --target wasm32-unknown-unknown` with `default-features = false` just works and imports nothing. The default features (`gmp`, `blst`, `bn254-mcl`, `p256-aws-lc-rs`, `asm-keccak`) are C or asm and must stay off.
- **Do not enable evm2's `std` feature for wasm32-unknown-unknown.** It turns on `ark-*/std`, which pulls `ahash` with runtime RNG, so `getrandom` 0.4 drags `wasm-bindgen` imports into the artifact. The ABI crate itself can still use std; only evm2's feature has to stay off.
- **Upstream does not test wasm.** `.github/scripts/matrices.py` defines `t_wasm_unknown`, `t_wasm_wasi` and `t_wasm_wasi_tail`, but since PR #463 (2026-09-24) every target except `t_linux_x86` is commented out of `targets`. The project clearly cares about wasm performance (PRs #345 and #1000 tune wasm dispatch), so the gap looks accidental. Raised as [alloy-rs/evm2#1211](https://github.com/alloy-rs/evm2/issues/1211).
- evm2 declares `rust-version = 1.100`. It builds on stable 1.100.1, which the spike pins. revm-wasm pins 1.91.1 (its ADR 0005), so an evm2 artifact cannot share that toolchain; the probes in this part used `nightly-2026-11-25` for both engines.
- Enabling the wasm `tail-call` target feature made no measurable difference on V8.

### Kingfisher in wasm

- Kingfisher is not a library. It lives in `src/execution/evm/` of the needlefish node monorepo, alongside Base-specific code (EIP-8130, B20 native precompiles, OP-stack fee handling). There are no tagged releases, and it is marked alpha. It does implement the mainnet forks from Frontier to Osaka, and its state interface (`state.zig` `Database`, a vtable of `basic`/`code_by_hash`/`storage`/`block_hash`) is synchronous, so the ADR 0010 seam would fit.
- **`wasm32-freestanding` does not compile.** The code assumes `usize == u64` (for example `interpreter.zig:98` indexes with a `u64`, `common/crypto/modexp.zig:260` slices with one), and 64-bit layout assertions fire (`jit/context.zig:128`, `state.zig:476`), because the JIT module is referenced even on targets that cannot JIT.
- **`wasm64-freestanding` compiles** with `-mcpu=generic+tail_call+bulk_memory+simd128`, but the interpreter then overflows the stack: `tco_abi.zig` sets `tail_mod = .auto` on wasm, so the tail-called handler chain recurses. Patching it to `.always_tail` makes it run with correct gas (the 3.8 ms above).
- **wasm64 (memory64) is a dead end for this package:** caniuse shows no support in any Safari or iOS version up to 27.3 TP, and WebKit is one of the two engines this package measures and recommends for. A wasm32 port of the interpreter tier is what would be needed. Raised as [refcell/needlefish#4](https://github.com/refcell/needlefish/issues/4).
- Its bounded `State.Limits` (accounts, slots, transient slots, journal entries) are a design choice that revm and evm2 do not have. The TSTORE workload failed with `StateFull` until they were raised, so a webevm engine would have to size them for the worst transaction it accepts.

## Part 2: evm2 behind the real seam

### What was built

Branch `spike/evm2` of revm-wasm, directory `spikes/evm2/`: a crate that re-implements `revm-wasm-core` on evm2 (`src/core.rs`) and reuses the shipped `crates/wasm/src/lib.rs` almost verbatim as its ABI (`src/abi.rs`). The import module, the export names, the request blob, the extras blob and outcome format v5 are all unchanged, so **the published `revm-wasm` JS loader and `createRevmEngine({wasm})` run the evm2 artifact without a single change in webevm's `src/`**. `spikes/evm2/build.sh` (cargo on the pinned stable 1.100.1, then `wasm-opt -O3` with the same flags as `scripts/build-wasm.sh`) produces `out/evm2.wasm`: 1.42 MB, against the shipped revm artifact's 1.23 MB (+15%).

How each part of revm-wasm's contract maps onto evm2, each a place a production port must keep:

- **State ownership.** evm2 keeps an "accepted-state overlay" (a `CacheDB`) that caches backing reads ACROSS transactions. The node owns state (ADR 0010) and changes it between calls (cheats, `loadState`), so the overlay's cache is replaced with an empty one at the start of every request, and `ExecutedTx::commit` is never called: writes reach the host from `ExecutedTx::account_changes()`, then the transaction is discarded.
- **Validation switches** map one-to-one onto evm2's `EvmFeatures` (`NONCE_CHECK`, `BALANCE_CHECK`, `BASE_FEE_CHECK`, `BLOCK_GAS_LIMIT_CHECK`, `EIP3607`, `TX_CHAIN_ID_CHECK`), and the EIP-7825 cap onto `Version::tx_gas_limit_cap`, set per request through `set_block_and_execution_config_within_spec`.
- **Spec ids**: evm2's `SpecId` discriminants are revm's (both skip the non-EVM forks), so the request byte needs no table.
- **Transactions** are built as evm2 `TxEnvelope`s (legacy, 2930, 1559, 4844, 7702) with revm's `derive_tx_type` rule, wrapped in `Recovered` with the request's caller, so evm2 recovers nothing itself (ADR 0002's trusted sender works as before). The blob base fee is computed with alloy's `BlobParams` (evm2 takes a fee, not an excess).
- **Rejections are worded as revm words them.** evm2's `HandlerError` is translated to revm's `Transaction(<InvalidTransaction variant>)` text (`InvalidNonce` to `NonceTooLow`/`NonceTooHigh`, `InsufficientFunds` to `LackOfFundForMaxFee { fee, balance }`, `FeeCapLessThanBaseFee` to `GasPriceLessThanBasefee`, and so on), so `webevm/revm`'s promise to quote revm's words still holds.
- **`recordCallsTo` (console.log)** is an evm2 `Inspector`, installed only for a request that asks. It matches on `Message::call_target` (revm's `bytecode_address`). evm2 announces a frame BEFORE its depth and value checks, whereas revm's recorder sees only frames that are entered, so a recording whose frame ends `CallTooDeep` or `OutOfFunds` is withdrawn in `call_end`. webevm's `revm-call-recording.spec.ts` is what caught this.
- **The outcome lists every account the transaction loaded**, as revm's does. For an account evm2 reports as gone, revm still reports its last state, which evm2 does not keep; the spike reconstructs it (balance 0, empty code, the pre-transaction nonce or 1 if created in this transaction). A host must remove a deleted account, so those fields carry no meaning, but it keeps the blob byte-identical on the corpus.
- **Build info** reports evm2's version and release commit in the `revm`/`revmRev` fields, and `build` reads `precompiles=all+relaxed-validation+engine=evm2`.

### Tests: everything passes

Each suite was run unchanged against the evm2 artifact:

| suite | how | result |
| --- | --- | --- |
| revm-wasm package, vitest (`api`, `differential` against native-revm recordings byte for byte, `record-calls`, `isolation`, `store`, `packaging`) | `REVM_WASM_PATH=spikes/evm2/out/evm2.wasm pnpm test` on `spike/evm2` | 108/108 (including `evm2-differential.test.ts`, which compares both artifacts field by field) |
| revm-wasm browser suite (the 63-call corpus in a real page) | `REVM_WASM_PATH=... pnpm test:browser` | 2/2, Chromium and WebKit, 0 mismatches |
| webevm `packages/webevm`, all 58 specs (both engines, conformance battery with receipts and post-state, state tests, console.log on the revm engine, Worker, persistence) | `scripts/swap-engine-wasm.sh .../evm2.wasm` on `spike/evm2-engine`, then `playwright test` | 140/140, Chromium and WebKit |
| `@webevm/devnode` | same | 27/27 |
| benchmarks gas gate | `EVM2_WASM=... pnpm --filter webevm-benchmarks test` | 18/18; every row that reports gas, the 10 existing and 2 evm2 ones, charges identical gas |

The webevm runs were on `origin/main` as of 2026-12-05 (`revm-wasm@0.6.0`, console logging on the revm engine). `scripts/swap-engine-wasm.sh` replaces `revm-wasm`'s `wasm/revm.wasm` in that checkout's `node_modules` (removing the hard link first, so pnpm's store is never written); `pnpm install --force` restores it.

### The real benchmark (`packages/benchmarks`)

Two opt-in rows exist on `spike/evm2-engine`, active only when `EVM2_WASM` is set: `webevm-evm2-engine` (the `webevm-revm-engine` row with the evm2 artifact) and `evm2` (the raw `revm` row with it). At the suite's default sizes every revm and evm2 cell is at timer resolution (0.6 to 2.6 ms) on this machine, so the interpreter rows were re-run at `BENCH_SUM_TO=30000 BENCH_KECCAK_ITERS=12000` (spike-only overrides; above ~16.7M gas the node rows hit EIP-7825's cap). telemaque, 32 cores, final artifact (stable 1.100.1). Median of 3 runs, each a median of 7 repeats, in ms:

| backend | Chromium compute (7.47M gas) | Chromium keccak (8.75M gas) | Chromium frame (100 reads) | WebKit compute | WebKit keccak | WebKit frame |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| ethereumjs-tuned | 199.1 | 291.9 | 5.2 | 239 | 327 | 7 |
| webevm-revm-engine | 12.2 | 14.6 | 2.1 | 9 | 11 | 2 |
| revm (raw) | 12.5 | 14.7 | 1.7 | 8 | 10 | 2 |
| **webevm-evm2-engine** | **8.5** | **14.3** | **1.9** | **6** | **12** | **2** |
| **evm2 (raw)** | **8.6** | **14.3** | **1.7** | **7** | **13** | **2** |

WebKit's `performance.now()` is clamped to 1 ms, so its cells are quantised. An earlier round on the nightly-built artifact gave the same picture.

- **Compute (ADD/JUMPI loop): evm2 is about 1.4x faster on Chromium**, and faster but noisy on WebKit.
- **Keccak loop: no gain.** Equal on Chromium, and evm2 is 1 to 3 ms slower on WebKit. Both builds use the same keccak (`sha3` 0.11), so the difference is in evm2's KECCAK256/memory path or its WebKit codegen, not in the hash.
- **Frame (100 small `eth_call`s, the number the README cites): no difference.** A read costs about 20 µs here, which is the node, the boundary and the outcome blob, not the interpreter.
- `callAvg` (a signed, recovered, mined transaction) is the same on both (~0.7 ms Chromium): signing and recovery dominate it.

## Verdict

- **Replacement is fully possible.** Nothing in webevm's behaviour, tests or gas changes; the artifact is 15% larger.
- **Speed alone does not justify it**: a compute-heavy consumer gains about 1.4x, the frame metric does not move, and WebKit keccak is a little slower.
- **The reason to switch is where development happens.** evm2 comes from the same people as revm (alloy-rs, Paradigm: "we've rebuilt revm", "all our infrastructure uses EVM2"). If their own clients run on evm2, new forks and EIPs are likely to land there first and get the most production exercise there, while revm risks becoming the maintenance branch. That is a forecast, not something this spike measured. It is worth checking over the next fork (Amsterdam, which `webevm/revm` refuses today): which of the two implements it first, and which one alloy-rs ships fixes to.

**Decision (2026-12-22): shipped as an opt-in second engine**, `webevm/evm2`, with revm unchanged beside it. This supersedes the decision of 2026-12-05, which was to keep evm2 as a spike and revisit at Amsterdam. What changed is that evm2 now runs wasm in its own CI ([alloy-rs/evm2#1211](https://github.com/alloy-rs/evm2/issues/1211), closed 2026-12-10), on pushes to its `main` though not on pull requests, and the maintainer asked for it. See [ADR 0020](../../adr/0020-evm2-is-a-second-opt-in-wasm-engine.md), and revm-wasm's ADR 0008 for the packaging. Whether evm2 should one day REPLACE revm is still open, and Amsterdam is still a good moment to ask.

### What shipping it still needed, as of the spike

The first three are settled: a package of its own (`evm2-wasm`) on a shared loader (`evm-wasm-loader`), its own pinned toolchain, and upstream wasm CI. The list is kept as written.

- **Where the artifact lives.** The spike reuses revm-wasm's ABI and loader wholesale, so the natural home is revm-wasm itself (a second artifact, or a replacement), but the package, its types (`revmVersion`, `revmRevision`) and webevm's `REVM_ENGINE_ID = 'revm-wasm'` all say "revm".
- **Toolchain.** The evm2 build pins stable 1.100.1, separately from the shipped crates' 1.91.1.
- **Upstream wasm CI** ([alloy-rs/evm2#1211](https://github.com/alloy-rs/evm2/issues/1211)), so a wasm32 regression is caught there rather than here.
- **The reconstructed info of deleted accounts** in the outcome (see above) is exact only for the cases the corpus covers; a consumer must not read it, which is already the documented contract of the `deleted` flag.
- **Kingfisher** stays the one to watch if [refcell/needlefish#4](https://github.com/refcell/needlefish/issues/4) lands: its interpreter was fastest in every probe, but today it needs wasm64, which rules out Safari and iOS.

## Where the code is

Both branches are pushed.

- **revm-wasm, branch [`spike/evm2`](https://github.com/wighawag/revm-wasm/tree/spike/evm2)** (head `b4d4976`): `spikes/evm2/` (the crate, `build.sh`, `rust-toolchain.toml`), `packages/revm-wasm/test/evm2-differential.test.ts`, and the `REVM_WASM_PATH` override in `test/fixture-runner.ts` and `test/browser/browser.spec.ts`. Build needs rustc 1.100.1 with the `wasm32-unknown-unknown` target, and binaryen's `wasm-opt`.
- **webevm, branch [`spike/evm2-engine`](https://github.com/wighawag/webevm/tree/spike/evm2-engine)** (head `7a41791`, on `main` of 2026-12-05): the opt-in `EVM2_WASM` benchmark rows, the `BENCH_SUM_TO` / `BENCH_KECCAK_ITERS` overrides, and `scripts/swap-engine-wasm.sh`.
- The part 1 probes (raw evm2, revm and Kingfisher crates in `/tmp`) were throwaway and are not kept; their numbers are above.
