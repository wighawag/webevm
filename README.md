# webevm

A **slim, execution-only** in-browser EIP-1193 Ethereum node on
[`@ethereumjs/vm`](https://github.com/ethereumjs/ethereumjs-monorepo).

It sits BETWEEN bare `EVM.runCall` (too low-level: no blocks/receipts/logs) and a
full in-browser node (heavy): it uses `@ethereumjs/vm`'s `runTx` + a minimal mock
blockchain with `SimpleStateManager` (plain Maps, **no trie, no state-root** by
default) and **none** of the node / RPC / mempool / signing bloat. It exposes only
the read + signed-raw-tx methods a viem/wagmi client actually uses — signing stays
client-side — and **fails loudly** (`-32601`) at its intentional edges instead of
faking success.

- **Transport-agnostic core:** a node is just `{ request, mine, dumpState,
  loadState, onNewHead, getStateRoot, dispose }` where `request()` is an **async**
  EIP-1193 method. Because it's async, the SAME object works unchanged on the main
  thread or across a Worker boundary.
- **Optional Web-Worker hosting** via comlink helpers (`worker-entry` +
  `createWorkerNode()`), so `createNode()` (main thread) and `createWorkerNode()`
  (Worker) are interchangeable one-liners — the consumer never hand-rolls comlink.
  A Worker that must build something first (an [engine](#engine-ethereumjsevm-default-vs-revm-wasm-opt-in),
  which cannot cross the boundary) calls `exposeNode()` from
  `webevm/worker-host` instead: same api, same client, one line.
- **IndexedDB persistence** (`createIndexedDBPersistence()`), verified to survive a
  real page reload (state + balances + `eth_getLogs`).
- **Swappable ENGINE:** reads (`eth_call`/`eth_estimateGas`) and transactions both
  run on an injected engine — `@ethereumjs/evm` by default, or
  [revm-wasm](#engine-ethereumjsevm-default-vs-revm-wasm-opt-in) via the
  optional `webevm/revm` subpath (or [evm2](#evm2-the-other-wasm-engine-opt-in) via
  `webevm/evm2`) (measured **2.7× on Chromium /
  3.3× on WebKit** for a 100-read frame, byte-identical gas). One engine answers
  BOTH halves, so `node.engine` names the EVM that ran your reads and executed
  your transactions.
- **Simple by design:** account/signing methods are NOT implemented; legacy
  (type-0) receipts work (legacy-safe `effectiveGasPrice`); `eth_estimateGas`
  answers with the **smallest gas LIMIT the transaction succeeds at**, found by
  re-executing it (geth's binary search), not with the gas it consumes — the two
  differ by EIP-150's 63/64 rule the moment anything calls out or creates.

## Install

```sh
npm install webevm
# optional, only if you use the Worker helpers:
npm install comlink
```

(`@ethereumjs/*` and `@noble/hashes` are declared as direct dependencies and are
installed automatically; `comlink` is an optional peer used only by the Worker
entry/client.)

(`@eip-1193/over-port` is a direct dependency too: about 6 kB, with no runtime dependency of its own, and it is what `node.serveOn(port)` speaks. A consumer on the other end of that port installs it as well, for `providerOverPort`.)

## Usage (main thread)

```ts
import {createNode, createIndexedDBPersistence} from 'webevm';
import {createPublicClient, createWalletClient, custom} from 'viem';
import {privateKeyToAccount} from 'viem/accounts';

const node = await createNode({
  chainId: 31337,
  miningConfig: {type: 'auto'}, // mine one block per raw tx (pairs with sync)
  persistence: createIndexedDBPersistence(), // optional; survives reload
  initialBalances: {'0xf39…2266': 10n ** 24n},
});

const account = privateKeyToAccount('0x…');
const transport = custom(
  {request: ({method, params}) => node.request({method, params})},
  {retryCount: 0},
);
const wallet = createWalletClient({account, chain, transport}); // signs locally
const pub = createPublicClient({chain, transport});
// writes via signed raw txs only; reads via eth_call.
```

### `eth_sendRawTransactionSync` (the fast path)

Send + mine + return the receipt in ONE call (no receipt polling = the latency
win). With `miningConfig: {type:'auto'}` this is the default behaviour.

## Usage (Worker — same API)

```ts
// worker.ts
import 'webevm/worker-entry'; // calls comlink expose()

// main thread
import {createWorkerNode} from 'webevm/worker-client';
const worker = new Worker(new URL('./worker.ts', import.meta.url), {type: 'module'});
const node = await createWorkerNode({worker, chainId: 31337, miningConfig: {type: 'auto'}});
// node is the SAME { request, mine, dumpState, loadState, ... } shape — drive it
// with the SAME viem client code as the main-thread node.
```

**Errors cross whole.** A worker-hosted node rejects with the same `RpcError` a main-thread node does: same `code`, `message` and `data`, and `instanceof RpcError` on the main thread. So a revert's `data` reaches viem, which decodes it into your contract's custom error exactly as it would on the main thread. (comlink alone carries only an error's message; the worker host sends an `RpcError` across as a plain `{code, message, data}` object and the client rebuilds it, without touching comlink's global transfer handlers.) Any other error arrives as comlink delivers it: an `Error` with its message.

### A Worker that builds its own engine

`worker-entry` exposes the node the moment it is imported, which is what makes
the snippet above a one-liner, and it is also why you cannot import it to *add*
something. When your Worker has to build an [engine](#engine-ethereumjsevm-default-vs-revm-wasm-opt-in)
first (an engine cannot cross the thread boundary), write your own worker module
and call `exposeNode()`:

```ts
// my-worker.ts
import {exposeNode} from 'webevm/worker-host';
import {createRevmEngine} from 'webevm/revm';
import wasm from 'revm-wasm/revm.wasm'; // your bundler's asset rule

exposeNode({createEngine: () => createRevmEngine({wasm})});
```

That is the whole module. `createEngine` is called ONCE PER NODE (one engine
instance serves one node) and is the only thing this thread decides: your main
thread still passes `chainId`, `miningConfig` and the rest through
`createWorkerNode({worker, ...})` unchanged, and drives the result with the same
client code. The node proxy behind both paths is the same code in the package,
so there is nothing to copy and nothing to keep in sync.

**A function, not an engine.** `createEngine: createRevmEngine({wasm})` (no
arrow) passes the PROMISE instead of the factory, which is the one plausible typo
here. It is refused with a message that names both forms, said twice on purpose:
the worker logs it the moment the module loads, AND your `await
createWorkerNode(...)` on the main thread REJECTS with the same text, so the
mistake reaches the thread you made it on and the thread that was waiting.

**Creating the node yourself: `createNode`.** A layer that must take part in creating the node inside the worker (funding accounts at genesis, say, which has to happen before the node exists) passes a node FACTORY:

```ts
exposeNode({
	createEngine: () => createRevmEngine({wasm}), // optional, as before
	createNode: (options) => myCreateNode({...options, accounts: 10}),
});
```

It is called once per node with the options your main thread passed to `createWorkerNode()`, the engine from `createEngine` already merged in when that is set, and must resolve to a `SlimNode` (typed `(options: NodeOptions) => Promise<SlimNode>`). The node it returns is the one your main thread drives, through the same proxy as always, every member included. Omit it and the worker calls webevm's own `createNode`, exactly as before. A factory that throws or rejects makes `createWorkerNode()` reject with its message; one that is not a function is refused like a bad `createEngine`, logged by the worker AND rejecting `createWorkerNode()` with the same text.

**Console logging: `createConsoleLog`.** Solidity [`console.log`](#solidity-consolelog) in a Worker is enabled in the worker module, not through `createWorkerNode()` (its `consoleLog` option is typed `never` and refused at runtime, since the option is a function-bearing object that cannot be cloned into the Worker):

```ts
// my-worker.ts
import {exposeNode} from 'webevm/worker-host';
import {consoleLog} from 'webevm/console-log';

exposeNode({createConsoleLog: () => consoleLog()});

// main thread
const node = await createWorkerNode({worker, chainId: 31337});
const unsubscribe = node.onConsoleLog((entry) => show(entry.message));
```

Like `createEngine`, it is a function, called once per node, and its result becomes that node's `consoleLog` option on the worker thread (so a `createNode` factory receives it in its options, as it receives the engine). The default sink therefore prints in the WORKER's console, and a custom `consoleLog({onLog})` runs on the worker; the main thread receives the same entries, field for field, through `onConsoleLog`, which crosses the boundary as `onNewHead` does. A factory that enables console logging by itself works too. On a worker node without console logging, `onConsoleLog` throws synchronously, naming `createConsoleLog`. `createConsoleLog: consoleLog()` (the object, no arrow) is refused like a bad `createEngine`, logged by the worker AND rejecting `createWorkerNode()` with the same text; one that throws makes `createWorkerNode()` reject with its message.

**Do not `await` at the top level of a worker module before `exposeNode()`.** A
worker module that awaits something slower than a microtask (fetching wasm,
opening a database, `await createRevmEngine(...)`) before it calls `exposeNode()`
can miss the main thread's FIRST message, and then `createWorkerNode()` never
settles: comlink's handshake is posted while your module is still evaluating and
there is no listener yet to receive it. Measured on Chromium and WebKit, and not
fixable inside this package (nothing can register a listener before your module
gets that far). The recipe above is safe because `() => createRevmEngine({wasm})`
is synchronous at module scope: the factory defers the await into `createNode()`,
which is one of the reasons `createEngine` is a function. If you must await
something, do it INSIDE `createEngine`.

### Serving the node to another worker (worker to worker)

A consumer that runs in ANOTHER worker (an indexer, say) can use a worker-hosted node as its EIP-1193 provider directly, without the page relaying its requests. The page makes a `MessageChannel`, hands one end to the node with `node.serveOn(port)` (the client TRANSFERS it into the node's worker), and hands the other end to the consumer, which turns it back into a provider with [`@eip-1193/over-port`](https://www.npmjs.com/package/@eip-1193/over-port)'s `providerOverPort`:

```ts
// page
import {createWorkerNode} from 'webevm/worker-client';

const node = await createWorkerNode({worker: nodeWorker, chainId: 31337});
const {port1, port2} = new MessageChannel();
const served = await node.serveOn(port1);
indexerWorker.postMessage({provider: port2}, [port2]);
// later, to stop answering on that port: await served.close();

// indexer worker
import {providerOverPort} from '@eip-1193/over-port';

self.addEventListener('message', (event) => {
  if (event.data?.provider) {
    const provider = providerOverPort(event.data.provider);
    // provider.request({method: 'eth_blockNumber'}) goes straight to the node's worker
  }
});
```

Only `request` crosses; `onNewHead`, `mine` and the other controls stay with whoever holds `node`. An error the node raises arrives with its `code`, `message` and `data` (an unsupported method is still `-32601`). Call `serveOn` once per consumer: each call serves one port, each returns its own `close()`, and `node.dispose()` stops them all. Every request served this way queues on the node's one-request-at-a-time serialisation point like any other.

**It is the same call on a main-thread node.** `createNode()`'s node has `serveOn(port)` too and serves the port in place, so the two kinds of node stay interchangeable. (A main-thread node needs nothing from this package for it anyway: `serveProvider(node, port)` from `@eip-1193/over-port` works on it directly, since a node is an object with a `request`.)

**No page code relays the requests, but on Safari the page's thread still carries them.** WebKit routes `MessagePort` traffic between two workers through the main thread inside the engine, so a page that holds its thread busy stalls the consumer's requests until it yields (measured: zero answers during a one-second busy loop, all of them the moment it ends). Chromium carries them without the page's thread. Either way nothing in your page's JavaScript touches them.

## RPC surface (the contract)

This is a **curated, execution-only** method set — NOT a full EIP-1193 provider.
Anything not in the **supported** list below throws a real JSON-RPC
method-not-found (`-32601`) — it never fakes a result.

### Supported

| method | notes |
|---|---|
| `eth_chainId`, `net_version` | from `chainId` option |
| `eth_blockNumber` | latest mined block number |
| `eth_getBlockByNumber`, `eth_getBlockByHash` | header + (optional) full txs; roots are zero unless the node was created with [`computeStateRoot: true`](#state-root-computestateroot-off-by-default-opt-in). `miner`, `mixHash` and `logsBloom` are **real**: the first two are the block's [`blockEnv`](#genesis-pre-state--block-env) coinbase/prevRandao (the same values `COINBASE`/`PREVRANDAO` return to a contract), the third is the OR of the block's receipt blooms, so the standard pre-filter finds the logs that are there. `sha3Uncles`/`transactionsRoot`/`receiptsRoot`/`difficulty`/`totalDifficulty`/`size`/`nonce` are placeholders, and the header's `gasUsed` is **always `0x0`** (read the receipts' `gasUsed`) |
| `eth_call` | **runs on the [engine](#engine-ethereumjsevm-default-vs-revm-wasm-opt-in)**; pure (never mutates); an EIP-7702 `authorizationList` on the request is applied for the call (see [Hardfork](#hardfork-cancun-prague-osaka-default)), and from Prague on a `gas` too small to cover EIP-7623's calldata floor is refused with `-32000`. As on geth, a read is not held to EIP-7825's per-transaction cap on Osaka; reverts throw `RpcError(3, 'execution reverted')`; **at the head by default, and at any block in the window with `stateHistory`**, executing against that block's state and block environment (a block below what the node holds is refused, see [State reads at past blocks](#state-reads-at-past-blocks-statehistory)). geth-style **state overrides** (3rd parameter: `balance`, `nonce`, `code`, `state`, `stateDiff`) are applied for that call only, and a malformed or oversized value is `-32602`; any other override field, and **block overrides** (4th parameter), are refused with `-32602` rather than ignored |
| `eth_estimateGas` | **runs on the [engine](#engine-ethereumjsevm-default-vs-revm-wasm-opt-in)**; the **smallest gas LIMIT at which the request succeeds**, found by re-executing it, with intrinsic gas (incl. EIP-3860) **+ the request's EIP-2930 `accessList`** (2,400/address + 1,900/key, as geth charges it) as the floor. A request that succeeds at what it consumes (a transfer, a plain deployment) gets exactly that, in one extra execution, and one more in the later block described [below](#correctness-baked-in-from-day-one). A request that reverts at any limit gets `RpcError(3, 'execution reverted')` naming the decoded reason and carrying the callee's bytes; one that is simply too big for the allowance gets `-32000 gas required exceeds allowance` (geth's vocabulary), never a number. `gas` on the request is the **cap on the search**, capped in turn by the block gas limit and, from Osaka on, by EIP-7825's per-transaction cap of 16,777,216. From Prague on the estimate is never below EIP-7623's calldata floor, and an EIP-7702 `authorizationList` is charged (25,000 per entry) and its delegations applied, so the estimate executes the delegated code. **In the next block by default (after the transactions waiting for it, when there are some; see [below](#correctness-baked-in-from-day-one)), at the head with `latest`, and at any block in the window with [`stateHistory`](#state-reads-at-past-blocks-statehistory)**, and takes the same state overrides, like `eth_call` |
| `eth_getBalance`, `eth_getCode`, `eth_getStorageAt`, `eth_getTransactionCount` | state reads **at the head by default, and at any block in the window with `stateHistory`** (the values at the end of that block); see [State reads at past blocks](#state-reads-at-past-blocks-statehistory) |
| `eth_gasPrice`, `eth_maxPriorityFeePerGas` | **constant** (faked fee market — local chain) |
| `eth_feeHistory` | honours `newestBlock` (a block above the head is `-32000`); the window is clamped at genesis and at 1024 blocks, as geth clamps it, so a chain shorter than `blockCount` returns fewer entries; `baseFeePerGas` is each block's own and `gasUsedRatio` is summed from the block's receipts. `reward` is the **constant** `maxPriorityFeePerGas` (flat fee model), so this is not for real fee prediction |
| `eth_fillTransaction` | fills missing nonce/gas/fees of a tx request and returns `{tx, raw}` (the `raw` is **unsigned** — sign client-side); viem's `prepareTransactionRequest` uses it. Its gas estimate **runs on the [engine](#engine-ethereumjsevm-default-vs-revm-wasm-opt-in)** |
| **`eth_sendRawTransaction`** | accepts a **signed** raw tx (types 0, 1 and 2, and type 4 from Prague on); mines per `miningConfig`. Refused with `-32000` before execution, in geth's words: a gas limit below intrinsic gas or (from Prague on) below the calldata floor, one above the block gas limit or (from Osaka on) above 16,777,216, a fee below the base fee, a replayed or future nonce, a sender that holds code and signed it (EIP-3607), and a sender that cannot pay. When the transaction is not mined at once, the last four depend on what is mined before it: see [the transactions waiting for the next block](#correctness-baked-in-from-day-one). **Executes and commits on the [engine](#engine-ethereumjsevm-default-vs-revm-wasm-opt-in)**, through its transaction operation |
| **`eth_sendRawTransactionSync`** | the fast path: send + mine + return receipt in one call |
| `eth_getTransactionReceipt`, `eth_getTransactionByHash` | from the in-memory store. A transaction that waits for its block is found by its hash, with a null `blockHash`, `blockNumber` and `transactionIndex`, and has no receipt. One that was replaced or dropped is `null`. A transaction is reported whole, here and in a block with full transactions: its signature (`r`, `s`, `v`), its `accessList` and `authorizationList`, and as `gasPrice` what it paid, or the most it may pay while it waits. For an impersonated sender the signature is the one made up for it, which does not recover to it. A chain saved by any earlier webevm answers the same, since its records hold the signed bytes |
| `eth_getLogs` | address + topic filtering over mined logs, by `fromBlock`/`toBlock` or by `blockHash` (EIP-234; an unknown hash is `-32000`, a hash together with a range is `-32602`). An omitted `fromBlock` means block **0** here, where geth means `latest`. Every log (here and inside receipts) carries `blockTimestamp`, its block's timestamp (execution-apis#639). **Perf note:** a full linear scan over all logs per call (O(total_logs), no index/cache) — fine for a local chain |
| `eth_subscribe`/`eth_unsubscribe` | **`newHeads` only**; prefer `onNewHead()` over comlink |
| `evm_setBalance` / `evm_setNonce` / `evm_setCode` / `evm_setStorageAt` / `evm_setAccount` | anvil/hardhat-style runtime state cheats (mutate live state with no tx); with `computeStateRoot: true`, `getStateRoot()` reflects them straight away, and the next block's root includes them |
| `hardhat_setBalance` / `hardhat_setNonce` / `hardhat_setCode` / `hardhat_setStorageAt`, and the same four as `anvil_*` | Hardhat's and anvil's names for the first four state cheats, with exactly their effect, so viem's `setBalance` / `setNonce` / `setCode` / `setStorageAt` test actions in `hardhat` and `anvil` mode work unchanged. Wire shapes are the two nodes': `[address, quantity]`, `[address, code]`, `[address, slot, value]`. They answer what anvil answers under both names: `null` for balance, nonce and code, `true` for storage (Hardhat itself answers `true` for all four; the `evm_*` names still do). Validated where both nodes agree, `-32602` otherwise: a 20-byte address, a balance or slot below 2^256, a nonce below 2^64, code in whole bytes, and a storage value of **exactly 32 bytes** (`evm_setStorageAt` pads a shorter one). A nonce lower than the account's is accepted, as on anvil; Hardhat refuses it |
| `evm_setNextBlockTimestamp` / `evm_increaseTime` | time cheats: move [the node's clock](#mining), which stamps the next mined block (and so what `TIMESTAMP` reads). Anvil's, hardhat's and ganache's names and wire shapes, so viem's `setNextBlockTimestamp` / `increaseTime` test actions work unchanged. `[timestamp]` stamps the next block, which must be later than the head's (`-32000` otherwise, hardhat's rule; anvil also admits an equal one), returns `null`, and the clock carries on from it. `[seconds]` adds to the clock's offset and returns the total offset as a JSON number. Numbers, decimal and `0x` strings are accepted, up to a uint64 |
| `evm_setAutomine`, `anvil_setAutomine` | `[boolean]`: whether a transaction is mined as it is sent. Turned on, what waits and can run is mined. `null`. |
| `hardhat_getAutomine`, `anvil_getAutomine` | `[]`: whether it is on. |
| `evm_mine` | `[]`, `[timestamp]` or `[{timestamp?, blocks?}]` (anvil's and ganache's forms): mine `blocks` (default 1) blocks now, the first with whatever is pending (an empty block under auto mining), the first stamped `timestamp` if given; returns `"0x0"`. The RPC form of `node.mine()` |
| `anvil_mine` / `hardhat_mine` | `[blocks?, interval?]`, what viem's `mine()` sends: `blocks` (default 1; 0 mines none) blocks now; an `interval` moves the clock on that many seconds a block, 0 letting a block repeat its parent's timestamp, as on anvil (which takes `hardhat_mine` as an alias); returns `null` |
| `anvil_setBlockTimestampInterval` / `anvil_removeBlockTimestampInterval` | `[seconds]`: every block is its parent's timestamp plus `seconds` (0 repeats it), the wall clock not consulted, so a chain's timestamps do not depend on how fast it ran; a next timestamp still wins for its block; returns `null`. Remove returns whether one was set. Anvil's names (no other dev node has these), which viem's `setBlockTimestampInterval` / `removeBlockTimestampInterval` send in anvil mode |
| `debug_traceTransaction`, `debug_traceCall` | the steps, the calls or the touched state of a mined transaction or of a call, with the [`debugTrace`](#traces-debug_tracetransaction-debug_tracecall) option; without it `-32601` |
| `evm_snapshot` / `evm_revert`, and the same as `anvil_snapshot` / `anvil_revert` | roll the whole chain back. `evm_snapshot` returns an id (a quantity: `"0x0"` first, as on anvil, never reissued; Hardhat starts at `"0x1"`); `evm_revert [id]` restores what a consumer can read as it was (state, blocks and their hashes, receipts, transactions, logs, `getStateRoot()`, the [`stateHistory`](#state-reads-at-past-blocks-statehistory) window) plus the transactions waiting to be mined, and returns `true`, or `false` for an id it does not hold. Reverting **consumes** that snapshot and every one taken after it, as on Hardhat and anvil. The [clock](#mining) follows anvil: a pending next timestamp and the `evm_increaseTime` offset are restored, the interval is kept. With persistence, a revert saves the reverted chain. viem's `snapshot` / `revert` test actions work unchanged in every mode. See [Snapshots](#snapshots-evm_snapshot--evm_revert) for the cost |
| `evm_sendRawTransactionAs` / `evm_sendRawTransactionSyncAs` | `[raw, from]` — execute as `from`, **skipping ecrecover**. Only exist when `senderMode: 'trusted'`; otherwise a loud `-32601`. See [Sender mode](#sender-mode-recover-authenticated-default-vs-trusted-no-ecrecover) |

### Intentionally NOT supported (loud `-32601`)

- **Account/signing** (the point — sign client-side, send raw):
  `eth_sendTransaction`, `eth_accounts`, `eth_sign`, `eth_signTransaction`,
  `personal_*`, `wallet_addEthereumChain`, `wallet_switchEthereumChain`.

Need dev accounts anyway (a deploy tool or a test runner expecting anvil's or Hardhat's)? [`@webevm/devnode`](https://github.com/wighawag/webevm/tree/main/packages/devnode#readme) is a separate package that wraps a webevm node: `eth_accounts` answers with the standard test accounts, funded at genesis, and every other method reaches the node unchanged. The core stays execution-only.

A transaction that failed can be opened in its Solidity source, in the page: [`@webevm/debugger`](https://github.com/wighawag/webevm/tree/main/packages/debugger#readme).

Need a node on a port, for a wallet, a web app or a deploy command? [`@webevm/node`](https://github.com/wighawag/webevm/tree/main/packages/node#readme) is that, as the command `webevm-node`.

### Not implemented yet (would `-32601` today)

- JSON-RPC batch requests (array payloads); filter polling (`eth_newFilter` etc.);
  `eth_getBlockReceipts`; `eth_getProof`; `eth_createAccessList`; `eth_simulateV1`;
  `web3_clientVersion`/`eth_syncing`/`eth_coinbase`/…

## Correctness baked in from day one

- **Legacy-safe `effectiveGasPrice`**:
  `tx.maxFeePerGas ? min(maxPriorityFeePerGas, maxFeePerGas - baseFee) + baseFee :
  tx.gasPrice` — reading `maxFeePerGas` unconditionally throws on legacy (type-0)
  txs. Tested for BOTH legacy and 1559 receipts (verified in-browser).
- **`eth_call` / `eth_estimateGas` never mutate state** — they run on a state
  checkpoint that is reverted, and reset the EVM journal's warm/access tracking +
  the EIP-2200 original-storage cache per call (so a repeated warm-SSTORE estimate
  doesn't under-report and cause out-of-gas reverts).
- **One request at a time.** A node serves `request` / `mine` / `dumpState` /
  `loadState` / `getStateRoot` through a single queue, so a request is always
  answered against a SETTLED state. This is not politeness: reads and transactions
  share one checkpoint stack, `commit()` merges the top level down and `revert()`
  discards it, and neither knows who opened it — so two overlapping executions used
  to destroy each other's writes while BOTH reported success (a lost nonce, state
  torn at a message-frame boundary, an `eth_call` committing its own `SSTORE`, two
  transactions given the same block number). Fire as many requests as you like from
  as many pollers as you like; they queue. What it costs is latency, not
  correctness: a cheap read issued during a 209 ms `eth_estimateGas` search waits
  for it (0.1 ms → 208 ms, measured), which is why a game loop should not estimate
  every frame. One consumer-visible rule follows, and it applies to exactly one
  place: a `persistence.save()` hook (or a log adapter's `appendLog` / `compactLog`) must not await a call back into the node,
  because it runs while the queue is held so that its dump is a real snapshot and
  so that your request does not resolve before the write is durable. Everything
  else is unaffected — an `onNewHead` subscriber MAY call back (its request queues
  behind the block it was told about), and a request from anywhere else during a
  save simply waits its turn.
  [ADR 0012](docs/adr/0012-one-request-at-a-time-the-node-serialises-its-whole-public-surface.md)
- **Transactions waiting for the next block** (`miningConfig` `manual` or `interval`, or `evm_setAutomine` off) are counted by `eth_estimateGas` and `eth_fillTransaction`: with no block, or `pending`, the limit is measured on the state they will leave and in the block they will be in, since the transaction it is for is mined after them. With nothing waiting, and under `auto` mining, it is measured in the next block too: its number, and the time it would have if it were mined now, a time cheat included, as on anvil and Hardhat. Unless a time cheat or `blockEnv` sets that time, the limit is tried again in a block a second later, or in the one the timer will mine, and raised if it does not hold there: a cost that follows the clock may change in between. A transaction sent later than that can still need more. `latest`, a number or a hash measures at that block. One that could never run is refused when it is sent, with the error of `auto` mining: its nonce is used, or its sender cannot pay for it, even with what the transactions waiting before it will bring. One whose nonce is ahead waits, if the money for it is there or waiting. One that could run when it was sent and cannot at its turn is dropped with a `console.warn`, and costs the others nothing: its sender spent the money since, or its nonce was set past it. Its client gets no receipt, and hears the reason by sending the same transaction again. A second transaction with the same sender and nonce takes the place of the one that waits, if it raises both `maxFeePerGas` and `maxPriorityFeePerGas` (or the `gasPrice`, which counts as both) by 10%, rounded up, as Hardhat asks (and geth, within a wei). It is refused with `replacement transaction underpriced` otherwise. The same transaction sent again is accepted, and waits once. See [ADR 0022](docs/adr/0022-a-timer-mines-what-can-run-and-estimates-count-the-queue.md) and [ADR 0027](docs/adr/0027-mining-is-turned-on-and-off-and-a-queue-mines-what-can-run.md).
- **An engine that fails** (it threw, which is not a revert) leaves nothing behind: what it wrote is undone, and the chain goes on. The request fails with code `-32000` and `the engine (…) failed on …`. A transaction that does it is dropped, and its nonce can be used again. `mine()` names it, under manual mining, and the others wait for the next block. Any other mining mines the others, unless what the engine answered cannot be used, or the transaction is the one this call sent: then they wait too. See [ADR 0025](docs/adr/0025-an-engine-that-fails-leaves-nothing-behind.md).
- **`eth_estimateGas` returns a gas LIMIT, not the gas consumed.** It used to
  report `executionGasUsed` + intrinsic gas, which is exact and is the wrong
  question: under EIP-150's 63/64 rule a `CALL`/`CREATE` is forwarded at most
  63/64 of the gas left, so a transaction whose limit equals its own consumption
  starves its sub-call. Deploying through the standard CREATE2 factory with such a
  limit returns `status: 0x0` and no contract — and a caller that then points a
  proxy at the address that was never deployed gets `0x` back instead of a
  failure. So the method now searches for the smallest limit that SUCCEEDS, as
  geth does: one run at the upper bound (the request's `gas`, capped at the block
  gas limit), one probe at the measured consumption — which answers a transfer or
  a plain deployment exactly, with no search — and otherwise a bounded
  bisection above it. Gas CONSUMED is still verified equal to `runTx`'s
  `totalGasSpent`; you read it off a receipt's `gasUsed`. The estimate is exact to
  the gas (one less and the transaction fails) except in three cases where it is
  deliberately high, all erring in the direction that costs you nothing: a contract
  that costs more in the block a second later, or in the timer's (the bullet above),
  a request naming an **access list** (the list is charged while the probe under it
  still prices those entries cold — see the bullet below), and a contract that
  **reads `GAS` and spends what it finds**, whose search may stop at the smallest
  limit it has proven to work rather than at the true minimum.
- **A request's EIP-2930 access list is CHARGED by `eth_estimateGas`** (2,400 per
  address, 1,900 per storage key), because the node's own intrinsic-gas refusal
  sends you to `eth_estimateGas` for the number a transaction needs, and that
  number has to be one the node would then accept. It is a slight OVER-estimate
  for entries the transaction really touches (the read underneath carries no
  access list, so those accesses are priced cold), which is the safe direction: a
  client uses an estimate as its gas limit. Mined transactions are unaffected;
  they are charged and warmed by whichever engine executed them.

## State reads at past blocks (`stateHistory`)

Every method that reads state at a block (`eth_call`, `eth_estimateGas`, `eth_getBalance`, `eth_getCode`, `eth_getStorageAt`, `eth_getTransactionCount`) is served at the head. **By default that is all:** the node keeps one state, the one at its head, and a block below it is refused. **With `stateHistory: {blocks: N}` it also serves the last N blocks below the head**, answering exactly as a node holding that block's state would, on both [engines](#engine-ethereumjsevm-default-vs-revm-wasm-opt-in):

```ts
const node = await createNode({chainId: 31337, stateHistory: {blocks: 64}});
// With block 100 the head, blocks 36 to 100 are readable:
await node.request({method: 'eth_getStorageAt', params: [contract, slot, '0x40']});
await node.request({method: 'eth_call', params: [{to: contract, data}, '0x40']});
```

This is what a client needs whose head moves between reading a block number and issuing the reads it pins to it (interval mining, a second tab, a transaction of its own): `eth_getLogs` up to block K and `eth_call` at block K then describe the same moment.

- **Served, always:** `latest`, `pending`, `safe`, `finalized`, an omitted block, and a number, a hash or an EIP-1898 `{blockNumber}` / `{blockHash}` object that names the **head** block. Pinning to the block you just read is the common case, and that block is usually the head. `pending` is the head because queued transactions (`manual`/`interval` mining) have not executed yet, with two exceptions: `eth_estimateGas` (with no block too) and `eth_fillTransaction` [run them first, and are measured in the next block](#correctness-baked-in-from-day-one), and `eth_getTransactionCount(addr, 'pending')` (and the nonce `eth_fillTransaction` fills) counts the sender's queued transactions, so two sends before a mine get two nonces.
- **Served with `stateHistory: {blocks: N}`:** any block K from `head - N` to the head, named by number, hash, `{blockNumber}` / `{blockHash}`, or `earliest` while block 0 is in the window. The four point reads return the values at the end of block K. `eth_call` and `eth_estimateGas` **execute** at K: against K's state AND K's block environment (`NUMBER`, `TIMESTAMP`, `COINBASE`, `PREVRANDAO`, `BASEFEE`, `GASLIMIT`), with `BLOCKHASH` answering for the blocks below K and zero from K up, and with state overrides applied on top of K's state. (`eth_estimateGas` at K still caps its search at the head's block gas limit, since the number is for a transaction you would send now.) An `evm_set*` cheat shows at the head it was applied on top of (as `latest` always has) and, once the next block is mined, from that block on, never at an older block; a call, an estimate or a reverted transaction never changes what the past was.
- **Refused, `-32000 historical state not available`:** a block below what the node holds: without `stateHistory`, every block below the head; with it, every block below `head - N` (and, after loading a dump that held less history, below where its history starts). The message names the oldest block the node can serve and the option that widens the window. geth answers pruned state with `-32000 missing trie node`, so a client handles both the same way.
- **Refused, `-32000 header not found`:** a block above the head, or a hash no block has (geth's wording).
- **Refused, `-32602`:** a block parameter that is not a block reference.

Blocks, receipts and logs are **not** affected by any of this: `eth_getBlockByNumber` and `eth_getLogs` work at any height. Up to and including 0.7.0 the six state methods ignored the block parameter and answered from the head, which was silently wrong: a client that pinned `eth_getLogs` and `eth_call` to the same block got logs as of that block and storage as of a later one.

**Opt-in, with no default window.** A node created without the option records nothing, pays nothing and refuses below the head. `N` must be a positive safe integer; anything else throws at construction. It works with and without `computeStateRoot`: every node runs on the same flat state the history records. The history **is persisted**: `dumpState` carries it and `loadState` restores it, so an [IndexedDB](#persistence-indexeddb) reload serves the same window. A dump written without history (or before this option existed) still loads, with history starting at its head; a dump holding more blocks than the loading node's N is cut to N, one holding fewer serves what it has. The option passes through `createWorkerNode` / `exposeNode` like every other, and historical reads work the same over a port handed to `node.serveOn(port)` as through `node.request`.

**How it works:** an undo log over the node's one state, not copies of it. While block j is built, the node records, for each account, code entry and storage slot the block changes, the value it had at the end of block j - 1; the records of the last N blocks are kept and older ones evicted as each block is mined. A point read at K takes the first record for its key after K, or the live value. A historical `eth_call` applies every key changed since K as a state override inside the call's own reverted checkpoint. The reasoning, and the alternatives rejected (per-block snapshots, retained tries, diffing), is [ADR 0013](docs/adr/0013-bounded-state-history-is-an-undo-log-over-the-flat-state.md); the gate every state method goes through is `historicalBlock` in `src/node.ts`.

### What it costs

Measured, not estimated: [`docs/spikes/bounded-state-history-cost/results.md`](docs/spikes/bounded-state-history-cost/results.md) (the script that produced it is beside it). V8 under Node on a desktop CPU, so read the orders of magnitude.

- **Memory: about 300 bytes per changed key per retained block**, for a key that held a value before the block; about 50 bytes for a key the block created; plus well under 1 KB per retained block. The keys a block changes are every storage slot written, every account touched (a simple call touches 3: sender, callee, coinbase) and every contract deployed. Clearing an account's storage (creation over existing storage, `SELFDESTRUCT`) records every slot it held, once. Memory is linear in keys: 10 times the slots per block is 10 times the memory.
- **Per block: nothing measurable.** The record is taken at the write, where the key is already in hand.
- **A historical `eth_call` / `eth_estimateGas` costs in proportion to the keys changed since K:** about 0.8 µs per distinct key changed in blocks K+1 to the head (each is applied before the call runs), plus about 0.03 µs per further record of a key already applied. At the head it is an ordinary call.
- **A historical point read is microseconds:** it looks its one key up in the records after K and stops at the first that names it.
- **In `dumpState` (what IndexedDB stores): about 80 to 200 bytes per recorded key.**

**Sizing it for a game.** A game that mines one block per move, where a move rewrites M = 100 storage slots, with a window of N = 256 blocks: 256 x 103 keys x 300 bytes is about **7.9 MB** (measured: 7.92 MB), and a call at the oldest block in the window applies the 103 distinct keys over 26,368 records in about **0.5 ms**. If instead every block wrote 100 slots nobody wrote before, the memory drops to about 1.4 MB (the records hold "absent") but a call at the oldest block applies 25,600 distinct keys: about **20 ms**. So: memory is about N x (keys per block) x 300 bytes, and the call at K is about 0.8 µs per distinct key changed since K. A window a few blocks deeper than your client's worst-case lag (how far the head can move between reading a block number and pinning reads to it) is usually all a game needs; `N = 16` at M = 100 is about 0.5 MB.

## State root: `computeStateRoot` (off by default, opt-in)

```ts
const fast = await createNode();                                // default: no state root
const conformant = await createNode({computeStateRoot: true});  // + a real state root
```

**Every node runs on ONE state**: our `SimpleStateManager` subclass, plain Maps
with no trie. `computeStateRoot: true` does not change that state or how anything executes; it
ADDITIONALLY keeps a Merkle-Patricia trie **derived** from it, updated at the end
of each block from the keys that block changed, and reports the trie's root
([ADR 0014](docs/adr/0014-the-trie-is-derived-from-the-flat-state-not-a-state-manager.md)).

- **Without it** (default): no trie and no trie work at all. Block
  `stateRoot`/`receiptsRoot`/`transactionsRoot` are zero placeholders and
  `node.getStateRoot()` throws (there is no root).
- **`computeStateRoot: true`** (opt-in): `node.getStateRoot()` returns the **real** root (including
  `evm_set*` cheats made since the last block) and every block header carries the
  root of its post-state. This is what lets the node be **conformance-tested
  against `ethereum/tests` GeneralStateTests** (they verify exactly that post-state
  root). Execution never touches the trie, so what it costs is a root update per
  block proportional to what the block changed, and it works with **both
  engines**, the [revm engine](#engine-ethereumjsevm-default-vs-revm-wasm-opt-in)
  included. Everything else is the same as without it: `dumpState` carries the full
  state, storage included (the trie is not serialised; `loadState` rebuilds it, so
  a reloaded chain reports the same roots), and
  [`stateHistory`](#state-reads-at-past-blocks-statehistory) works in it.

**What it costs, measured.** Execution costs exactly what it costs without the option: reads, `eth_call` and MGas/s do not move on either engine, and gas is identical (the benchmark suite's gas gate covers both `computeStateRoot` rows). What it adds is the root update at the end of each block, and that is **linear in the storage slots the block changed, at about 0.1 ms per slot** (80-130 µs across two runs, the same on both engines and in Chromium and WebKit, because the update runs in JS after execution whichever engine ran it). A one-slot block (a small transaction) gains about 0.25 ms; 100 slots about 9-10 ms; **300 slots about 25-39 ms**; 1,000 slots about 100-125 ms. So for a game that rewrites a few hundred slots per block, the root update, not execution, is the block's cost: on the revm engine a 300-slot block goes from under 1 ms to 26-39 ms. Leave the option off unless you need the root. Source: the `computeStateRoot` rows and the root-update measurement in [`packages/benchmarks`](packages/benchmarks), figures and conditions in [`docs/spikes/computestateroot-cost-benchmark/measurements.md`](docs/spikes/computestateroot-cost-benchmark/measurements.md) (the per-slot cost is tracked in [`work/notes/observations/2026-09-28-computestateroot-root-update-dominates-a-game-block.md`](work/notes/observations/2026-09-28-computestateroot-root-update-dominates-a-game-block.md)).

**Turning it on cannot change what a contract does.** One case is worth
spelling out, because Ethereum itself changed its answer: a contract CREATED at an
address that has no nonce and no code but **already holds storage** (reachable via
`evm_setStorageAt`, `evm_setAccount`, `initialState` or a `loadState`). Every node,
with or without `computeStateRoot` and on both engines, follows the reference spec (EIP-684 plus the
Yellow Paper, as execution-specs now specifies it): that is **not** a collision,
so the creation **succeeds** and the old storage is **wiped**, and the new contract
starts empty. A nonce or code at the target is still a collision, refused
everywhere. EIP-7610 (a collision on storage too) is not what this node does: it
never became final, the reference spec went the other way, and the storage-only
shape is being retired on mainnet by bumping those accounts' nonces instead. The
evidence is in
[`work/notes/findings/storage-only-creation-collisions-are-not-refused-by-the-reference-spec.md`](work/notes/findings/storage-only-creation-collisions-are-not-refused-by-the-reference-spec.md).
(A root-computing node, then called `'trie'` mode, used to refuse that creation,
because it ran on `MerkleStateManager`, whose real `storageRoot` fed the EIP-7610
check; that asymmetry is gone.)

A DELETED account likewise behaves the same everywhere: a `SELFDESTRUCT` (or an
EIP-161 empty-account clearing) takes the account's storage with it, so a
destroyed contract's slots read `0` and `dumpState` stops carrying them. Neither
case lets a new contract *inherit* old storage, which is the part that would
silently corrupt results. `@ethereumjs/statemanager`'s own
`SimpleStateManager.deleteAccount` leaves storage where it was, and before 10.1.3 its
`clearStorage` did nothing, so the node overrides both
([ADR 0007](docs/adr/0007-we-override-simplestatemanagers-no-op-clearstorage.md)).

## Sender mode: `'recover'` (authenticated, default) vs `'trusted'` (no ecrecover)

```ts
const authentic = await createNode({senderMode: 'recover'}); // default
const fast = await createNode({senderMode: 'trusted'}); // skips ecrecover
```

`ecrecover` is a **fixed cost per transaction** and it dominates small ones
(~1.6 ms in JS, ~0.4 ms on the revm engine's own secp256k1). A client that signed
a tx **already knows** the sender, so re-deriving it on a local chain is pure
waste.

- **`'recover'`** (default): derive the sender from the signature, exactly as a
  real node does. The tx is self-authenticating. This is the only mode that is
  safe when the node is reachable by a caller you do not control.
- **`'trusted'`**: enables `evm_sendRawTransactionAs` / `evm_sendRawTransactionSyncAs`,
  which take `[raw, from]` and **skip ecrecover**. Measured **~6.2× on the isolated
  transaction path** (2.09ms → 0.33ms per tx, signing outside the window) and
  **~3.6× end-to-end** through a viem-style client (2.37ms → 0.66ms per tx — the
  residual is the *client's own* signing). Gas, status, logs, receipts and
  post-state are **byte-identical** to `'recover'` (asserted field-by-field in
  `test/trusted-sender.spec.ts`, and again with the revm engine installed in
  `test/revm-trusted-sender.spec.ts` — the same suite, parameterised by engine).

**The gap depends on the engine, and it has narrowed.** `'recover'` derives the
sender with the **installed engine's** `ecrecover` when it has one —
[`webevm/revm`](#engine-ethereumjsevm-default-vs-revm-wasm-opt-in)
does, at zero additional bytes, since the `0x01` precompile's secp256k1 is already
in that wasm module. That makes the recovery ~4.3× cheaper (2.02ms → 0.65ms per
isolated tx), so on a revm-backed node the `'recover'` vs `'trusted'` ratio is
**~2.8×** rather than ~6.2×. `'trusted'` is still worth having; it has stopped
being the dominant lever. The two implementations are proven to authenticate
identically — including refusing the same malformed, high-`s` (EIP-2) and
wrong-recovery-id signatures — in `test/revm-sender-recovery.spec.ts`. All figures
measured 2026-08-11:
[measurements](docs/spikes/sender-recovery-uses-the-engines-ecrecover/measurements.md).

The sender you supply is the sender **on every engine**, including when the
signature on the wire recovers to somebody else (which is the case the mode exists
for). It is not a property an EVM works out: the node decides it once and passes it
across the [engine](#engine-ethereumjsevm-default-vs-revm-wasm-opt-in) seam as
`TransactionRequest.sender`, so the account charged, the nonce advanced and the
receipt's `from` are the same address whichever EVM executed the transaction. Both
engine specs assert that to the wei, from a transaction signed by one account and
submitted claiming another
([amendment 3](docs/adr/0006-the-engine-is-an-injected-object-not-a-named-string.md#amendment-3-the-sender-crosses-the-seam-as-a-value-not-as-a-method-an-engine-calls)).

The primitive says exactly one thing: **execute this tx as this sender, do not
recover**. It is *not* an impersonation feature. Two different callers want it:

1. **An ordinary, genuinely-signed tx** that just wants to bypass a redundant
   recovery. The signature is real, merely unverified.
2. **A higher layer implementing impersonation** (anvil/hardhat style) on top: it
   holds no key, so it *fabricates* a signature, serialises the tx, and passes the
   claimed sender. This node never needs to know that happened.

Impersonation itself — an address registry plus unsigned `eth_sendTransaction` —
is account **policy**, and this package has no accounts by design. It belongs in a
layer above.

> **⚠️ `'trusted'` removes the only thing binding a tx to its sender.** Any caller
> can claim any address. Use it for a local, same-origin dev chain or an in-browser
> game. **Never** expose a `'trusted'` node over a transport an untrusted caller
> can reach.

### Caller contract (fabricated signatures only — case 2 above)

- **Make the tx bytes unique per sender.** `from` is *not* part of a transaction —
  it is the *output* of recovery — so the hash comes from the bytes alone. Two
  fabricated txs sharing a dummy signature, nonce, `to` and data hash **the same**
  even for different claimed senders, and would silently overwrite each other in
  the receipt/tx maps. Derive the dummy `r` from the sender address. (anvil hit
  exactly this: foundry #4210.)
- **Fabricated txs are not portable to a `'recover'` node.** `dumpState` stores raw
  tx bytes, so such a dump carries txs no authenticated node could validate. Fine
  for a local chain; do not treat it as replayable chain history.

Both caveats apply *only* to fabricated signatures. Genuinely-signed txs (case 1)
are unaffected: real signatures already differ per signer and validate anywhere.

## Engine: `@ethereumjs/evm` (default) vs revm-wasm (opt-in)

```ts
import {createNode} from 'webevm';
import {createRevmEngine} from 'webevm/revm';
import {wasmUrl} from 'revm-wasm/wasm-url';

const js = await createNode({}); // default — everything on @ethereumjs/evm
const fast = await createNode({engine: await createRevmEngine({wasm: wasmUrl})});

fast.engine.id; // 'revm-wasm' — which EVM this node was created with
```

The **engine** is the EVM behind the node, and the seam it plugs into has two
operations: a read-only **call** (`eth_call`, `eth_estimateGas` and
`eth_fillTransaction`'s estimation) and a committing **transaction** (the mining
path). It is an injected **object**, never a name the core resolves, so the core
imports no engine you did not
([ADR 0006](docs/adr/0006-the-engine-is-an-injected-object-not-a-named-string.md)).
An engine implements BOTH operations: one that brings only `call` is refused at
`createNode()` rather than half-served, because the node has no second EVM to mine
on and would otherwise run two.

- **`@ethereumjs/evm`** (default): the node's own EVM, on both operations, exactly
  as it has always behaved — including the pure-read checkpoint/revert and the
  EIP-2929 warm/access reset for a read, and full validation for a transaction.
  Costs nothing: no option, no extra bytes, no wasm.
- **revm-wasm** (opt-in, `webevm/revm`): the same reads AND the same
  transactions on [revm](https://github.com/bluealloy/revm) compiled to
  WebAssembly, charging **byte-identical gas**
  ([ADR 0003](docs/adr/0003-revm-wasm-is-the-engine-direction.md)). It reads and
  writes the node's own authoritative state through host callbacks — nothing is
  copied into wasm, a transaction writes back only the accounts it touched and
  the slots that changed, and a value it wrote is visible to the next `eth_call`
  with no sync step
  ([ADR 0010](docs/adr/0010-revm-reads-and-writes-through-host-callbacks-the-node-keeps-owning-state.md))
  — and runs both against the node's own
  **real block environment**: a contract reading `block.basefee`,
  `block.prevrandao`, `block.coinbase`, `block.number` or `block.timestamp`
  inside an `eth_call` gets the same answer from either engine. The differential
  conformance battery diffs exactly that, through a contract, because gas cannot
  see it: those opcodes are fee-independent, so an engine running your read
  against a block your node never had would still charge byte-identical gas.

**Measured, on the node — not on the raw engines.** The `frame` row is 100 small
view reads back to back against the 16.6 ms 60fps budget, median of 7 repeats,
one ordinary laptop
([conditions + raw samples](docs/spikes/revm-engine-under-conformance-and-gate/frame-measurements.md)):

| configuration | Chromium | WebKit |
|---|---|---|
| `createNode({})` — default `@ethereumjs/evm` engine | 10.2–10.4 ms (~62% of the frame) | 13.0 ms (~78%) |
| `createNode({engine: revm})` — **the node**, on revm | 3.5–3.9 ms (~22%) | 4.0 ms (~24%) |
| raw revm-wasm, no node, owning its own state (context only) | 2.9–4.2 ms | 4.0 ms |

So for this call shape the node itself gets **roughly 2.7× on Chromium and 3.3×
on WebKit**, and the node's per-call dispatch (the gap between rows 2 and 3) is
small — a fraction of a millisecond per 100 reads on Chromium, and below the
measurement floor on WebKit (which clamps `performance.now()` to 1 ms).
Do not quote the third row as what you get, and do not mix these with the
**raw-engine** figures elsewhere (11× compute / 19× keccak, and a 12.4 ms → 3.8 ms
frame): those compare interpreters with no node in the path, on a different, quiet
machine. Heavier calls (tight arithmetic, keccak loops) gain much more than this
frame row, which is dominated by per-call overhead rather than by execution.

**Scope of the revm engine: both halves, and state stays the node's.** It
implements the seam's read half AND its transaction half, so with it installed
your `eth_call`s, your `eth_estimateGas` and your mined transactions all run on
revm, against the node's own state. The node's own half never moves either way:
block construction, `cumulativeGasUsed`, receipt assembly, the RPC layer,
transaction parsing and sender derivation are the node's, on every engine — the
sender crosses the seam as a required value on the request, so an engine executes
on behalf of the address the node states rather than recovering one of its own (see
[Sender mode](#sender-mode-recover-authenticated-default-vs-trusted-no-ecrecover)).

**The block gas limit is a real limit, on both engines.** A transaction whose gas
limit exceeds the block's is REFUSED, with an error naming both numbers and the
knob, rather than mined against a limit the block does not have. If you want
enormous gas limits, say so: `createNode({blockGasLimit: 100_000_000n})`. The
block then really is that large, `GASLIMIT` reports it to a contract and
`eth_getBlockByNumber` reports it too, and both engines honour it by construction
because they are handed the same block.

This used to be the one place the two engines answered differently: the node told
`@ethereumjs/vm` to skip that check (`skipBlockGasLimitValidation`), while
`revm-wasm` expresses the same relaxation as a simulation switch it refuses to
combine with committing, so the same transaction was mined on the default engine
and rejected on revm. The flag is gone. A per-transaction exemption one engine
could not honour became a configured property of the block that both can, and the
node's default read budget for an `eth_call` that names no `gas` is deliberately
NOT tied to it (a bigger block should not silently buy every unbudgeted read a
longer runaway; pass `gas` on the call instead).

```ts
// both wasm delivery shapes are the SAME code path — `wasm` takes bytes, a URL,
// a string, a Response, or an already-compiled WebAssembly.Module.
import {wasmUrl} from 'revm-wasm/wasm-url';         // bundler-resolved asset
await createRevmEngine({wasm: wasmUrl});
await createRevmEngine({wasm: '/assets/revm.wasm'}); // fetched at runtime, so you
                                                     // can paint UI first
```

**`eth_call` semantics, not transaction semantics.** A read is not a
transaction, so the engine runs it with revm's simulation switches
(`disableBaseFee`, `disableBlockGasLimit`, `disableEip3607`), the same validity
rules every real client turns off to serve `eth_call`. That is what keeps a read
from an address holding **no ether** (including the zero address, which is what
`from` defaults to) working against a block with a real base fee, and a read from
an address that holds **code** (smart accounts, ERC-4337, multicall aggregators)
working at all: EIP-3607 is a rule about *sending* a transaction, and
`@ethereumjs/evm`'s `runCall` never enforced it either. The switches belong to
reads only: they are never combined with committing, which `revm-wasm` refuses
outright. **Your transactions get none of them** — the same engine's transaction
operation relaxes nothing, checks the nonce, and charges real fees, because a
transaction that runs with relaxed validity is not a transaction.

What is relaxed is a transaction's **validity**, never the **value transfer**:
revm's `disableBalanceCheck` is deliberately left off, so an `eth_call` carrying
more ether than the sender holds fails on either engine, exactly as it does on
geth (`ErrInsufficientBalance`). A read never invents funds it can then report.

Caveats, all of them real:

- **With and without `computeStateRoot`.** revm reads the node's state SYNCHRONOUSLY (an
  interpreter has no suspension point mid-opcode) through `SimpleStateManager`'s
  checkpoint stacks
  ([ADR 0005](docs/adr/0005-revm-reads-the-nodes-state-through-simplestatemanagers-stacks.md)),
  and every node runs on that state: with `computeStateRoot: true` the trie is derived
  from it after each block and never read during execution
  ([ADR 0014](docs/adr/0014-the-trie-is-derived-from-the-flat-state-not-a-state-manager.md)),
  so `createNode({computeStateRoot: true, engine: revm})` gives the fast engine and a
  real state root together. (It used to throw at construction.)
- **Only the hardforks it can COST.** The engine serves `berlin` through
  `osaka`, which covers every fork the node offers ([Hardfork](#hardfork-cancun-prague-osaka-default)),
  and refuses `amsterdam` at construction, naming the reason: its gas model is
  not the one the node's shared intrinsic-gas arithmetic implements, so
  `eth_estimateGas` could hand you a gas limit computed under the wrong rules.
  `prague` and `osaka` were refused until the node applied their gas rules
  itself: the node never hands revm a read below EIP-7623's calldata floor, the
  engine lifts EIP-7825's per-transaction cap on reads as geth does
  (`disableTxGasLimitCap`, `revm-wasm@0.5.0`), and the node recommends no gas
  limit outside either
  ([ADR 0015](docs/adr/0015-the-forks-gas-rules-on-the-read-path-are-the-nodes-admission-and-intrinsic-gas-stays-off-the-seam.md)). The pre-Shanghai forks were
  refused too until `revm-wasm@0.3.1`, because both this node and revm charged
  EIP-3860's initcode word cost on forks that predate it; the node now charges
  that term only where `@ethereumjs/common` says the protocol does, and the
  three are back. The admitted range has an end at the BOTTOM too: the shared
  formula hardcodes EIP-2028's 16 gas per non-zero calldata byte, which was 68
  before Istanbul, so nothing below Istanbul is admissible without gating that
  term as well (anything in neither table is refused outright). Measurements:
  [`docs/spikes/prague-intrinsic-gas-floor-or-refuse/`](docs/spikes/prague-intrinsic-gas-floor-or-refuse/measurements.md),
  [`docs/spikes/intrinsic-gas-charges-eip-3860-on-forks-that-predate-it/`](docs/spikes/intrinsic-gas-charges-eip-3860-on-forks-that-predate-it/measurements.md)
  and [`docs/spikes/clause-b-covers-only-eip-3860-not-the-rest-of-the-formula/`](docs/spikes/clause-b-covers-only-eip-3860-not-the-rest-of-the-formula/measurements.md);
  reasoning: [ADR 0008](docs/adr/0008-the-revm-engine-admits-only-hardforks-it-can-cost.md).
  `REVM_SPEC_BY_HARDFORK` and `REVM_REFUSED_HARDFORKS` are exported if you want
  to ask in code. They are frozen: a reading surface, not an editing one, so
  re-admitting a fork by assigning to one of them fails at your assignment
  rather than quietly removing the guard.
- **One engine instance serves one node.** `connect` binds it; handing a
  connected engine to a second `createNode()` throws (it would otherwise
  re-point the FIRST node's reads at the second node's state). Call
  `createRevmEngine()` per node, passing the same compiled `WebAssembly.Module`
  to skip recompiling.
- **Not on the Worker path; it is on `worker-host`'s.** `createWorkerNode({engine})`
  is refused with a real error (an engine is a function-bearing object; comlink
  structured-clones the options, which would otherwise give you an opaque
  `DataCloneError`). To run revm in a Worker, build the engine INSIDE your own
  worker module, which is the whole of it:

  ```ts
  // my-worker.ts
  import {exposeNode} from 'webevm/worker-host';
  import {createRevmEngine} from 'webevm/revm';
  import wasm from 'revm-wasm/revm.wasm';

  exposeNode({createEngine: () => createRevmEngine({wasm})});
  ```

  **That recipe is executed, not described.** This repository runs exactly those
  lines on Chromium and WebKit on every test run. The module is
  `packages/webevm/test/helpers/revm-worker.ts` and the spec driving
  it is `packages/webevm/test/revm-worker.spec.ts`, both on
  [GitHub](https://github.com/wighawag/webevm/tree/main/packages/webevm/test)
  (they are test files in the repository, not files inside your `node_modules`;
  the snippet above is what you copy). What that run proves: the engine identity
  crossing the boundary reads `revm-wasm`, the reference execution gas measured
  THROUGH the Worker is exact, a committing transaction lands and its state reads
  back, and the main thread stays responsive throughout. Your main-thread code
  does not change: `createWorkerNode()` drives your module unchanged, because
  `exposeNode()` exposes the same api `worker-entry` does: the same proxy code in
  the package, not a copy of it. The `.wasm` is delivered into the
  worker bundle as a bundler-resolved asset there (esbuild's `binary` loader),
  which is the half a README cannot promise for you: your bundler has to apply
  its asset rule to the WORKER entry too. What that costs, and what serving the
  `.wasm` and passing a URL costs instead:
  [`docs/spikes/prove-the-revm-in-a-worker-recipe-the-readme-recommends/`](docs/spikes/prove-the-revm-in-a-worker-recipe-the-readme-recommends/measurements.md).
- **In Node.js**, `revm-wasm/wasm-url` is a `file:` URL and Node's `fetch` cannot
  resolve that scheme: read the bytes yourself
  (`readFileSync(fileURLToPath(wasmUrl))`) and pass those. In a browser the URL
  works as-is.
- **What you pay if you never opt in: nothing you ship.** `revm-wasm` is a plain
  dependency, so a JS-only consumer downloads its install bytes but bundles
  **zero** of them — the default entry point is 527.9 KB raw / 160.9 KB gzip and
  the benchmark suite asserts both that bound and that `revm-wasm` is absent from
  the default entry's module graph. Opting in adds the `.wasm` itself: 1.17 MB
  raw, 413 KB gzipped, fetched or bundled only by
  `import 'webevm/revm'`.

**An engine that cannot come up takes the node down with it.** There is no
fallback path anywhere: if an engine fails to initialise, or refuses this node's
configuration, `createNode()` throws an error naming the engine and the cause. A
node quietly running `@ethereumjs/evm` when you asked for revm would work, return
correct results, and be an order of magnitude slower than you believe — you would
measure it, be confused, and have no signal. Pinned in
`test/slim-node-checks.spec.ts` beside the other honest-edge checks.

The revm engine faces the same bars as the default one: the differential
conformance battery (`test/revm-conformance.spec.ts`) and the cross-backend
execution-gas gate in `packages/benchmarks`, which asserts every backend charges
the same gas — two EVMs that agree on every return value can still disagree on
where execution runs OUT of gas.

### evm2: the other wasm engine (opt-in)

[evm2](https://github.com/alloy-rs/evm2) is the revm authors' rewrite of revm. To run a node on it, install its artifact and use `webevm/evm2`:

```bash
npm install evm2-wasm
```

```ts
import {createNode} from 'webevm';
import {createEvm2Engine} from 'webevm/evm2';
import {wasmUrl} from 'evm2-wasm/wasm-url'; // or 'evm2-wasm/evm2.wasm' through your bundler

const node = await createNode({engine: await createEvm2Engine({wasm: wasmUrl})});
node.engine.id; // 'evm2-wasm'
```

Everything this section says about the revm engine holds for it: the same gas, hardforks, delivery shapes, Worker recipe and console logging, and one engine per node. It runs the revm engine's whole test suite, on Chromium and WebKit.

**Which one?** revm is the default choice: it has been in use for longer, and its artifact is about 10% smaller gzipped (422 KB against 467 KB). evm2 is where the revm team's development is moving. In Chromium it ran arithmetic about 1.4x faster than revm, and made no difference to the 100-read frame above ([measurements](docs/spikes/evm2-and-kingfisher-as-wasm-engines/measurements.md)).

The two artifacts are not interchangeable by accident: `createEvm2Engine` refuses `revm.wasm`, and `createRevmEngine` refuses `evm2.wasm`. Unlike `revm-wasm`, `evm2-wasm` is not a dependency of webevm, which is why you install it yourself ([ADR 0020](docs/adr/0020-evm2-is-a-second-opt-in-wasm-engine.md)).

## Hardfork: `cancun`, `prague`, `osaka` (default)

```ts
const node = await createNode({hardfork: 'prague'}); // default 'osaka'
```

Every block of a node runs one fork, its genesis included. The option takes the forks whose gas rules the node implements end to end, on both engines, and anything else throws at construction (a typo must not quietly become the default):

- **`'osaka'` (default)**: Prague's rules plus EIP-7825's per-transaction gas cap of 16,777,216. A transaction asking for more is refused at submit (`transaction gas limit too high`, geth's words) and `eth_estimateGas` never recommends more. `eth_call` is not held to the cap, as on geth: its default budget stays 30,000,000, on both engines (the revm engine lifts the cap on reads with `revm-wasm`'s `disableTxGasLimitCap`). Also `CLZ`, the secp256r1 `P256VERIFY` precompile and the re-priced `MODEXP`.
- **`'prague'`**: EIP-7702 set-code transactions (type 4) with their authorization lists, executed on both engines; EIP-7623's calldata floor, charged on receipts, refused below at submit (`insufficient gas for floor data gas cost`), and never undercut by `eth_estimateGas`; the BLS12-381 precompiles.
- **`'cancun'`**: what every node ran before this option existed.

Why these rules live in the node rather than on the engine seam: [ADR 0015](docs/adr/0015-the-forks-gas-rules-on-the-read-path-are-the-nodes-admission-and-intrinsic-gas-stays-off-the-seam.md).

**What no fork gets here: block-level system operations.** The node builds its own blocks and runs no system call at their start or end, so EIP-4788's beacon-root contract (Cancun) and EIP-2935's block-hash history contract (Prague) are never written, and no EIP-7002 / EIP-7251 requests are produced. `BLOCKHASH` is unaffected at every fork: it reads the node's own blocks.

**The fork is part of the chain.** `dumpState()` records it (`hardfork`), and `loadState()` refuses a dump taken on another fork, because a block's hash covers the header fields its fork defines. A dump that predates the field was taken on Cancun. That includes a chain persisted to IndexedDB by an earlier version: a node restored from it comes up only with `hardfork: 'cancun'`, and otherwise fails at construction naming the option, with the stored chain left untouched.

## Genesis pre-state + block env

- **`initialState`** — full genesis pre-state (`address -> {balance, nonce, code,
  storage}`), richer than `initialBalances`. Load arbitrary starting state (funded
  EOAs, pre-deployed contracts with storage).
- **`blockEnv`** — override mined-block header (`coinbase`, `baseFeePerGas`,
  `number`, `timestamp`, `gasLimit`, `prevRandao`). Required to reproduce a
  GeneralStateTest `env`. `coinbase` and `prevRandao` are **reported back** by
  `eth_getBlockByNumber` as `miner` and `mixHash`, are the same values
  `COINBASE` / `PREVRANDAO` hand a contract, and **survive a `dumpState` /
  `loadState` round trip** (an IndexedDB reload included), so the block a
  consumer reads and the block a contract ran in cannot disagree. Those two
  fields apply to the **genesis** block as well, describing the environment the
  chain runs under; `number`, `timestamp` and `gasLimit` are mined-block-only
  (block 0 is block 0).
- **`genesisTimestamp`**: block 0's timestamp, a `bigint` in seconds since the epoch (the unit of `blockEnv.timestamp`). Absent means the wall clock at `createNode()`, so two nodes created in different seconds hash every block differently; set it (with `blockEnv.timestamp` pinning the mined blocks) and the same chain gives the same hashes and a byte-identical `dumpState`. It moves only block 0: mined blocks keep the wall clock (or `blockEnv.timestamp`) even when it is in the future. A `loadState` (or an IndexedDB restore) brings its own block 0, which wins. Anything but a non-negative `bigint` throws at construction.

## Persistence (IndexedDB)

`createIndexedDBPersistence()` saves the chain as a **log**: one record per mined block and one per state cheat, appended to IndexedDB before the request that mined it resolves, over a **base dump** (a `dumpState`) that is rewritten now and then. So saving a block costs that block, however long the chain gets: on a chain growing 9.3 KB a block, the log adds about 0.3 ms to a transaction on desktop and 2 ms at 6x CPU throttling at every height, where writing the whole dump after every block (what this adapter did before) added 10 ms and 61 ms at 1,000 blocks (`docs/spikes/persistence-log/README.md`). `createNode({persistence})` loads it back: the base dump, then each recorded block rebuilt with the timestamp, coinbase and other header fields it was mined with, so every block comes back with the same hash, receipts and logs, with a real clock. Verified across a real page reload, `eth_getLogs` and the [`stateHistory`](#state-reads-at-past-blocks-statehistory) window included, on both engines and through a Worker.

```ts
const node = await createNode({persistence: createIndexedDBPersistence()});
// options: {db, store, key, compactEvery: 256, compactWhenIdle: {afterMs: 1000, minRecords: 32}}
```

- **What is recorded.** Every mined block (auto mining, `mine()`, `evm_mine`, `anvil_mine`, interval mining, empty blocks) and every state cheat (`evm_setBalance` and the rest, under their `hardhat_*` / `anvil_*` names), so a cheat is saved when its request resolves. Time cheats move the clock, which is not saved (each block's timestamp is). `node.loadState()` and a successful `evm_revert` replace the chain and rewrite the base dump. Transactions waiting to be mined (manual or interval mining) are not saved, as before.
- **Opening a store writes nothing.** A store with no base dump of this chain (a new one, another chain id's, or one an earlier version saved) gets one written just before the node's first block or state cheat, then that change's record. A node that only reads and is disposed leaves the store as it found it: an empty store stays empty, so a later node with other genesis options (`initialBalances`, ...) builds its own genesis; a chain an earlier version saved stays as it was and still loads. (0.11.0 wrote the base dump in `createNode`, so a node that opened the store just to look fixed its genesis for every later node.)
- **Compaction.** Every `compactEvery` records (default 256) and when no block arrived for `compactWhenIdle.afterMs` with at least `minRecords` waiting, the node writes a new base dump and drops the records it covers, as a job of its own after the request that crossed the count, at any moment (cheats since the last block included). Building the dump holds the node; writing it does not, but on IndexedDB a block mined while it is being written waits for that write before its own record can commit. A reload replays at most `compactEvery` records (0.25 ms a block on desktop, about 1.5 ms at 6x). `node.dispose()` resolves once the requests already queued and any compaction being written have finished.
- **A saved chain that would replay differently is refused.** If a recorded block comes back with a different hash, different receipts or a different state root (another webevm version that executes it differently, an engine that disagrees, a damaged store), `createNode` fails with `refusing to load the saved chain`, naming the block, and writes nothing. Load it with the options and the engine it was saved with; or keep the chain as of its last compaction and drop the records after it, `const saved = await adapter.loadLog(); if (saved?.base) await adapter.save(saved.base)`; or discard it with the adapter's `clear()`. A log written on one engine loads on the other, and turning `computeStateRoot` on or off between runs is not a different chain.
- **If the store cannot be written** (a full disk), the request that mined a block or issued a cheat fails; reads keep answering (the failure is reported on the console) and the node retries on the next request that changes state. When the base dump a store is owed cannot be written before the first change, that request writes one covering its change instead, or fails.
- **Existing data and adapters.** A chain saved by an earlier version (the same database, store and key) loads, and is carried on as a log. webevm 0.18 and before could leave the code of a destroyed contract or of a removed EIP-7702 delegation in what they saved: it is read as they read it, or as it was mined when they would refuse it ([ADR 0026](docs/adr/0026-an-accounts-code-goes-with-it.md)). An adapter you wrote with `load` / `save` keeps working as before (the whole dump after each block), as does `createMemoryPersistence()`, and `createIndexedDBPersistence({log: false})` is the old whole-dump adapter. The IndexedDB adapter's own `save(state)` makes `state` the whole saved chain (use it to reset), and its `load()` returns the base dump when no record follows it. To write your own log adapter, implement `LogPersistenceAdapter` (`loadLog`, `appendLog`, `compactLog`); its contract is on the type.
- **Behaviour changes from 0.10.**
  - A reloaded node's state is exactly the saved state: genesis options (`initialBalances`, `initialState`, devnode's funded accounts) apply to a new chain only, so an account a later version of your app adds there does not appear in a returning user's chain (before, a reload merged it in). A first load of a 0.10 chain behaves this way too.
  - The IndexedDB adapter's `load()` throws while records follow the base dump (only a node can replay them), where it used to return the whole saved state; pass the adapter to `createNode`, or read the node's `dumpState()`.
  - Two tabs writing one store now either load the last writer's chain (as before) or, when their records mixed, refuse to load it, where the last writer used to win silently. Hold a lock around the node if your app can open twice.
  - On the log, state cheats, interval-mined blocks and `node.loadState()` are saved, and a refused chain stops `createNode`.

## Mining

`{type:'auto'}` (mine per raw tx — pairs with `eth_sendRawTransactionSync`),
`{type:'manual'}` (only on `node.mine()` or `evm_mine`), or `{type:'interval', intervalMs}`.

**Turned off and on.** `evm_setAutomine` (or `anvil_setAutomine`) says whether a transaction is mined as it is sent, whatever `miningConfig` started with, so that a test can put several in one block:

```ts
await node.request({method: 'evm_setAutomine', params: [false]});
// ...send them, each with its nonce and a gas limit
await node.request({method: 'evm_mine', params: []});
await node.request({method: 'evm_setAutomine', params: [true]});
```

- Turned on, it mines what still waits and can run, in one block. `hardhat_getAutomine` and `anvil_getAutomine` say whether it is on. A timer (`interval`) goes on either way.
- **A block has what can run.** One that cannot is left out, whatever mines: it waits for its nonce, or is dropped with a `console.warn`. A used nonce, or a sender that cannot pay, is refused when it is sent.
- **They are mined in the order they were sent**, not by tip as on Hardhat.
- **It is the node's setting**, in no snapshot, dump or saved chain. `evm_revert` puts back what waited, and leaves the setting. A reloaded node starts as `miningConfig` says, with nothing waiting.
- There is no `evm_setIntervalMining`: Hardhat takes milliseconds under that name and anvil seconds.

See [ADR 0027](docs/adr/0027-mining-is-turned-on-and-off-and-a-queue-mines-what-can-run.md).

**The clock.** A mined block is stamped with a next timestamp when one is set
(`evm_setNextBlockTimestamp`, or `evm_mine`'s timestamp), else its parent's
timestamp plus an interval when one is set (`anvil_setBlockTimestampInterval`),
else `blockEnv.timestamp` (when pinned) or the wall clock, plus the offset
`evm_increaseTime` has accumulated. With no time cheat issued that is exactly
`blockEnv.timestamp` or the wall clock, as before. The methods are anvil's (and
hardhat's and ganache's where they share them), so a viem test client drives them:

```ts
const test = createTestClient({mode: 'anvil', transport: custom(node)});
await test.setNextBlockTimestamp({timestamp: 1_900_000_000n});
await test.mine({blocks: 1});
await test.increaseTime({seconds: 86_400}); // a day later
await test.setBlockTimestampInterval({interval: 1}); // reproducible from here on
```

An interval makes a simulated chain reproducible: its timestamps no longer depend
on how fast it ran. The clock is a setting of the node, not part of `dumpState`;
`loadState` drops a pending next timestamp. An [`evm_revert`](#snapshots-evm_snapshot--evm_revert) restores a pending next timestamp and the offset and keeps the interval, as anvil does. See [ADR 0016](docs/adr/0016-the-node-has-a-clock-and-time-cheats-move-it.md).

## Snapshots (`evm_snapshot` / `evm_revert`)

Tests that share one deployment and roll back between cases:

```ts
const test = createTestClient({mode: 'anvil', transport: custom(node)});
const id = await test.snapshot(); // after the shared deployment
// ... a test case ...
await test.revert({id}); // the chain is back where it was; take a new snapshot for the next case
```

A snapshot holds the node's own `dumpState()` and a revert loads it back, so the cost is proportional to the state, not to what changed since. Measured in Chromium (median of five, genesis of N accounts with one storage slot each; `test/snapshot-cost.spec.ts`, recorded in `docs/spikes/snapshots-in-the-core/measurement.md`):

| accounts | dump size | snapshot | revert | revert with `computeStateRoot` |
|---:|---:|---:|---:|---:|
| 100 | 50 KB | 0.3 ms | 1.3 ms | 10 ms |
| 1,000 | 0.4 MB | 3 ms | 5 ms | 122 ms |
| 10,000 | 3.8 MB | 28 ms | 45 ms | 1.46 s |
| 50,000 | 19 MB | 145 ms | 258 ms | not measured |

Each snapshot held keeps its dump in memory until it is consumed. With `computeStateRoot`, a revert rebuilds the derived trie from the restored state, which is what dominates; a node that needs fast reverts over a large state should leave it off. Snapshots are not persisted, and a `loadState` leaves them held.

## Solidity `console.log`

Contracts that log through Hardhat's `hardhat/console.sol` or forge-std's `console.sol` / `console2.sol` print, as they do under Hardhat, anvil and `forge test`, once you opt in:

```ts
import {createNode} from 'webevm';
import {consoleLog} from 'webevm/console-log';

const node = await createNode({consoleLog: consoleLog()});
// every console.log call now prints: [webevm console.log] <message>

// ...or route the entries yourself instead of printing them:
const quiet = await createNode({consoleLog: consoleLog({onLog: (e) => show(e.message)})});

// ...and, whatever the sink does, subscribe to structured entries:
const off = node.onConsoleLog((entry) => {
	entry.message; // 'work 5 5', formatted as Hardhat prints it
	entry.args; // ['work', 5n, 5n]: integers as bigint, addresses checksummed
	entry.source; // 'transaction' or 'eth_call' (or, with estimateGas: 'first', 'eth_estimateGas' / 'eth_fillTransaction')
	// a 'transaction' entry also has txHash, blockNumber, blockHash, txIndex
});
```

What a consumer can rely on:

- **Observed, never answered.** The node watches the calls to the console address `0x000000000000000000636F6e736F6c652e6c6f67` and leaves execution alone, so receipts, gas, return data and the state root are identical with console logging on and off, and `eth_estimateGas` returns the same number. (tevm answers the address with a zero-gas precompile instead, which makes the first call cost 100 gas rather than the 2,600 a real chain charges.) See [ADR 0018](docs/adr/0018-console-log-is-observed-never-answered.md).
- **Which executions print.** Every mined transaction (automine, `mine()`, `evm_mine`, interval mining), with `source: 'transaction'`, and every `eth_call`, with `source: 'eth_call'`. A call made inside a sub-call that reverts, or in a transaction or `eth_call` that reverts as a whole, still prints. `eth_estimateGas` and `eth_fillTransaction` print nothing by default (viem estimates before nearly every send, and the estimate is a search that re-executes the request up to about thirty times). `consoleLog({estimateGas: 'first'})` (the option is `'none' | 'first'`, default `'none'`) makes each estimation print the entries of its FIRST execution only, the probe at the top of the search's range, with `source: 'eth_estimateGas'` or `source: 'eth_fillTransaction'`, however many probes the search goes on to make; the estimate is the same either way, and an estimation refused before anything executes (the allowance cannot pay the intrinsic gas) prints nothing.
- **When.** After the engine returns, never from inside the EVM. A mined transaction's entries are delivered once its block is stored, in transaction order, before the `onNewHead` emit; an `eth_call`'s (or an estimation's) before its result is returned or its revert is thrown.
- **Never in the way.** The sink and the subscribers are called synchronously and never awaited. A throw or a rejected promise from one is reported once through `console.error` and changes nothing. A subscriber may issue node requests: they queue behind the request that logged ([ADR 0012](docs/adr/0012-one-request-at-a-time-the-node-serialises-its-whole-public-surface.md)). Calldata that does not decode (an unknown selector, a truncated payload) is skipped, not thrown.
- **Not chain state.** `dumpState` carries no log, and `loadState` or a persistence reload replays none.
- **Off by default and free when off.** The decoder, the selector table and the formatter live in the `webevm/console-log` subpath; the default entry imports none of them. On a node created without `consoleLog`, `onConsoleLog` throws, naming the option.

**Engines.** Console logging needs an engine that records call frames. Every shipped engine does, and delivers the same entries: the default `@ethereumjs/evm` engine, `webevm/evm2`, and `webevm/revm` (`createNode({engine: await createRevmEngine({wasm}), consoleLog: consoleLog()})`), which records through revm-wasm's `recordCallsTo` (outcome format 5, revm-wasm 0.6.0 or later, the version webevm depends on). In a Worker, pass both worker-module options together: `exposeNode({createEngine: () => createRevmEngine({wasm}), createConsoleLog: () => consoleLog()})`. If you pass `createRevmEngine` your own, older `wasm` (outcome format below 5), a console-logging node is refused at construction, naming the format the artifact has and the one it needs; a node without console logging still runs on it.

**Workers.** In a Worker, console logging is enabled in the worker module with `exposeNode({createConsoleLog: () => consoleLog()})`, and the main thread subscribes with `onConsoleLog` on the `createWorkerNode()` node; `createWorkerNode({consoleLog})` is refused. See [A Worker that builds its own engine](#a-worker-that-builds-its-own-engine).

## What ran when a call failed (`traceFailures`)

Opt in with `traceFailures`, from the `webevm/trace-failures` subpath, and an `eth_call`, an `eth_estimateGas` or an `eth_fillTransaction` that fails says what ran:

```ts
import {createNode, RpcError} from 'webevm';
import {createEvm2Engine} from 'webevm/evm2';
import {traceFailures} from 'webevm/trace-failures';

const node = await createNode({
  engine: await createEvm2Engine({wasm}), // it takes evm2: see below
  traceFailures: traceFailures(),
});
try {
  await node.request({method: 'eth_call', params: [{to, data}, 'latest']});
} catch (e) {
  if (e instanceof RpcError && e.trace) {
    for (const f of e.trace.frames) {
      f.kind; // 'CALL', 'STATICCALL', 'CREATE'...
      f.depth; // 0 for the request itself; a frame's parent is the closest one before it with a smaller depth
      f.failure; // 'revert', 'out-of-gas', 'invalid-jump'...; absent when the frame succeeded
      e.trace.codes[f.codeAddress]; // the code of a contract that failed
      f.lastPc; // where it ended
      f.jumps; // the jumps that led there
    }
  }
}
```

With the compiler's source maps, that is enough to name the Solidity lines. The node itself knows no source and no ABI. [rocketh](https://rocketh.dev) does it for its tests.

- **The error is the same.** Its code, message and data do not change, and `trace` is not enumerable, so printing or comparing the error shows what it did before. It is not JSON-RPC data: a server or a port does not pass it on. A Worker does (`exposeNode({createEngine: () => createEvm2Engine({wasm}), createNode: (options) => createNode({...options, traceFailures: traceFailures()})})`).
- **A call that succeeds costs nothing.** One that fails is run a second time, with recording on, in the same block and on the same state. Nothing of that second run can be seen: no state, no clock, no `console.log`. It is slower: a call that burns 16.7 million gas in a tight loop takes 65 ms instead of 26.
- **No trace rather than a wrong one.** There is none when the second run did not end as the first, when nothing ran (an unknown block, a value the sender does not have), or when the recording itself failed.
- **It is bounded**, and cannot harm the node: it runs on an EVM instance of its own. `jumpsDropped`, `dataDropped` and `framesDropped` say what was too much to keep.
- **To explain a mined transaction**, use [`debug_traceTransaction`](#traces-debug_tracetransaction-debug_tracecall), which runs it as it ran. A replay with `eth_call` on the block before misses the transactions before it in its block, and any `evm_set*` cheat made since that block.

It takes `webevm/evm2`, with evm2-wasm 0.2.0 or later. A node on another engine is refused when it is created. See [ADR 0023](docs/adr/0023-a-failed-read-is-run-again-to-say-what-ran.md).

## Traces (`debug_traceTransaction`, `debug_traceCall`)

Opt in with `debugTrace`, a function that gives the tracer. It is called at the first trace, so an app that never traces loads neither the tracer nor `evm2.wasm`:

```ts
import {createNode} from 'webevm';
import {wasmUrl} from 'evm2-wasm/wasm-url'; // pnpm add evm2-wasm (0.3 or later)

const node = await createNode({
  stateHistory: {blocks: 64},
  debugTrace: () => import('webevm/debug-trace').then(({debugTracer}) => debugTracer({wasm: wasmUrl})),
});

await node.request({method: 'debug_traceTransaction', params: [hash]}); // every step
await node.request({method: 'debug_traceTransaction', params: [hash, {tracer: 'callTracer'}]});
await node.request({method: 'debug_traceCall', params: [tx, 'pending']}); // why an estimate failed
```

In a Worker the option goes in the worker's module: `exposeNode({debugTrace: () => ...})`.

- **On every engine.** A trace always runs on evm2, in an instance of its own, whatever engine the node is on. The node's engine is not touched.
- **As it ran, or not at all.** The transaction runs again in its block, on the state it had, after the transactions before it. Each must end with the status, the gas and the logs of its receipt. If one does not, the request fails and says which and in what, since the engines should agree: please report it.
- **Of the blocks in the [`stateHistory`](#state-reads-at-past-blocks-statehistory) window.** Without that option `debug_traceTransaction` is refused, and `debug_traceCall` works at the head. Blocks that a webevm before 0.19 saved in a dump cannot be traced: it did not keep apart what a cheat changed just before them. Those it saved in the [log](#persistence-indexeddb) after the last base dump can.
- **`debug_traceCall` runs on evm2 too**, and there is no receipt to compare it with. `gas` is a transaction's limit, as on geth, while an `eth_call` here gets its `gas` on top of what a transaction pays first. At `pending` it runs where `eth_estimateGas` does: in the next block, after the transactions waiting for it, with the most gas a transaction may have. `stateOverrides` are applied, `blockOverrides` and `txIndex` refused.
- **The chain is not touched**: nothing a trace does is kept, saved or seen by another request. Requests that arrive during one wait for it, as they do for any other. In Chromium on a desktop, the calls and jumps of a transaction that burns all of its 16.7 million gas take 0.1 to 0.2 seconds, and a window of its steps up to 0.4. That is less than it took to mine. On a phone it can be several times that, and the page freezes meanwhile, so put the node in a Worker. The first trace also loads the tracer, which holds up no other request.

### What to ask for

The formats are those of the [`debug` methods of Ethereum's specification](https://github.com/ethereum/execution-apis/blob/main/src/debug/trace.yaml), compared with geth's field by field (`docs/spikes/debug-traces-against-geth/`).

| `tracer` | Answers | Options |
|---|---|---|
| none | the steps | `enableMemory`, `disableStack`, `disableStorage`, `enableReturnData`, `limit` (how many steps, where geth counts bytes), and `offset`, the first one (webevm's own) |
| `callTracer` | the calls, nested | `tracerConfig`: `onlyTopCall`, `withLog` |
| `prestateTracer` | the accounts and slots it touched, as they were | `tracerConfig`: `diffMode`, `disableCode`, `disableStorage`, `includeEmpty` |
| `webevmOutlineTracer` | the calls in a list, each with its first and last step and where it ended, and every jump with the number of its step | none |
| `webevmRecordingTracer` | every step, as evm2-wasm recorded it, in `events`: bytes, or hex from webevm-node. `solidity-debug-wasm` reads it, and evm2-wasm's `readTrace` | none |

**`webevmOutlineTracer`, `webevmRecordingTracer` and `offset` are not standard, and not stable**: they are for a debugger that shows a transaction of millions of steps, and may change until there is one. It asks for the outline, then for windows of steps: `{offset: 120_000, limit: 200, enableMemory: true}`.

**An answer that is too large is refused, never cut.** The error says what to ask for instead. By default an answer holds 8 million stack items, words of memory, slots and jumps, a step counting for 8: about 400,000 steps with 12 items on the stack, and 100 to 200 MB of memory. `debugTracer({wasm, maxItems})` changes it.

The words of an `error` are close to geth's, and not the same. `prestateTracer` lists two things geth leaves out: the account an EIP-7702 delegation of the same transaction points to, and a slot whose SLOAD or SSTORE ran out of gas. See [ADR 0024](docs/adr/0024-a-trace-runs-on-evm2-and-must-end-as-the-receipt.md).

## On comprehensive EVM test fixtures (`ethereum/tests`)

`GeneralStateTests` / `execution-spec-tests` verify a tx by comparing the
post-state **Merkle-Patricia trie root** (`hash`) + a `keccak(RLP(logs))` hash. The
default node has no trie/root by design, so it can't consume those
fixtures, but the opt-in `computeStateRoot: true` **can**, and the test suite does
exactly that (see `test/statetest.spec.ts`, 5/5 vendored cases pass, and
`test/revm-statetest.spec.ts`, the same cases with the revm engine executing). `VMTests`
(the one trie-free format) is frozen at Homestead and useless for a Cancun node.
Beyond that, the test suite also runs a **differential** conformance check
(`test/conformance.spec.ts`): a battery of signed txs through BOTH the node and a
hand-wired trie-backed `@ethereumjs/vm` `runTx` reference, asserting field-by-field
equality of receipts/logs/return-data/gas/post-state with and without `computeStateRoot`. That
reference is the oracle for the receipt and post-state steps but deliberately not
for all of them: the block-environment and value-bearing steps are diffed instead
against the node's OWN block plus the `blockEnv` it was configured with, and
against an absolute succeed/fail statement per sender and per value, because the
reference is a separate hand-built chain (its own timestamps, a zero coinbase, and
no receipt at all for a refused read) and those two classes of bug are structurally
invisible to it (see *conformance differential* in [`CONTEXT.md`](CONTEXT.md), and
the `THE ORACLE IS ...` comments in `test/helpers/conformance.ts`).

Two further differentials sit beside it, both against a default-engine
(`@ethereumjs/vm` `runTx`) node built from identical state, because gas equality
is blind to them: `test/revm-post-state.spec.ts` diffs what transactions LEAVE
BEHIND (balances, nonces, code, storage, `dumpState`), and
`test/revm-fees.spec.ts` diffs what they COST — the sender charged, the coinbase
credited and the base fee burnt, read off BALANCES rather than off the receipt's
`effectiveGasPrice`, for legacy, EIP-2930 and EIP-1559 transactions and for a
storage-clearing refund. A receipt can carry the right price while the wrong
amount left the sender, which is why the money is asserted where the money is.

A third one is deliberately NOT a differential: `test/revm-access-list.spec.ts`
holds EIP-2930 access lists to ABSOLUTE gas figures on both engines, because a
node that dropped an access list would charge the same wrong number on each and
agree with itself perfectly (measured, with an empty `mismatches` beside seven
wrong figures, in
`docs/spikes/eip-2930-access-lists-are-charged-and-warmed/measurements.md`).
Listing an entry a transaction touches is **100 gas cheaper** (charged 2,400 or
1,900, warmed for 2,500 or 2,000), listing entries it never touches costs
**+6,200 exactly**, and a dropped list is 0.

That same battery runs once more with the optional revm engine installed
(`test/revm-conformance.spec.ts`), with and without `computeStateRoot`, so the alternative EVM
faces the repo's strongest correctness bar rather than a softer one of its own.
Nothing is relaxed for it: `test/conformance.spec.ts` still runs both configurations on
the default engine, unchanged.

The node's own state-owning features are held to that same bar rather than
assumed to survive: `dumpState`, `loadState`, IndexedDB persistence and the
`evm_set*` cheats run with the revm engine installed, through the suites that
already covered them — parameterised by engine and asserting exactly what they
asserted before (`test/revm-persistence-reload.spec.ts`,
`test/revm-genesis-cheats.spec.ts`). Two cases are new, and both are about a
WRITE crossing a transaction boundary (`test/state-roundtrip.spec.ts` and
`test/revm-state-roundtrip.spec.ts`): a cheat applied BETWEEN two transactions
must be seen by the next one, and a `dumpState` taken AFTER one must reload into
a fresh node that keeps behaving — the same receipt and the same post-state for
the same signed transaction. Every other differential above lives inside ONE
transaction and would pass unchanged for an engine that cached state between
them; these two would not, and neither failure throws (measured with the cheats
skipped, in
`docs/spikes/every-node-feature-survives-a-revm-write-engine/measurements.md`:
success receipts, empty mismatches, and only the absolute readings move).

## Development

```sh
pnpm install
pnpm build        # tsc -> dist/
pnpm test         # full browser test suite (Playwright + real Chromium)
pnpm format       # prettier
```

The browser tests run in real Chromium via
[`playwright-browser-harness`](https://www.npmjs.com/package/playwright-browser-harness)
and live under `test/` (specs + the in-browser code-under-test in `test/helpers/`,
vendored fixtures in `test/fixtures/`). They are dev-only and not published (`files`
ships `dist` + `src`). The library's devDependencies are deliberately minimal
(viem + the Playwright harness toolchain) — they do **not** include `tevm`.

The cross-backend **performance/bundle-size benchmark** (webevm vs raw
`@ethereumjs/*` and `tevm`) lives in a separate, private, never-published package
(`packages/benchmarks`) so that `tevm` and the benchmark
toolchain stay out of this library's dependency tree. Run it with
`pnpm --filter webevm-benchmarks test`.

## License

MIT
