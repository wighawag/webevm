# evm2 and Kingfisher as wasm engines: can either replace revm behind `webevm/revm`?

Two new EVMs were announced in December 2026: **evm2** (alloy-rs/evm2, v1.0.0 released 2026-12-03, "rebuilt revm, up to 2x faster") and **Kingfisher** (the EVM inside refcell/needlefish, a zero-dependency Base client in Zig, which claims 2.1x to 9.6x over evm2 and revm natively). This folder records whether either one can be used the way revm is today: compiled to `wasm32-unknown-unknown` and installed through `createRevmEngine({wasm})` (ADR 0003, ADR 0006, ADR 0010).

Short answer: **evm2 can, today: it passes our gas gate and 29 of webevm's 30 revm-engine tests (the 30th checks revm's error wording) with no changes to webevm's `src/`. It is not faster where this package's headline number comes from (the 100-read frame), and it is about 1.4x faster on ADD-heavy compute.** Kingfisher is the fastest interpreter of the three in wasm, but it only builds for wasm64, which Safari and iOS cannot run, so it is not usable here without a port.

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
- evm2 declares `rust-version = 1.100`, newer than any stable toolchain installed here (1.98.1). The spike builds on `nightly-2026-11-25`. revm-wasm pins 1.91.1 (its ADR 0005), so an evm2 artifact cannot share that toolchain.
- Enabling the wasm `tail-call` target feature made no measurable difference on V8.

### Kingfisher in wasm

