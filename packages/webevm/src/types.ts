/**
 * types.ts — the public shape of the slim node. Deliberately tiny and
 * transport-agnostic: a node is just an object with an async EIP-1193 `request()`
 * plus a few node-owned controls (`mine`/`dumpState`/`loadState`). It knows
 * NOTHING about Workers — because `request()` is already async, the exact same
 * object works unchanged whether called on the main thread or across a thread
 * boundary (see ../worker.ts for the optional comlink wrapper).
 *
 * The `@ethereumjs/*` imports below are TYPE-ONLY (erased at build time), so this
 * module — and the core entry point that re-exports it — adds no runtime import.
 */
import type {Address} from '@ethereumjs/util';
import type {Block} from '@ethereumjs/block';
import type {TypedTransaction} from '@ethereumjs/tx';
import type {StateManagerInterface} from '@ethereumjs/common';
import type {Common} from '@ethereumjs/common';
// TYPE-ONLY as well: the decoder, the selector table and the formatter behind
// these types live in the `webevm/console-log` subpath, which the core graph
// never imports at runtime (ADR 0018).
import type {ConsoleLog, ConsoleLogEntry} from './console-log.js';
// And as well: `webevm/trace-failures` (ADR 0023) and `webevm/debug-trace` (ADR 0024).
import type {FailureTrace, FailureTracer} from './trace-failures.js';
import type {DebugTracer} from './debug-trace.js';

/** Minimal EIP-1193 request args. */
export interface RequestArguments {
	readonly method: string;
	readonly params?: readonly unknown[] | object;
}

/** EIP-1193-style JSON-RPC error (what we throw for honest gaps). */
export class RpcError extends Error {
	readonly code: number;
	readonly data?: unknown;
	/**
	 * What ran, on a node created with `traceFailures`: see
	 * `webevm/trace-failures`. NOT JSON-RPC data, so no transport carries it but
	 * webevm's own Worker client, and NOT ENUMERABLE, so printing the error or
	 * comparing its fields shows what it did before.
	 */
	declare readonly trace?: FailureTrace;
	constructor(code: number, message: string, data?: unknown) {
		super(message);
		this.name = 'RpcError';
		this.code = code;
		this.data = data;
	}
}

export type MiningConfig =
	| {type: 'auto'} // mine one block per raw tx (pairs with eth_sendRawTransactionSync)
	| {type: 'manual'} // only mine on explicit node.mine()
	| {type: 'interval'; intervalMs: number}; // mine on a timer

export interface PersistenceAdapter {
	/** Load the single serialized state record (or null on first run). */
	load(): Promise<SerializedState | null>;
	/**
	 * Persist the single serialized state record.
	 *
	 * DO NOT CALL BACK INTO THE NODE FROM HERE. A node serves one request at a
	 * time, and this hook is AWAITED inside the request that triggered it — that
	 * is what makes `state` a snapshot of a settled chain rather than one caught
	 * mid-transaction, and what stops a request resolving before its state is
	 * durable. A `node.request(...)` awaited from inside this function therefore
	 * waits for a queue that is waiting for this function, and the node stops.
	 * Everything you could ask it for is already in `state`; if you need the node
	 * itself, do that work after `save()` resolves.
	 *
	 * It is a rule rather than a check because the two cases cannot be told apart:
	 * see `docs/adr/0012-one-request-at-a-time-the-node-serialises-its-whole-public-surface.md`.
	 * Other callers are unaffected — a request issued elsewhere while this hook is
	 * running simply queues behind it.
	 */
	save(state: SerializedState): Promise<void>;
}

/**
 * A PERSISTENCE ADAPTER THAT KEEPS A LOG (`docs/adr/0019-persistence-is-a-log-of-blocks-over-a-base-dump.md`):
 * a BASE DUMP (a `dumpState`, tagged with the last record it covers) plus an
 * append-only list of RECORDS, one per mined block and one per state cheat, so
 * that saving a block costs that block and not the whole chain.
 * `createIndexedDBPersistence()` is one; a node handed an object with these
 * three methods persists through them, and one with only {@link PersistenceAdapter}'s
 * `load` / `save` persists the whole dump after each block, as before.
 *
 * WHAT THE NODE PROMISES THE ADAPTER:
 *   - `appendLog` is awaited inside the request that produced the records, so a
 *     request resolves only once its block is durable (the guarantee the
 *     whole-dump `save` gives, ADR 0012). Records arrive in `seq` order, each
 *     `seq` one more than the last, across calls.
 *   - `compactLog(state, covers)` may still be running when the next
 *     `appendLog` is called (a compaction is taken off the request path), but a
 *     second `compactLog` is never issued before the first settled, and every
 *     record appended after it has a `seq` above `covers`.
 *
 * WHAT THE NODE NEEDS FROM IT:
 *   - each `appendLog` committed before it resolves (as durable as the store's
 *     own commit: IndexedDB's default survives a reload and a tab or browser
 *     crash, not necessarily an OS crash); a crash may lose the call in
 *     flight, or a SUFFIX of its records, never a record in the middle;
 *   - `compactLog` replaces the base dump and may then drop the records at or
 *     below `covers`, atomically or in that ORDER: the new base dump must be
 *     durable before any record is dropped (records dropped first and a crash
 *     before the base dump lands leave a gap, which a reload refuses). Keeping
 *     covered records is harmless (a record the base dump covers is skipped on
 *     load), and it must NEVER drop a record above `covers`;
 *   - `loadLog` returns the base dump, its `covers` tag, and every record it
 *     holds in ascending `seq`.
 *
 * The same rule as `save` holds for all three: they are awaited while the node
 * is held, so they must not call back into the node.
 */
export interface LogPersistenceAdapter {
	/** The saved base dump and log, or `null` when nothing was ever saved. */
	loadLog(): Promise<PersistedLog | null>;
	/** Append records, durably, before resolving. */
	appendLog(records: readonly PersistedLogRecord[]): Promise<void>;
	/**
	 * Replace the base dump with `state`, which holds the effect of every record
	 * up to `covers`; the records at or below it may then be dropped.
	 */
	compactLog(state: SerializedState, covers: number): Promise<void>;
	/**
	 * COMPACT (write a new base dump and drop the records it covers) once this
	 * many records have been appended since the last compaction (default 256). It is taken as its own job right after the request that
	 * crossed the count resolves, never inside it. A smaller number makes a
	 * reload replay less and costs more dumps.
	 */
	readonly compactEvery?: number;
	/**
	 * Also compact when no record was appended for `afterMs`
	 * milliseconds and at least `minRecords` are waiting (default `{afterMs:
	 * 1000, minRecords: 32}`); `false` turns it off.
	 */
	readonly compactWhenIdle?: {afterMs: number; minRecords: number} | false;
}

/** What {@link LogPersistenceAdapter.loadLog} returns. */
export interface PersistedLog {
	/** The last base dump written, or `null` if none ever was. */
	base: SerializedState | null;
	/**
	 * The `seq` of the last record the base dump covers. ABSENT for a base dump
	 * written by `save()` or by a version of webevm before the log, which covers
	 * every record the store holds: those are older than it.
	 */
	covers?: number;
	/** Every record held, in ascending `seq`, including any the base dump covers. */
	records: PersistedLogRecord[];
}

/**
 * The version of the record format. A node refuses a record of any other
 * format rather than guess at it. Bump it when a record stops meaning what
 * this version's replay does with it.
 */
export const PERSISTED_LOG_FORMAT = 1;

/** One record of a {@link LogPersistenceAdapter}'s log. */
export type PersistedLogRecord = PersistedBlockRecord | PersistedCheatRecord;

/**
 * A MINED BLOCK, with everything its replay needs to come out byte for byte:
 * the header fields the node sets (each block's own, so a replay does not
 * depend on the clock or on the options of the node that replays it), the raw
 * transactions in order WITH THEIR SENDERS (so a replay recovers nothing, and
 * a trusted-sender transaction replays as the sender it was mined as), and
 * three witnesses the replay is checked against: the block hash, a digest of
 * its receipts, and its state root.
 */
export interface PersistedBlockRecord {
	format: 1;
	seq: number;
	/** See {@link PersistedCheatRecord.prev}. */
	prev: string;
	kind: 'block';
	number: number;
	/** Hex quantity, seconds. */
	timestamp: string;
	parentHash: string;
	hash: string;
	coinbase: string;
	mixHash: string;
	/** Hex quantity. */
	gasLimit: string;
	/** Hex quantity. */
	baseFeePerGas: string;
	transactions: {raw: Uint8Array; sender: string}[];
	/** keccak256 of the block's receipts, in order, as the node serialises them. */
	outcome: string;
	/** The block's state root: the zero hash on a node without `computeStateRoot`. */
	stateRoot: string;
	/** The id of the engine that mined it, for the refusal message only. */
	engine: string;
	/** See {@link SerializedState.leavesNoCode}. */
	leavesNoCode?: true;
}