- Kingfisher is not a library. It lives in `src/execution/evm/` of the needlefish node monorepo, alongside Base-specific code (EIP-8130, B20 native precompiles, OP-stack fee handling). There are no tagged releases, and it is marked alpha. It does implement the mainnet forks from Frontier to Osaka, and its state interface (`state.zig` `Database`, a vtable of `basic`/`code_by_hash`/`storage`/`block_hash`) is synchronous, so the ADR 0010 seam would fit.
- **`wasm32-freestanding` does not compile.** The code assumes `usize == u64` (for example `interpreter.zig:98` indexes with a `u64`, `common/crypto/modexp.zig:260` slices with one), and 64-bit layout assertions fire (`jit/context.zig:128`, `state.zig:476`), because the JIT module is referenced even on targets that cannot JIT.
- **`wasm64-freestanding` compiles** with `-mcpu=generic+tail_call+bulk_memory+simd128`, but the interpreter then overflows the stack: `tco_abi.zig` sets `tail_mod = .auto` on wasm, so the tail-called handler chain recurses. Patching it to `.always_tail` makes it run with correct gas (the 3.8 ms above).
- **wasm64 (memory64) is a dead end for this package:** caniuse shows no support in any Safari or iOS version up to 27.3 TP, and WebKit is one of the two engines this package measures and recommends for. A wasm32 port of the interpreter tier is what would be needed. Raised as [refcell/needlefish#4](https://github.com/refcell/needlefish/issues/4).
- Its bounded `State.Limits` (accounts, slots, transient slots, journal entries) are a design choice that revm and evm2 do not have. The TSTORE workload failed with `StateFull` until they were raised, so a webevm engine would have to size them for the worst transaction it accepts.

## Part 2: evm2 behind the real seam

### What was built

Branch `spike/evm2` of revm-wasm (worktree `~/dev/worktrees/revm-wasm/spike/evm2`), directory `spikes/evm2/`: a crate that re-implements `revm-wasm-core` on evm2 (`src/core.rs`) and reuses the shipped `crates/wasm/src/lib.rs` almost verbatim as its ABI (`src/abi.rs`). The import module, the export names, the request blob, the extras blob and outcome format v5 are all unchanged, so **the published `revm-wasm@0.5.0` JS loader and `createRevmEngine({wasm})` run the evm2 artifact without a single change in webevm's `src/`**. Build: `spikes/evm2/build.sh` (cargo, then `wasm-opt -O3` with the same flags as `scripts/build-wasm.sh`) produces `out/evm2.wasm`, 1.42 MB against the shipped revm artifact's 1.23 MB (+15%).

Mapping notes, each one a place a production port would need care:

- **State ownership.** evm2 keeps an "accepted-state overlay" (a `CacheDB`) that caches backing reads ACROSS transactions. The node owns state (ADR 0010) and changes it between calls (cheats, `loadState`), so the spike replaces that cache with an empty one at the start of every request and never calls `ExecutedTx::commit`. Writes reach the host from `ExecutedTx::account_changes()` followed by `discard()`.
- **Validation switches** map one-to-one onto evm2's `EvmFeatures` (`NONCE_CHECK`, `BALANCE_CHECK`, `BASE_FEE_CHECK`, `BLOCK_GAS_LIMIT_CHECK`, `EIP3607`, `TX_CHAIN_ID_CHECK`), and the EIP-7825 cap onto `Version::tx_gas_limit_cap`, set per request through `set_block_and_execution_config_within_spec`.
- **Spec ids**: evm2's `SpecId` discriminants are revm's (both skip the non-EVM forks), so the request byte needs no table.
- **Transactions** are built as evm2 `TxEnvelope`s (legacy, 2930, 1559, 4844, 7702) with revm's `derive_tx_type` rule, wrapped in `Recovered` with the request's caller, so evm2 recovers nothing itself (ADR 0002's trusted sender works as before).
- **Blob base fee** is computed with alloy's `BlobParams` (Cancun, Prague, Osaka). evm2 takes a blob base fee, not an excess.
- **Not done:** `RECORD_CALLS` answers an always-empty section (the recorder would go in an evm2 `Inspector`), so `webevm-devnode`'s `console.log` would see nothing. The outcome's account list carries only touched accounts, not every loaded one; `webevm/revm` reads only `created` from it.

### Differential against revm (the revm-wasm corpus)

`packages/revm-wasm/test/evm2-differential.test.ts` on the branch runs the package's recorded corpus (`correctness`, `precompiles`, `bls`, `bench`, `logs`, `fees`, `commit`, `accesslist`, `typed`: 63 calls including reverts, halts and validation errors) through the shipped revm artifact and the evm2 artifact, and compares everything a consumer can observe: status, gas used, refund, return data, every log, the bloom, effective gas price, blob gas, touched accounts with their info, code and changed slots, and each group's final committed store. **No difference on any of the 63 calls.** Only the validation-error TEXT differs (evm2's error names are its own), and the test compares that only as "is a validation error".

### webevm's own revm-engine suite, run on evm2

All 26 `packages/webevm/test/revm*.spec.ts` files plus `worker.spec.ts` (30 tests: the differential conformance battery with receipts and post-state, the state tests, fees, access lists, invalid transactions, cheats, history, persistence, concurrency, the Worker recipe) were run with the evm2 artifact substituted for `revm-wasm`'s `wasm/revm.wasm`, in a separate worktree (`~/dev/worktrees/webevm/spike/evm2-engine`; the file was replaced with `rm` then `cp`, so pnpm's store copy is untouched). **29 of 30 pass on both Chromium and WebKit.**

The one failure is a test of the error TEXT, not of behaviour: `revm-engine.spec.ts:186` expects an unaffordable `eth_call` to be refused with revm's `LackOfFundForMaxFee`, and evm2 words the same refusal `InsufficientFunds { fee: 1000000000000000001, balance: 1000000000000000000 }`. The node classifies the refusal by the outcome's status, not its text (`src/revm.ts`), so the behaviour is identical and only the quoted words differ. A production port would either translate evm2's `HandlerError` names into revm's `InvalidTransaction` names in the ABI layer, so that `webevm/revm`'s promise of quoting revm's words still holds, or loosen that promise to "the engine's words".

### The real benchmark (`packages/benchmarks`)

Two opt-in rows were added, active only when `EVM2_WASM` is set, so the default suite is unchanged: `webevm-evm2-engine` (the `webevm-revm-engine` row with the evm2 artifact) and `evm2` (the raw `revm` row with the evm2 artifact).

```sh
EVM2_WASM=~/dev/worktrees/revm-wasm/spike/evm2/spikes/evm2/out/evm2.wasm pnpm --filter webevm-benchmarks test
```

**The gas gate passes**: on the full Chromium suite (18 tests passed), every row that reports gas, the 10 existing and the 2 evm2 ones, charges identical `computeGas`, `keccakGas` and `readGas`, and produce the same keccak-chain result. The node test (deploy, 20 signed transactions mined and committed, reads, `eth_estimateGas`) runs on evm2 end to end.

Timings at the suite's default sizes (`sumTo(2000)`, `keccakLoop(2000)`, 100-call frame) are at timer resolution on this machine (every revm and evm2 cell is 0.6 to 2.6 ms), so the interpreter rows were re-run at `BENCH_SUM_TO=30000 BENCH_KECCAK_ITERS=12000` (spike-only env overrides; above ~16.7M gas the node rows hit EIP-7825's cap). Machine: telemaque, 32 cores, idle (load 1.2). Each cell is the median of 3 runs, each run itself a median of 7 repeats, in ms:

| backend | Chromium compute (7.47M gas) | Chromium keccak (8.75M gas) | Chromium frame (100 reads) | WebKit compute | WebKit keccak | WebKit frame |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| ethereumjs-tuned | 200.2 | 298.0 | 5.2 | 246 | 339 | 8 |
| webevm-revm-engine | 11.8 | 14.6 | 2.2 | 8 | 10 | 2 |
| revm (raw) | 12.2 | 14.8 | 2.0 | 8 | 10 | 2 |
| **webevm-evm2-engine** | **8.6** | **14.5** | **2.0** | **5** | **12** | **2** |
| **evm2 (raw)** | **8.6** | **14.5** | **1.7** | **7** | **13** | **2** |

WebKit's `performance.now()` is clamped to 1 ms, so its cells are quantised. What the table says:

- **Compute (ADD/JUMPI loop): evm2 is about 1.4x faster on Chromium**, and faster but noisy on WebKit.
- **Keccak loop: no gain.** Equal on Chromium, and evm2 is 2 to 3 ms slower on WebKit. Both builds use the same keccak (`sha3` 0.11), so the difference is in evm2's KECCAK256/memory path or its WebKit codegen, not in the hash.
- **Frame (100 small `eth_call`s, the number the README cites): no difference.** At this size a read costs about 20 µs, which is the node, the boundary and the outcome blob, not the interpreter. Swapping the interpreter cannot move it.
- `callAvg` (a signed, recovered, mined transaction) is the same on both engines (~0.7 ms Chromium), as expected: signing and recovery dominate it.

The raw probes in part 1 agree: evm2 wins on jump-heavy code and loses on keccak/memory-heavy code.

Caveat on fairness: the shipped revm artifact is built with rustc 1.91.1 and the evm2 one with nightly 1.102, because evm2 cannot build on 1.91. Part 1's probes used the same nightly for both and found the same direction.

## Verdict and what it would take

- **evm2 is a credible drop-in.** Same ABI, same gas on everything tried, 15% larger. It speeds up compute-heavy reads and transactions, but not the frame metric or keccak-heavy code, and it is slower on WebKit keccak. Speed alone does not justify switching.
- **The stronger reason to switch is where development happens.** evm2 comes from the same people as revm (alloy-rs, Paradigm: "we've rebuilt revm", "all our infrastructure uses EVM2"). If their own clients run on evm2, new forks and EIPs are likely to land there first and get the most production exercise there, while revm risks becoming the maintenance branch. That is a forecast, not something this spike measured. It is worth checking over the next fork (Amsterdam, which `webevm/revm` refuses today): which of the two implements it first, and which one alloy-rs ships fixes to.
- **Before shipping it, the remaining work is:** the call recorder (an evm2 `Inspector`, needed for `webevm-devnode`'s `console.log`), the validation-error vocabulary (see above), a deliberate answer for the outcome's loaded-but-untouched accounts, the toolchain (it cannot share revm-wasm's 1.91.1 pin), and upstream wasm CI (#1211). Correctness is otherwise in good shape: the revm-wasm corpus, the benchmark gas gate and 29 of 30 of webevm's revm-engine tests agree with revm.
- **Kingfisher is the one to watch** if needlefish#4 lands: the interpreter alone was fastest in every probe. Today it needs wasm64, which rules out Safari and iOS.

## Where the code is

Both branches are local, not pushed.

- **revm-wasm, branch `spike/evm2`** (commit `ab9a390`; worktree `~/dev/worktrees/revm-wasm/spike/evm2`): `spikes/evm2/` (the crate, `build.sh`, `rust-toolchain.toml`) and `packages/revm-wasm/test/evm2-differential.test.ts`. Build with `spikes/evm2/build.sh` (needs `nightly-2026-11-25` with the `wasm32-unknown-unknown` target, and binaryen's `wasm-opt`).
- **webevm, branch `spike/evm2-engine`** (commit `c20cd43`): the opt-in `EVM2_WASM` rows in `packages/benchmarks/test/evm.spec.ts` and `test/helpers/{cut,backend-slim-node,backend-revm,revm-wasm-module}.ts`, plus the `BENCH_SUM_TO` / `BENCH_KECCAK_ITERS` overrides.
- The part 1 probes (raw evm2, revm and Kingfisher crates in `/tmp`) were throwaway and are not kept; their numbers are above.