/**
 * A STATE CHEAT (`evm_setBalance` and its kin, under every alias), replayed
 * by calling the method again with the same parameters.
 */
export interface PersistedCheatRecord {
	format: 1;
	seq: number;
	/**
	 * The digest of the record before this one (or the base dump's `logTip` for
	 * the first record after it): the log is a CHAIN of records, so a record
	 * that does not follow the one replayed before it is refused. A block hash
	 * alone cannot do this, since a header commits to no transactions: two
	 * nodes writing one store could leave one's block 1 and the other's block 2,
	 * whose parent hash matches, and the replay would build a chain neither had.
	 */
	prev: string;
	kind: 'cheat';
	method: string;
	params: unknown[];
	/** See {@link SerializedState.leavesNoCode}. */
	leavesNoCode?: true;
}

/**
 * Sender-derivation mode.
 * - `'recover'` (DEFAULT): derive the sender from the signature with ecrecover,
 *   exactly as a real node does. The tx is self-authenticating: a caller cannot
 *   claim to be an address it does not hold the key for. This is the only mode
 *   that is safe when the node is reachable by a caller you do not control.
 * - `'trusted'`: TRUST a caller-supplied sender and SKIP ecrecover entirely.
 *   Enables `evm_sendRawTransactionAs` / `evm_sendRawTransactionSyncAs`, which
 *   take an explicit `from`. The signature is still carried on the wire and the
 *   tx hash is still the real one, but it is NEVER verified, so ANY caller can
 *   claim to be ANY address.
 *
 * Why it exists: ecrecover is a FIXED cost per tx and it dominates small ones. A
 * client that signed the tx already knows the sender, so re-deriving it is pure
 * waste in a local chain. Measured (2026-08-11,
 * `docs/spikes/sender-recovery-uses-the-engines-ecrecover/measurements.md`) at
 * ~6.2x on the isolated transaction path (2.09 -> 0.33 ms/tx, signing outside the
 * window) and ~3.6x end-to-end through a viem-style client, with byte-identical
 * gas and status.
 *
 * HOW BIG THE GAP IS DEPENDS ON THE ENGINE NOW. `'recover'` recovers with the
 * INSTALLED ENGINE's secp256k1 when it has one ({@link Engine.ecrecover}, which
 * `webevm/revm` implements at zero additional bytes — the `0x01`
 * precompile is already in that module), and that makes the expensive half of
 * `'recover'` about 4.3x cheaper: 2.02 -> 0.65 ms/tx isolated, so the gap narrows
 * to ~2.8x (~1.8x end to end). `'trusted'` is still worth having and has stopped
 * being the dominant lever. With no such engine, recovery is `@ethereumjs/tx`'s
 * as before, and so is the ~6.2x.
 *
 * The primitive is just "execute as this sender, do not recover". It serves BOTH
 * an ordinary signed tx that wants to skip a redundant recovery AND a higher
 * layer building anvil-style impersonation on top with a fabricated signature.
 * Impersonation itself is account POLICY and is deliberately NOT this package's
 * job — see the `parseTx` docblock in node.ts for the full caller contract
 * (notably: fabricated txs must be made unique per sender, or their hashes
 * collide).
 *
 * The trade is real and one-directional: `'trusted'` removes the ONLY thing that
 * binds a tx to its sender. Use it for a local, same-origin dev chain or an
 * in-browser game. Never expose a `'trusted'` node over a transport that an
 * untrusted caller can reach.
 */
export type SenderMode = 'recover' | 'trusted';

/**
 * One read-only call for an {@link Engine} to execute: exactly the inputs the
 * node's pure-read helper has always handed `runCall`, and nothing more.
 *
 * The value types are `@ethereumjs/*`'s own (`Address`, `Block`) rather than hex
 * strings, because the node already holds them in that form and the default
 * engine passes them straight through — converting at the seam would add cost and
 * a chance to change behaviour, in a refactor whose whole point is changing none.
 */
export interface ReadCallRequest {
	/** Caller (`msg.sender`). The node defaults it to the zero address. */
	readonly from: Address;
	/** Callee, or `undefined` for a CREATE-shaped call (gas estimation). */
	readonly to?: Address;
	/** Calldata (or init code when `to` is absent). */
	readonly data: Uint8Array;
	readonly value: bigint;
	/** Gas made available to EXECUTION (intrinsic gas is the node's business). */
	readonly gasLimit: bigint;
	/** The block the call observes (NUMBER, TIMESTAMP, COINBASE, BASEFEE...). */
	readonly block: Block;
	/**
	 * OBSERVE CALLS: record the input bytes of every call frame whose CODE ADDRESS is this
	 * address, in EXECUTION order, whatever the frame's outcome (a frame that later
	 * reverts, or a request that reverts as a whole, is still recorded).
	 *
	 *   - CALL, STATICCALL, DELEGATECALL and CALLCODE are recorded, matched on the
	 *     code address (so a DELEGATECALL into the address counts though it runs
	 *     in the caller's storage), and so is the request's own top-level call
	 *     when its `to` is the address.
	 *   - A CREATE is NEVER recorded, even one that creates this address.
	 *   - A frame REFUSED BEFORE IT RUNS is not recorded: a nested call over the
	 *     1024 depth limit or carrying a value its caller cannot afford, and a
	 *     top-level read whose value its sender cannot afford (its result carries
	 *     an EMPTY list).
	 *
	 * The engine decodes nothing: what the bytes mean is the node's business,
	 * above the seam, in one place. Absent, the engine records nothing and the
	 * result carries no `recordedCalls` field at all. An engine honours it only
	 * when it DECLARES so ({@link Engine.recordsCalls}); the node refuses an engine
	 * that does not, at construction, rather than leaving it silently mute.
	 *
	 * Console logging (`hardhat/console.sol`, forge-std's `console.sol`) is a
	 * `STATICCALL` to a fixed address that holds no code, and webevm OBSERVES those
	 * calls rather than answering them
	 * (`docs/adr/0018-console-log-is-observed-never-answered.md`): with this set,
	 * return data, gas, status, logs and post-state are exactly what they are
	 * without it.
	 *
	 * Named after revm-wasm's own option, as the result field is named after its
	 * outcome field.
	 */
	readonly recordCallsTo?: Address;
}

/**
 * What an engine reports back for a read-only call: what `eth_call` needs, plus
 * the one non-receipt observation field, {@link recordedCalls}, present only when
 * the request asked for it (ADR 0018).
 */
export interface ReadCallResult {
	/**
	 * Return data (or the revert data when {@link error} is set) — the CALLEE's
	 * bytes, and nothing else. `eth_call` surfaces exactly these as the `data` of
	 * its `execution reverted` error, where a client decodes them as a revert
	 * reason, so a failure that ran NO code (a call the engine refused before
	 * execution: an unaffordable value, a gas budget below the intrinsic cost)
	 * reports EMPTY here on every engine and puts its explanation in
	 * {@link error}. An engine whose own diagnostics arrive in this field must
	 * drop them rather than pass them on — `src/wasm-engine.ts` does, and
	 * `test/helpers/revm-engine.ts` holds both engines to the same bytes.
	 */
	readonly returnValue: Uint8Array;
	/**
	 * EXECUTION gas only — NOT a transaction's total, and NOT by itself an answer
	 * to `eth_estimateGas`. The node adds the intrinsic gas (21000 base, +32000
	 * create, calldata bytes, EIP-3860 initcode) to it, exactly as it did before
	 * the seam existed, and that sum is what a request CONSUMES. `eth_estimateGas`
	 * uses it as the FLOOR of a search for the smallest gas LIMIT the request
	 * succeeds at, because EIP-150's 63/64 rule makes consumption unusable as a
	 * limit for anything that calls out or creates (see `estimateGas` in
	 * ./node.ts) — so an engine may be asked for the same call several times, at
	 * descending {@link ReadCallRequest.gasLimit}s.
	 *
	 * WHEN A FRAME HALTS FOR WANT OF GAS, THIS IS THE WHOLE BUDGET IT WAS GIVEN,
	 * and that is load-bearing rather than incidental: it is how the node tells
	 * "needs more gas than the allowance" apart from "reverted" without matching on
	 * either engine's words for it.
	 */
	readonly executionGasUsed: bigint;
	/**
	 * Set iff the call did not succeed (a revert, a halt, or a refusal BEFORE
	 * execution); the EVM's own error string, which is where an engine's words for
	 * a failure belong. The two engines differ here by design — `insufficient
	 * balance` against revm's quoted `Transaction(LackOfFundForMaxFee { .. })` —
	 * and `node.ts` flattens both into one `execution reverted`, so nothing above
	 * the seam can tell the engines apart by it.
	 */
	readonly error?: string;
	/**
	 * THE ONE FIELD ON EITHER RESULT THAT NO RECEIPT AND NO RPC ANSWER READS (ADR
	 * 0018, amending ADR 0006). The input bytes of every frame the request's
	 * {@link ReadCallRequest.recordCallsTo} selected, in execution order.
	 * PRESENT EXACTLY WHEN THE REQUEST SET `recordCallsTo` (possibly empty), and
	 * absent otherwise, so the node can tell "recorded nothing" from "did not
	 * record" and refuse the second when it asked.
	 *
	 * An OBSERVATION of execution, not an outcome of it, and not receipt data:
	 * named `recordedCalls` (revm-wasm's outcome field) so that it cannot be
	 * confused with EVM event `logs`, which ARE. It is the one exception to
	 * "a result carries what a receipt (or `eth_call`) needs and nothing else",
	 * and a later proposal to add another non-receipt field should treat it as the
	 * exception, not a precedent.
	 */
	readonly recordedCalls?: readonly Uint8Array[];
}

/**
 * One SIGNED transaction for an {@link Engine} to execute AND COMMIT, plus the
 * block it is being mined in.
 *
 * NOT an RPC-level transaction request: there is nothing to fill in here and
 * nothing optional about the transaction itself (the one optional field,
 * {@link recordCallsTo}, observes the execution and changes none of it). `eth_sendTransaction` does not exist on this node, and
 * `eth_fillTransaction` returns its own object, one layer above the seam.
 *
 * THE TRANSACTION CROSSES AS THE NODE PARSED IT, for the reason
 * {@link ReadCallRequest} carries `Address`/`Block`: the node already holds it in
 * that form and the default engine hands it straight to `runTx`.
 *
 * THE SENDER CROSSES AS A SEPARATE VALUE ({@link sender}) rather than as something
 * an engine reads off {@link tx}, and that is the whole reason this field exists.
 *
 * WHAT IS DELIBERATELY ABSENT: any switch that relaxes this transaction's
 * VALIDITY, but one ({@link allowContractSender}). The read path's simulation
 * switches (base fee, block gas limit: see the `call` side of `src/wasm-engine.ts`) have no counterpart here, and
 * `@ethereumjs/vm`'s own `skipHardForkValidation` stays INSIDE the default engine
 * where it means something (see `src/engine.ts`). Its `skipBlockGasLimitValidation`
 * is not here either, and it is no longer there: it relaxed a rule only ONE engine
 * could relax, so the relaxation was dropped rather than relocated, and a consumer
 * who wants gas limits above the block's raises `NodeOptions.blockGasLimit` so that
 * the block really is that large. A transaction that runs with relaxed validity is
 * not a transaction.
 */
export interface TransactionRequest {
	/** The signed transaction, parsed by the node (which owns parsing). */
	readonly tx: TypedTransaction;
	/**
	 * WHO SENT IT, as a VALUE the node states: `msg.sender` of the top-level frame,
	 * the account whose balance and nonce this transaction moves, and the `from` on
	 * the receipt the node builds. AUTHORITATIVE. An engine executes on behalf of
	 * THIS address and must never derive one of its own.
	 *
	 * WHY IT IS A FIELD AND NOT A CALL. Sender derivation is the NODE's (`ADR 0006`)
	 * — an engine may LEND it the curve step ({@link Engine.ecrecover}) but never the
	 * decision, which is the distinction that entry draws —
	 * and in `senderMode:'trusted'` (the `evm_*As` cheats, ADR 0002) the node is TOLD
	 * the sender and deliberately skips ecrecover — so the authoritative sender may
	 * differ from whatever {@link tx}'s signature recovers to, and for a FABRICATED
	 * signature there is no meaningful recoverable sender at all. An engine that
	 * recovers the sender itself does not fail loudly on such a transaction: it
	 * charges a different account, advances a different nonce, and hands back a
	 * receipt that looks completely right. The only way that cannot happen is for the
	 * sender to be DATA on the request, so that an engine which ignores it is
	 * ignoring a stated input rather than merely disagreeing with a convention.
	 *
	 * It is therefore REQUIRED and non-optional: `{tx, block}` with no sender is not
	 * a transaction request, and an engine written against this type cannot be handed
	 * one. What an engine does with it is the engine's: the default `@ethereumjs/evm`
	 * engine pins it onto the `runTx` call (`src/engine.ts` — `runTx` reads the sender
	 * through exactly one method), and `webevm/revm` passes it as revm's
	 * `from`, which takes a sender directly and recovers nothing.
	 *
	 * `sender`, NOT `from`, deliberately — the two words are not synonyms here.
	 * {@link ReadCallRequest.from} is `eth_call`'s own parameter: caller-supplied,
	 * unauthenticated by nature, defaulted to the zero address. A transaction's
	 * `from` is the RPC RENDERING of this value on the receipt. What crosses here is
	 * the SENDER, which is this repo's word for the thing `senderMode` chooses how to
	 * obtain (recover it, or be told it) — so the field name says which concept it is
	 * rather than borrowing the read path's parameter name for something stronger.
	 */
	readonly sender: Address;
	/** The block it is mined in (NUMBER, TIMESTAMP, COINBASE, BASEFEE, GASLIMIT). */
	readonly block: Block;
	/**
	 * OBSERVE every call frame into this address, exactly as on a read: see
	 * {@link ReadCallRequest.recordCallsTo}. It changes nothing about the
	 * transaction's VALIDITY or its execution, which is why it is admissible on a
	 * request that admits no relaxation (above) but the next one.
	 */
	readonly recordCallsTo?: Address;
	/**
	 * THE ONE RELAXATION: the sender may hold code, which EIP-3607 forbids. The node
	 * sets it only for a sender that holds code and did not sign the transaction, that is
	 * an impersonated one (ADR 0002), which no real chain has. The code stays in place,
	 * so a callback into the sender runs it. An engine that ignores this refuses the
	 * transaction of a contract, and nothing runs (EIP-3607 allows a delegated account
	 * anyway).
	 */
	readonly allowContractSender?: true;
}

/**
 * One log, as the seam carries it: raw bytes, no `@ethereumjs/*` types, no
 * position. Block/transaction position (`blockNumber`, `logIndex`, ...) is the
 * NODE's — an engine executing one transaction cannot know where in a block it
 * sits.
 */
export interface TransactionLog {
	/** Emitting contract, 20 bytes. */
	readonly address: Uint8Array;
	/** 0-4 topics, 32 bytes each. */
	readonly topics: readonly Uint8Array[];
	readonly data: Uint8Array;
}

/**
 * What an engine reports back for an executed transaction: EVERYTHING A RECEIPT
 * NEEDS FROM AN EVM, and nothing else, with ONE exception: the observation field
 * {@link recordedCalls}, present only when the request asked for it, which no
 * receipt reads (ADR 0018, which amends ADR 0006 for exactly this one field).
 *
 * THIS TYPE IS THE SEAM'S POINT. It is what makes two EVMs comparable field by
 * field: the default engine fills it from a `runTx` result, another fills it from
 * its own outcome, and the node builds the same receipt either way. So it is
 * designed from the RECEIPT backwards, not from what `@ethereumjs/vm` happens to
 * return — `amountSpent`, `gasRefund`, `minerValue`, `accessList` and the
 * `execResult` are all absent because no receipt reads them.
 *
 * WHAT STAYS THE NODE'S, and is therefore not here: `cumulativeGasUsed` (a
 * block-level accumulation over several transactions), the transaction hash,
 * index, type, `from`/`to`, the block it landed in, and log positions. An engine
 * executes one transaction; it does not build blocks.
 *
 * THE VALUES ARE RAW BYTES AND BIGINTS on purpose. An engine that is not
 * `@ethereumjs/*` (revm-wasm, next) produces bytes, and a seam typed in one
 * engine's classes would make every other engine convert into a vocabulary it
 * does not speak.
 */
export interface TransactionResult {
	/**
	 * `1` succeeded, `0` failed — the receipt's own status, and the only thing a
	 * receipt says about failure. A revert REASON is deliberately absent: a receipt
	 * has no field for it (the read path's {@link ReadCallResult.error} is what
	 * surfaces engine words, to `eth_call`).
	 */
	readonly status: 0 | 1;
	/**
	 * Gas the sender PAYS FOR: NET of refunds, which is what the receipt reports
	 * and what `cumulativeGasUsed` accumulates. Not the gross gas spent before
	 * refunds — an engine reporting both must map the net one here (the read path
	 * wants the gross one, because a read has no refund).
	 */
	readonly gasUsed: bigint;
	/**
	 * Wei per gas actually charged — `min(maxFeePerGas, baseFee + tip)` for a 1559
	 * transaction, `gasPrice` for a legacy one. It comes from the engine that
	 * executed the transaction because that engine is what CHARGED it, so there is
	 * exactly one implementation of the fee arithmetic per engine and none in the
	 * node.
	 */
	readonly effectiveGasPrice: bigint;
	/**
	 * Logs in EMISSION order, and only the ones that SURVIVED: a log emitted inside
	 * a reverted sub-call is not here.
	 */
	readonly logs: readonly TransactionLog[];
	/** The 256-byte bloom over {@link logs} (all zero when there are none). */
	readonly logsBloom: Uint8Array;
	/**
	 * The address a top-level CREATE produced, 20 bytes; absent for a call, and
	 * absent for the nested creations a transaction performs (they are not the
	 * receipt's `contractAddress`).
	 */
	readonly createdAddress?: Uint8Array;
	/**
	 * NOT receipt data: see {@link ReadCallResult.recordedCalls}. Recorded
	 * whatever the transaction's status, so a transaction that reverts as a whole
	 * still reports the calls it made before it did.
	 */
	readonly recordedCalls?: readonly Uint8Array[];
}

/**
 * What the node hands an engine once, at construction, so the engine can reach
 * the node's AUTHORITATIVE state. Deliberately minimal: a later engine that needs
 * more adds a field here rather than the node guessing now (ADR 0006 names this
 * additive widening as the sanctioned way to grow the seam — `getBlockHash`
 * arrived that way, for `webevm/revm`).
 */
export interface EngineContext {
	/** The node's live state manager. The node keeps ownership; do not fork it. */
	readonly stateManager: StateManagerInterface;
	/** Chain params (chain id, hardfork, custom crypto) the node runs under. */
	readonly common: Common;
	/**
	 * The hash of one of the node's blocks, by number, for the `BLOCKHASH` opcode
	 * — `undefined` for a block the node does not have (the EVM then reads zero).
	 *
	 * SYNCHRONOUS, unlike everything else the node does with blocks, because
	 * `BLOCKHASH` is answered in the middle of an opcode and a wasm interpreter has
	 * no suspension point to await at. It is a live lookup, not a snapshot: the
	 * node has mined no blocks yet when `connect` runs.
	 *
	 * An engine that leaves this unwired makes `BLOCKHASH` answer nothing for
	 * blocks the node actually has, silently — which is why it is on the context
	 * rather than an engine-side option to remember to pass.
	 */
	getBlockHash(blockNumber: bigint): Uint8Array | undefined;
}

/**
 * THE EVM BEHIND THE NODE, in ONE interface with TWO REQUIRED operations: execute
 * a read-only {@link call} (`eth_call`, `eth_estimateGas`, `eth_fillTransaction`'s
 * estimation) and execute a committing {@link transact} (the mining path).
 *
 * ONE INTERFACE, NOT TWO, and neither operation is a capability an engine may
 * decline. What differs between them is a transaction's VALIDITY rules, not their
 * engine-ness: a read RELAXES them (base fee, block gas limit, EIP-3607) and
 * cannot commit, a transaction commits and relaxes nothing (but for an impersonated
 * sender that holds code, {@link TransactionRequest.allowContractSender}). That asymmetry belongs
 * to the operations, and stating it in one place where both are visible beats
 * splitting it across two interfaces that could be pointed at two different EVMs
 * (two identifiers that can disagree, for no gain).
 *
 * An engine is an INJECTED OBJECT, never a name the core resolves — see
 * `docs/adr/0006-the-engine-is-an-injected-object-not-a-named-string.md`.
 *
 * A read-only call MUST NOT mutate the node's state. Whatever it takes to hold
 * that (a checkpoint/revert, a warm-slot reset, or nothing at all) is the
 * ENGINE's business, not the node's: the default `@ethereumjs/evm` engine needs
 * both and pays for both, an engine that is structurally incapable of committing
 * pays for neither.
 */
export interface Engine {
	/**
	 * Stable identifier for bug reports (`'@ethereumjs/evm'` for the default).
	 * Surfaced verbatim as `node.engine.id`.
	 */
	readonly id: string;
	/**
	 * Bind to the node's state + chain context. Called EXACTLY once, during
	 * `createNode()`, before any call. Optional: an engine the node itself builds
	 * already has what it needs. Throwing here fails node construction.
	 */
	connect?(context: EngineContext): void | Promise<void>;
	/** Execute one read-only call against the node's CURRENT state. */
	call(request: ReadCallRequest): Promise<ReadCallResult>;
	/**
	 * Execute one signed transaction against the node's state AND COMMIT it,
	 * reporting what a receipt needs. Full validity: nonce checked, fees charged,
	 * no simulation switch anywhere near it.
	 *
	 * REQUIRED, like {@link call}, and refused at construction if it is missing or
	 * is not callable (`connectEngine` in `src/engine.ts`). The node does not fill
	 * it in with its own `@ethereumjs/vm`: a node running one EVM for reads and
	 * another for transactions has two chances to disagree with itself, and a
	 * receipt from it could not be attributed to the engine `node.engine` names.
	 *
	 * NONCE CHECKING IS THE CALL PATH'S CHOICE, NOT A PARAMETER. It is ON here
	 * because this method is the transaction path, and OFF for {@link call} because
	 * that is `eth_call` semantics. Nothing on {@link TransactionRequest} can turn
	 * it off, and nothing should be added that can: a transaction executed without
	 * the check is silently replayable, so the property worth having is that
	 * forgetting it is impossible rather than merely discouraged.
	 *
	 * THROW to reject a transaction the chain would not accept (a replayed nonce, an
	 * unaffordable fee). The node's mining path is written against that shape —
	 * `@ethereumjs/vm`'s `runTx` throws — so an engine reporting an invalid
	 * transaction as a zero-gas result would have the node mine a block containing a
	 * receipt for a transaction that never ran.
	 *
	 * An engine that throws in the MIDDLE of one is undone by the node, open checkpoints
	 * and all, and the transaction is dropped (ADR 0025).
	 */
	transact(request: TransactionRequest): Promise<TransactionResult>;
	/**
	 * secp256k1 PUBLIC-KEY RECOVERY, offered as a PRIMITIVE: recover the 20-byte
	 * address that produced `(r, s)` over `hash` with `recoveryId`, or `undefined`
	 * when it recovers to nothing. Synchronous, stateless, and callable BEFORE
	 * {@link connect} — it touches no state, no block and no hardfork.
	 *
	 * OPTIONAL, and the ONLY optional operation on this interface. {@link call} and
	 * {@link transact} are capabilities the node cannot supply for an engine that
	 * omits them, so they are refused at construction; this one the node can, and
	 * always could — with no engine ecrecover it recovers the sender through
	 * `@ethereumjs/tx` as it always did. An engine implements it when its module
	 * ALREADY carries secp256k1 (`webevm/revm` does: the `0x01`
	 * precompile's own k256, reached without a database or a journal), which is why
	 * it costs zero additional bytes to offer and why offering it is not a
	 * requirement anyone should be held to.
	 *
	 * IT IS NOT "SENDER DERIVATION", and the distinction is the whole reason this
	 * is shaped as `(hash, recoveryId, r, s)` rather than as a transaction. Deciding
	 * WHO SENT A TRANSACTION stays the node's, on every engine (see
	 * {@link TransactionRequest.sender}): the node computes the message hash,
	 * enforces EIP-2's low-`s` rule, turns the wire's `v` — 27/28, `chainId * 2 +
	 * 35/36`, or a bare y-parity — into a 0/1 recovery id, and only THEN asks the
	 * curve. An engine is handed a question about a signature and never one about a
	 * transaction, so it needs to know nothing about EIP-155, EIP-2718 or
	 * `senderMode`, and it can neither admit a transaction the node would refuse nor
	 * refuse one the node would admit.
	 *
	 * EIP-2 IN PARTICULAR IS NOT YOURS TO ENFORCE. revm's implementation of this is
	 * the `0x01` precompile's, which NORMALISES a high-`s` signature and returns an
	 * address — correctly, because EIP-2 constrains transactions, not the
	 * precompile. The node refuses such a transaction above the seam so that the
	 * answer is the same on every engine. Implement this as the raw curve operation
	 * and add no protocol opinions to it.
	 *
	 * RETURN `undefined` rather than throwing when the signature does not recover:
	 * the node turns that into its own refusal, in the same shape on every engine.
	 *
	 * @param hash 32-byte message digest that was signed.
	 * @param recoveryId 0 or 1. Never the wire's `v`.
	 * @param r 32 bytes, big-endian.
	 * @param s 32 bytes, big-endian.
	 */
	ecrecover?(
		hash: Uint8Array,
		recoveryId: number,
		r: Uint8Array,
		s: Uint8Array,
	): Uint8Array | undefined;
	/**
	 * THE DECLARED CALL-RECORDING CAPABILITY: whether this engine honours
	 * {@link ReadCallRequest.recordCallsTo} (on reads AND transactions alike) by
	 * returning `recordedCalls`. A DECLARATION, not an operation, so it does not
	 * change {@link ecrecover} being the seam's only optional operation.
	 *
	 *   - `true`: the engine records. The default `@ethereumjs/evm` engine does.
	 *   - `{unavailable: reason}`: the engine KNOWS it cannot record here, and says
	 *     why. `reason` is quoted verbatim in the node's refusal, because only the
	 *     engine knows it (`webevm/revm` names the revm-wasm outcome format it has
	 *     and the one it needs).
	 *   - absent: the engine does not record. An engine written before this member
	 *     existed is in this state, and that is the point of DECLARING it: such an
	 *     engine would ignore `recordCallsTo` and a console-logging node built on
	 *     it would print nothing, silently.
	 *
	 * `connectEngine` (`src/engine.ts`) refuses an engine that does not declare
	 * `true` WHEN THE NODE REQUIRES CALL RECORDING, at construction, naming the
	 * engine id and this capability (ADR 0006 amendment 2's rule: a capability
	 * the node cannot supply is refused at construction). When the node does not
	 * require it, nothing is checked, so an engine that never declares it keeps
	 * working everywhere else. See
	 * `docs/adr/0018-console-log-is-observed-never-answered.md`.
	 *
	 * WHY THE REASON LIVES HERE rather than as a throw from {@link connect}: the
	 * connect context does not tell an engine whether recording is required, so
	 * an engine cannot refuse from there without refusing every node. One member,
	 * a union rather than a flag plus a sibling string, so "declares it" and
	 * "says why not" cannot both be set at once.
	 *
	 * READ ONCE, at construction: an engine must decide it when it is built (for
	 * revm, from its loaded artifact), never at the first call.
	 */
	readonly recordsCalls?: true | {readonly unavailable: string};
	/**
	 * FRAME RECORDING, for `traceFailures` (`webevm/trace-failures`): what ran in a
	 * read that failed. A node that asks for it refuses, at construction, an
	 * engine without it. It is a member of its own rather than a field of
	 * {@link ReadCallRequest} because no ordinary read ever asks: the node runs a
	 * read again through it, once that read has failed (ADR 0023).
	 */
	readonly recordsFrames?: FrameRecording;
}

/** One call or create, as an engine recorded it (see {@link FrameRecording}). */
export interface RecordedFrame {
	readonly kind:
		| 'CALL'
		| 'DELEGATECALL'
		| 'CALLCODE'
		| 'CREATE'
		| 'CREATE2'
		| 'STATICCALL';
	/** 0 for the request's own frame. */
	readonly depth: number;
	readonly from: Uint8Array;
	/** The account it runs as. For a create, the address the contract has, or would have had. */
	readonly to: Uint8Array;
	/** What was called: not `to` for a DELEGATECALL or a CALLCODE. */
	readonly callTarget: Uint8Array;
	/** Whose code ran: {@link callTarget}, or what an EIP-7702 account delegates to. */
	readonly codeAddress: Uint8Array;
	readonly value: bigint;
	readonly gasLimit: bigint;
	readonly gasUsed: bigint;
	readonly input: Uint8Array;
	readonly output: Uint8Array;
	readonly status: 'success' | 'revert' | 'halt';
	/** The engine's own words for how it ended. */
	readonly stop: string;
	/** Of the last instruction it started. Absent when it ran none. */
	readonly lastPc?: number;
	/** Program counters of its jumps, in order; empty for a frame that succeeded. */
	readonly jumps: ArrayLike<number>;
	readonly jumpsDropped: boolean;
	/** Its input or output was too much to keep, and is empty. */
	readonly dataDropped: boolean;
}

/**
 * HOW AN ENGINE RECORDS FRAMES ({@link Engine.recordsFrames}), or why it cannot.
 *
 * `call` runs the request as {@link Engine.call} would, with the same result, and
 * returns every frame in the order they were entered (none when it was refused
 * before it ran). It MUST COMMIT NOTHING, WHATEVER HAPPENS, and leave the engine
 * able to serve the next request even when it throws. What it keeps must be
 * bounded, since gas does not bound it.
 */
export type FrameRecording =
	| {
			call(request: ReadCallRequest): Promise<{
				result: ReadCallResult;
				frames: readonly RecordedFrame[];
				/** How many were given up, when there were too many to keep. */
				framesDropped: number;
			}>;
	  }
	| {readonly unavailable: string};

/** Which EVM a node is running on (see {@link SlimNode.engine}). */
export interface EngineInfo {
	/** The engine's stable identifier, e.g. `'@ethereumjs/evm'`. */
	readonly id: string;
}

/**
 * The hardforks a node can run on: the ones whose gas rules the node implements
 * end to end, on both engines. See {@link NodeOptions.hardfork}.
 */
export type NodeHardfork = 'cancun' | 'prague' | 'osaka';

export interface NodeOptions {
	/** EIP-155 chain id. Default 31337 (anvil/hardhat-style local). */
	chainId?: number;
	/**
	 * The hardfork every block of this node runs under, its genesis included.
	 * Default `'osaka'`, the latest fork the node can cost.
	 *
	 * - `'osaka'` (DEFAULT): Prague's rules plus EIP-7825's per-transaction gas
	 *   cap of 16,777,216 (a transaction asking for more is refused at submit, and
	 *   `eth_estimateGas` never recommends more; `eth_call` is not held to it, as on
	 *   geth), the `CLZ` opcode, the secp256r1 precompile and the repriced `MODEXP`.
	 * - `'prague'`: EIP-7702 authorization lists (type-4 transactions), EIP-7623's
	 *   calldata floor (charged on receipts, refused below at submit, and the
	 *   least `eth_estimateGas` recommends) and the BLS12-381 precompiles.
	 * - `'cancun'`: what every node ran before this option existed.
	 *
	 * WHAT NO FORK GETS HERE: block-level system operations. The node builds its
	 * own blocks and runs no system call at their start or end, so EIP-4788's
	 * beacon-root contract (Cancun) and EIP-2935's block-hash history contract
	 * (Prague) are never written, and EIP-7002 / EIP-7251 requests are never
	 * produced: a chain whose genesis carries none of those contracts behaves that
	 * way on a real client too. `BLOCKHASH` is unaffected: it reads the node's own
	 * blocks at every fork.
	 *
	 * The fork is part of the chain: a `dumpState` records it and `loadState`
	 * refuses a dump taken on a different one (a dump that predates the field was
	 * taken on Cancun), because a block's hash depends on which header fields its
	 * fork defines. Anything outside {@link NodeHardfork} throws at construction.
	 */
	hardfork?: NodeHardfork;
	/**
	 * Whether the node computes a STATE ROOT. Default `false`. EVERY node runs on
	 * the same state (our `SimpleStateManager` subclass: plain Maps, no trie);
	 * this only decides whether a trie is DERIVED from it.
	 * - `false` (DEFAULT): no trie, no state root, no trie work. Block
	 *   `stateRoot`/`receiptsRoot`/`transactionsRoot` are zero placeholders (you
	 *   are a local chain; canonical roots aren't needed) and `getStateRoot()`
	 *   throws.
	 * - `true`: additionally keep a Merkle-Patricia trie derived from the state,
	 *   updated at the end of each block from the keys the block changed, and
	 *   report its REAL root in each block header and from `getStateRoot()`. That
	 *   (a) lets the node be conformance-tested against `ethereum/tests`
	 *   GeneralStateTests (they verify the post-state root), and (b) gives honest
	 *   canonical block roots for consumers that need them. Execution never reads
	 *   the trie, so it works on every engine (revm included) and behaves exactly
	 *   as a node without it in every other respect. See
	 *   `docs/adr/0014-the-trie-is-derived-from-the-flat-state-not-a-state-manager.md`.
	 *
	 * Only `true` turns it on; any other value (absent, `false`, or a non-boolean
	 * passed from untyped code) leaves it off.
	 */
	computeStateRoot?: boolean;
	/**
	 * Sender derivation: `'recover'` (ecrecover, authenticated — DEFAULT) or
	 * `'trusted'` (skip ecrecover, trust a caller-supplied `from`). See
	 * {@link SenderMode}. `'trusted'` is ~6.2x faster per small tx on the default
	 * engine, ~2.8x with a revm engine installed (which recovers with its own
	 * secp256k1), and it lets ANY caller impersonate ANY address — opt in only for a
	 * local chain you control.
	 */
	senderMode?: SenderMode;
	/**
	 * Mining strategy. Default {type:'auto'}. `evm_setAutomine` turns mining at once on or off
	 * afterwards, on this node only: it is not saved. A timer goes on either way.
	 */
	miningConfig?: MiningConfig;
	/**
	 * Optional persistence adapter (e.g. IndexedDB). One with `loadLog` /
	 * `appendLog` / `compactLog` ({@link LogPersistenceAdapter}, which
	 * `createIndexedDBPersistence()` returns) saves each block as one record;
	 * one with only `load` / `save` saves the whole dump after each block.
	 */
	persistence?: PersistenceAdapter | LogPersistenceAdapter;
	/** Constant gas-fee values (slim node — no real fee market). */
	baseFeePerGas?: bigint;
	gasPrice?: bigint;
	maxPriorityFeePerGas?: bigint;
	/**
	 * Block gas limit. Default 30_000_000n, and a REAL limit: a transaction whose
	 * own gas limit exceeds it is refused (identically on every engine) rather than
	 * mined against a limit the block does not have. Raise it to admit bigger
	 * transactions; the block then really is that large, so `GASLIMIT` reports this
	 * number to a contract. It does NOT change the default `eth_call` read budget,
	 * which stays 30_000_000 (pass `gas` on the call for more).
	 */
	blockGasLimit?: bigint;
	/** Pre-fund accounts at genesis (address -> balance wei). */
	initialBalances?: Record<string, bigint>;
	/**
	 * Full genesis pre-state (address -> {balance, nonce, code, storage}). Richer
	 * than `initialBalances` (which only sets balance). Used to load an arbitrary
	 * starting state (e.g. a GeneralStateTest `pre` section) so that, with
	 * `computeStateRoot: true`, `getStateRoot()` after a tx can be compared to the
	 * fixture's expected post-state root. Applied at genesis, before block 0.
	 */
	initialState?: Record<string, GenesisAccount>;
	/**
	 * The TIMESTAMP OF THE GENESIS BLOCK (block 0), in seconds since the epoch: the
	 * same unit and type as {@link BlockEnv.timestamp} and the header field.
	 * ABSENT MEANS THE WALL CLOCK, in whole seconds at construction, which is what
	 * block 0 has always carried.
	 *
	 * Why it exists: genesis is otherwise the one block a consumer cannot pin, so
	 * two nodes running the same chain, created in different seconds, report
	 * different hashes for every block. With this set (and `blockEnv.timestamp`
	 * pinning the mined blocks), the same chain produces the same hashes and a
	 * byte-identical `dumpState`.
	 *
	 * INDEPENDENT OF `blockEnv`, which still does not touch genesis's timestamp:
	 * `blockEnv` pins every MINED block's environment to one fixed value, and
	 * stretching it to genesis would stamp block 0 and every block after it alike.
	 * The converse holds too: this option moves ONLY block 0. A `genesisTimestamp`
	 * in the future does not move mined blocks, which keep the wall clock (or
	 * `blockEnv.timestamp`), so a mined block can then carry an EARLIER timestamp
	 * than genesis.
	 *
	 * A NEW GENESIS ONLY: a state loaded with `loadState` (or restored by
	 * `persistence` at construction) brings its own block 0, timestamp included,
	 * and that one wins. A `dumpState` carries the timestamp like every other
	 * header field.
	 *
	 * Must be a non-negative bigint; anything else (a number, a string, a negative
	 * bigint) throws at construction naming this option. It is not bounded above,
	 * the same as `blockEnv.timestamp`, but a dump records every block's timestamp
	 * as a JS number, so only a value up to `Number.MAX_SAFE_INTEGER` survives a
	 * `dumpState` / `loadState` round trip exactly (any real date does). It crosses `createWorkerNode` like every
	 * other option (a bigint structured-clones).
	 */
	genesisTimestamp?: bigint;
	/**
	 * Override the header fields of MINED blocks. Lets a consumer run a tx under a
	 * specific block environment (coinbase, base fee, number, timestamp,
	 * prevRandao) — required to reproduce a GeneralStateTest `env` (the coinbase is
	 * credited tx fees, so it affects the post-state root). When omitted, the node
	 * uses its own constant fee market + a zero coinbase.
	 *
	 * GENESIS TAKES `coinbase` AND `prevRandao` FROM HERE TOO, and nothing else:
	 * they describe the CHAIN's environment rather than one block's position in it,
	 * so a block 0 that reported a zero miner while every block after it reported
	 * the configured one would be the same disagreement this option's two fields
	 * were made honest to remove. `number`, `timestamp` and `gasLimit` stay the
	 * node's own for block 0 — genesis IS block 0 by definition, and `blockEnv.number`
	 * exists to place a MINED block, not to renumber the genesis of the chain.
	 *
	 * Whatever is set here is REPORTED by `eth_getBlockByNumber` as `miner` and
	 * `mixHash`, and survives a `dumpState` / `loadState` round trip, so the block
	 * a consumer reads and the block a contract ran in cannot disagree.
	 */
	blockEnv?: BlockEnv;
	/**
	 * The EVM this node runs on, BOTH halves: reads (`eth_call`,
	 * `eth_estimateGas`, `eth_fillTransaction`'s estimation) through
	 * {@link Engine.call} and transactions through {@link Engine.transact}.
	 * Default: `@ethereumjs/evm`, i.e. exactly what the node has always run.
	 *
	 * An engine that implements only one half is refused at construction rather
	 * than half-served — see {@link Engine.transact}.
	 *
	 * An engine is passed as an OBJECT, never named by a string: the core must not
	 * reference engines it does not use, or a consumer of the JS-only path would
	 * pay (in bundle size) for an engine they never import. See
	 * `docs/adr/0006-the-engine-is-an-injected-object-not-a-named-string.md`.
	 */
	engine?: Engine;
	/**
	 * OPT-IN, BOUNDED STATE HISTORY. With `{blocks: N}` the node answers
	 * `eth_getBalance`, `eth_getCode`, `eth_getStorageAt` and
	 * `eth_getTransactionCount` pinned to any of the last N blocks below the head
	 * (and the head) exactly as they answered when that block was the head. A
	 * block older than `head - N` is refused with `-32000 historical state not
	 * available`, naming the oldest block it can serve. `eth_call` and
	 * `eth_estimateGas` pinned to a block in the window EXECUTE at it: against
	 * its state and its block environment, with state overrides on top. The
	 * history is carried by `dumpState` / `loadState` (so IndexedDB persistence
	 * keeps the window across a reload).
	 *
	 * ABSENT MEANS OFF, and there is no default window: a node without it behaves
	 * exactly as before (the head is served, anything below it refused) and pays
	 * nothing. `N` must be a positive safe integer; anything else throws at
	 * construction. It composes with `computeStateRoot: true`.
	 *
	 * THE COST is memory per changed key per retained block: the node keeps, for
	 * each of the last N blocks, the value every account, code entry and storage
	 * slot the block changed had before it (an undo log over the one flat state).
	 * Measured: about 300 bytes per changed key per retained block, and a
	 * historical `eth_call` costs about 0.8 microseconds per distinct key changed
	 * since the block it is pinned to; the README's "What it costs" section has a
	 * sizing example, from `docs/spikes/bounded-state-history-cost/results.md`.
	 * See `docs/adr/0013-bounded-state-history-is-an-undo-log-over-the-flat-state.md`.
	 */
	stateHistory?: StateHistoryOptions;
	/**
	 * SOLIDITY `console.log`, OPT-IN: the object `consoleLog()` returns, from
	 * `webevm/console-log` (`import {consoleLog} from 'webevm/console-log'`).
	 * With it, every call a mined transaction or an `eth_call` makes to the
	 * console address `0x000000000000000000636F6e736F6c652e6c6f67` (Hardhat's
	 * `console.sol`, forge-std's `console.sol` / `console2.sol`) is decoded and
	 * delivered, as a structured entry, to the object's sink (by default printed
	 * through `console.log`, prefixed) and to every {@link SlimNode.onConsoleLog}
	 * subscriber.
	 *
	 * OBSERVED, NEVER ANSWERED: execution is not changed in any way, so receipts,
	 * gas, return data and the state root are identical with and without it.
	 * `eth_estimateGas` and `eth_fillTransaction` deliver nothing unless
	 * `consoleLog({estimateGas: 'first'})` asks, and then only the entries of the
	 * estimation's first execution (`source` `'eth_estimateGas'` or
	 * `'eth_fillTransaction'`). Entries are
	 * delivered after the engine returns: a mined transaction's once its block is
	 * stored (in transaction order, before the `onNewHead` emit), a read's before
	 * its result is returned or its revert thrown. The sink and the subscribers
	 * are never awaited, and what they throw or reject with is reported through
	 * `console.error` and changes nothing. Nothing is persisted: `dumpState`
	 * carries no log and `loadState` replays none.
	 *
	 * It needs an engine that records calls ({@link Engine.recordsCalls}); one
	 * that does not (today `webevm/revm`) is refused at construction. Absent, the
	 * node behaves exactly as without the feature and pays nothing. See
	 * `docs/adr/0018-console-log-is-observed-never-answered.md`.
	 */
	consoleLog?: ConsoleLog;
	/**
	 * WHAT RAN WHEN A READ FAILED, OPT-IN: the object `traceFailures()` returns,
	 * from `webevm/trace-failures`. With it, an `eth_call`, an `eth_estimateGas`
	 * or an `eth_fillTransaction` that fails while executing is run once more
	 * with recording on, and the `RpcError` it rejects with carries the calls,
	 * how each one ended and where, as {@link RpcError.trace}.
	 *
	 * The error is otherwise the same, a read that succeeds costs nothing, and the
	 * second run changes no state, no clock and no `console.log` output. A mined
	 * transaction that failed is explained by replaying it with `eth_call`.
	 *
	 * It needs an engine that records frames ({@link Engine.recordsFrames}), which
	 * today is `webevm/evm2`. Any other is refused at construction.
	 * See `docs/adr/0023-a-failed-read-is-run-again-to-say-what-ran.md`.
	 */
	traceFailures?: FailureTracer;
	/**
	 * `debug_traceTransaction` AND `debug_traceCall`, OPT-IN: a function that gives
	 * the tracer, called at the first trace, so that neither it nor `evm2.wasm` is
	 * loaded before:
	 *
	 * ```ts
	 * debugTrace: () =>
	 * 	import('webevm/debug-trace').then(({debugTracer}) => debugTracer({wasm: wasmUrl})),
	 * ```
	 *
	 * It works on every engine, this node's own is not used: a trace runs on evm2.
	 * `debug_traceTransaction` also needs {@link stateHistory}, which holds the state
	 * a transaction ran on. Without the option both methods are `-32601`.
	 * See `docs/adr/0024-a-trace-runs-on-evm2-and-must-end-as-the-receipt.md`.
	 */
	debugTrace?: () => DebugTracer | Promise<DebugTracer>;
}

/** See {@link NodeOptions.stateHistory}. */
export interface StateHistoryOptions {
	/** How many blocks below the head stay readable: a positive safe integer. */
	blocks: number;
}

/** A full genesis account (all fields optional except an implicit zero default). */
export interface GenesisAccount {
	balance?: bigint;
	nonce?: bigint;
	code?: string; // 0x-prefixed hex (omit/`0x` for EOA)
	storage?: Record<string, string>; // slot hex -> value hex
}

/** Mined-block header overrides (e.g. to honor a GeneralStateTest `env`). */
export interface BlockEnv {
	coinbase?: string;
	baseFeePerGas?: bigint;
	number?: bigint;
	timestamp?: bigint;
	gasLimit?: bigint;
	prevRandao?: string; // 0x-prefixed 32-byte hex (mixHash, post-Merge)
}

/** A slim node: transport-agnostic EIP-1193 + node-owned controls. */
export interface SlimNode {
	/** EIP-1193 request. Async ⇒ same object works on main thread or over comlink. */
	request(args: RequestArguments): Promise<unknown>;
	/** Mine one block now, with what waits and can run. */
	mine(): Promise<{blockNumber: number; blockHash: string; txHashes: string[]}>;
	/** Serialize all state to a plain object (live-set-sized; no trie/RLP walk). */
	dumpState(): Promise<SerializedState>;
	/** Restore state previously produced by dumpState (replaces current state). */
	loadState(state: SerializedState): Promise<void>;
	/** Subscribe to newHeads locally (used by eth_subscribe and consumers). */
	onNewHead(cb: (head: {number: number; hash: string}) => void): () => void;
	/**
	 * Subscribe to Solidity `console.log` entries ({@link NodeOptions.consoleLog}),
	 * whatever the sink does with them; returns the unsubscribe. The callback is
	 * called synchronously and never awaited, and a throw or a rejected promise
	 * from it is reported through `console.error` and changes nothing. It may
	 * issue node requests: they queue behind the request that logged (ADR 0012).
	 * `dispose()` drops every subscriber.
	 *
	 * THROWS on a node created without the `consoleLog` option, since it would
	 * otherwise never be called and look like a contract that logs nothing.
	 */
	onConsoleLog(cb: (entry: ConsoleLogEntry) => void): () => void;
	/**
	 * Current canonical state root. With `computeStateRoot: true` this is the REAL
	 * Merkle-Patricia root of the current state, `evm_set*` cheats since the last
	 * block included (usable for GeneralStateTests conformance); without it there
	 * is no trie so this throws (honest: there is no root to give).
	 */
	getStateRoot(): Promise<string>;
	/** Whether this node computes a state root (its `computeStateRoot` option). */
	readonly computeStateRoot: boolean;
	/** The sender mode this node was created with. */
	readonly senderMode: SenderMode;
	/**
	 * The engine this node was created with — `{id: '@ethereumjs/evm'}` unless one
	 * was injected. It answered this node's reads AND executed its transactions, so
	 * a receipt from this node can be attributed to this id.
	 */
	readonly engine: EngineInfo;
	/**
	 * SERVE this node's EIP-1193 `request` on `port`, for whoever holds the other
	 * end of its `MessageChannel`: that side calls `providerOverPort(port)` from
	 * `@eip-1193/over-port` and gets a provider. The concrete case is a consumer in
	 * ANOTHER worker (an indexer, say) talking to a worker-hosted node directly,
	 * with the page that made the channel relaying nothing once the ports are
	 * handed over.
	 *
	 * On a worker-hosted node the port is TRANSFERRED into the node's worker (it
	 * is unusable on the calling thread afterwards); on a main-thread node it is
	 * served in place. Only `request` crosses: `onNewHead` and the other controls
	 * stay on the node. Every request served this way goes through the same
	 * serialisation point as any other, and an error the node raises arrives with
	 * its `code`, `message` and `data`.
	 *
	 * Call it once per consumer; each call serves one port. `dispose()` stops all
	 * of them. Resolves once the port is being served.
	 */
	serveOn(port: MessagePort): Promise<ServedPort>;
	/** Stop timers / release resources, and stop serving every {@link serveOn} port. */
	dispose(): Promise<void>;
}

/** A port {@link SlimNode.serveOn} is serving. */
export interface ServedPort {
	/**
	 * Stop answering on this port. Requests already in flight still get their
	 * answer; later ones get NONE (the consumer's `providerOverPort(...).close()` is
	 * how that side stops waiting). The port itself is not closed: it was handed
	 * over, and closing it is its holder's call.
	 */
	close(): Promise<void>;
}

/**
 * Slim, live-set-sized serialized state. No trie, no RLP state-root walk.
 *
 * `version` IS STILL 1 AFTER THE BLOCK HEADER GREW `miner` / `mixHash` /
 * `logsBloom` (2026-08-11), because those three fields were added as OPTIONAL
 * reads rather than as a new shape: a dump written by an older version carries
 * none of them and loads into this one unchanged (absent `miner` / `mixHash` read
 * as zero, and the bloom is rebuilt from the receipts the dump already carries).
 * A bump would have bought nothing a reader can act on and would have invalidated
 * every IndexedDB record in the wild for a format they can still be read as. Bump
 * it when a dump stops being loadable by the code that wrote it, which is the only
 * question `version` can usefully answer.
 *
 * The same holds for `history` (2026-09-28, `state-history-persistence`): an
 * OPTIONAL field, absent from every dump written before it and from every dump
 * of a node without `stateHistory`, so it is still `version: 1`.
 *
 * And for a field REMOVED (2026-09-28, `rename-statemode-to-computestateroot`):
 * dumps written before the node's `computeStateRoot` option replaced the old
 * `'none' | 'trie'` mode option carry that mode as an informational string
 * field. It is no longer written and it was never read, so such a dump loads
 * unchanged with the field ignored (proved by `test/dumpstate-layout.spec.ts`'s
 * fixture, which still carries it), and the format is still `version: 1`.
 */
export interface SerializedState {
	version: 1;
	chainId: number;
	/**
	 * The hardfork the chain ran under ({@link NodeOptions.hardfork}). Written by
	 * every dump; ABSENT on a dump that predates the field, which means `'cancun'`,
	 * the only fork a node could run then. `loadState` refuses a dump whose fork is
	 * not the loading node's.
	 */
	hardfork?: string;
	/** The node's state, on every node: address -> hex-encoded account/code/storage.
	 *  A `computeStateRoot` node's trie is not serialised; `loadState` rebuilds it. */
	accounts: Record<string, string>; // addr -> rlp/hex account
	code: Record<string, string>; // addr -> code hex
	storage: Record<string, Record<string, string>>; // addr -> (slot hex -> value hex)
	/** Block list (header fields we keep) keyed by number. */
	blocks: SerializedBlock[];
	/** Receipts keyed by tx hash. */
	receipts: Record<string, SerializedReceipt>;
	/** Raw tx + meta keyed by tx hash (for eth_getTransactionByHash). */
	transactions: Record<string, SerializedTx>;
	/**
	 * The `stateHistory` UNDO LOG, oldest first: one record per retained block,
	 * holding the value every key that block changed had at the END of the block
	 * before it (ADR 0013). Written only by a node created with `stateHistory`
	 * (possibly empty), and read only by one: a node without the option ignores it.
	 *
	 * OPTIONAL, and absent means "no history": a dump written before this field
	 * existed loads with history starting at its head, as it always did. A dump
	 * carrying more blocks than the loading node's window is truncated to that
	 * window; one carrying fewer serves what it has. `loadState` restores the
	 * CONTIGUOUS run of records ending at the dump's head block and drops anything
	 * older than a gap, since a read below a gap would be answered from a later
	 * state than the one asked for.
	 */
	history?: SerializedHistoryBlock[];
	/**
	 * Written only into a persistence log's BASE DUMP (ADR 0019), by a node with
	 * `stateHistory` that had writes since its head (cheats): the head's undo
	 * record and the open record UNFOLDED, which `history` carries folded. A log
	 * keeps mining after its base dump, so its reload needs them apart. Any other
	 * reader (`loadState`) ignores it and reads `history` as always.
	 */
	unfolded?: {head?: SerializedHistoryBlock; open: SerializedHistoryBlock};
	/**
	 * Written only into a persistence log, on its base dump and on each record: by a webevm
	 * that drops the code of an account with the account (ADR 0026). ABSENT means 0.18 or
	 * before, which left it, and gave it back to the account when it loaded the state: what
	 * it wrote is replayed as it ran.
	 */
	leavesNoCode?: true;
	/**
	 * Written only into a persistence log's BASE DUMP (ADR 0019): the digest of
	 * the last record it covers, which the first record after it must name as
	 * its `prev`. Ignored by every other reader.
	 */
	logTip?: string;
}

/**
 * One block's undo record in {@link SerializedState.history}, hex-encoded like
 * the rest of the dump. Every map is keyed by `0x` lowercase hex (addresses of
 * 20 bytes, slots of 32), and `null` means the key was ABSENT at the end of the
 * block before (`number - 1`): no account, no code, an unset slot. That is not
 * the same as an empty value, and a loader must not conflate them: an absent
 * account reads as absent (EXTCODEHASH zero), an existing empty one does not.
 */
export interface SerializedHistoryBlock {
	/** The block this record undoes: its keys' values are the ones before it. */
	number: number;
	/** Account RLP (as in {@link SerializedState.accounts}), or `null` if absent. */
	accounts: Record<string, string | null>;
	/** Code hex, or `null` if the address had none. */
	code: Record<string, string | null>;
	/** Address -> (slot -> value hex, or `null` if the slot was unset). */
	storage: Record<string, Record<string, string | null>>;
	/**
	 * Addresses whose storage the block CLEARED (creation over storage,
	 * `SELFDESTRUCT`, EIP-161 removal). The clear also recorded every slot the
	 * account held in `storage`, so this marker restores no value on its own: it
	 * tells a historical `eth_call` to clear the account's live storage before
	 * applying those slots, dropping the ones written since.
	 */
	storageCleared: string[];
	/**
	 * The same for the block's TRANSACTIONS alone, whose keys' values are the ones
	 * before the first of them ran. It differs when something changed the state after
	 * the block before, and before this one's transactions: an `evm_set*` cheat, most
	 * often. `'same'` when nothing did. `debug_traceTransaction` runs them again from it.
	 *
	 * ABSENT in a dump of webevm 0.18 or before, which did not tell the two apart.
	 */
	transactions?:
		| 'same'
		| Omit<SerializedHistoryBlock, 'number' | 'transactions' | 'engine'>;
	/**
	 * The engine that mined the block ({@link Engine.id}), for a trace: they answer a few
	 * things apart. ABSENT when a log replayed the block on another engine, or while code was
	 * left without its account (ADR 0026): what ran may then not be what was mined.
	 */
	engine?: string;
}

export interface SerializedBlock {
	number: number;
	hash: string;
	parentHash: string;
	timestamp: number;
	gasUsed: string;
	gasLimit: string;
	baseFeePerGas: string;
	/** Real Merkle-Patricia state root with `computeStateRoot: true`; zero placeholder without. */
	stateRoot: string;
	/**
	 * The block's coinbase, under the name `eth_getBlockByNumber` reports it. Named
	 * for the RPC rather than for the header (`coinbase`) or the option
	 * ({@link BlockEnv.coinbase}) because this record exists to be SERVED: every
	 * other field here already carries its RPC name.
	 *
	 * OPTIONAL, and absent means the zero address — a dump written before this field
	 * existed has none. It is persisted rather than read off the `Block` object next
	 * to it because `loadState` rebuilds that object from THIS record, so a node that
	 * read the object would answer correctly until a reload and zero after one.
	 */
	miner?: string;
	/** The block's `mixHash`, i.e. post-Merge its PREVRANDAO. Absent means zero. */
	mixHash?: string;
	/**
	 * The block's logs bloom: the OR of its receipts' blooms, so a consumer
	 * pre-filtering blocks by it before calling `eth_getLogs` finds the logs that
	 * are really there. Absent (an older dump) means it is REBUILT on load from the
	 * receipts, which the dump carries either way.
	 */
	logsBloom?: string;
	transactions: string[]; // tx hashes
	logsCount: number;
}

export interface SerializedLog {
	address: string;
	topics: string[];
	data: string;
	blockNumber: number;
	blockHash: string;
	transactionHash: string;
	transactionIndex: number;
	logIndex: number;
}

export interface SerializedReceipt {
	transactionHash: string;
	transactionIndex: number;
	blockNumber: number;
	blockHash: string;
	from: string;
	to: string | null;
	contractAddress: string | null;
	cumulativeGasUsed: string;
	gasUsed: string;
	effectiveGasPrice: string;
	status: 0 | 1;
	type: number;
	logs: SerializedLog[];
	logsBloom: string;
}

export interface SerializedTx {
	hash: string;
	raw: string;
	from: string;
	to: string | null;
	nonce: number;
	value: string;
	input: string;
	type: number;
	blockNumber: number;
	blockHash: string;
	transactionIndex: number;
	gas: string;
	gasPrice: string | null;
	maxFeePerGas: string | null;
	maxPriorityFeePerGas: string | null;
}
