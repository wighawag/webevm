/**
 * node.ts — the execution-only EIP-1193 node.
 *
 * Design: sits BETWEEN bare `EVM.runCall` (no blocks/receipts/logs) and a full
 * node (heavy). Runs on `@ethereumjs/vm` through the engine seam (see ./engine.ts)
 * + a minimal mock blockchain with `SimpleStateManager` (plain Maps, NO trie, NO
 * state-root) and NONE of the node / RPC / mempool / signing bloat. Every node
 * runs on that one flat state; a node with `computeStateRoot: true` additionally DERIVES
 * a Merkle-Patricia trie from it at the end of each block (./derived-trie.ts,
 * `docs/adr/0014-the-trie-is-derived-from-the-flat-state-not-a-state-manager.md`).
 *
 * It is EXECUTION-ONLY:
 *   - NO account methods (eth_sendTransaction, eth_accounts, eth_sign,
 *     personal_x, wallet_x). Signing is client-side; node takes signed RAW txs.
 *   - Unsupported methods throw a real JSON-RPC method-not-found (-32601) — it
 *     NEVER fakes a success.
 *
 * BOTH halves of execution run on a swappable ENGINE (see ./engine.ts), defaulting
 * to this VM's own `@ethereumjs/evm`: the READ path (`eth_call`,
 * `eth_estimateGas`, `eth_fillTransaction`'s estimation) through `engine.call`,
 * and the MINING path through `engine.transact`. What stays the node's either way:
 * block construction, `cumulativeGasUsed`, receipt assembly, the RPC layer,
 * transaction parsing and sender recovery.
 *
 * Transport-agnostic: just `request()` (async) + mine/dump/load. Knows nothing
 * about Workers — see ./worker-entry.ts for the optional comlink wrapper.
 *
 * ONE THING AT A TIME. Every public entry point on the returned node —
 * `request`, `mine`, `dumpState`, `loadState`, `getStateRoot` — runs through
 * {@link SlimNode}'s serialisation point, so this node executes exactly one
 * request at a time no matter how many are in flight. It is not an optimisation
 * and it is not politeness: the node's state manager is a STACK of checkpoints
 * shared by reads and transactions alike, `commit()` merges downward and
 * `revert()` discards without either knowing who opened the level it acts on, so
 * two overlapping executions destroy each other's writes. See the comment at
 * `serialise` below and
 * `docs/adr/0012-one-request-at-a-time-the-node-serialises-its-whole-public-surface.md`.
 */
import {createVM, type VM} from '@ethereumjs/vm';
import {EngineFailure} from './engine-failure.js';
import {pointEvaluation} from './kzg.js';
import {DerivedStateTrie} from './derived-trie.js';
import {
	OverlayStorageStateManager,
	copyAccount,
	copyChangeSet,
	isEmptyChangeSet,
	mergeChangeSetOlderWins,
	type ChangeSet,
} from './state-manager.js';
import {
	packAddressKey,
	packSlotKey,
	unpackAddressKey,
	unpackSlotKey,
} from './storage-keys.js';
import {Common, Mainnet, Hardfork} from '@ethereumjs/common';
import {createBlock, type Block} from '@ethereumjs/block';
import {createTxFromRLP, createTx, type TypedTransaction} from '@ethereumjs/tx';
import {
	createAddressFromString,
	createAccountFromRLP,
	type Address,
	Account,
	hexToBytes as hexToBytesStrict,
	bytesToBigInt,
	bigIntToHex,
	setLengthLeft,
	bigIntToBytes,
	unpadBytes,
	concatBytes,
	equalsBytes,
	eoaCode7702RecoverAuthority,
} from '@ethereumjs/util';

// `@ethereumjs/util`'s hexToBytes is typed to require a `0x${string}` literal.
// Our hex comes from runtime sources (RPC params, serialized state) typed as
// plain `string`, so wrap it once with a runtime 0x-guard rather than casting at
// every call site. Throws on malformed input (same as the underlying fn).
function hexToBytes(s: string): Uint8Array {
	return hexToBytesStrict((s.startsWith('0x') ? s : '0x' + s) as `0x${string}`);
}
import {keccak_256} from '@noble/hashes/sha3.js';
import {
	connectEngine,
	createEthereumjsEngine,
	ETHEREUMJS_ENGINE_ID,
} from './engine.js';
// Sender derivation stays the node's on every engine; what an engine may lend it
// is the CURVE step. See ./sender-recovery.ts.
import {recoverSender} from './sender-recovery.js';
// `serveOn(port)`: EIP-1193 `request` over a MessagePort, in the wire format the
// consumer's `providerOverPort` speaks. Imported HERE, the one place the node's
// public surface is built, so every node (main-thread or worker-hosted) serves a
// port the same way; see `serveOn` at the bottom of this file for why this is a
// dependency of the core rather than of `webevm/worker-host` alone.
import {serveProvider, type ServedProvider} from '@eip-1193/over-port';
// The engine reports EXECUTION gas for a read and the node adds intrinsic gas on top;
// an engine that charges intrinsic gas itself (revm) subtracts the SAME formula,
// so it has exactly one home. See ./intrinsic-gas.ts.
import {
	accessListGas,
	authorizationListGas,
	calldataFloorGas,
	intrinsicGas as intrinsicGasOf,
	transactionGasLimitCap,
} from './intrinsic-gas.js';
import {RLP} from '@ethereumjs/rlp';
import {
	RpcError,
	PERSISTED_LOG_FORMAT,
	type LogPersistenceAdapter,
	type PersistedBlockRecord,
	type PersistedLogRecord,
	type PersistenceAdapter,
	type NodeHardfork,
	type NodeOptions,
	type ReadCallResult,
	type Engine,
	type SenderMode,
	type SlimNode,
	type RequestArguments,
	type SerializedState,
	type SerializedBlock,
	type SerializedReceipt,
	type SerializedLog,
	type SerializedTx,
	type SerializedHistoryBlock,
	TransactionResult,
} from './types.js';
// TYPE-ONLY: the console-log decoder is injected (NodeOptions.consoleLog), and
// the core graph imports none of `webevm/console-log`'s code (ADR 0018).
import type {
	ConsoleLog,
	ConsoleLogEntry,
	ConsoleLogTransactionEntry,
} from './console-log.js';
// TYPE-ONLY for the same reason (ADR 0023).
import type {FailureTrace, FailureTracer} from './trace-failures.js';
import type {DebugTracer, MinedTransaction, TraceHost} from './debug-trace.js';

const ZERO_HASH = '0x' + '00'.repeat(32);

/**
 * THE CONSOLE ADDRESS, `0x000000000000000000636F6e736F6c652e6c6f67` (the ASCII
 * of `console.log`), which Hardhat's `console.sol` and forge-std's
 * `console.sol` / `console2.sol` all `STATICCALL`. A console-logging node asks
 * the engine to record calls to it (`recordCallsTo`); see ADR 0018.
 */
const CONSOLE_ADDRESS = '0x000000000000000000636f6e736f6c652e6c6f67';

/** What `onConsoleLog` throws on a node created without `consoleLog`. */
const CONSOLE_LOG_NOT_ENABLED =
	'webevm: onConsoleLog needs console logging, and this node was created without the `consoleLog` option, so no entry would ever arrive. ' +
	"Create the node with it: import {consoleLog} from 'webevm/console-log'; createNode({consoleLog: consoleLog()}).";
const ZERO_ADDRESS = '0x' + '00'.repeat(20);
/** EIP-7702: the code an authority holds once delegated is this, then 20 bytes. */
const DELEGATION_PREFIX = Uint8Array.of(0xef, 0x01, 0x00);
/** secp256k1's group order over two: EIP-2's bound on a signature's `s`. */
const SECP256K1_N_DIV_2 =
	0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
/**
 * What a block's `logsBloom` reads as when it admits nothing: a block with no
 * logs, and the defensive fallback for a stored header carrying none at all
 * (`loadState` rebuilds one for an older dump, so this is reached only by a
 * hand-built `SerializedBlock`). It is NO LONGER what EVERY block reports, which
 * is what it was until 2026-08-11 — see `blockToRpc`.
 */
const EMPTY_LOGS_BLOOM = '0x' + '00'.repeat(256);

/**
 * How much gas an `eth_call` / `eth_estimateGas` that names none may burn. A
 * node-wide CONSTANT, not the node's `blockGasLimit`: the two are the same
 * number by default and are still decided apart, for the reasons recorded at its
 * one use site in `evmCall`.
 */
const DEFAULT_READ_BUDGET = 30_000_000n;

/**
 * HOW MANY EXECUTIONS `eth_estimateGas`'s SEARCH MAY SPEND, after the run at the
 * upper bound and the one that confirms the measured consumption. A later block adds
 * one run, and a second search with its own budget when the limit must be raised.
 *
 * The bound is not a safety net for a search that might not terminate — the
 * search below bisects a bigint window and always does — it is a COST CEILING.
 * This node runs in a browser tab and every probe is a full execution of the
 * request, so an estimate is the one read that can cost tens of them.
 *
 * WHY THIS MANY. Bisection alone closes any window this node can produce
 * (30,000,000 gas at the widest) in 25 halvings, and the search reaches phase 2
 * with a window far narrower than that — so 32 is enough to be EXACT for every
 * transaction whose minimum limit is near what it consumes, which is every
 * transaction that is not deliberately gas-sensitive. What can exhaust it is a
 * contract that reads `GAS` and spends what it finds: there the search stops and
 * returns the smallest limit it has PROVEN to succeed, an over-estimate, which is
 * the safe direction (unused gas is not charged, while an under-estimate is a
 * transaction that runs out of gas in the user's face).
 */
const MAX_ESTIMATE_PROBES = 32n;

/**
 * A standard `Error(string)` revert reason, if that is what these bytes are.
 *
 * Used to put WHY into the failure `eth_estimateGas` throws when a request
 * cannot succeed at ANY gas limit. The raw bytes travel on the error's `data`
 * as they always have (a client decodes them), but a human reading a console
 * gets the sentence too.
 *
 * DEFENSIVE BY CONSTRUCTION: it decodes the one shape Solidity emits for
 * `require(false, "...")` / `revert("...")` and answers `undefined` for
 * everything else — a custom error, a bare `revert()`, a halt with no data,
 * truncated bytes. Never throws: an estimate must not fail differently because
 * a callee reverted in a shape this decoder does not know.
 */
function revertReason(returnValue: Uint8Array): string | undefined {
	// 4-byte selector of `Error(string)` + head (32) + length (32).
	if (returnValue.length < 68) return undefined;
	if (
		returnValue[0] !== 0x08 ||
		returnValue[1] !== 0xc3 ||
		returnValue[2] !== 0x79 ||
		returnValue[3] !== 0xa0
	)
		return undefined;
	try {
		// THE HEAD OFFSET IS CHECKED, not assumed. A `revert("...")` from any
		// compiler puts the string's data immediately after the head, i.e. offset
		// 0x20, and the length is then the word at [36,68). A legal-but-unusual
		// encoding with a different offset would make that word something else
		// entirely, and decoding it as a length yields a plausible-looking garbled
		// sentence in an error message — worse than no sentence at all.
		if (bytesToBigInt(returnValue.subarray(4, 36)) !== 32n) return undefined;
		const length = Number(bytesToBigInt(returnValue.subarray(36, 68)));
		if (length === 0 || 68 + length > returnValue.length) return undefined;
		const text = new TextDecoder().decode(
			returnValue.subarray(68, 68 + length),
		);
		return text.length > 0 ? text : undefined;
	} catch {
		return undefined;
	}
}

const HEX_DIGITS = new TextEncoder().encode('0123456789abcdef');
const asciiDecoder = new TextDecoder();

/**
 * Bytes as `0x` hex, in ONE piece. `bytesToHex` appends two characters at a time, and
 * V8 keeps such a string as the chain of its appends, 32 bytes for each, until
 * something reads it: 1 KB for a hash and 8 KB for a receipt's bloom, in records the
 * node keeps for good.
 */
function hex(b: Uint8Array): string {
	const ascii = new Uint8Array(2 + 2 * b.length);
	ascii[0] = 0x30; // 0
	ascii[1] = 0x78; // x
	for (let i = 0; i < b.length; i++) {
		ascii[2 + 2 * i] = HEX_DIGITS[b[i] >> 4];
		ascii[3 + 2 * i] = HEX_DIGITS[b[i] & 15];
	}
	return asciiDecoder.decode(ascii);
}
function numHex(n: number | bigint): string {
	return bigIntToHex(BigInt(n));
}

/**
 * What {@link NodeOptions.stateHistory} keeps of a block: its undo record.
 * `changes` undoes the block and whatever changed the state just before it, a cheat
 * for instance. `transactions` undoes its transactions alone, and is the same object
 * when there was nothing else. It is unknown for a block loaded from an older dump.
 */
interface SealedBlock {
	number: number;
	changes: ChangeSet;
	transactions?: ChangeSet;
	/** The engine that mined it, when that is known to be what ran: see {@link SerializedHistoryBlock}. */
	engine?: string;
}

type SerializedChanges = Omit<
	SerializedHistoryBlock,
	'number' | 'transactions' | 'engine'
>;

function serializeSealed(r: SealedBlock): SerializedHistoryBlock {
	const out = serializeChangeSet(r.number, r.changes);
	if (r.transactions === r.changes) out.transactions = 'same';
	else if (r.transactions !== undefined)
		out.transactions = serializeChangeSet(r.number, r.transactions);
	if (r.engine !== undefined) out.engine = r.engine;
	return out;
}

function deserializeSealed(r: SerializedHistoryBlock): SealedBlock {
	const changes = deserializeChangeSet(r);
	return {
		number: r.number,
		changes,
		...(r.transactions !== undefined && {
			transactions:
				r.transactions === 'same'
					? changes
					: deserializeChangeSet(r.transactions),
		}),
		...(r.engine !== undefined && {engine: r.engine}),
	};
}

/**
 * A change set as the dump carries it ({@link SerializedHistoryBlock}): keys in
 * `0x` hex, values hex, `null` for absent. Reads `changes` and does not keep a
 * reference to anything in it.
 */
function serializeChangeSet(
	number: number,
	changes: ChangeSet,
): SerializedHistoryBlock {
	const accounts: Record<string, string | null> = {};
	for (const [key, account] of changes.accounts)
		accounts[key] = account === undefined ? null : hex(account.serialize());
	const code: Record<string, string | null> = {};
	for (const [key, value] of changes.code)
		code[key] = value === undefined ? null : hex(value);
	const storage: Record<string, Record<string, string | null>> = {};
	for (const [addressKey, slots] of changes.storage) {
		const out: Record<string, string | null> = {};
		for (const [slotKey, value] of slots)
			out[unpackSlotKey(slotKey)] = value === undefined ? null : hex(value);
		storage[unpackAddressKey(addressKey)] = out;
	}
	return {
		number,
		accounts,
		code,
		storage,
		storageCleared: [...changes.storageCleared].map(unpackAddressKey),
	};
}

/**
 * Merge serialized record `newer` INTO `older`, the OLDER entry winning for a
 * key both name: the serialized twin of `mergeChangeSetOlderWins`, used by
 * `dumpState` to fold the open record into the head's record (see there).
 */
function mergeSerializedOlderWins(
	older: SerializedChanges,
	newer: SerializedChanges,
): void {
	for (const [key, value] of Object.entries(newer.accounts))
		if (!(key in older.accounts)) older.accounts[key] = value;
	for (const [key, value] of Object.entries(newer.code))
		if (!(key in older.code)) older.code[key] = value;
	for (const [address, slots] of Object.entries(newer.storage)) {
		const target = (older.storage[address] ??= {});
		for (const [slot, value] of Object.entries(slots))
			if (!(slot in target)) target[slot] = value;
	}
	for (const address of newer.storageCleared)
		if (!older.storageCleared.includes(address))
			older.storageCleared.push(address);
}

/**
 * The inverse of {@link serializeChangeSet}: keys back to the representation's
 * own (`address.toString()` for accounts and code, PACKED for storage), `null`
 * back to `undefined`. Addresses are lowercased, so a hand-edited checksummed
 * key still names the account the maps hold.
 */
function deserializeChangeSet(record: SerializedChanges): ChangeSet {
	const accounts = new Map<string, Account | undefined>();
	for (const [key, value] of Object.entries(record.accounts))
		accounts.set(
			key.toLowerCase(),
			value === null ? undefined : createAccountFromRLP(hexToBytes(value)),
		);
	const code = new Map<string, Uint8Array | undefined>();
	for (const [key, value] of Object.entries(record.code))
		code.set(key.toLowerCase(), value === null ? undefined : hexToBytes(value));
	const storage: ChangeSet['storage'] = new Map();
	for (const [address, slots] of Object.entries(record.storage)) {
		const out = new Map<string, Uint8Array | undefined>();
		for (const [slot, value] of Object.entries(slots))
			out.set(
				packSlotKey(hexToBytes(slot)),
				value === null ? undefined : hexToBytes(value),
			);
		storage.set(packAddressKey(hexToBytes(address)), out);
	}
	return {
		accounts,
		code,
		storage,
		storageCleared: new Set(
			record.storageCleared.map((a) => packAddressKey(hexToBytes(a))),
		),
	};
}
function txHashOf(tx: TypedTransaction): string {
	return hex(tx.hash());
}

/**
 * The GAS LIMIT field of a raw transaction, read off its RLP without building
 * the transaction, or `undefined` for bytes this cannot decode (the parser then
 * produces the error it always has). Its position differs by envelope: a legacy
 * transaction is `[nonce, gasPrice, gasLimit, ...]`, EIP-2930 (type 1) is
 * `[chainId, nonce, gasPrice, gasLimit, ...]`, and every 1559-family envelope
 * (types 2, 3 and 4) is `[chainId, nonce, maxPriorityFee, maxFee, gasLimit, ...]`.
 */
function wireGasLimit(raw: Uint8Array): bigint | undefined {
	try {
		if (raw.length === 0) return undefined;
		const type = raw[0] >= 0xc0 ? 0 : raw[0];
		if (type > 4) return undefined;
		const fields = RLP.decode(type === 0 ? raw : raw.subarray(1));
		if (!Array.isArray(fields)) return undefined;
		const index = type === 0 ? 2 : type === 1 ? 3 : 4;
		const field = fields[index];
		return field instanceof Uint8Array ? bytesToBigInt(field) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Intrinsic gas: 21000 base (+32000 create) + calldata (16/non-zero, 4/zero) +
 * the EIP-3860 initcode word cost (2 gas per 32-byte word) for creates, from
 * Shanghai on. An engine reports EXECUTION gas only (`runCall`'s
 * `executionGasUsed` omits all of this), so the node adds it back: it is what a
 * transaction pays before its first opcode, and therefore the part of a gas LIMIT
 * that never reaches the frame. `eth_estimateGas` uses it as the LOWER BOUND of
 * its search (see `estimateGas` below), not as the answer.
 *
 * `common` is threaded rather than captured, and it is THE node's `Common` — the
 * same instance the engine is handed at `connect`, so the two callers of the
 * shared formula cannot name different forks. See ./intrinsic-gas.ts.
 */
function intrinsicGas(
	dataHex: string,
	isCreate: boolean,
	common: Common,
): bigint {
	return intrinsicGasOf(
		hexToBytes(dataHex.startsWith('0x') ? dataHex : '0x' + dataHex),
		isCreate,
		common,
	);
}

/**
 * WHAT A SENDER MUST BE ABLE TO PAY BEFORE THE TRANSACTION RUNS: its value plus
 * its WHOLE gas limit at the MAXIMUM fee it offered.
 *
 * THE MAX FEE, NOT THE EFFECTIVE ONE, and that is the protocol's own line rather
 * than a conservative choice: EIP-1559 states it as `assert balance >= gas_limit
 * * max_fee_per_gas`, and both engines enforce exactly that — measured to the
 * wei, on both, in
 * `docs/spikes/replayed-and-invalid-transactions-are-rejected-as-the-nodes-own-errors/measurements.md`.
 * A node checking the EFFECTIVE price instead would admit a window of
 * transactions (`gasLimit * (maxFee - effective)` wide) that both engines then
 * refuse in their own words.
 *
 * THIS IS NOT A SECOND IMPLEMENTATION OF THE FEE ARITHMETIC. What a transaction
 * COSTS is the engine's and has exactly one implementation per engine (the
 * `effectiveGasPrice` on the receipt is the engine's own number, never
 * recomputed here — see ./engine.ts and `test/revm-fees.spec.ts`). This is an
 * ADMISSION rule: what the sender must be able to cover for the transaction to be
 * executable at all, which is the node's question because the node decides what
 * goes into the blocks it builds.
 *
 * A TYPE-3 (BLOB) TRANSACTION IS UNDERSTATED HERE by its blob fee
 * (`blobGas * maxFeePerBlobGas`), which is part of the same assertion in EIP-4844.
 * That is the known type-3 gap this node documents rather than closes (the seam
 * carries no blob fields at all), and the engines' own checks are the backstop:
 * the node admits such a transaction and the engine refuses it in its own words.
 */
function upfrontCost(tx: TypedTransaction): bigint {
	return tx.value + tx.gasLimit * feeCap(tx);
}

/** The fee fields of any type: a price, or a cap and a tip. */
interface FeeFields {
	readonly gasPrice?: bigint;
	readonly maxFeePerGas?: bigint;
	readonly maxPriorityFeePerGas?: bigint;
}

/** The most a transaction offers per gas, whatever its type. */
function feeCap(tx: TypedTransaction): bigint {
	const {maxFeePerGas, gasPrice} = tx as FeeFields;
	return maxFeePerGas ?? gasPrice!;
}

/** The most it offers per gas above the base fee: a price is both. */
function tipCap(tx: TypedTransaction): bigint {
	const {maxPriorityFeePerGas, gasPrice} = tx as FeeFields;
	return maxPriorityFeePerGas ?? gasPrice!;
}

/**
 * A block the node keeps. No `Block`: each holds a parameter table of its own, 34 KB
 * a block, and only the head's is needed more than once (see `blockOf`).
 */
interface StoredBlock {
	header: SerializedBlock;
	/** The exact one: the record's is a `number`, which cannot hold every uint64. */
	timestamp: bigint;
	logs: SerializedLog[];
}

/**
 * The no-op the node's serialisation chain passes in BOTH handler positions
 * (`run.then(swallow, swallow)`), which is what keeps the chain alive across a
 * FAILED request: `tail` must always be a promise that FULFILS, since a rejection
 * left on it would reject every request queued behind the one that failed and turn
 * one bad transaction into a dead node. It takes no arguments because it uses
 * neither the value nor the reason; both are the caller's, and both have already
 * been delivered to whoever awaited that request.
 */
function swallow(): void {}

/**
 * THE STATE CHEATS, under every name the node answers them by: the methods that
 * change state OUTSIDE a block, and so the ones a persistence log records as a
 * record of their own (ADR 0019). The time cheats are not here, on purpose: they
 * move the clock, which is node state rather than chain state (ADR 0016), and
 * the one thing of theirs the chain keeps, each block's timestamp, is in that
 * block's own record.
 */
const LOGGED_CHEATS: ReadonlySet<string> = new Set([
	'evm_setBalance',
	'hardhat_setBalance',
	'anvil_setBalance',
	'evm_setNonce',
	'hardhat_setNonce',
	'anvil_setNonce',
	'evm_setCode',
	'hardhat_setCode',
	'anvil_setCode',
	'evm_setStorageAt',
	'hardhat_setStorageAt',
	'anvil_setStorageAt',
	'evm_setAccount',
]);

/** Defaults of {@link LogPersistenceAdapter.compactEvery} and `compactWhenIdle`. */
const DEFAULT_COMPACT_EVERY = 256;
const DEFAULT_COMPACT_WHEN_IDLE = {afterMs: 1000, minRecords: 32};

/** An adapter that keeps a log: it has the three log methods. */
function isLogAdapter(
	adapter: PersistenceAdapter | LogPersistenceAdapter | undefined,
): adapter is LogPersistenceAdapter {
	return (
		adapter !== undefined &&
		typeof (adapter as LogPersistenceAdapter).loadLog === 'function' &&
		typeof (adapter as LogPersistenceAdapter).appendLog === 'function' &&
		typeof (adapter as LogPersistenceAdapter).compactLog === 'function'
	);
}

/**
 * The witness of a block's EXECUTION in its log record (ADR 0019). The block
 * hash does not witness execution here (a header built before its transactions
 * run carries no receipts root and, without `computeStateRoot`, no state root),
 * so a replay that charged different gas, or emitted different logs, would keep
 * the hash. It is keccak256 over an EXPLICIT, ORDERED tuple per receipt, each
 * value normalised (quantities as decimal, hex lowercased), never over the
 * receipt object as the node happens to serialise it: a release that adds a
 * receipt field or reorders its keys must still replay a log whose execution is
 * identical, and a format-1 record is on disk for good. Changing what this
 * covers is a new record format.
 */
export function receiptsDigest(
	receiptsOfBlock: readonly SerializedReceipt[],
): string {
	const q = (v: string | number | bigint | null | undefined) =>
		v === null || v === undefined ? null : BigInt(v).toString();
	const h = (v: string | null | undefined) =>
		v === null || v === undefined ? null : v.toLowerCase();
	const tuple = receiptsOfBlock.map((r) => [
		h(r.transactionHash),
		q(r.status),
		q(r.type),
		h(r.from),
		h(r.to),
		h(r.contractAddress),
		q(r.gasUsed),
		q(r.cumulativeGasUsed),
		q(r.effectiveGasPrice),
		h(r.logsBloom),
		r.logs.map((l) => [h(l.address), l.topics.map(h), h(l.data)]),
	]);
	return hex(keccak_256(new TextEncoder().encode(JSON.stringify(tuple))));
}

/**
 * The digest of a log record (ADR 0019), over an explicit, ordered tuple of its
 * fields, `prev` included, so each record commits to every record before it.
 */
function recordDigest(r: PersistedLogRecord): string {
	const body =
		r.kind === 'block'
			? [
					r.number,
					r.timestamp,
					r.parentHash,
					r.hash,
					r.coinbase,
					r.mixHash,
					r.gasLimit,
					r.baseFeePerGas,
					r.transactions.map((t) => [
						t.raw instanceof Uint8Array ? hex(t.raw) : String(t.raw),
						t.sender.toLowerCase(),
					]),
					r.outcome,
					r.stateRoot,
				]
			: [r.method, r.params];
	return hex(
		keccak_256(
			new TextEncoder().encode(
				JSON.stringify([r.format, r.seq, r.prev, r.kind, body], (_k, v) =>
					typeof v === 'bigint' ? `${v}n` : v,
				),
			),
		),
	);
}

/**
 * A NEW CHAIN TIP for a base dump that does not continue the log (ADR 0019):
 * keccak256 of the old tip and 32 random bytes, so no record written on any
 * earlier tip, by this node or another one on the same store, follows it.
 */
function freshLogTip(old: string): string {
	const random = new Uint8Array(32);
	globalThis.crypto.getRandomValues(random);
	return hex(keccak_256(concatBytes(hexToBytes(old), random)));
}

/** What becomes of code whose account is gone, or has none: see `loadState` and ADR 0026. */
type LeftCode = 'dropped' | 'kept' | 'given back';

/** Whether `code` was left behind by its `account`: it is gone, or says it has none. */
const isLeft = (account: Account | undefined, code: string): boolean =>
	account === undefined || (code !== '0x' && !account.isContract());

/** The refusal a log that cannot be replayed exactly gets (ADR 0019). */
function refuseReplay(detail: string): Error {
	return new Error(
		`webevm: refusing to load the saved chain: ${detail}. ` +
			`Replaying it would serve a different chain than the one saved, so the node does not start. ` +
			`Nothing was written, and nothing is lost: the saved base dump and log are as they were. ` +
			`If the node was created with other options than the chain was saved with, load it with those. Otherwise keep it, since a later webevm may open it: ` +
			`give the adapter another name to start a new chain beside it, or discard this one (\`clear()\` on the IndexedDB adapter).`,
	);
}

/**
 * ONE ACCOUNT'S WORTH OF STATE TO WRITE into the checkpoint a pure read opens
 * (`withStateEntries` in {@link createNodeWithInternals}), already parsed so it
 * cannot fail to apply. Two producers, one apply step (`applyStateEntry`):
 * the geth-style state overrides of `eth_call` / `eth_estimateGas`
 * (`parseStateOverrides`), and block K's state for a call pinned to K
 * (`historicalEntries`, from the `stateHistory` undo log). INTERNAL: not RPC
 * JSON, and not exported.
 */
interface StateEntry {
	readonly address: Address;
	/** The address's code; written FIRST (it rewrites, or creates, the account). */
	code?: Uint8Array;
	/** A WHOLE account (history), replacing whatever is there. */
	account?: Account;
	/** Override fields, a read-modify-write on the account. */
	balance?: bigint;
	nonce?: bigint;
	/** Clear the account's storage before `slots` are written. */
	clearStorage: boolean;
	/** Slot writes, keys 32 bytes, values in shortest form. */
	slots: {key: Uint8Array; value: Uint8Array}[];
	/** The account is ABSENT: deleted, as the LAST step. */
	absent: boolean;
}

/**
 * ONE SUBMITTED TRANSACTION, as the node carries it from `eth_sendRawTransaction*`
 * (or the `evm_*As` cheats) to the block it is mined in: the parsed transaction,
 * its wire bytes (`dumpState` and `eth_getTransactionByHash` report them) and
 * WHO SENT IT.
 *
 * The sender is here — rather than being asked of `tx` at each of the three places
 * that need it — because it is only sometimes recoverable FROM the transaction:
 * `senderMode:'trusted'` states it instead (ADR 0002), and it may then differ from
 * whatever the signature recovers to. `parseTx` decides it ONCE per transaction,
 * and that one value becomes the engine's `TransactionRequest.sender`, the
 * receipt's `from`, and the `from` on the stored transaction.
 */
interface SubmittedTx {
	readonly tx: TypedTransaction;
	readonly raw: Uint8Array;
	readonly sender: Address;
}

/**
 * Switches the node's INTERNAL machinery on that no {@link NodeOptions} field
 * exposes yet. NOT exported from `src/index.ts`: only this package's own tests
 * and the next tasks reach it.
 */
export interface NodeInternals {
	/**
	 * Record the per-block CHANGE SET (the open record of prior values; see the
	 * header of ./state-manager.ts). Off by default, and a node with it off
	 * records nothing and pays nothing. `stateHistory` turns it on (and RETAINS
	 * the records); `computeStateRoot: true` does too (the change set is the list of
	 * keys the derived trie rehashes, ./derived-trie.ts). This flag turns on
	 * recording alone, for the tests, through {@link createNodeWithInternals}.
	 */
	recordChangeSets?: boolean;
}

/**
 * What {@link changeSetsForTests} returns: the change set of the HEAD block
 * (taken when it was mined) and the OPEN record (every write since), as live
 * read-only references. `recording: false` and both `undefined` on a node that
 * does not record.
 */
export interface ChangeSetProbe {
	recording: boolean;
	/**
	 * The block numbers whose change set the node RETAINS as a sealed undo record
	 * (`stateHistory`), oldest first. Empty on a node without history.
	 */
	sealedBlocks: readonly number[];
	/** What the last MINED block changed, with each key's value at the end of the block before it. */
	headBlock: ChangeSet | undefined;
	/** Every write since the head was mined (cheats, a loaded baseline is cleared). */
	open: ChangeSet | undefined;
}

const changeSetProbes = new WeakMap<SlimNode, () => ChangeSetProbe>();

/**
 * TEST-ONLY ACCESSOR for a node's change sets, named as such: it hands out the
 * node's own record objects (read-only by contract) so a test can hold them
 * against the state it reads through the public surface. Not part of
 * `SlimNode` (the worker proxy's shape test would otherwise demand it cross a
 * comlink boundary) and not exported from `src/index.ts`.
 */
export function changeSetsForTests(node: SlimNode): ChangeSetProbe {
	const probe = changeSetProbes.get(node);
	if (probe === undefined)
		throw new Error(
			'webevm: changeSetsForTests() was handed an object createNode() did not return.',
		);
	return probe();
}

/**
 * Validate {@link NodeOptions.stateHistory}: ABSENT (`undefined`) is off and
 * returns `undefined`; `{blocks: N}` with N a positive safe integer returns N;
 * anything else throws.
 *
 * It composes with `computeStateRoot: true`: every node runs on the same flat state,
 * which is what the undo log records, and the derived trie only reads it. (It
 * was refused there while trie mode, as a root-computing node was then
 * called, ran on `MerkleStateManager`, which recorded
 * nothing; `trie-derived-from-the-flat-state` lifted that.)
 */
function validateStateHistory(options: NodeOptions): number | undefined {
	if (options.stateHistory === undefined) return undefined;
	const value = options.stateHistory as unknown;
	const blocks =
		typeof value === 'object' && value !== null
			? (value as {blocks?: unknown}).blocks
			: undefined;
	if (
		typeof blocks !== 'number' ||
		!Number.isSafeInteger(blocks) ||
		blocks <= 0
	)
		throw new Error(
			`webevm: stateHistory must be {blocks: N} with N a positive safe integer ` +
				`(how many blocks below the head stay readable), or absent for no history; ` +
				`got ${describeOption(value)}.`,
		);
	return blocks;
}

/**
 * Validate {@link NodeOptions.genesisTimestamp}: ABSENT (`undefined`) returns
 * `undefined` (block 0 takes the wall clock); a non-negative bigint returns
 * itself; anything else throws. A NUMBER is refused rather than converted, even
 * a whole one: every other timestamp the node takes (`blockEnv.timestamp`) is a
 * bigint, and accepting both would make the option mean two types.
 */
function validateGenesisTimestamp(options: NodeOptions): bigint | undefined {
	if (options.genesisTimestamp === undefined) return undefined;
	const value = options.genesisTimestamp as unknown;
	if (typeof value !== 'bigint' || value < 0n)
		throw new Error(
			`webevm: genesisTimestamp must be a non-negative bigint (seconds since the ` +
				`epoch, e.g. 1700000000n), or absent for the wall clock; got ` +
				`${typeof value === 'bigint' ? `${value}n` : `${describeOption(value)} (${typeof value})`}.`,
		);
	return value;
}

/**
 * The `@ethereumjs/common` hardfork each {@link NodeHardfork} runs on. ALSO the
 * list of what the option accepts: a fork is here because the node's own gas
 * rules (`./intrinsic-gas.ts`, the read admission in `evmCall`, the estimate's
 * bounds, the submit-time refusals) are implemented and tested for it on BOTH
 * engines, not because `@ethereumjs/common` or revm has a name for it.
 */
const HARDFORK_OF: Readonly<Record<NodeHardfork, Hardfork>> = Object.freeze({
	cancun: Hardfork.Cancun,
	prague: Hardfork.Prague,
	osaka: Hardfork.Osaka,
});
/** What a node runs when `hardfork` is absent: the latest fork it can cost. */
const DEFAULT_HARDFORK: NodeHardfork = 'osaka';
/** What a dump that predates `SerializedState.hardfork` was taken on. */
const HARDFORK_OF_AN_UNLABELLED_DUMP: NodeHardfork = 'cancun';

/**
 * The node's hardfork, or a throw naming the option. A typo (`'Osaka'`,
 * `'pectra'`) must not silently become the default: the fork decides what every
 * transaction costs, and a node on a fork its caller did not ask for computes
 * plausible numbers for the wrong chain.
 */
function validateHardfork(options: NodeOptions): NodeHardfork {
	const value = options.hardfork as unknown;
	if (value === undefined) return DEFAULT_HARDFORK;
	if (typeof value === 'string' && Object.hasOwn(HARDFORK_OF, value))
		return value as NodeHardfork;
	throw new Error(
		`webevm: hardfork must be one of ${Object.keys(HARDFORK_OF)
			.map((h) => `'${h}'`)
			.join(
				', ',
			)} (default '${DEFAULT_HARDFORK}'), got ${describeOption(value)}. ` +
			`Those are the forks whose gas rules this node implements on every engine; ` +
			`an earlier one is not offered, and a later one is not costed yet.`,
	);
}

/**
 * `consoleLog` IS THE OBJECT `consoleLog()` RETURNS, or absent. Refused at
 * construction otherwise (the function itself, forgetting to call it, or a
 * `true` written as if it were a flag, which ADR 0018 rejected), because the node
 * would otherwise come up and fail at the first logging transaction, inside the
 * delivery that is never allowed to fail anything, and so log nothing.
 */
function validateConsoleLog(options: NodeOptions): ConsoleLog | undefined {
	const value = options.consoleLog as unknown;
	if (value === undefined) return undefined;
	const o = value as Partial<ConsoleLog> | null;
	if (
		typeof o === 'object' &&
		o !== null &&
		typeof o.decode === 'function' &&
		typeof o.sink === 'function' &&
		(o.estimateGas === undefined ||
			o.estimateGas === 'none' ||
			o.estimateGas === 'first')
	)
		return o as ConsoleLog;
	throw new Error(
		`webevm: consoleLog must be the object consoleLog() returns (import {consoleLog} from 'webevm/console-log'; createNode({consoleLog: consoleLog()})), ` +
			`with a decode(input) and a sink(entry) function and an estimateGas of 'none' or 'first' if any; got ${typeof value === 'function' ? 'a function (call it: consoleLog())' : describeOption(value)}.`,
	);
}

/**
 * Call ONE console-log consumer (the sink or a subscriber) the way ADR 0018
 * requires: synchronously, NEVER awaited, and never able to fail what logged.
 * A throw, and a returned promise that rejects, are each reported once through
 * `console.error`; nothing propagates.
 */
function callConsoleConsumer(
	what: string,
	fn: (entry: ConsoleLogEntry) => unknown,
	entry: ConsoleLogEntry,
): void {
	const report = (err: unknown) =>
		console.error(
			`webevm: a console.log ${what} failed; the entry was still delivered to the others and execution is unaffected.`,
			err,
		);
	try {
		const out = fn(entry);
		if (
			out !== null &&
			(typeof out === 'object' || typeof out === 'function') &&
			typeof (out as PromiseLike<unknown>).then === 'function'
		)
			(out as PromiseLike<unknown>).then(undefined, report);
	} catch (err) {
		report(err);
	}
}

function describeOption(value: unknown): string {
	try {
		const s = JSON.stringify(value);
		return s === undefined ? String(value) : s;
	} catch {
		return String(value);
	}
}

export async function createNode(options: NodeOptions = {}): Promise<SlimNode> {
	return createNodeWithInternals(options, {});
}

/** {@link createNode} with {@link NodeInternals}; internal, see there. */
export async function createNodeWithInternals(
	options: NodeOptions,
	internals: NodeInternals,
): Promise<SlimNode> {
	const chainId = options.chainId ?? 31337;
	const senderMode: SenderMode = options.senderMode ?? 'recover';
	const miningConfig = options.miningConfig ?? {type: 'auto'};
	/**
	 * Whether a transaction is mined as it is sent. `miningConfig` says how it starts, and
	 * `evm_setAutomine` changes it (ADR 0027). A timer is apart, and goes on either way.
	 */
	let automine = miningConfig.type === 'auto';
	const hasTimer = miningConfig.type === 'interval';
	/** How many blocks this node mined, for {@link persistingRequest}. */
	let blocksMined = 0;
	const baseFeePerGas = options.baseFeePerGas ?? 1_000_000_000n;
	const gasPrice = options.gasPrice ?? 1_000_000_000n;
	const maxPriorityFeePerGas = options.maxPriorityFeePerGas ?? 1_000_000_000n;
	const blockGasLimit = options.blockGasLimit ?? 30_000_000n;
	// Validated before anything is built, so a bad option costs nothing.
	const stateHistoryBlocks = validateStateHistory(options);
	const genesisTimestamp = validateGenesisTimestamp(options);
	/**
	 * `computeStateRoot: true`: derive a trie from the flat state, report its
	 * root. Only `true` turns it on (see {@link NodeOptions.computeStateRoot}).
	 */
	const computeStateRoot = options.computeStateRoot === true;
	const hardfork = validateHardfork(options);
	/** The injected console-log object, or `undefined`: console logging is off. */
	const consoleLog = validateConsoleLog(options);
	/** `error`, carrying what ran when a tracer said so: see {@link RpcError.trace}. */
	const explaining = (error: RpcError, trace?: FailureTrace) =>
		trace ? failureTracer!.attach(error, trace) : error;
	if (
		options.debugTrace !== undefined &&
		typeof options.debugTrace !== 'function'
	)
		throw new Error(
			"webevm: debugTrace must be a function that gives the tracer, so that it is loaded at the first trace: createNode({debugTrace: () => import('webevm/debug-trace').then(({debugTracer}) => debugTracer({wasm}))}).",
		);
	/** The injected tracer, or `undefined`: a failed read is not run again. */
	const failureTracer = options.traceFailures;
	/** `recordCallsTo` for every request a console-logging node records, else unset. */
	const consoleAddress =
		consoleLog === undefined
			? undefined
			: createAddressFromString(CONSOLE_ADDRESS);
	/**
	 * `recordCallsTo` for the FIRST execution of an estimation (the top probe of
	 * {@link estimateGas}'s search), set only by `consoleLog({estimateGas:
	 * 'first'})`; unset by default, so estimation prints nothing (ADR 0018).
	 */
	const estimateConsoleAddress =
		consoleLog?.estimateGas === 'first' ? consoleAddress : undefined;

	const common = new Common({
		chain: {...Mainnet, chainId, name: 'webevm'},
		hardfork: HARDFORK_OF[hardfork],
		customCrypto: {keccak256: (m: Uint8Array) => keccak_256(m)},
	});

	// State backing, ONE for every node: our `SimpleStateManager` SUBCLASS, plain
	// Maps with no trie. Storage is per-account with per-checkpoint OVERLAYS
	// (upstream copies the whole flat storage map on every message frame), and it
	// implements the `clearStorage(address)` that upstream ships as an empty no-op,
	// without which a contract created at an address that already holds storage
	// inherits it. See ./state-manager.ts. `computeStateRoot` does NOT change it:
	// it adds a trie DERIVED from this state (`derivedTrie` below), which no engine
	// ever reads.
	const sm = new OverlayStorageStateManager();

	// THE CHANGE SET, switched on BEFORE the first write so that the construction
	// baselines below really go through the recorder and really get cleared when
	// genesis is stored (a baseline left in the record would reconstruct EMPTY
	// state at genesis). `changeSets` is the manager when recording, else
	// `undefined`, so every use below is one optional call.
	let changeSets: OverlayStorageStateManager | undefined;
	if (
		internals.recordChangeSets ||
		stateHistoryBlocks !== undefined ||
		computeStateRoot
	) {
		sm.enableChangeSets();
		changeSets = sm;
	}
	/**
	 * The change set of the HEAD block, taken from the open record when the block
	 * was mined. With `stateHistory` it is also the newest entry of {@link sealed};
	 * this slot is what the test probe reports as `headBlock`, with or without it.
	 */
	let headBlockChangeSet: ChangeSet | undefined;
	/**
	 * THE UNDO LOG (`stateHistory`): the SEALED change set of each of the last N
	 * mined blocks, oldest first. `sealed[i].changes` holds, for every key block
	 * `sealed[i].number` changed, the value it had at the END of the block before.
	 * Appended in `executeAndMine`, evicted there (anything at or below `head - N`
	 * serves no block in the window), and cleared by `loadState`. Always empty on a
	 * node without the option. See {@link historicalValue} for how a read uses it,
	 * and `docs/adr/0013-bounded-state-history-is-an-undo-log-over-the-flat-state.md`
	 * for why it is an undo log.
	 */
	const sealed: SealedBlock[] = [];
	/**
	 * The oldest block whose state the undo log can reconstruct, WHATEVER the
	 * window: genesis at construction, the loaded head after `loadState` (a loaded
	 * dump is a baseline and carries no history). The window's oldest servable
	 * block is the later of this and `head - N`.
	 */
	let historyFloor = 0;
	/**
	 * Run a PURE READ (`eth_call`, `eth_estimateGas`, `eth_fillTransaction`'s
	 * estimate, with or without state overrides) with change-set recording
	 * suspended: every level it opens is reverted, so recording there is wasted
	 * work. A cost rule; see `withChangeSetsSuspended` in ./state-manager.ts.
	 */
	async function pureRead<T>(read: () => Promise<T>): Promise<T> {
		const depth = sm.depth;
		try {
			return await sm.withChangeSetsSuspended(read);
		} finally {
			sm.revertTo(depth);
		}
	}

	/**
	 * THE SERIALISATION POINT: the tail of a promise chain that every public entry
	 * point queues its work onto, so this node runs exactly ONE piece of work at a
	 * time. It is declared HERE, beside `sm`, because the thing it protects is that
	 * object and nothing else.
	 *
	 * ## What was shared, and why it corrupts
	 *
	 * A state manager is a STACK of checkpoint levels. `checkpoint()` pushes a
	 * level, a write lands in the TOP one, `commit()` merges the top level into the
	 * one below and pops it, `revert()` pops it and throws it away. Neither
	 * `commit` nor `revert` knows WHO opened the level it is acting on — there is no
	 * handle, no owner and no identity — so the stack is only meaningful while a
	 * single execution owns it.
	 *
	 * Both halves of the node open levels on THIS one stack. `engine.transact`
	 * (`runTx`) checkpoints, executes and commits; the default engine's
	 * `engine.call` checkpoints and reverts, which is what makes an `eth_call` PURE
	 * and is a requirement of that EVM, not an option (see ./engine.ts). Both are
	 * `async` and `@ethereumjs/evm` yields to the microtask queue while it
	 * interprets, so before this existed a read arriving mid-transaction produced:
	 *
	 * ```
	 * tx   checkpoint   [base, tx]
	 * call checkpoint   [base, tx, call]   <- the read arrives mid-execution
	 * tx   write        -> lands in the TOP level, which is the CALL's
	 * tx   commit       -> merges that level down and pops it
	 * call revert       -> pops the merged level: the transaction's write is GONE
	 * ```
	 *
	 * Measured through this node's own RPC surface: a whole transaction lost (a
	 * plain transfer loses the sender's NONCE, so every later transaction from that
	 * account is refused as "nonce too high"), state TORN at a message-frame
	 * boundary (the EVM checkpoints per frame, so the read's level can land between
	 * an inner frame's checkpoint and its commit, leaving a state no execution could
	 * produce), an `eth_call`'s OWN write committed rather than reverted, and —
	 * because this is not about reads — two overlapping TRANSACTIONS losing a write
	 * the same way, both reporting success and both holding a receipt.
	 *
	 * ## Why the lock is HERE rather than around `engine.call`
	 *
	 * Because write-versus-write interleaves too, so a lock inside the read path
	 * would fix half of it. And because it must be INSIDE the node: the Worker
	 * transport forwards straight to `node.request` and comlink delivers
	 * concurrently, so a lock in a transport protects only consumers who use that
	 * transport. It is per NODE, which is per STATE MANAGER by construction —
	 * `createNode` builds its own `sm` and takes no state manager option, and an
	 * injected engine binds to the first node it is given to and refuses a second.
	 *
	 * ## Why EVERY request and not only the executing ones
	 *
	 * A read that never touches the EVM never checkpoints and so can never corrupt
	 * anything — but it reads the live stack INCLUDING uncommitted levels, so it
	 * reports a state no block contains. Measured, with a single transfer in flight:
	 * `eth_getBalance` saw the sender DEBITED from tick 5 and
	 * `eth_getTransactionCount` saw the nonce ADVANCED from tick 6, while
	 * `eth_blockNumber` still said 0 — and that reading is exactly what an
	 * overlapping `eth_call` could then destroy. The node's own block/receipt maps
	 * are written per-transaction inside the mining loop too, so a mid-execution
	 * `eth_getTransactionReceipt` can name a `blockHash` no lookup resolves yet.
	 * The cost is real and is stated in the ADR: a cheap read issued during a
	 * 209 ms `eth_estimateGas` search used to answer in 0.1 ms and now waits for it.
	 * A per-method exemption list was rejected because it is a promise that has to
	 * be re-proven every time a method is added, by somebody who will not know that
	 * is what they are doing.
	 *
	 * ## The shape
	 *
	 * `tail` is ALWAYS a promise that fulfils — the assignment below swallows both
	 * outcomes — so a failing request cannot poison the chain and cannot stop the
	 * queue behind it. Nothing inside the node re-enters a serialised entry point
	 * (the internal `request`, `mineBlock`, `dumpState`, `loadState` and
	 * `currentStateRoot` are all called directly, and only the returned object's
	 * members are wrapped), so a single chain cannot deadlock against itself.
	 *
	 * ## The one way a CONSUMER can deadlock it, and why it is NOT detected
	 *
	 * Control leaves the node twice while the chain is held, and both times into a
	 * consumer's code. They are not the same risk:
	 *
	 *  - an `onNewHead` callback is emitted WITHOUT being awaited, so a request it
	 *    issues queues behind the current one and runs when the chain drains. That
	 *    is the game-loop pattern (refetch on every head) and it is ALLOWED.
	 *  - a `persistence.save()` hook IS awaited — so that the dump it is handed is a
	 *    snapshot of a settled state and so that the request does not resolve before
	 *    the write is durable — which means a hook that AWAITS a call back into the
	 *    node waits for itself forever. That rule is documented, on
	 *    `PersistenceAdapter.save` where an adapter is written, and enforced nowhere.
	 *
	 * IT IS DELIBERATELY NOT ENFORCED, and this is the interesting part. The obvious
	 * guard — a flag raised around the awaited hook, with `serialise` refusing while
	 * it is set — WAS BUILT AND REMOVED, because it cannot work. The flag is held
	 * across the hook's I/O, the `await` yields the event loop for that whole
	 * duration, and JavaScript offers no way (no `AsyncLocalStorage` in a browser) to
	 * tell a request issued by the hook's own stack from one issued by anybody else
	 * in that window. Measured on a 20 ms save: a plain `setInterval` poller that had
	 * never heard of persistence got four rejections, each telling it that IT had
	 * caused a deadlock. A false refusal with a confident wrong diagnosis is worse
	 * than the hang it replaces, and it fires for every consumer who has persistence
	 * and a poller, which is this package's main use. So the honest arrangement is
	 * the one below: everyone queues, and the one pathological hook is a documented
	 * rule rather than a guess dressed as a check. See ADR 0012.
	 */
	let tail: Promise<void> = Promise.resolve();
	function serialise<T>(job: () => Promise<T>): Promise<T> {
		const run = tail.then(job);
		tail = run.then(swallow, swallow);
		return run;
	}

	/**
	 * PERSISTENCE, in one of two shapes (ADR 0019). An adapter with the log
	 * methods gets one RECORD per mined block and per state cheat, appended at
	 * the end of the job that produced it, and a BASE DUMP now and then
	 * ({@link flushLog}); one with only `load` / `save` gets the whole dump after
	 * each block, as before ({@link persistIfNeeded}). Exactly one is set.
	 */
	const logAdapter = isLogAdapter(options.persistence)
		? options.persistence
		: undefined;
	const dumpAdapter: PersistenceAdapter | undefined =
		logAdapter === undefined
			? (options.persistence as PersistenceAdapter | undefined)
			: undefined;
	/** Records produced by the job running now, appended when it ends. */
	const journal: PersistedLogRecord[] = [];
	/** The `seq` of the last record produced (appended, or in {@link journal}). */
	let logSeq = 0;
	/** The digest of that record ({@link recordDigest}): the next one's `prev`. */
	let logTip = ZERO_HASH;
	function pushRecord(r: PersistedLogRecord): void {
		journal.push(r);
		logTip = recordDigest(r);
	}
	/** Records appended since the last compaction. */
	let recordsSinceCompaction = 0;
	/**
	 * THE LOG ALONE CAN NO LONGER REPRODUCE THE STATE, so the next flush writes a
	 * base dump instead of appending: set by a `loadState` and an `evm_revert`
	 * (each replaces the chain), by a batch or a cheat that failed after it had
	 * written state (a change no record describes), and by an append that failed
	 * (a record that may be missing).
	 */
	let compactionNeeded = false;
	/**
	 * The job running now changed the state in a way no record describes. Kept apart
	 * from {@link compactionNeeded}, which an earlier write that failed may have set
	 * already: a revert after one passed for a read, and answered yes unsaved.
	 */
	let changedUnrecorded = false;
	function needsBaseDump(): void {
		compactionNeeded = true;
		changedUnrecorded = true;
	}
	/**
	 * THE STORE HOLDS NO BASE DUMP OF THIS CHAIN YET (it was empty, another
	 * chain's, or an untagged one), and nothing has changed since this node
	 * opened it, so nothing was written: opening a store and reading it leaves
	 * it as it was. The first job that changes state writes the base dump BEFORE
	 * its change ({@link payOwedBase}), then appends its records as usual; a
	 * change that reaches a flush without it having been written (a `loadState`,
	 * a revert, a failure) compacts instead ({@link flushLog}). No record is ever
	 * appended while it is owed.
	 */
	let baseOwed = false;
	/**
	 * A compaction failed during a job that changed nothing (a read). Reads do
	 * not retry it until a job that changes state has, so a store that cannot be
	 * written (a full disk) fails the requests that need it durable, and not
	 * every read (ADR 0019).
	 */
	let compactionFailedOnRead = false;
	/** The background base dump write in flight, if any. */
	let compactionWrite: Promise<void> | undefined;

	/**
	 * THE DERIVED TRIE (`computeStateRoot: true` only; `undefined`, and never created,
	 * otherwise). Built from the WHOLE flat state once the genesis baselines are
	 * written and again at the end of `loadState`, and kept current from change
	 * sets by {@link currentStateRoot}. See ./derived-trie.ts.
	 */
	let derivedTrie: DerivedStateTrie | undefined;

	const ZERO_ROOT = ZERO_HASH;
	/**
	 * The state root of the flat state AS IT STANDS: the derived trie brought up
	 * to date with the OPEN RECORD (every key written since the head was mined)
	 * and its root read. Called at the end of each mined block, BEFORE the block's
	 * record is taken (so the block's own writes are in it), and by
	 * `getStateRoot()` for cheats since the head. Applying the open record twice
	 * (a `getStateRoot()`, then the block that includes the same writes) is
	 * harmless: the record only NAMES keys, and their values are re-read from the
	 * flat state each time. Both callers run inside the serialisation point with
	 * no checkpoint open, which the trie insists on. Without
	 * `computeStateRoot`: the zero placeholder, and no trie work at all.
	 */
	async function currentStateRoot(): Promise<string> {
		if (derivedTrie === undefined) return ZERO_ROOT;
		const open = sm.peekChangeSet();
		if (open !== undefined) await derivedTrie.apply(open);
		return hex(derivedTrie.root());
	}

	// Read-modify-write an account (creating an empty one if absent), used by the
	// evm_set* cheat methods.
	async function mutateAccount(
		addr: ReturnType<typeof createAddressFromString>,
		fn: (acc: Account) => void,
	): Promise<void> {
		const acc = (await sm.getAccount(addr)) ?? new Account();
		fn(acc);
		await sm.putAccount(addr, acc);
	}

	/**
	 * The `Block` of the head, which every read and every mined block needs. It is
	 * named by its header record, so a head replaced by any route is never served
	 * the previous one's.
	 */
	let headBlock: {header: SerializedBlock; block: Block} | undefined;

	/** The `Block` an engine runs on for a stored block: the head's as is, any other rebuilt. */
	function blockOf(stored: StoredBlock): Block {
		return headBlock?.header === stored.header
			? headBlock.block
			: rebuildBlock(stored.header, stored.timestamp);
	}

	/**
	 * The `Block` of a header record. An engine runs `eth_call` on it, so it carries
	 * the coinbase and the mixHash (post-Merge PREVRANDAO, beside a difficulty of 0).
	 *
	 * ITS HASH HAS TO BE THE ONE THE RECORD NAMES: after a reload the next block's
	 * `parentHash` is read from it. So a
	 * header field added to the mined block in `executeAndMine` has to be recorded by
	 * `storeBlock` and restored here (`test/rpc-block.spec.ts` checks it after a
	 * reload, `test/historical-call.spec.ts` for a block below the head).
	 */
	function rebuildBlock(
		sh: SerializedBlock,
		timestamp = BigInt(sh.timestamp),
	): Block {
		return createBlock(
			{
				header: {
					number: BigInt(sh.number),
					gasLimit: BigInt(sh.gasLimit),
					gasUsed: BigInt(sh.gasUsed),
					baseFeePerGas: BigInt(sh.baseFeePerGas),
					parentHash: hexToBytes(sh.parentHash),
					timestamp,
					...(sh.miner ? {coinbase: createAddressFromString(sh.miner)} : {}),
					difficulty: 0n,
					...(sh.mixHash ? {mixHash: hexToBytes(sh.mixHash)} : {}),
				},
			},
			{common},
		);
	}

	// Minimal mock blockchain: `runTx` (inside the default engine) only needs
	// getBlock (for BLOCKHASH) + shallowCopy. Without `computeStateRoot` we never
	// compute a canonical state root.
	const blockStore = new Map<number, StoredBlock>();
	const blockByHash = new Map<string, number>();
	const receipts = new Map<string, SerializedReceipt>();
	const transactions = new Map<string, SerializedTx>();
	let allLogs: SerializedLog[] = []; // flat, ordered log index for eth_getLogs

	/** For BLOCKHASH, which an engine answers in the middle of an opcode. */
	const blockHashOf = (number: bigint) => {
		const sb = blockStore.get(Number(number));
		return sb ? hexToBytes(sb.header.hash) : undefined;
	};

	const mockBlockchain: any = {
		getBlock: async (n: bigint | Uint8Array) => {
			let num: number;
			if (n instanceof Uint8Array) num = blockByHash.get(hex(n)) ?? 0;
			else num = Number(n);
			const sb = blockStore.get(num) ?? blockStore.get(latestNumber);
			// BLOCKHASH reads nothing else, and a contract may ask for 256 of them.
			return {hash: () => hexToBytes(sb!.header.hash as `0x${string}`)};
		},
		putBlock: async () => {},
		shallowCopy() {
			return mockBlockchain;
		},
	};

	const vm: VM = await createVM({
		common,
		stateManager: sm,
		blockchain: mockBlockchain,
		evmOpts: {customPrecompiles: [pointEvaluation(common)]},
	});

	// THE ENGINE: what `eth_call` / `eth_estimateGas` / `eth_fillTransaction` read
	// on AND what the mining path executes transactions on. Default = this VM's own
	// `@ethereumjs/evm`, on both halves. An injected engine is connected HERE, during
	// construction, so an engine that cannot serve this node's configuration throws
	// now rather than at the first opcode.
	//
	// `??` is the ONLY place the default is chosen, and it reads an ABSENT option,
	// never a failure: an engine that was supplied and cannot come up fails the
	// construction (see connectEngine). There is deliberately no path from
	// "your engine did not work" to "here is a node on the default engine".
	//
	// ONE ENGINE, BOTH HALVES. There is no per-operation selection here and no
	// capability check: an `Engine` implements `call` AND `transact`, `connectEngine`
	// refuses one that does not, and `node.engine` therefore names the EVM that
	// answered this node's reads and executed its transactions alike.
	const engine: Engine =
		options.engine ?? createEthereumjsEngine({vm, stateManager: sm});
	// Before `connect`, so that a refused engine is bound to no node.
	failureTracer?.check(engine);
	await connectEngine(
		engine,
		{
			stateManager: sm,
			common,
			// Block hashes for BLOCKHASH, read LIVE (no block exists yet at this point)
			// and SYNCHRONOUSLY, because an engine answers BLOCKHASH mid-opcode.
			getBlockHash: blockHashOf,
		},
		// CONSOLE LOGGING NEEDS AN ENGINE THAT DECLARES IT RECORDS CALLS, refused
		// here otherwise: an engine that never heard of `recordCallsTo` would ignore
		// it and the node would log nothing, silently (ADR 0018).
		{recordCalls: consoleLog !== undefined},
	);

	// THE ENGINE'S secp256k1, IF IT BROUGHT ONE. Read ONCE, after `connect`, so a
	// transaction never pays a property lookup and — more to the point — so which
	// implementation recovers this node's senders is fixed for the node's lifetime
	// rather than able to change under it. `undefined` means the node recovers the
	// way it always did (`tx.getSenderAddress()`); it is NOT filled in with a
	// default, because the fallback IS `@ethereumjs/tx`'s own recovery and wrapping
	// it as an engine method would only add a layer. See ./sender-recovery.ts.
	const engineEcrecover =
		typeof engine.ecrecover === 'function'
			? engine.ecrecover.bind(engine)
			: undefined;

	let latestNumber = 0;
	let parentHash = hexToBytes(ZERO_HASH);

	// Initial balances FIRST (so the genesis state root, when computed, reflects them).
	if (options.initialBalances) {
		for (const [addr, bal] of Object.entries(options.initialBalances)) {
			await sm.putAccount(createAddressFromString(addr), new Account(0n, bal));
		}
	}
	// Full genesis pre-state (balance/nonce/code/storage) — e.g. a GeneralStateTest
	// `pre` section. Applied before block 0 so a computed genesis root reflects
	// it and a post-tx getStateRoot() can be compared to the fixture's hash.
	if (options.initialState) {
		for (const [addr, acc] of Object.entries(options.initialState)) {
			const address = createAddressFromString(addr);
			await sm.putAccount(
				address,
				new Account(acc.nonce ?? 0n, acc.balance ?? 0n),
			);
			if (acc.code && acc.code !== '0x')
				await sm.putCode(address, hexToBytes(acc.code));
			for (const [slot, val] of Object.entries(acc.storage ?? {})) {
				await sm.putStorage(
					address,
					setLengthLeft(bigIntToBytes(BigInt(slot)), 32),
					hexToBytes(val),
				);
			}
		}
	}
	// THE TRIE IS BUILT FROM THE FULL FLAT STATE, here, once: the baselines above
	// are block 0 and deliberately in NO change set (the record is cleared just
	// after genesis is stored), so a trie kept from change sets alone would omit
	// them and every genesis-dependent root would be wrong.
	if (computeStateRoot) derivedTrie = await DerivedStateTrie.build(sm, common);

	const blockEnv = options.blockEnv;

	/**
	 * THE GAS LIMIT OF EVERY BLOCK THIS NODE BUILDS, named once so that the block
	 * builder and the check that refuses a transaction too large for it cannot
	 * drift apart. `blockEnv.gasLimit` is the explicit per-block statement and
	 * `blockGasLimit` the node-wide one, in that order, which is the precedence the
	 * header below uses, because they are the same number.
	 *
	 * IT IS A REAL LIMIT, NOT A FORMALITY. The node used to hand `@ethereumjs/vm`
	 * a `skipBlockGasLimitValidation`, so a transaction asking for more gas than
	 * the block had was mined anyway, against a limit the block did not have, and
	 * only on that engine (revm expresses the same relaxation as a simulation
	 * switch and refuses to combine any of them with committing, so it rejected the
	 * very same transaction with `CallerGasLimitMoreThanBlock`). The flag is gone.
	 * A consumer who wants enormous gas limits raises `blockGasLimit`, which makes
	 * the permissiveness a VISIBLE property of the block that both engines honour
	 * by construction, and an honest one, since `GASLIMIT` then reports that same
	 * number to a contract.
	 */
	const minedBlockGasLimit = blockEnv?.gasLimit ?? blockGasLimit;
	/** The base fee of every block this node mines. It never moves. */
	const minedBaseFee = blockEnv?.baseFeePerGas ?? baseFeePerGas;

	// Genesis block.
	//
	// IT TAKES `blockEnv`'s COINBASE AND PREVRANDAO, and nothing else from it. Those
	// two describe the environment this CHAIN runs under, so a block 0 reporting a
	// zero miner while every block after it reports the configured one would be the
	// same RPC-vs-EVM disagreement the fields are stored to remove, one block wide.
	// `number`, `timestamp` and `gasLimit` stay the node's own: genesis IS block 0,
	// and `blockEnv.number` places a MINED block rather than renumbering the chain's
	// genesis (`minedBlockGasLimit` above is likewise the MINED block's limit).
	// Its timestamp is `genesisTimestamp` when given, else the wall clock: a
	// separate option rather than `blockEnv.timestamp`, which pins every MINED
	// block to one value and so cannot also be block 0's (see the option's JSDoc).
	const genesis = createBlock(
		{
			header: {
				number: 0n,
				gasLimit: blockGasLimit,
				baseFeePerGas,
				timestamp: genesisTimestamp ?? BigInt(Math.floor(Date.now() / 1000)),
				...(blockEnv?.coinbase
					? {coinbase: createAddressFromString(blockEnv.coinbase)}
					: {}),
				difficulty: 0n,
				...(blockEnv?.prevRandao
					? {mixHash: hexToBytes(blockEnv.prevRandao)}
					: {}),
			},
		},
		{common},
	);
	storeBlock(genesis, [], [], await currentStateRoot());
	// BASELINES ARE NOT HISTORY: `initialBalances` / `initialState` ARE block 0,
	// not a change to it.
	changeSets?.takeChangeSet();

	// Pending raw txs awaiting the next mined block (when it is not mined as it is sent). Each
	// carries its SENDER, decided once at parse time by `parseTx`: the node derives
	// the sender (or is told it), never the engine.
	const pending: SubmittedTx[] = [];

	// newHeads subscribers.
	const headSubs = new Set<(h: {number: number; hash: string}) => void>();
	// console.log subscribers (`onConsoleLog`), only ever filled on a node created
	// with `consoleLog`.
	const consoleSubs = new Set<(entry: ConsoleLogEntry) => void>();

	/**
	 * THE SECOND GUARD behind the declared capability (ADR 0018): the node asked
	 * for `recordedCalls` and an engine that declared `recordsCalls: true` returned
	 * none. Thrown rather than delivering nothing, which would look exactly like a
	 * contract that logs nothing.
	 */
	function recordedCallsOf(
		result: {recordedCalls?: readonly Uint8Array[]},
		what: string,
	): readonly Uint8Array[] {
		if (result.recordedCalls !== undefined) return result.recordedCalls;
		throw new Error(
			`webevm: the engine '${engine.id}' declares that it records calls (\`recordsCalls: true\`), but its result for ${what} carries no \`recordedCalls\` although the node set \`recordCallsTo\` for console logging. ` +
				`The node does not deliver nothing in its place, since that would look like a contract that logs nothing: the engine is broken.`,
		);
	}

	/**
	 * DELIVER console-log entries, once the engine has returned (never from inside
	 * the EVM): each recorded call decoded by the injected object, the undecodable
	 * ones skipped, then the sink and every subscriber called for it in order,
	 * synchronously and never awaited (see {@link callConsoleConsumer}). A
	 * subscriber that issues a node request has it queue behind the current one
	 * (ADR 0012), as an `onNewHead` callback's does.
	 */
	function deliverConsoleLog(
		calls: readonly Uint8Array[],
		complete: (decoded: {
			args: ConsoleLogEntry['args'];
			message: string;
		}) => ConsoleLogEntry,
	): void {
		if (consoleLog === undefined) return;
		for (const input of calls) {
			let decoded;
			try {
				decoded = consoleLog.decode(input);
			} catch {
				// The decoder never throws by contract; a broken one is malformed input
				// from the node's point of view, and is skipped like it.
				decoded = undefined;
			}
			if (decoded === undefined) continue;
			const entry = complete({args: decoded.args, message: decoded.message});
			callConsoleConsumer('sink', consoleLog.sink, entry);
			// A copy, so a subscriber that unsubscribes (or subscribes) while being
			// called changes the next entry's audience, not this one's.
			for (const cb of [...consoleSubs])
				callConsoleConsumer('onConsoleLog subscriber', cb, entry);
		}
	}
	// Ports `serveOn` is serving, so `dispose` can stop them all.
	const servedPorts = new Set<ServedProvider>();

	// THE INTERVAL TIMER IS ARMED AT THE BOTTOM OF THIS FUNCTION, not here, at the
	// `miningConfig.type === 'interval'` block just above the `return`. The reason
	// is ordering: a timer armed at this point can fire while the
	// REST OF CONSTRUCTION is still running, and the construction-time
	// `loadState(saved)` that the persistence option performs is deliberately not
	// serialised (nothing can reach the node yet, because it has not been returned).
	// Those two together are the one interleaving the serialisation point does not
	// cover, so the timer starts after the node is fully built instead.
	let intervalTimer: ReturnType<typeof setInterval> | undefined;

	/**
	 * THE NODE'S CLOCK: the timestamp a mined block is stamped with, and the time
	 * cheats that move it. They are the methods (and the wire shapes) anvil,
	 * hardhat and ganache already share, so viem's test actions drive them
	 * unchanged: `evm_setNextBlockTimestamp`, `evm_increaseTime`, `evm_mine`,
	 * `anvil_mine` (alias `hardhat_mine`, as anvil has it), and anvil's
	 * `anvil_setBlockTimestampInterval` / `anvil_removeBlockTimestampInterval`,
	 * which no other dev node defines and so keep anvil's names.
	 *
	 * WITH NO CHEAT ISSUED IT IS EXACTLY WHAT IT WAS: `blockEnv.timestamp` when
	 * pinned, else the wall clock in whole seconds, with no reference to the parent.
	 * Whether that default should become strictly increasing is a separate question
	 * (work/notes/observations/2026-09-28-mined-block-timestamps-are-not-strictly-increasing.md)
	 * which this does not decide. A block reads the cheats in this order:
	 *
	 *   1. a NEXT TIMESTAMP, set once and used by the next block mined; it must be
	 *      later than the head's (hardhat's rule, and post-Merge consensus; anvil
	 *      also admits an equal one), and once a block carries it the OFFSET moves
	 *      so that the clock carries on from there, as on anvil and hardhat;
	 *   2. an INTERVAL: the parent's timestamp plus this many seconds (0 repeats
	 *      the parent's), the wall clock not consulted, so a chain's timestamps do
	 *      not depend on when or how fast it ran;
	 *   3. the BASE (`blockEnv.timestamp`, else the wall clock) plus the OFFSET,
	 *      which `evm_increaseTime` adds to.
	 *
	 * NODE SETTINGS, NOT CHAIN STATE: none of it is in `dumpState`. `loadState`
	 * clears a pending next timestamp (the loaded head may already be past it);
	 * the offset and the interval belong to this node and survive it.
	 */
	let nextTimestamp: bigint | undefined;
	let timeOffset = 0n;
	let timestampInterval: bigint | undefined;
	const clockBase = () =>
		blockEnv?.timestamp ?? BigInt(Math.floor(Date.now() / 1000));
	const headTimestamp = () => blockStore.get(latestNumber)?.timestamp ?? 0n;
	function plannedTimestamp(): bigint {
		if (nextTimestamp !== undefined) return nextTimestamp;
		if (timestampInterval !== undefined)
			return headTimestamp() + timestampInterval;
		return clockBase() + timeOffset;
	}

	/**
	 * A time cheat's integer: a JSON number or a quantity string (hex `0x…` or
	 * decimal), the shapes anvil accepts; at most a uint64, a header timestamp's
	 * width, unless the caller names another (`bits`: 256 for a balance or a slot).
	 * Anything else is `-32602`, naming the method, rather than a guess.
	 */
	function quantity(
		value: unknown,
		method: string,
		what = 'seconds',
		bits = 64n,
	): bigint {
		let s: bigint | undefined;
		if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0)
			s = BigInt(value);
		else if (
			typeof value === 'string' &&
			(/^0x[0-9a-fA-F]+$/.test(value) || /^[0-9]+$/.test(value))
		)
			s = BigInt(value);
		if (s === undefined || s >= 2n ** bits)
			throw new RpcError(
				-32602,
				`${method}: expected a non-negative integer number of ${what} below 2^${bits}, got ${JSON.stringify(value)}`,
			);
		return s;
	}

	/**
	 * A `hardhat_*` / `anvil_*` state cheat's hex parameter: `0x` and whole bytes,
	 * exactly `bytes` of them when given (20 for an address, 32 for a storage
	 * value). Anything else is `-32602`, naming the method and what it expected.
	 */
	function cheatHex(
		value: unknown,
		method: string,
		what: string,
		bytes?: number,
	): string {
		const ok =
			typeof value === 'string' &&
			/^0x([0-9a-fA-F]{2})*$/.test(value) &&
			(bytes === undefined || value.length === 2 + 2 * bytes);
		if (!ok)
			throw new RpcError(
				-32602,
				`${method}: expected ${what} as 0x-prefixed hex of ${bytes === undefined ? 'whole' : `exactly ${bytes}`} bytes, got ${JSON.stringify(value)}`,
			);
		return value;
	}

	/**
	 * A next timestamp must be later than the head's: post-Merge blocks are, and
	 * hardhat refuses an equal one in the same words.
	 */
	function laterThanHead(value: unknown, method: string): bigint {
		const t = quantity(value, method);
		const head = headTimestamp();
		if (t <= head)
			throw new RpcError(
				-32000,
				`${method}: timestamp ${t} is lower than or equal to previous block's timestamp ${head}`,
			);
		return t;
	}

	/**
	 * Mine `blocks` blocks now, with whatever is pending in the first (nothing
	 * waits under automine), as anvil's `anvil_mine` does. Without an `interval` the
	 * clock stamps each. With one, it first moves the clock on by `interval`
	 * seconds and stamps the later of the clock and the parent plus `interval`:
	 * 0 lets a block repeat its parent's timestamp (what viem's `mine()` sends by
	 * default). A pending next timestamp still stamps the first block, and an
	 * interval set by `anvil_setBlockTimestampInterval` still stamps every one,
	 * as on anvil. The clock carries on from the last block.
	 */
	async function mineBlocks(blocks: bigint, interval?: bigint): Promise<void> {
		for (let i = 0n; i < blocks; i++) {
			if (
				interval !== undefined &&
				nextTimestamp === undefined &&
				timestampInterval === undefined
			) {
				timeOffset += interval;
				const clock = clockBase() + timeOffset;
				const floor = headTimestamp() + interval;
				nextTimestamp = clock > floor ? clock : floor;
			}
			await mineBlock();
		}
	}

	/**
	 * THE BLOCK'S LOGS BLOOM: the OR of its receipts' own blooms, which is what a
	 * block bloom IS. Derived here rather than carried out of the mining loop so
	 * that `loadState` can rebuild it for a dump written before `SerializedBlock`
	 * had the field — same function, same answer, both sides of a round trip.
	 *
	 * IT IS NOT READ OFF `block.header.logsBloom`, unlike the coinbase and the
	 * mixHash beside it in `storeBlock`: the header is built (and frozen) BEFORE the
	 * block's transactions execute, so the only truthful bloom is this one.
	 */
	function bloomOfReceipts(txHashes: string[]): string {
		if (txHashes.length === 0) return EMPTY_LOGS_BLOOM; // one string for every empty block
		const acc = new Uint8Array(256);
		for (const h of txHashes) {
			const r = receipts.get(h);
			if (!r) continue;
			const bits = hexToBytes(r.logsBloom);
			for (let i = 0; i < acc.length && i < bits.length; i++) acc[i] |= bits[i];
		}
		return hex(acc);
	}

	function storeBlock(
		block: Block,
		txHashes: string[],
		logs: SerializedLog[],
		stateRoot: string,
	) {
		const number = Number(block.header.number);
		const hash = hex(block.hash());
		const header: SerializedBlock = {
			number,
			hash,
			parentHash: hex(block.header.parentHash),
			timestamp: Number(block.header.timestamp),
			gasUsed: numHex(block.header.gasUsed),
			gasLimit: numHex(block.header.gasLimit),
			baseFeePerGas: numHex(block.header.baseFeePerGas ?? baseFeePerGas),
			stateRoot,
			// THE BLOCK'S OWN COINBASE AND MIXHASH, PERSISTED. They are read off the
			// `Block` the EVM just ran — not off `blockEnv` — so "what the RPC reports"
			// and "what COINBASE / PREVRANDAO returned" are one value with one source,
			// and they are stored HERE because `loadState` rebuilds the block from this
			// record.
			miner: block.header.coinbase.toString(),
			mixHash: hex(block.header.mixHash),
			logsBloom: bloomOfReceipts(txHashes),
			transactions: txHashes,
			logsCount: logs.length,
		};
		blockStore.set(number, {
			header,
			timestamp: block.header.timestamp,
			logs,
		});
		headBlock = {header, block};
		blockByHash.set(hash, number);
		latestNumber = number;
		parentHash = block.hash();
	}

	/** The block the node would mine now, or the one `replay` records, before its transactions run. */
	function nextBlock(replay?: PersistedBlockRecord, at?: bigint): Block {
		const number = replay
			? BigInt(replay.number)
			: (blockEnv?.number ?? BigInt(latestNumber + 1));
		const blockBaseFee = replay ? BigInt(replay.baseFeePerGas) : minedBaseFee;
		// THE NODE'S CLOCK (above): unchanged from the wall clock or
		// `blockEnv.timestamp` until a time cheat is issued. A next timestamp is
		// spent only once the block is stored, so a refused transaction leaves it
		// for the block that does get mined. A replayed block carries the timestamp
		// it was mined with, so its hash comes out as it did then.
		const timestamp = replay
			? BigInt(replay.timestamp)
			: (at ?? plannedTimestamp());
		return createBlock(
			{
				header: {
					number,
					gasLimit: replay ? BigInt(replay.gasLimit) : minedBlockGasLimit,
					baseFeePerGas: blockBaseFee,
					parentHash,
					timestamp,
					...(replay
						? {coinbase: createAddressFromString(replay.coinbase)}
						: blockEnv?.coinbase
							? {coinbase: createAddressFromString(blockEnv.coinbase)}
							: {}),
					// post-Merge: difficulty must be 0; prevRandao lives in mixHash.
					difficulty: 0n,
					...(replay
						? {mixHash: hexToBytes(replay.mixHash)}
						: blockEnv?.prevRandao
							? {mixHash: hexToBytes(blockEnv.prevRandao)}
							: {}),
				},
			},
			{common},
		);
	}

	/** A transaction as the node reports it, but for the block it is in. */
	function describe({
		tx,
		raw,
		sender,
	}: SubmittedTx): Omit<
		SerializedTx,
		'blockNumber' | 'blockHash' | 'transactionIndex'
	> {
		const {gasPrice, maxFeePerGas, maxPriorityFeePerGas} = tx as FeeFields;
		const orNull = (fee?: bigint) => (fee === undefined ? null : numHex(fee));
		return {
			hash: txHashOf(tx),
			raw: hex(raw),
			from: sender.toString(),
			to: tx.to ? tx.to.toString() : null,
			nonce: Number(tx.nonce),
			value: numHex(tx.value),
			input: hex(tx.data),
			type: tx.type,
			gas: numHex(tx.gasLimit),
			gasPrice: orNull(gasPrice),
			maxFeePerGas: orNull(maxFeePerGas),
			maxPriorityFeePerGas: orNull(maxPriorityFeePerGas),
		};
	}

	/**
	 * Something broke that says nothing about the request: the engine threw
	 * ({@link EngineFailure}), or a read of the state did. Not a revert, and said so: a
	 * contract that reverts is an answer, and this is none.
	 */
	class Broken extends RpcError {
		constructor(what: string, error: unknown, on = engine.id) {
			const message = String((error as Error)?.message ?? error).replace(
				/\.$/,
				'',
			);
			super(
				-32000,
				`the engine (${on}) failed on ${what}: ${message}. This is not a revert, and nothing it wrote was kept.`,
			);
			this.cause = error;
		}
	}

	/**
	 * Hand a transaction the node has admitted to the engine. IT RUNS WHOLE OR NOT AT ALL
	 * (ADR 0025): when the engine throws, what it wrote is undone and what it left open is
	 * closed. In a block that costs a record of the changes; above a checkpoint, which only
	 * a read does, a level of its own.
	 */
	async function transact(
		submitted: SubmittedTx,
		block: Block,
		recordCallsTo?: Address,
	): Promise<TransactionResult> {
		const {tx, sender} = submitted;
		const {depth} = sm;
		const undo = depth === 1 ? sm.openUndo() : undefined;
		let isRefusal = false;
		try {
			if (!undo) await sm.checkpoint();
			const fromContract = (await sm.getAccount(sender))?.isContract();
			const running = sm.depth;
			let result: TransactionResult;
			try {
				result = await engine.transact({
					tx,
					sender,
					block,
					...(recordCallsTo === undefined ? {} : {recordCallsTo}),
					...(fromContract && isImpersonated(submitted)
						? {allowContractSender: true}
						: {}),
				});
			} catch (e) {
				// An engine throws to refuse a transaction too, before it runs it.
				isRefusal = !(e instanceof EngineFailure) && sm.depth === running;
				throw e;
			}
			if (undo) undo.keep();
			else await sm.commit();
			return result;
		} catch (e) {
			if (undo) undo.undo();
			else sm.revertTo(depth);
			throw isRefusal ? e : new Broken(`transaction ${txHashOf(tx)}`, e);
		}
	}

	/** When the interval timer fires next, in milliseconds. */
	let nextTick: number | undefined;

	/**
	 * `block`, the next one if it were mined now, at the time it may really have: when the
	 * timer fires, or a second later, since the clock may tick between an estimate and its
	 * transaction. Undefined when its time is set, by `blockEnv` or a time cheat.
	 */
	function laterThan(block: Block): Block | undefined {
		if (
			blockEnv?.timestamp !== undefined ||
			nextTimestamp !== undefined ||
			timestampInterval !== undefined
		)
			return undefined;
		const soon = block.header.timestamp + 1n;
		const tick =
			nextTick === undefined || automine
				? soon
				: BigInt(Math.floor(nextTick / 1000)) + timeOffset;
		return nextBlock(undefined, tick > soon ? tick : soon);
	}

	/** Why a queued transaction was dropped, for the call that waits for it. */
	const refusals = new WeakMap<SubmittedTx, unknown>();

	/**
	 * Run what can run of the queue, in the order it came. One that waits for an earlier
	 * nonce is tried again after the others, since it may have come before it, and is
	 * returned when that nonce never came. One that cannot run at its turn is `refused`.
	 */
	async function runQueued(
		queued: readonly SubmittedTx[],
		run: (submitted: SubmittedTx) => Promise<void>,
		refused: (submitted: SubmittedTx, error: unknown) => void,
	): Promise<SubmittedTx[]> {
		for (let rest = queued; ; ) {
			const waiting: SubmittedTx[] = [];
			let anyRan = false;
			for (const submitted of rest) {
				const {tx, sender} = submitted;
				if (tx.nonce > ((await sm.getAccount(sender))?.nonce ?? 0n)) {
					waiting.push(submitted);
					continue;
				}
				try {
					await refuseIfSenderCannotSend(submitted);
				} catch (error) {
					// The state could not be read: that is not this one's doing.
					if (!(error instanceof RpcError)) throw error;
					refused(submitted, error);
					continue;
				}
				try {
					await run(submitted);
					anyRan = true;
				} catch (error) {
					refused(submitted, error);
				}
			}
			if (!anyRan || waiting.length === 0) return waiting;
			rest = waiting;
		}
	}

	/**
	 * Mine `txs` into a block. With `replay` (a block record of the persistence
	 * log, ADR 0019) the block is REBUILT rather than mined: its header fields are
	 * the record's rather than the clock's and the options', and it delivers no
	 * console-log entry, emits no head and writes no record, since it is a block
	 * the chain already had.
	 *
	 * One transaction sent alone fails when it cannot run, and there is no block. FROM THE
	 * QUEUE, one that cannot run is left out, and the others are mined: it waits when an
	 * earlier nonce of its sender may still come, and is dropped otherwise (ADR 0022, 0027).
	 *
	 * When the ENGINE fails (ADR 0025), nothing of the block is kept, and there is none, if
	 * the one it failed on `fails` the block. The others are back in the queue.
	 */
	async function executeAndMine(
		submitted: SubmittedTx[],
		{
			replay,
			fromQueue = false,
			fails = () => false,
		}: {
			replay?: PersistedBlockRecord;
			fromQueue?: boolean;
			fails?: (one: SubmittedTx) => boolean;
		} = {},
	): Promise<{blockNumber: number; blockHash: string; txHashes: string[]}> {
		// The store's base dump, if it is owed, goes first: it is the state this
		// block is mined on, and its record follows it in the log.
		if (!replay && baseOwed) await payOwedBase();
		const spendsNextTimestamp = !replay && nextTimestamp !== undefined;
		const block = nextBlock(replay);
		const blockBaseFee = block.header.baseFeePerGas!;
		const timestamp = block.header.timestamp;
		const blockHash = hex(block.hash());
		const blockNumber = Number(block.header.number);

		const txHashes: string[] = [];
		const blockLogs: SerializedLog[] = [];
		let cumulativeGasUsed = 0n;
		let txIndex = 0;
		// THIS BLOCK'S CONSOLE CALLS, buffered per transaction and delivered only once
		// the block is stored (below), so an entry never names a block that a batch
		// failing on a later transaction never stored. Empty without `consoleLog`.
		const consoleCalls: {
			calls: readonly Uint8Array[];
			txHash: string;
			txIndex: number;
		}[] = [];

		// WHAT CHANGED THE STATE SINCE THE LAST BLOCK, set apart while this one's
		// transactions run, so that what they change is known by itself: a trace runs
		// them again from the state they ran on (`debug_traceTransaction`). Put back below.
		const beforehand =
			stateHistoryBlocks !== undefined &&
			!isEmptyChangeSet(changeSets!.peekChangeSet()!)
				? changeSets!.takeChangeSet()
				: undefined;
		let transactionChanges: ChangeSet | undefined;
		const putBack = () => {
			if (beforehand === undefined) return;
			transactionChanges = changeSets!.takeChangeSet()!;
			mergeChangeSetOlderWins(beforehand, copyChangeSet(transactionChanges));
			changeSets!.replaceChangeSet(beforehand);
		};

		// UNTIL THE BLOCK IS WHOLE, IT CAN BE TAKEN BACK: the state, and what is indexed as
		// its transactions run. That is for an engine that failed (below).
		const undo = sm.openUndo();
		const replaced = new Map<
			string,
			[SerializedReceipt | undefined, SerializedTx | undefined]
		>();

		// Whether a transaction of this batch reached the engine, which may have
		// committed state: a batch that fails after that leaves a change no record
		// describes, and the persistence log must then compact (ADR 0019).
		let executed = false;
		/** The last transaction the engine executed, whatever came after. */
		let committed: SubmittedTx | undefined;
		/** The transactions the block has. */
		const txs: SubmittedTx[] = [];
		/** Those a queue leaves out for good, in this block. */
		const leftOut = new Set<SubmittedTx>();
		/** The one that runs, when it was sent alone. The one that failed the block, else. */
		let current: SubmittedTx | undefined;
		try {
			const execute = async (one: SubmittedTx) => {
				const {tx, raw, sender} = one;
				// THE MINING PATH GOES THROUGH THE ENGINE. What comes back is the neutral
				// `TransactionResult` — everything a receipt needs from an EVM and nothing
				// else — so every line below is the NODE's own half: the block it landed in,
				// the running `cumulativeGasUsed`, log positions, and the receipt itself.
				// THE SENDER IS PASSED, NOT LEFT TO BE FOUND. It is the node's own value
				// (recovered, or claimed in `senderMode:'trusted'`), and the receipt's `from`
				// below is the SAME value — so "who the engine executed as" and "who the
				// receipt names" cannot drift apart by engine.
				//
				// ...AND WHETHER IT MAY SEND IT AT ALL IS ANSWERED FIRST, HERE, against the
				// state this transaction is about to run on and in the node's own words, so
				// that a replayed, unaffordable or unreachable-nonce transaction is refused
				// identically on every engine instead of in whichever vocabulary the
				// installed one happens to speak. Nothing has been committed for this
				// transaction when it throws: no receipt is built, no log is recorded, and
				// the block below is never stored.
				if (!fromQueue)
					await refuseIfSenderCannotSend(one).catch((e: unknown) => {
						throw e instanceof RpcError
							? e
							: new Broken(`transaction ${txHashOf(tx)}`, e);
					});
				executed = true;
				const res = await transact(one, block, consoleAddress);
				committed = one;
				cumulativeGasUsed += res.gasUsed;
				const h = txHashOf(tx);
				if (consoleAddress !== undefined)
					consoleCalls.push({
						calls: recordedCallsOf(res, `transaction ${h}`),
						txHash: h,
						txIndex,
					});
				const from = sender.toString();
				const to = (tx as any).to ? (tx as any).to.toString() : null;
				const created = res.createdAddress ? hex(res.createdAddress) : null;
				const rcptLogs: SerializedLog[] = res.logs.map((log, i) => {
					const sl: SerializedLog = {
						address: hex(log.address),
						topics: log.topics.map((t) => hex(t)),
						data: hex(log.data),
						blockNumber,
						blockHash,
						transactionHash: h,
						transactionIndex: txIndex,
						logIndex: blockLogs.length + i,
					};
					return sl;
				});
				blockLogs.push(...rcptLogs);

				const receipt: SerializedReceipt = {
					transactionHash: h,
					transactionIndex: txIndex,
					blockNumber,
					blockHash,
					from,
					to,
					contractAddress: created,
					cumulativeGasUsed: numHex(cumulativeGasUsed),
					gasUsed: numHex(res.gasUsed),
					effectiveGasPrice: numHex(res.effectiveGasPrice),
					status: res.status,
					type: (tx as any).type ?? 0,
					logs: rcptLogs,
					logsBloom: hex(res.logsBloom),
				};
				if (!replaced.has(h))
					replaced.set(h, [receipts.get(h), transactions.get(h)]);
				receipts.set(h, receipt);

				const stx: SerializedTx = {
					...describe(one),
					blockNumber,
					blockHash,
					transactionIndex: txIndex,
				};
				transactions.set(h, stx);
				txHashes.push(h);
				txs.push(one);
				txIndex++;
			};
			if (fromQueue)
				pending.unshift(
					...(await runQueued(submitted, execute, (one, error) => {
						refusals.set(one, error);
						leftOut.add(one);
						// Its writes are in the state already: the block cannot go on without it.
						if (committed === one || (error instanceof Broken && fails(one))) {
							current = one;
							throw error;
						}
						sayDropped(one, error);
					})),
				);
			else for (current of submitted) await execute(current);
		} catch (e) {
			// A queue leaves out what is refused, so what comes from one is never a refusal.
			// Nor is what comes after the engine ran it, when its answer is not usable.
			let failure: unknown = e;
			const isOver = current !== undefined && committed === current;
			if (e instanceof Broken || fromQueue || isOver) {
				undo.undo();
				for (const [h, [receipt, tx]] of replaced) {
					if (receipt) receipts.set(h, receipt);
					else receipts.delete(h);
					if (tx) transactions.set(h, tx);
					else transactions.delete(h);
				}
				if (fromQueue) {
					// This one is not tried again: it would fail every block it is in.
					const others = submitted.filter((one) => !leftOut.has(one));
					pending.unshift(...others);
					if (!(failure instanceof RpcError))
						failure = new Broken(
							current === undefined
								? 'this block'
								: `transaction ${txHashOf(current.tx)}`,
							failure,
						);
					if (current !== undefined)
						(failure as Error).message +=
							' The transaction is dropped, and its nonce can be used again.' +
							(others.length > 0 ? ' The others wait for the next block.' : '');
				}
			} else {
				undo.keep();
				if (executed && !replay) needsBaseDump();
			}
			putBack();
			throw failure;
		}
		undo.keep();
		putBack();
		blocksMined++;

		allLogs.push(...blockLogs);
		// The root BEFORE the record is taken below: `currentStateRoot` applies the
		// open record, which at this point is exactly what this block changed.
		storeBlock(block, txHashes, blockLogs, await currentStateRoot());
		if (spendsNextTimestamp) {
			nextTimestamp = undefined;
			timeOffset = timestamp - clockBase();
		}
		// THE BLOCK'S CHANGE SET is everything written since the previous head was
		// mined: this block's transactions AND any `evm_set*` cheat issued between
		// the two blocks, which belongs to this block (the first one that can see
		// it). Taken with no checkpoint open, which `takeChangeSet` insists on.
		if (changeSets) headBlockChangeSet = changeSets.takeChangeSet();
		if (stateHistoryBlocks !== undefined && headBlockChangeSet !== undefined)
			sealBlock(
				blockNumber,
				headBlockChangeSet,
				transactionChanges ?? headBlockChangeSet,
				stateHistoryBlocks,
				replay && (replay.engine !== engine.id || sm.hasLeftCode)
					? undefined
					: engine.id,
			);
		if (replay) return {blockNumber, blockHash, txHashes};
		// THE BLOCK'S LOG RECORD (ADR 0019), appended when the job ends: its header
		// fields as the block carries them, its transactions with their senders,
		// and the witnesses a replay is held to.
		if (logAdapter !== undefined) {
			const stored = blockStore.get(blockNumber)!;
			pushRecord({
				format: PERSISTED_LOG_FORMAT,
				seq: ++logSeq,
				prev: logTip,
				kind: 'block',
				number: blockNumber,
				timestamp: numHex(block.header.timestamp),
				parentHash: hex(block.header.parentHash),
				hash: blockHash,
				coinbase: block.header.coinbase.toString(),
				mixHash: hex(block.header.mixHash),
				gasLimit: numHex(block.header.gasLimit),
				baseFeePerGas: numHex(blockBaseFee),
				transactions: txs.map((t) => ({
					raw: t.raw,
					sender: t.sender.toString(),
				})),
				outcome: receiptsDigest(txHashes.map((h) => receipts.get(h)!)),
				stateRoot: stored.header.stateRoot,
				engine: engine.id,
				leavesNoCode: true,
			});
		}
		// console.log entries: the block is stored, so they may name it; in
		// transaction order, and BEFORE the newHeads emit, so a subscriber reacting
		// to the head has already seen what the block logged (ADR 0018).
		for (const t of consoleCalls)
			deliverConsoleLog(
				t.calls,
				(d): ConsoleLogTransactionEntry => ({
					...d,
					source: 'transaction',
					txHash: t.txHash as `0x${string}`,
					blockNumber,
					blockHash: blockHash as `0x${string}`,
					txIndex: t.txIndex,
				}),
			);
		// emit newHeads
		for (const cb of headSubs) cb({number: blockNumber, hash: blockHash});

		return {blockNumber, blockHash, txHashes};
	}

	/**
	 * SEAL the change set just taken as block `number`'s undo record, and EVICT
	 * every record at or below `head - N`: a read at the oldest servable block
	 * `head - N` needs the records of blocks `head - N + 1 .. head` and no other,
	 * so exactly N are kept.
	 *
	 * A block MINED UNDER THE SAME NUMBER as the newest record (a fixed
	 * `blockEnv.number` does that: every mined block replaces the head) is MERGED
	 * into it, the older entry winning, as a checkpoint commit merges: the merged
	 * record then holds each key's value from before the first of them, which is
	 * what a read below that number needs, and the log stays bounded.
	 */
	function sealBlock(
		number: number,
		changes: ChangeSet,
		transactions: ChangeSet,
		window: number,
		minedBy: string | undefined,
	): void {
		const newest = sealed[sealed.length - 1];
		if (newest !== undefined && newest.number === number) {
			// The block there is now, whose transactions are the newer ones. The merge
			// takes `changes` apart, and `transactions` may be it.
			newest.transactions = copyChangeSet(transactions);
			newest.engine = minedBy;
			mergeChangeSetOlderWins(newest.changes, changes);
		} else sealed.push({number, changes, transactions, engine: minedBy});
		const oldestKept = latestNumber - window;
		let drop = 0;
		while (drop < sealed.length && sealed[drop].number <= oldestKept) drop++;
		if (drop > 0) sealed.splice(0, drop);
	}

	/**
	 * Mine what is queued, and can run. Whoever calls `mine()` under manual mining hears of
	 * an engine that failed on one of them. A timer has nobody to tell.
	 */
	async function mineBlock(fails = (_: SubmittedTx) => !automine && !hasTimer) {
		const batch = pending.splice(0, pending.length);
		return executeAndMine(batch, {fromQueue: true, fails});
	}

	function sayDropped(one: SubmittedTx, error: unknown): void {
		console.warn(
			`webevm: the queued transaction ${txHashOf(one.tx)} cannot be mined and is dropped: ${(error as Error).message}`,
		);
	}

	/**
	 * `evm_setAutomine`: what waits, and can run, is mined as soon as it is turned on. When
	 * none can, there is no block, and those it would have dropped are dropped all the same:
	 * nothing may mine for long, and nobody would hear of them.
	 */
	async function setAutomine(on: boolean): Promise<void> {
		const was = automine;
		automine = on;
		if (!on) return;
		try {
			const dropped = new Map<SubmittedTx, unknown>();
			for (const one of pending) {
				try {
					await refuseIfSenderCannotSend(one);
				} catch (e) {
					if (!(e instanceof RpcError)) throw new Broken('this request', e);
					if (!e.message.startsWith('nonce too high')) dropped.set(one, e);
					continue; // no block for this one alone
				}
				await mineBlock();
				return;
			}
			for (const [one, error] of dropped) {
				pending.splice(pending.indexOf(one), 1);
				sayDropped(one, error);
			}
		} catch (e) {
			automine = was; // a request that fails turns nothing on
			throw e;
		}
	}

	/**
	 * Run `read` on the state the queued transactions will leave, and on the block they
	 * will be in, then put everything back. A transaction sent now is mined after them
	 * and in that block, so a gas limit measured without them, or at the time and number
	 * of the head, can be too low for it. The time is the one a block mined now would
	 * have, as on anvil and Hardhat; an estimate also allows for a later one
	 * ({@link laterThan}).
	 */
	async function afterQueued<T>(
		read: (block: Block) => Promise<T>,
	): Promise<T> {
		return pending.length === 0 ? read(nextBlock()) : rehearse(pending, read);
	}

	/** What {@link rehearse} says of the transaction it judges. */
	interface Verdict {
		runs?: true;
		refusal?: unknown;
		/** The engine failed on another one, which mining will drop. */
		anotherBreaks?: true;
	}

	/**
	 * Run `queued` as the next block will, `read` what that leaves, and put everything
	 * back. `judged` is judged at its turn and not executed: `verdict` says whether it
	 * could run, or why not, and has neither when it still waits for an earlier nonce.
	 */
	async function rehearse<T>(
		queued: readonly SubmittedTx[],
		read: (block: Block, verdict: Verdict) => Promise<T>,
		judged?: SubmittedTx,
	): Promise<T> {
		const block = nextBlock();
		const verdict: Verdict = {};
		const {depth} = sm;
		await sm.checkpoint();
		try {
			await runQueued(
				queued,
				async (one) => {
					if (one === judged) {
						verdict.runs = true;
						return;
					}
					await transact(one, block);
				},
				(one, error) => {
					// The mining that meets the others says so.
					if (one === judged) verdict.refusal = error;
					else if (error instanceof Broken) verdict.anotherBreaks = true;
				},
			);
			return await read(block, verdict);
		} finally {
			sm.revertTo(depth);
		}
	}

	/**
	 * Decode a raw tx AND DECIDE ITS SENDER, once. When `claimedFrom` is supplied
	 * (the `evm_*As` methods, `senderMode:'trusted'` only) we SKIP ecrecover and take
	 * the caller-supplied address as the sender; otherwise we recover it, as a real
	 * node does.
	 *
	 * THE SENDER IS A VALUE FROM HERE ON. It travels with the transaction (see
	 * {@link SubmittedTx}) to the receipt's `from` and across the engine seam as
	 * `TransactionRequest.sender`, so exactly ONE place in the node answers "who sent
	 * this" and no engine is trusted to answer it again. Recovery is therefore EAGER
	 * (at submit, not at mine): a transaction whose signature cannot be recovered is
	 * rejected by the `eth_sendRawTransaction*` call that submitted it rather than by
	 * a later `mine()`, which is where a `'recover'` node would have failed anyway.
	 *
	 * WHAT THIS PRIMITIVE IS: "execute this tx as this sender, do not recover".
	 * That is all. It is deliberately NOT an impersonation feature — impersonation
	 * (an address registry + unsigned `eth_sendTransaction`, anvil/hardhat style) is
	 * account POLICY, and this package has no accounts by design. Two DIFFERENT
	 * callers want this one primitive:
	 *
	 *   (a) A NORMAL, genuinely-signed tx that just wants to bypass a redundant
	 *       ecrecover. The client signed it, so it already knows the sender;
	 *       re-deriving it on a local chain is pure waste. The signature is REAL,
	 *       merely unverified.
	 *   (b) A HIGHER LAYER implementing impersonation on top: it has no key, so it
	 *       FABRICATES a signature, serialises the tx, and passes the claimed
	 *       sender. Only the check of a sender that holds code needs to know that
	 *       happened, and reads it off the signature ({@link isImpersonated}).
	 *
	 * WHY it is worth a cheat method: ecrecover is a FIXED cost per tx and it is the
	 * single dominant cost of a small one. Measured 2026-08-11
	 * (`docs/spikes/sender-recovery-uses-the-engines-ecrecover/measurements.md`) at
	 * ~6.2x on the isolated transaction path (2.09 -> 0.33 ms/tx, signing outside the
	 * window) and ~3.6x end-to-end through a viem-style client (2.37 -> 0.66 ms/tx;
	 * the residual is the CLIENT's own signing, which only case (b) avoids). Gas and
	 * status are byte-identical either way.
	 *
	 * THE GAP DEPENDS ON THE ENGINE NOW, and it has NARROWED. With an engine that
	 * brings its own secp256k1 (`Engine.ecrecover` in ./types.ts —
	 * `webevm/revm` does, at zero additional bytes) the recovery itself is
	 * ~4.3x cheaper, so `'recover'` costs 0.65 ms/tx isolated instead of 2.02 and the
	 * ratio falls to ~2.8x (~1.8x end to end). It stays worth having; it has stopped
	 * being the dominant lever. The figures this paragraph used to carry (~13x, ~2.3x)
	 * were measured on `runTx` in isolation before the storage re-layer of ADR 0009,
	 * and had drifted by roughly half — not because recovery got slower, but because
	 * everything around it got faster.
	 *
	 * HOW: the claimed address becomes this transaction's sender, full stop — nothing
	 * on the transaction is touched. Everything else about it stays REAL — same wire
	 * bytes, same `tx.hash()`, same signature on the wire — so receipts, block
	 * contents and `eth_getTransactionByHash` are unchanged. The ONLY thing dropped is
	 * the proof that the signer authorised this sender.
	 *
	 * IT USED TO SHADOW `tx.getSenderAddress()` on the parsed instance, because
	 * `runTx` reads the sender through exactly that one call. That worked only while
	 * the node itself ran `runTx`: once transactions cross the engine seam, a pinned
	 * method is an undocumented convention an engine has to interrogate the same way,
	 * and an engine recovering its own sender would silently execute as the SIGNER —
	 * charging that account, advancing its nonce, returning a plausible receipt. So
	 * the sender is data now, and the shadowing is gone rather than kept as a second
	 * mechanism saying the same thing.
	 *
	 * ---- CALLER CONTRACT, case (b) / fabricated signatures ONLY ----
	 *
	 * 1. TX BYTES MUST BE UNIQUE PER SENDER. `from` is NOT part of a transaction —
	 *    it is the OUTPUT of recovery — so the hash is computed from the bytes
	 *    alone. Two fabricated txs with the same dummy signature, nonce, `to` and
	 *    data produce the SAME hash even for different claimed senders, and would
	 *    silently overwrite each other in the receipt/tx maps. Derive the dummy `r`
	 *    from the sender address (or otherwise vary the bytes per sender). anvil hit
	 *    exactly this and fixed it by folding the sender into hash computation
	 *    (foundry #4210). Genuinely-signed txs — case (a) — are unaffected: real
	 *    signatures already differ per signer.
	 *
	 * 2. FABRICATED TXS ARE NOT PORTABLE TO A `'recover'` NODE. `dumpState` stores
	 *    each tx's raw bytes, so a dump containing fabricated signatures carries txs
	 *    no authenticated node could ever validate. Fine for a local chain; do not
	 *    treat such a dump as a replayable chain history. Again, case (a) dumps are
	 *    unaffected — those signatures are real.
	 *
	 * SAFETY: gated on `senderMode:'trusted'`. In the default `'recover'` mode these
	 * methods do not exist and we throw -32601 rather than silently trusting input.
	 */
	function parseTx(rawHex: unknown, claimedFrom?: unknown): SubmittedTx {
		const raw = hexToBytes(String(rawHex));
		refuseIfTypeBeforeItsFork(raw);
		refuseIfOverTransactionGasCap(raw);
		if (claimedFrom === undefined) {
			const tx = createTxFromRLP(raw, {common});
			// THE CURVE STEP, ON THE ENGINE WHEN THE ENGINE HAS ONE. The DECISION
			// (which message is signed, EIP-2's low-`s` rule, what the wire's `v`
			// means) stays here either way — see ./sender-recovery.ts, and
			// `Engine.ecrecover` in ./types.ts for why it is the seam's one optional
			// operation. With no engine ecrecover this is `@ethereumjs/tx`'s own
			// recovery, unchanged, and the two are proven to authenticate identically
			// (test/helpers/sender-recovery.ts) — on the transactions they ACCEPT and
			// on the ones they must REFUSE.
			return {tx, raw, sender: signerOf(tx)};
		}
		if (senderMode !== 'trusted') {
			throw new RpcError(
				-32601,
				"method not available: trusted-sender sends require senderMode:'trusted' " +
					'(create the node with {senderMode:"trusted"} to skip ecrecover). That mode ' +
					'TRUSTS the caller-supplied sender, so ANY caller can impersonate ANY ' +
					'address — never enable it where untrusted callers can reach the node.',
			);
		}
		// Throws on a malformed address rather than executing as someone unexpected.
		const from = createAddressFromString(String(claimedFrom));
		// The transaction is parsed FROZEN, like every other one: nothing about it is
		// rewritten to carry the claimed sender, because the sender does not live on it.
		const tx = createTxFromRLP(raw, {common});
		return {tx, raw, sender: from};
	}

	function signerOf(tx: TypedTransaction): Address {
		return engineEcrecover
			? recoverSender(tx, common, engineEcrecover)
			: tx.getSenderAddress();
	}

	function refuseIfTypeBeforeItsFork(raw: Uint8Array): void {
		// A TYPE-4 (EIP-7702) TRANSACTION ON A FORK BEFORE PRAGUE is refused in
		// geth's words rather than reaching the caller as `@ethereumjs/tx`'s own
		// "EIP-7702 not enabled on Common", with no RPC code. Same reason, and same
		// place, as the cap refusal below: the parser throws before the node holds a
		// transaction it could refuse in its own voice.
		if (raw[0] === 4 && !common.isActivatedEIP(7702))
			throw new RpcError(
				-32000,
				`transaction type not supported: a type-4 (EIP-7702) transaction needs Prague or later, ` +
					`and this node runs '${hardfork}'. Create the node with hardfork: 'prague' or later to send one.`,
			);
	}

	/**
	 * REFUSE A TRANSACTION ABOVE EIP-7825's PER-TRANSACTION GAS CAP (Osaka on),
	 * in geth's words, from its WIRE BYTES, before it is parsed.
	 *
	 * WHY BEFORE PARSING. `@ethereumjs/tx` enforces the cap in its constructor, so
	 * a transaction above it never becomes a `TypedTransaction` the other refusals
	 * could read: it would reach the caller as that library's own exception, with
	 * no RPC error code and no mention of the node, which is the failure the
	 * sibling refusals below exist to remove. So the gas limit is read off the RLP
	 * here (the one field this needs, at its position for each envelope) and a
	 * transaction over the cap is refused as a `-32000` naming both numbers. The
	 * parser's own check stays as the backstop underneath, and revm's
	 * `TxGasLimitGreaterThanCap` under that.
	 *
	 * A MALFORMED ENVELOPE IS LEFT TO THE PARSER: this reads only what it can read,
	 * and anything it cannot decode falls through to `createTxFromRLP`, whose error
	 * is the one such bytes have always produced.
	 */
	function refuseIfOverTransactionGasCap(raw: Uint8Array): void {
		const gasLimit = wireGasLimit(raw);
		if (gasLimit !== undefined) refuseGasLimitOverTheCap(gasLimit);
	}

	/**
	 * The EIP-7825 refusal itself, for a gas limit the node already holds as a
	 * number: a raw transaction's (above) and the `gas` a caller hands
	 * `eth_fillTransaction`, which would otherwise reach `createTx` and come back
	 * as that library's own exception rather than an RPC error.
	 */
	function refuseGasLimitOverTheCap(gasLimit: bigint): void {
		const cap = transactionGasLimitCap(common);
		if (cap === undefined || gasLimit <= cap) return;
		throw new RpcError(
			-32000,
			`transaction gas limit too high (cap: ${cap}, tx: ${gasLimit}). ` +
				`From Osaka on, EIP-7825 caps the gas limit of a single transaction at ${cap}, whatever the block gas limit is, ` +
				`so this transaction is REFUSED rather than mined. Sign it again with a gas limit of at most ${cap}; ` +
				`eth_estimateGas never recommends more. To run without the cap, create the node with hardfork: 'prague'.`,
		);
	}

	/**
	 * REFUSE A TRANSACTION NO BLOCK THIS NODE BUILDS COULD CONTAIN, in the node's
	 * own words, before any engine sees it.
	 *
	 * WHY THE NODE SAYS IT AND NOT THE ENGINE. Both engines enforce this rule
	 * themselves now that the default engine no longer skips it (see ./engine.ts),
	 * and NEITHER can say it legibly: `@ethereumjs/vm` says "tx has a higher gas
	 * limit than the block" and revm says `Transaction(CallerGasLimitMoreThanBlock)`.
	 * Neither carries a number, and above all neither mentions `blockGasLimit`, the
	 * knob that lifts it, which only the node knows about. The block is the NODE's
	 * half of the seam on every engine (it builds it, it configures its gas limit),
	 * so "does this transaction fit in a block I will build" is the node's question
	 * to answer, and answering it here is what makes the refusal IDENTICAL on both
	 * engines rather than merely present on both. The engines' own checks stay as
	 * the backstop underneath: this is the same rule (`tx.gasLimit >
	 * block.header.gasLimit`, per transaction, not cumulative), so a transaction
	 * that passes here passes there.
	 *
	 * WHY AT SUBMIT rather than at mine: the same reason sender recovery is eager
	 * (see {@link parseTx}). The transaction is rejected by the
	 * `eth_sendRawTransaction*` call that submitted it, rather than sitting in
	 * `pending` and taking a whole later `mine()` batch down with it. Nothing about
	 * the answer changes with time: every block this node builds has the same
	 * {@link minedBlockGasLimit}.
	 */
	function refuseIfOverBlockGasLimit(tx: TypedTransaction): void {
		const gasLimit = (tx as any).gasLimit as bigint;
		if (gasLimit <= minedBlockGasLimit) return;
		// -32000 (the JSON-RPC server-error range geth uses for a transaction its
		// pool refuses) rather than 3 `execution reverted`: nothing executed, and a
		// client that reads a revert here would look for return data that does not
		// exist.
		throw new RpcError(
			-32000,
			`transaction gas limit ${gasLimit} exceeds the block gas limit ${minedBlockGasLimit}, so no block this node builds could contain it. ` +
				`It is REFUSED rather than mined against a limit the block does not have (a real node refuses it too, and this node's other EVM engine always did). ` +
				`To allow it, raise the limit: createNode({blockGasLimit: ${gasLimit}n}). The default is 30000000n, or blockEnv.gasLimit if you set the block environment explicitly. ` +
				`The block then really is that large: GASLIMIT reports the configured value to a contract, and eth_getBlockByNumber reports it too.`,
		);
	}

	/**
	 * REFUSE A TRANSACTION THE SENDER'S OWN ACCOUNT FORBIDS — a replay, a nonce this
	 * node will never reach, or a bill the sender cannot cover — in the node's own
	 * words, before the engine sees it.
	 *
	 * WHY THE NODE SAYS IT AND NOT THE ENGINE, which is the same argument
	 * {@link refuseIfOverBlockGasLimit} makes and the reason this sits beside it.
	 * Both engines enforce these rules already, and neither can say them in a
	 * way a client can use: `@ethereumjs/vm` answers a replay with `the tx doesn't
	 * have the correct nonce. account has nonce of: 1 tx has nonce of: 0` followed
	 * by a dump of the whole block and transaction, and revm answers it with
	 * `Transaction(NonceTooLow { tx: 0, state: 1 })`. Same node, same transaction,
	 * two unrelated sentences — and the revm one is a wasm-shaped string arriving
	 * where a client expects prose, the transaction-path twin of the mistake
	 * recorded in the `rejectionMessage` JSDoc of ./wasm-engine.ts. The node owns the
	 * STATE on every engine (ADR 0010) and it owns the transaction's parsing, so
	 * "may this sender send this transaction now" is the node's question, and
	 * answering it here is what makes the refusal IDENTICAL across engines rather
	 * than merely present on both. The engines' own checks stay as the backstop
	 * underneath: these are the same rules, so a transaction that passes here
	 * passes there.
	 *
	 * IT ALSO FIXES THE ORDER, which no engine agrees about: a transaction that is
	 * both replayed and unaffordable is reported as a nonce failure by geth and by
	 * this node, and could be reported as either by an engine. One order here means
	 * one answer whatever is installed.
	 *
	 * WHY AT MINE-TIME rather than at submit, unlike its siblings: these answers
	 * CHANGE WITH TIME. When transactions wait for a block, a consumer submits nonce 0 and
	 * nonce 1 back to back, and at submit the second is a nonce this node has not
	 * reached; by the time the batch is mined, the first has advanced it. The same
	 * goes for the money. So the reading is taken at the last possible moment —
	 * immediately before the engine would execute it — against the state the
	 * transaction is actually about to run on. Then it is ALSO taken
	 * at submit, for what can be told then: see {@link refuseIfItWouldBeDropped}.
	 *
	 * THE VOCABULARY IS geth's leading clause (`nonce too low` / `nonce too high` /
	 * `insufficient funds for gas * price + value`), because a client already knows
	 * it: viem maps those phrases onto typed errors. Inventing a private dialect for
	 * rules the whole ecosystem already names would cost every consumer a
	 * translation and buy nothing. What follows the clause is this node's own
	 * honest-edge half — what happened and what to do about it — including the one
	 * thing a real node would NOT say: that there is no mempool here, so a
	 * too-high nonce is refused rather than queued.
	 */
	async function refuseIfSenderCannotSend(
		submitted: SubmittedTx,
	): Promise<void> {
		const {tx, sender} = submitted;
		// ONE READ of the sender's account, for every rule: a missing account is a
		// sender at nonce 0 holding nothing, which is exactly how every other read on
		// this node reports it (`eth_getTransactionCount`, `eth_getBalance`).
		const account = await sm.getAccount(sender);
		refuseIfNonceUsed(tx, sender, account);
		const stateNonce = account?.nonce ?? 0n;
		const txNonce = tx.nonce;
		const address = sender.toString();
		if (txNonce > stateNonce) {
			throw new RpcError(
				-32000,
				`nonce too high: address ${address}, tx: ${txNonce}, state: ${stateNonce}. ` +
					`This node has NO MEMPOOL, so a transaction that is not executable NOW is ` +
					`refused rather than queued until the gap is filled: waiting will not mine ` +
					`it. Send the missing transactions first, or sign this one with nonce ` +
					`${stateNonce} — eth_getTransactionCount reports the sender's next nonce.`,
			);
		}
		await refuseIfSenderIsContract(submitted, account);
		refuseIfSenderCannotPay(tx, sender, account);
	}

	function refuseIfNonceUsed(
		tx: TypedTransaction,
		sender: Address,
		account: Account | undefined,
	): void {
		const stateNonce = account?.nonce ?? 0n;
		if (tx.nonce >= stateNonce) return;
		throw new RpcError(
			-32000,
			`nonce too low: address ${sender.toString()}, tx: ${tx.nonce}, state: ${stateNonce}. ` +
				`The sender has already used that nonce, so this transaction is a REPLAY ` +
				`and is REFUSED rather than mined a second time. Sign it again with nonce ` +
				`${stateNonce}: eth_getTransactionCount reports the sender's next nonce.`,
		);
	}

	/**
	 * Whether the caller of an `evm_*As` method claims a sender that did not sign. That
	 * is impersonation, where the other use of those methods only skips a recovery
	 * (ADR 0002), so the signature is what tells them apart. It costs the recovery, so
	 * it is only asked for a sender that holds code.
	 */
	function isImpersonated({tx, sender}: SubmittedTx): boolean {
		try {
			return !signerOf(tx).equals(sender);
		} catch {
			return true; // a fabricated signature may recover to nobody
		}
	}

	/** EIP-3607, which both engines enforce, each in its own words. */
	async function refuseIfSenderIsContract(
		submitted: SubmittedTx,
		account: Account | undefined,
	): Promise<void> {
		if (!account?.isContract()) return;
		const {sender} = submitted;
		const code = await sm.getCode(sender);
		if (equalsBytes(code.subarray(0, 3), DELEGATION_PREFIX)) return;
		if (isImpersonated(submitted)) return;
		throw new RpcError(
			-32000,
			`sender not an eoa: address ${sender.toString()} holds code, and EIP-3607 ` +
				`lets no contract send a transaction signed with its key. Only one that its ` +
				`sender did not sign (impersonation) may.`,
		);
	}

	function refuseIfSenderCannotPay(
		tx: TypedTransaction,
		sender: Address,
		account: Account | undefined,
	): void {
		const balance = account?.balance ?? 0n;
		const upfront = upfrontCost(tx);
		if (balance >= upfront) return;
		throw new RpcError(
			-32000,
			`insufficient funds for gas * price + value: address ${sender.toString()} have ` +
				`${balance} want ${upfront}. The sender must be able to pay for its WHOLE ` +
				`gas limit at the maximum fee it offered, plus the value it sends, BEFORE ` +
				`the transaction runs, even though it is charged less than that once the ` +
				`gas it really used is known. Lower the value, the gas limit or ` +
				`maxFeePerGas, or fund the sender.`,
		);
	}

	/**
	 * REFUSE AT SUBMIT what a queue would drop when it is mined: nobody is told why
	 * then, so the client would wait for ever for a hash that never gets mined
	 * (ADR 0022).
	 *
	 * Only what can be told now. The money is the head's, for this transaction alone:
	 * several that are affordable one by one and not together are all accepted, as on
	 * anvil and Hardhat, since what the first ones really cost is not known yet. When
	 * the head has too little, the queue may hold the transfer that funds the sender, so
	 * it is rehearsed with this transaction in it (`queued`), where the timer will meet it.
	 * anvil and Hardhat refuse that one, but this node has always mined it.
	 *
	 * One whose nonce is ahead waits, but not without the money: nothing says it will
	 * ever come, and anvil and Hardhat refuse it too.
	 */
	async function refuseIfItWouldBeDropped(
		submitted: SubmittedTx,
		queued: readonly SubmittedTx[],
	): Promise<void> {
		const {tx, sender} = submitted;
		const account = await sm.getAccount(sender);
		refuseIfNonceUsed(tx, sender, account);
		await refuseIfSenderIsContract(submitted, account);
		const canPay = (from: Account | undefined) =>
			(from?.balance ?? 0n) >= upfrontCost(tx);
		if (canPay(account)) return;
		const funded =
			queued.length > 1 &&
			(await pureRead(() =>
				rehearse(
					queued,
					async (_, {runs, refusal}) =>
						refusal === undefined &&
						(runs === true || canPay(await sm.getAccount(sender))),
					submitted,
				),
			));
		if (!funded) refuseIfSenderCannotPay(tx, sender, account);
	}

	/**
	 * Why `submitted` cannot run in a block mined now from `queued`, which has it, and
	 * whether it `waits`: a later block may run it. Undefined too when an earlier one
	 * breaks the engine: mining drops that one, which would otherwise be counted, and
	 * refuse this one, for ever.
	 */
	async function refusalAtItsTurn(
		submitted: SubmittedTx,
		queued: readonly SubmittedTx[],
	): Promise<{error: Error; waits: boolean} | undefined> {
		let waits = true;
		try {
			await pureRead(() =>
				rehearse(
					queued,
					async (_, {runs, refusal, anotherBreaks}) => {
						if (runs || anotherBreaks) return;
						if (refusal === undefined)
							return refuseIfSenderCannotSend(submitted);
						waits = false;
						throw refusal;
					},
					submitted,
				),
			);
			return undefined;
		} catch (e) {
			const error = e instanceof RpcError ? e : new Broken('this request', e);
			return {error, waits};
		}
	}

	/** For who sent again, and waits for the receipt of, one that waits for a nonce. */
	function stillWaits(e: Error): Error {
		// What a nonce too high goes on to say, sign it with another nonce, would run it twice.
		const why = e.message.startsWith('nonce too high')
			? e.message.slice(0, e.message.indexOf('. ') + 1)
			: e.message;
		return new RpcError(
			-32000,
			`${why} It was sent before, and still waits: it is mined once it can run, so do not sign it again with another nonce.`,
		);
	}

	/**
	 * REFUSE A TRANSACTION THAT OFFERS LESS THAN THE BASE FEE. At submit, whatever the
	 * mining: the base fee of this node never moves, so no block it builds could ever
	 * contain it.
	 */
	function refuseIfBelowBaseFee(tx: TypedTransaction, sender: Address): void {
		const cap = feeCap(tx);
		if (cap >= minedBaseFee) return;
		throw new RpcError(
			-32000,
			`max fee per gas less than block base fee: address ${sender.toString()}, ` +
				`maxFeePerGas: ${cap}, baseFee: ${minedBaseFee}. The base fee of this node ` +
				`never changes, so waiting will not mine it. Sign it again with a ` +
				`maxFeePerGas (or gasPrice) of at least ${minedBaseFee}.`,
		);
	}

	/**
	 * REFUSE A TRANSACTION THAT COULD NOT REACH ITS FIRST OPCODE, in the node's own
	 * words, before any engine sees it.
	 *
	 * One of the refusals a transaction earns ON ITS OWN, which is why it sits beside
	 * {@link refuseIfOverBlockGasLimit} and at the same moment: both read the
	 * transaction and nothing else, so neither answer can change while the transaction
	 * waits in `pending`, and refusing eagerly means the
	 * `eth_sendRawTransaction*` call that submitted it is the one that fails. The
	 * two that DO depend on the chain's state — the nonce and the money — are
	 * checked at the last possible moment instead, in {@link refuseIfSenderCannotSend}.
	 *
	 * THE FLOOR IS THE TRANSACTION'S OWN `getIntrinsicGas()`, NOT the shared
	 * `intrinsicGas()` of ./intrinsic-gas.ts, and the difference is load-bearing:
	 * the shared formula has no ACCESS-LIST term, because an `eth_call` carries no
	 * access list, so it is 6,200 gas short for a type-1 transaction naming one
	 * address and two keys. Both engines charge the access list, so a check built on
	 * the shared formula would wave such a transaction through and let the engine
	 * refuse it in its own vocabulary — the exact divergence this refusal exists to
	 * remove. Measured, on four transaction shapes and against BOTH engines' actual
	 * floors, in
	 * `docs/spikes/replayed-and-invalid-transactions-are-rejected-as-the-nodes-own-errors/measurements.md`.
	 * The two figures answer two different questions and both are the node's: what a
	 * READ must be budgeted (and an engine's execution gas topped up by), versus what
	 * a TRANSACTION must be able to pay before it starts.
	 */
	function refuseIfBelowIntrinsicGas(tx: TypedTransaction): void {
		const gasLimit = tx.gasLimit;
		const minimum = tx.getIntrinsicGas();
		// EIP-7623 (Prague on): the calldata floor is a SECOND lower bound on the
		// limit, independent of the intrinsic one (`max(intrinsic, floor)` is what
		// `runTx` validates against, and revm refuses with `GasFloorMoreThanGasLimit`).
		// Checked AFTER the intrinsic bound so a limit below both is reported in the
		// vocabulary it has always been, and in geth's words for the floor itself.
		const floor = calldataFloorGas(tx.data, common);
		if (gasLimit >= minimum && gasLimit < floor) {
			throw new RpcError(
				-32000,
				`insufficient gas for floor data gas cost: have ${gasLimit}, want ${floor}. ` +
					`From Prague on, EIP-7623 makes a transaction pay at least 21000 plus 10 gas per calldata token ` +
					`(a zero byte is one token, a non-zero byte four), whatever it executes, so a gas limit below that ` +
					`could not be charged and no block this node builds could contain it. Raise the gas limit to at least ` +
					`${floor}; eth_estimateGas never recommends less.`,
			);
		}
		if (gasLimit >= minimum) return;
		throw new RpcError(
			-32000,
			`intrinsic gas too low: have ${gasLimit}, want ${minimum}. ` +
				`A transaction pays a 21000 base plus its calldata (and its access list, and ` +
				`32000 more to create a contract) before its first opcode runs, so this gas ` +
				`limit could not start it and no block this node builds could contain it. ` +
				`Raise the gas limit to at least ${minimum} — eth_estimateGas reports what a ` +
				`transaction needs, given the same calldata AND the same access list, which ` +
				`it charges too.`,
		);
	}

	/**
	 * REFUSE A REPLACEMENT THAT DOES NOT PAY MORE: 10% on both the fee cap and the tip,
	 * rounded up, a legacy price being both. That is Hardhat's rule, and geth's but for
	 * a wei (it rounds down, and wants each to be higher even from zero). anvil takes any
	 * higher cap, so a wallet that passes there may be refused by a real node, which a
	 * local one should tell it first.
	 */
	function refuseIfUnderpriced(tx: TypedTransaction, first: SubmittedTx): void {
		const raised = (fee: bigint) => (fee * 110n + 99n) / 100n;
		const cap = raised(feeCap(first.tx));
		const tip = raised(tipCap(first.tx));
		if (feeCap(tx) >= cap && tipCap(tx) >= tip) return;
		throw new RpcError(
			-32000,
			`replacement transaction underpriced: ${txHashOf(first.tx)} waits with nonce ` +
				`${tx.nonce} of ${first.sender.toString()}. To replace it, raise both fees by ` +
				`10%: a maxFeePerGas of at least ${cap} and a maxPriorityFeePerGas of at least ` +
				`${tip} (or a gasPrice of at least ${cap > tip ? cap : tip}).`,
		);
	}

	/** Queue-or-execute a submitted tx; returns the hash, or the receipt if `sync`. */
	async function submit(
		incoming: SubmittedTx,
		sync: boolean,
	): Promise<unknown> {
		// The one waiting with its sender and nonce, which it replaces, in its place.
		const first = pending.find(
			({tx, sender}) =>
				tx.nonce === incoming.tx.nonce && sender.equals(incoming.sender),
		);
		// Sent again while it waits, as a client that heard no answer does: it was accepted.
		const again =
			first !== undefined && txHashOf(first.tx) === txHashOf(incoming.tx);
		const submitted = again ? first : incoming;
		refuseIfOverBlockGasLimit(submitted.tx);
		refuseIfBelowIntrinsicGas(submitted.tx);
		refuseIfBelowBaseFee(submitted.tx, submitted.sender);
		const queued =
			first === undefined
				? [...pending, submitted]
				: pending.map((one) => (one === first ? submitted : one));
		// Said now: what a queue drops, only the console hears of.
		if (automine) {
			// Judged at its turn: what waits, and can run, runs before it.
			const refusal =
				pending.length > 0 && (await refusalAtItsTurn(submitted, queued));
			if (refusal) {
				if (!again) throw refusal.error;
				if (!refusal.waits) {
					// The next block would drop it, and there may be none: its sender hears it now.
					pending.splice(pending.indexOf(submitted), 1);
					throw refusal.error;
				}
				// It was accepted, and waits.
				if (!sync) return txHashOf(submitted.tx);
				throw stillWaits(refusal.error);
			}
		} else if (!again) await refuseIfItWouldBeDropped(submitted, queued);
		if (first !== undefined && !again) refuseIfUnderpriced(submitted.tx, first);
		const h = txHashOf(submitted.tx);
		if (automine && pending.length === 0) {
			await executeAndMine([submitted]);
		} else {
			// (Under automine the queue holds what waits for a nonce, and may run after this.)
			pending.splice(0, pending.length, ...queued);
			if (sync || automine) {
				refusals.delete(submitted); // from a block an `evm_revert` took back
				try {
					// This call hears of its own, and of all under manual mining.
					await mineBlock(
						(one) => one === submitted || (!automine && !hasTimer),
					);
				} catch (e) {
					// Another one failed the block, and those that wait are back in the queue.
					// This call did not send its own: what waited before it still waits.
					const waits = pending.indexOf(submitted);
					if (waits !== -1) {
						pending.splice(waits, 1, ...(first === undefined ? [] : [first]));
						if (!again)
							(e as Error).message +=
								' The one this call sent does not wait: send it again.';
					} else if (refusals.has(submitted)) {
						const replaced = first !== undefined && !again;
						if (replaced) pending.unshift(first);
						const said = e as Error;
						if (!said.message.includes(h))
							// The block failed on another one, and this one was refused before that.
							said.message += ` The one this call sent was refused: ${(refusals.get(submitted) as Error).message}`;
						else if (replaced)
							said.message = said.message.replace(
								'and its nonce can be used again',
								'and the one it was to replace waits again',
							);
					}
					throw e;
				}
				// A queue leaves out what cannot run, and this caller hears why.
				if (refusals.has(submitted)) {
					// The one it replaced was accepted: it is for the next block to judge.
					if (first !== undefined && !again) pending.unshift(first);
					throw refusals.get(submitted);
				}
				const waits = pending.indexOf(submitted);
				if (waits !== -1) {
					// What waited before this call still waits: this one, sent again, or the one
					// it replaced.
					pending.splice(waits, 1, ...(first === undefined ? [] : [first]));
					if (!again || sync)
						await refuseIfSenderCannotSend(submitted).catch((e) => {
							throw again ? stillWaits(e) : e;
						});
				}
			}
		}
		if (!sync) return h;
		const r = receipts.get(h);
		return r ? receiptToRpc(r) : null;
	}

	/**
	 * The nonce `address` sends with next: its account nonce, advanced past each
	 * CONTIGUOUS queued transaction of its own (under automine only one that
	 * waited when it was turned on). Contiguous, as geth counts it: a queued
	 * nonce beyond a gap does not advance it, because that transaction will not
	 * execute until the gap is filled.
	 */
	async function pendingNonce(address: Address): Promise<bigint> {
		let n = (await sm.getAccount(address))?.nonce ?? 0n;
		const queued = new Set<bigint>();
		for (const q of pending)
			if (q.sender.equals(address)) queued.add(q.tx.nonce);
		while (queued.has(n)) n++;
		return n;
	}

	// ---------- block lookup helpers ----------
	/**
	 * A block TAG or NUMBER as a block number. A string that is neither is a
	 * -32602, not a JavaScript `SyntaxError` escaping from `BigInt` (which is what
	 * `eth_getBlockByNumber('yesterday')` used to throw), and not a silent `latest`.
	 */
	function resolveBlockTag(tag: unknown): number {
		if (
			tag === 'latest' ||
			tag === 'pending' ||
			tag === 'safe' ||
			tag === 'finalized' ||
			tag == null
		)
			return latestNumber;
		if (tag === 'earliest') return 0;
		// A 32-byte hex string is a block HASH, which this parameter does not take:
		// read as a number it would be ~1e76 and look like "far above the head".
		if (typeof tag === 'string' && /^0x[0-9a-fA-F]{64}$/.test(tag))
			throw new RpcError(
				-32602,
				`invalid block parameter: ${tag} is a block hash, and this parameter takes a block number or tag.`,
			);
		if (typeof tag === 'string' && /^0x[0-9a-fA-F]+$/.test(tag))
			return Number(BigInt(tag));
		if (typeof tag === 'number' && Number.isSafeInteger(tag) && tag >= 0)
			return tag;
		throw new RpcError(
			-32602,
			`invalid block parameter: ${JSON.stringify(tag)}. Expected a block tag (latest, pending, safe, finalized, earliest) or a hex block number.`,
		);
	}

	/**
	 * THE GATE FOR EVERY STATE READ AT A BLOCK: `undefined` when the parameter
	 * names the head (read or execute live), the block number K when it names a
	 * block in the `stateHistory` window (served from the undo log), and a refusal
	 * otherwise. Every method that reads STATE at a block (`eth_call`,
	 * `eth_estimateGas`, `eth_getBalance`, `eth_getCode`, `eth_getStorageAt`,
	 * `eth_getTransactionCount`) calls this with its block parameter BEFORE
	 * touching state.
	 *
	 * ## Why this exists
	 *
	 * Those methods used to ignore the block parameter entirely and answer from the
	 * live state, while `eth_getLogs` and `eth_getBlockByNumber` honoured theirs. A
	 * client that pins a PAIR of reads to one block so they describe the same moment
	 * (logs up to block N, and a view call at block N) got logs as of N and storage
	 * as of the head: a position whose move it could not find, with no error. That is
	 * a different answer from every other node, delivered silently, which is the one
	 * outcome that is not acceptable. (This gate was `requireHeadState` while the
	 * node served the head only.)
	 *
	 * ## What the node holds: the head, plus an OPT-IN undo log
	 *
	 * This node holds ONE state: the live one. On every node the
	 * state manager's checkpoint/overlay stack is the journal of the execution in
	 * flight, not a history of blocks. Without `stateHistory` nothing of block N
	 * survives the mining of N+1, and the honest answer to "what was the state at
	 * N" is "not available here".
	 *
	 * WITH `stateHistory: {blocks: N}` the node keeps, per mined block, the value
	 * every key the block changed had BEFORE it (the sealed change sets, an undo
	 * log over the one flat state; see
	 * `docs/adr/0013-bounded-state-history-is-an-undo-log-over-the-flat-state.md`).
	 * The four POINT reads at a block K in the window are answered from it by
	 * {@link historicalValue} with no state manager involvement and no checkpoint.
	 * `eth_call` and `eth_estimateGas` at K EXECUTE: the same records, as K's
	 * state, are written into a checkpoint the request opens and reverts
	 * ({@link historicalEntries}, {@link withStateEntries}), and the engine runs
	 * with K's stored `Block`. That SUPERSEDES the reasoning this comment used to
	 * give for refusing all history (retained copies, or swapping a shared state
	 * manager's root under a read): an undo log needs neither.
	 *
	 * ## What is served, and what is refused
	 *
	 *  - SERVED: `latest`, `pending`, `safe`, `finalized`, an absent parameter, and a
	 *    number, hash or EIP-1898 `{blockNumber}` / `{blockHash}` object that names
	 *    the HEAD block. Pinning to the block you just read is the common case and it
	 *    is almost always the head, so it must keep working. (`pending` is the head
	 *    because without automine the queued transactions have not
	 *    executed yet; the exceptions are the estimates, which run them first and
	 *    are measured in the next block (`afterQueued`), and `eth_getTransactionCount`, which adds the sender's queued
	 *    transactions so that two sends before a mine get two nonces. `safe` and
	 *    `finalized` are the head because a local chain has no reorgs.) `earliest`
	 *    is served while block 0 is the head or in the window.
	 *  - SERVED FROM HISTORY: any block from {@link oldestServableBlock} up to the
	 *    head, named any of those ways, by all six methods.
	 *  - REFUSED, -32000 `historical state not available`: a block below the oldest
	 *    servable one (with no `stateHistory`, that is every block below the head),
	 *    with a message naming the oldest servable block and the `stateHistory`
	 *    option. The same code geth uses for pruned state (`missing trie node`).
	 *  - REFUSED, -32000 `header not found`: a number above the head, a hash no
	 *    block has (geth's exact wording for both), or a number between two blocks
	 *    of a chain whose numbering jumps.
	 *  - REFUSED, -32602: a parameter that is not a block at all.
	 *
	 * THE STATE AT THE HEAD INCLUDES `evm_set*` CHEATS applied since it was mined,
	 * exactly as `latest` always has: those mutate live state without a block. They
	 * are in the OPEN record, which a read below the head consults after the sealed
	 * ones, so they are visible at the head and at no older block.
	 */
	function historicalBlock(
		blockParam: unknown,
		method: string,
	): number | undefined {
		const number = pinnedBlockNumber(blockParam, method);
		if (number === latestNumber) return undefined;
		const oldest = oldestServableBlock();
		if (number < oldest) throw beyondHistory(method, number, oldest);
		// Numbering has gaps only under a `blockEnv.number` that jumps; a number
		// between two blocks names no block, and is not answered as if it did.
		if (!blockStore.has(number))
			throw new RpcError(
				-32000,
				`header not found: ${method} was pinned to block ${number}, which this node never mined.`,
			);
		return number;
	}

	/**
	 * The oldest block whose state a point read can be answered at: the head
	 * without `stateHistory`; with it, `head - N`, but never below where the undo
	 * log starts ({@link historyFloor}: genesis, or the head a state was loaded at).
	 */
	function oldestServableBlock(): number {
		if (stateHistoryBlocks === undefined) return latestNumber;
		return Math.max(historyFloor, latestNumber - stateHistoryBlocks, 0);
	}

	/** The refusal for a block older than {@link oldestServableBlock}. */
	function beyondHistory(
		method: string,
		number: number,
		oldest: number,
	): RpcError {
		const holds =
			stateHistoryBlocks === undefined
				? `but the oldest block whose state this node holds is block ${oldest}, its head, because it was created without stateHistory. ` +
					`Create the node with stateHistory: {blocks: N} to keep the last N blocks readable, or pin to the head (or 'latest') instead.`
				: `but the oldest block whose state this node holds is block ${oldest} (head ${latestNumber}, stateHistory: {blocks: ${stateHistoryBlocks}}` +
					(oldest > latestNumber - stateHistoryBlocks
						? `; history starts at block ${oldest}, where this node's state was loaded`
						: '') +
					`). Pin to a block in that window, or widen stateHistory.blocks.`;
		return new RpcError(
			-32000,
			`historical state not available: ${method} was pinned to block ${number}, ${holds} ` +
				`It REFUSES rather than answer from a later state than the one you asked for; logs and blocks remain queryable at any height.`,
		);
	}

	/**
	 * THE BLOCK NUMBER a state read's block parameter names (the head for a tag),
	 * refusing what is not a block (-32602), a hash no block has and a number above
	 * the head (-32000 `header not found`).
	 */
	function pinnedBlockNumber(blockParam: unknown, method: string): number {
		if (
			blockParam == null ||
			blockParam === 'latest' ||
			blockParam === 'pending' ||
			blockParam === 'safe' ||
			blockParam === 'finalized'
		)
			return latestNumber;
		let number: number | undefined;
		let hash: string | undefined;
		if (blockParam === 'earliest') number = 0;
		else if (typeof blockParam === 'number') number = blockParam;
		else if (typeof blockParam === 'string') {
			// A 32-byte hex string is a block HASH (geth accepts it bare, EIP-1898).
			if (/^0x[0-9a-fA-F]{64}$/.test(blockParam)) hash = blockParam;
			else if (/^0x[0-9a-fA-F]+$/.test(blockParam))
				number = Number(BigInt(blockParam));
		} else if (typeof blockParam === 'object') {
			const o = blockParam as {blockNumber?: unknown; blockHash?: unknown};
			// EIP-1898: exactly one of the two. geth refuses both at once, and so
			// does this node rather than silently preferring one.
			if (o.blockHash != null && o.blockNumber != null)
				throw new RpcError(
					-32602,
					`invalid block parameter for ${method}: pass blockHash or blockNumber, not both.`,
				);
			if (typeof o.blockHash === 'string') hash = o.blockHash;
			else if (typeof o.blockNumber === 'string') {
				if (o.blockNumber === 'earliest') number = 0;
				else if (/^0x[0-9a-fA-F]+$/.test(o.blockNumber))
					number = Number(BigInt(o.blockNumber));
				else return pinnedBlockNumber(o.blockNumber, method);
			}
		}
		if (hash !== undefined) {
			const n = blockByHash.get(hash.toLowerCase());
			if (n === undefined)
				throw new RpcError(
					-32000,
					`header not found: ${method} was pinned to block hash ${hash}, which no block on this node has.`,
				);
			number = n;
		}
		// A well-formed number too large to be a safe integer names a block far
		// above the head: that is "not found", not "not a block".
		if (number !== undefined && number > Number.MAX_SAFE_INTEGER)
			number = Number.MAX_SAFE_INTEGER;
		if (number === undefined || !Number.isSafeInteger(number) || number < 0)
			throw new RpcError(
				-32602,
				`invalid block parameter for ${method}: ${JSON.stringify(blockParam)}. ` +
					`Expected a block tag (latest, pending, safe, finalized, earliest), a hex block number, a block hash, or {blockNumber}/{blockHash}.`,
			);
		if (number > latestNumber)
			throw new RpcError(
				-32000,
				`header not found: ${method} was pinned to block ${number}, but the head of this node is block ${latestNumber}.`,
			);
		return number;
	}

	/**
	 * ONE KEY'S VALUE AT THE END OF BLOCK `k` (below the head, in the window): the
	 * FIRST record naming the key among the sealed records of blocks `k+1 .. head`
	 * (oldest first), then the OPEN record (writes since the head was mined:
	 * cheats, and a batch that threw mid-block), else the live value. Each record
	 * holds a key's value from before its block, so the first one after `k` that
	 * names the key holds its value at the end of `k`; a key no record names has
	 * not changed since `k`, so its live value is its value then.
	 *
	 * A PURE LOOKUP: no state manager write, no checkpoint, and nothing an engine
	 * sees, which is why it is safe on both engines and needs nothing from the
	 * serialisation point beyond running inside it (the dispatcher does). `pick`
	 * returns `{value}` when the record names the key, `undefined` when it does
	 * not; `live` reads the head.
	 */
	async function historicalValue<T>(
		k: number,
		pick: (changes: ChangeSet) => {value: T} | undefined,
		live: () => Promise<T>,
	): Promise<T> {
		for (const record of sealed) {
			if (record.number <= k) continue;
			const hit = pick(record.changes);
			if (hit !== undefined) return hit.value;
		}
		const open = changeSets?.peekChangeSet();
		const hit = open && pick(open);
		if (hit !== undefined) return hit.value;
		return live();
	}

	/** The account at `k`, `undefined` if absent: see {@link historicalValue}. */
	function accountAt(
		k: number,
		address: Address,
	): Promise<Account | undefined> {
		const key = address.toString();
		return historicalValue(
			k,
			(cs) =>
				cs.accounts.has(key) ? {value: cs.accounts.get(key)} : undefined,
			() => sm.getAccount(address),
		);
	}

	/** The code at `k`, empty if none: see {@link historicalValue}. */
	async function codeAt(k: number, address: Address): Promise<Uint8Array> {
		const key = address.toString();
		// Its account says whether it had any: a save of 0.18 may hold code it had lost.
		const account = await accountAt(k, address);
		if (account === undefined || !account.isContract())
			return new Uint8Array(0);
		return historicalValue(
			k,
			(cs) =>
				cs.code.has(key)
					? {value: cs.code.get(key) ?? new Uint8Array(0)}
					: undefined,
			() => sm.getCode(address),
		);
	}

	/** One storage slot at `k`, empty if unset: see {@link historicalValue}. */
	function storageAt(
		k: number,
		address: Address,
		slot: Uint8Array,
	): Promise<Uint8Array> {
		const addressKey = packAddressKey(address.bytes);
		const slotKey = packSlotKey(slot);
		return historicalValue(
			k,
			(cs) => {
				const slots = cs.storage.get(addressKey);
				return slots?.has(slotKey)
					? {value: slots.get(slotKey) ?? new Uint8Array(0)}
					: undefined;
			},
			() => sm.getStorage(address, slot),
		);
	}

	/**
	 * The stored block, as `eth_getBlockByNumber` / `eth_getBlockByHash` report it.
	 *
	 * IT READS THE SERIALISED HEADER AND NOTHING ELSE, so every value below is one a
	 * dump carries, and a node reports the same block before and after a reload.
	 *
	 * `stateRoot` is the one REAL value among the roots (with `computeStateRoot: true`);
	 * `sha3Uncles`, `transactionsRoot` and `receiptsRoot` stay honest zero
	 * placeholders, named as such in the README, because this node builds no tries
	 * over its transactions or receipts. `logsBloom` used to be in that list and is
	 * not any more: it is the OR of the block's receipt blooms, so the standard
	 * pre-filter (test the header bloom, then call `eth_getLogs`) finds what is
	 * there instead of silently finding nothing.
	 */
	function blockToRpc(sb: StoredBlock, fullTx: boolean) {
		const h = sb.header;
		return {
			number: numHex(h.number),
			hash: h.hash,
			parentHash: h.parentHash,
			nonce: '0x0000000000000000',
			sha3Uncles: ZERO_HASH,
			logsBloom: h.logsBloom ?? EMPTY_LOGS_BLOOM,
			transactionsRoot: ZERO_HASH,
			stateRoot: h.stateRoot,
			receiptsRoot: ZERO_HASH,
			// A dump written before these fields existed carries neither, and absent
			// means ZERO rather than `undefined`: an old state loads into a block that
			// really had a zero coinbase, not into an RPC result missing a field.
			miner: h.miner ?? ZERO_ADDRESS,
			mixHash: h.mixHash ?? ZERO_HASH,
			difficulty: '0x0',
			totalDifficulty: '0x0',
			extraData: '0x',
			size: '0x0',
			gasLimit: h.gasLimit,
			gasUsed: h.gasUsed,
			timestamp: numHex(h.timestamp),
			baseFeePerGas: h.baseFeePerGas,
			uncles: [],
			transactions: fullTx
				? h.transactions.map((th) => txToRpc(transactions.get(th)!))
				: h.transactions,
		};
	}

	function txToRpc(
		t: ReturnType<typeof describe> &
			Partial<
				Pick<SerializedTx, 'blockHash' | 'blockNumber' | 'transactionIndex'>
			>,
	) {
		const orNull = (n?: number) => (n === undefined ? null : numHex(n));
		// The 1559 fee fields are OMITTED for a legacy transaction rather than emitted as
		// `null`, which is what geth does. The difference is not cosmetic: consumers branch with
		// `'maxFeePerGas' in tx`, so a present-but-null field sends them down the 1559 path and
		// they then blow up on `BigInt(null)`. A key that exists only when it means something
		// keeps that idiom honest.
		return {
			hash: t.hash,
			nonce: numHex(t.nonce),
			// All three are null while it waits for its block, as on every node.
			blockHash: t.blockHash ?? null,
			blockNumber: orNull(t.blockNumber),
			transactionIndex: orNull(t.transactionIndex),
			from: t.from,
			to: t.to,
			value: t.value,
			gas: t.gas,
			// What it pays, once mined, and until then the most it may pay, as geth says it.
			gasPrice:
				t.gasPrice ??
				(t.blockHash === undefined
					? t.maxFeePerGas
					: (receipts.get(t.hash)?.effectiveGasPrice ?? t.maxFeePerGas)),
			...(t.maxFeePerGas == null ? {} : {maxFeePerGas: t.maxFeePerGas}),
			...(t.maxPriorityFeePerGas == null
				? {}
				: {maxPriorityFeePerGas: t.maxPriorityFeePerGas}),
			input: t.input,
			type: numHex(t.type),
			...signedFields(t.type, hexToBytes(t.raw)),
		};
	}

	/**
	 * What only the signed bytes say, read off their RLP. Every record has them, those of
	 * the first webevm included, so a chain saved before this reports the same as one made
	 * now, on a node of another chain id too. For an impersonated sender the signature is
	 * the one the higher layer made up (ADR 0002).
	 *
	 * NO `yParity` BESIDE `v`, as on Hardhat: ethers 6.0 to 6.6 throws on an answer that
	 * has both (anvil and geth send both), and `v` is that parity but for a legacy one.
	 */
	function signedFields(type: number, raw: Uint8Array) {
		const fields = RLP.decode(type === 0 ? raw : raw.subarray(1)) as any[];
		const number = (bytes: Uint8Array) => numHex(bytesToBigInt(bytes));
		const [v, r, s] = fields.slice(-3).map(number);
		if (type === 0) {
			// EIP-155's `v` holds the chain id, and before it (27 or 28) none is signed for.
			const chain = (BigInt(v) - 35n) / 2n;
			return {...(BigInt(v) >= 35n && {chainId: numHex(chain)}), v, r, s};
		}
		// `[chainId, nonce, fee or fees, gasLimit, to, value, data, accessList, ...]`
		const lists = type === 1 ? 7 : 8;
		return {
			chainId: number(fields[0]),
			accessList: (fields[lists] as [Uint8Array, Uint8Array[]][]).map(
				([address, storageKeys]) => ({
					address: hex(address),
					storageKeys: storageKeys.map((key) => hex(key)),
				}),
			),
			...(type === 4 && {
				authorizationList: (fields[lists + 1] as Uint8Array[][]).map(
					([chain, address, nonce, yParity, r, s]) => ({
						chainId: number(chain),
						address: hex(address),
						nonce: number(nonce),
						yParity: number(yParity),
						r: number(r),
						s: number(s),
					}),
				),
			}),
			v,
			r,
			s,
		};
	}

	function receiptToRpc(r: SerializedReceipt) {
		return {
			transactionHash: r.transactionHash,
			transactionIndex: numHex(r.transactionIndex),
			blockHash: r.blockHash,
			blockNumber: numHex(r.blockNumber),
			from: r.from,
			to: r.to,
			contractAddress: r.contractAddress,
			cumulativeGasUsed: r.cumulativeGasUsed,
			gasUsed: r.gasUsed,
			effectiveGasPrice: r.effectiveGasPrice,
			status: r.status ? '0x1' : '0x0',
			type: numHex(r.type),
			logs: r.logs.map(logToRpc),
			logsBloom: r.logsBloom,
		};
	}

	/**
	 * One log as RPC serves it, from `eth_getLogs` and inside receipts alike.
	 *
	 * `blockTimestamp` (execution-apis#639, served by geth, reth, besu, erigon,
	 * anvil and Hardhat's EDR; some indexers refuse a log without it) is LOOKED UP
	 * from the log's block here rather than stored on {@link SerializedLog}. The
	 * block's header is the one source of truth for the timestamp, so a lookup
	 * cannot disagree with `eth_getBlockBy*`, and the block store is only ever
	 * cleared to be refilled by `loadState`. Storing it
	 * instead would duplicate the value on every log, change the persisted dump's
	 * shape, and leave a dump written without it needing a fallback to this very
	 * lookup anyway; as it is, every dump, old or new, answers with it.
	 */
	function logToRpc(l: SerializedLog) {
		const stored = blockStore.get(l.blockNumber);
		if (!stored) {
			// Not reachable: a block that is refused leaves no receipt (ADR 0027). Refused
			// loudly rather than served without a timestamp.
			throw new Error(`log names block ${l.blockNumber}, which the node lacks`);
		}
		return {
			address: l.address,
			topics: l.topics,
			data: l.data,
			blockNumber: numHex(l.blockNumber),
			blockHash: l.blockHash,
			blockTimestamp: numHex(stored.header.timestamp),
			transactionHash: l.transactionHash,
			transactionIndex: numHex(l.transactionIndex),
			logIndex: numHex(l.logIndex),
			removed: false,
		};
	}

	/**
	 * K'S STATE, AS STATE ENTRIES: for every key the undo log names after block
	 * `k` (the sealed records of blocks `k+1 .. head`, then the OPEN record), the
	 * value it had at the end of `k`, the earliest record winning per key, exactly
	 * the lookup {@link historicalValue} makes for one key. A key no record names
	 * has not changed since `k`, so the live state already holds it and it needs
	 * no entry. O(keys changed since `k`), which is the cost of a historical
	 * `eth_call` on top of the call itself.
	 *
	 * Written into a checkpoint by {@link withStateEntries}, so the engine
	 * executes on K's state with no copy of state and no root swapped. An account
	 * absent at `k` becomes an ABSENT entry, and an account whose storage was
	 * cleared after `k` becomes a `clearStorage` entry: the clear recorded every
	 * slot the account held at that moment, so the union holds every slot it
	 * held at `k`, and clearing first also drops the slots written since.
	 *
	 * THE UNION IS BUILT FRESH. `mergeChangeSetOlderWins` is not reused here
	 * because it CONSUMES its second argument (inner storage maps are handed over
	 * whole), and these are the sealed records themselves, which a later read
	 * still needs intact.
	 */
	function historicalEntries(k: number): StateEntry[] {
		return stateBefore(
			sealed.filter((r) => r.number > k).map((r) => r.changes),
		);
	}

	/** The state before `undo`, change sets oldest first, and what is not in a block yet. */
	function stateBefore(undo: readonly ChangeSet[]): StateEntry[] {
		const accounts = new Map<string, Account | undefined>();
		const code = new Map<string, Uint8Array | undefined>();
		const storage = new Map<string, Map<string, Uint8Array | undefined>>();
		const cleared = new Set<string>();
		const take = (cs: ChangeSet) => {
			for (const [key, value] of cs.accounts)
				if (!accounts.has(key)) accounts.set(key, value);
			for (const [key, value] of cs.code)
				if (!code.has(key)) code.set(key, value);
			for (const [addressKey, slots] of cs.storage) {
				let target = storage.get(addressKey);
				if (target === undefined) {
					target = new Map();
					storage.set(addressKey, target);
				}
				for (const [slotKey, value] of slots)
					if (!target.has(slotKey)) target.set(slotKey, value);
			}
			for (const addressKey of cs.storageCleared) cleared.add(addressKey);
		};
		for (const changes of undo) take(changes);
		const open = changeSets?.peekChangeSet();
		if (open) take(open);

		// One entry per address, keyed as `address.toString()` gives it (the
		// account and code maps' key; `unpackAddressKey` yields the same form).
		const entries = new Map<string, StateEntry>();
		const entry = (key: string): StateEntry => {
			let e = entries.get(key);
			if (e === undefined) {
				e = {
					address: createAddressFromString(key),
					clearStorage: false,
					slots: [],
					absent: false,
				};
				entries.set(key, e);
			}
			return e;
		};
		for (const [key, account] of accounts) {
			const e = entry(key);
			if (account === undefined) e.absent = true;
			// A COPY: the engine is handed the object through the state manager, and
			// the sealed record must go on saying what the account was.
			else e.account = copyAccount(account);
		}
		for (const [key, value] of code)
			entry(key).code = value ?? new Uint8Array(0);
		for (const addressKey of cleared)
			entry(unpackAddressKey(addressKey)).clearStorage = true;
		for (const [addressKey, slots] of storage) {
			const e = entry(unpackAddressKey(addressKey));
			for (const [slotKey, value] of slots)
				e.slots.push({
					key: hexToBytes(unpackSlotKey(slotKey)),
					value: value ?? new Uint8Array(0),
				});
		}
		return [...entries.values()];
	}

	/**
	 * PARSE geth-STYLE STATE OVERRIDES into {@link StateEntry}s. `eth_call` and
	 * `eth_estimateGas` take them as their third parameter:
	 * `{[address]: {balance?, nonce?, code?, state?, stateDiff?}}`, where `state`
	 * REPLACES the account's whole storage and `stateDiff` patches individual
	 * slots. They used to be ignored, which answered a question the caller had not
	 * asked, with no error.
	 *
	 * PARSED BEFORE ANY LEVEL IS OPENED, into values that cannot fail to apply, so
	 * a malformed override is a -32602 naming it (never a raw `SyntaxError` from
	 * `BigInt`), and a refusal never has a half-applied override to unwind.
	 *
	 * ## What is refused
	 *
	 * `state` and `stateDiff` on the same account (geth refuses that too), and any
	 * field this node does not implement (`movePrecompileToAddress`, for one): a
	 * -32602 naming it, never a call run without it.
	 */
	function parseStateOverrides(
		overrides: unknown,
		method: string,
	): StateEntry[] {
		if (overrides == null) return [];
		if (typeof overrides !== 'object' || Array.isArray(overrides))
			throw new RpcError(
				-32602,
				`invalid state overrides for ${method}: expected an object keyed by address.`,
			);
		const supported = new Set([
			'balance',
			'nonce',
			'code',
			'state',
			'stateDiff',
		]);
		const bad = (what: string): never => {
			throw new RpcError(
				-32602,
				`invalid state override in ${method}: ${what}.`,
			);
		};
		const quantity = (v: unknown, what: string): bigint => {
			if (typeof v !== 'string' || !/^0x[0-9a-fA-F]+$/.test(v))
				return bad(`${what} must be a hex quantity, got ${JSON.stringify(v)}`);
			const n = BigInt(v);
			// A 32-byte word is the widest thing any override field names.
			if (n >= 1n << 256n) return bad(`${what} does not fit in 32 bytes`);
			return n;
		};
		const data = (v: unknown, what: string): Uint8Array => {
			if (typeof v !== 'string' || !/^0x([0-9a-fA-F]{2})*$/.test(v))
				return bad(`${what} must be even-length hex, got ${JSON.stringify(v)}`);
			return hexToBytes(v);
		};
		return Object.entries(overrides as Record<string, any>).map(
			([addr, o]): StateEntry => {
				if (o == null || typeof o !== 'object' || Array.isArray(o))
					return bad(`the override for ${addr} must be an object`);
				for (const k of Object.keys(o))
					if (!supported.has(k))
						throw new RpcError(
							-32602,
							`state override field not supported by this node: ${addr}.${k} in ${method}. ` +
								`Supported: balance, nonce, code, state, stateDiff.`,
						);
				if (o.state != null && o.stateDiff != null)
					throw new RpcError(
						-32602,
						`account ${addr} has both 'state' and 'stateDiff' in ${method}; pass one.`,
					);
				let address: Address;
				try {
					address = createAddressFromString(addr);
				} catch {
					return bad(`${JSON.stringify(addr)} is not an address`);
				}
				const slotsIn = o.state ?? o.stateDiff;
				if (
					slotsIn != null &&
					(typeof slotsIn !== 'object' || Array.isArray(slotsIn))
				)
					return bad(
						`${addr}.${o.state != null ? 'state' : 'stateDiff'} must be an object of slot -> value`,
					);
				const slots = Object.entries(slotsIn ?? {}).map(([slot, val]) => {
					const value = data(val, `${addr} slot ${slot}`);
					// A slot value is ONE word: a longer one would be silently truncated
					// to its low 32 bytes by the padding below, so it is refused.
					if (value.length > 32)
						return bad(`${addr} slot ${slot} value is longer than 32 bytes`);
					return {
						key: setLengthLeft(
							bigIntToBytes(quantity(slot, `${addr} slot key`)),
							32,
						),
						// SHORTEST FORM, as the EVM itself stores a value: a padded zero
						// and a missing slot must be the same thing to SSTORE's gas rules.
						value: unpadBytes(setLengthLeft(value, 32)),
					};
				});
				return {
					address,
					balance:
						o.balance != null
							? quantity(o.balance, `${addr}.balance`)
							: undefined,
					nonce:
						o.nonce != null ? quantity(o.nonce, `${addr}.nonce`) : undefined,
					code: o.code != null ? data(o.code, `${addr}.code`) : undefined,
					clearStorage: o.state != null,
					slots,
					absent: false,
				};
			},
		);
	}

	/**
	 * RUN A READ WITH STATE ENTRIES WRITTEN INTO A CHECKPOINT IT OPENS, and leave
	 * no trace of them. The entries are K's state for a historical call
	 * ({@link historicalEntries}) followed by the caller's state overrides
	 * ({@link parseStateOverrides}), so the overrides land ON TOP of K's state,
	 * as geth applies them on top of the block's. With no entries (a call at the
	 * head without overrides) no level is opened at all.
	 *
	 * ## Why a checkpoint here is safe, given the hazard documented at `serialise`
	 *
	 * The corruption described there needs two executions to interleave on the one
	 * checkpoint stack. This level is opened and closed by the SAME request, inside
	 * the serialisation point, with the read nested strictly inside it: the default
	 * engine's own checkpoint/revert lands on top of this one and pops before this
	 * one does, and revm reads the top of the stack on every access and never
	 * commits. So the stack is `[base, entries, (call)]` and unwinds in order,
	 * whether the read returns, reverts or throws (the `finally`). It is also the
	 * same mechanism `evmCall` already relies on for purity, one level lower. The
	 * derived trie of a `computeStateRoot` node is never involved: change-set recording is
	 * suspended for the read and the level is reverted, so nothing it wrote is
	 * ever named to the trie.
	 */
	async function withStateEntries<T>(
		entries: readonly StateEntry[],
		read: () => Promise<T>,
	): Promise<T> {
		if (entries.length === 0) return read();
		const {depth} = sm;
		await sm.checkpoint();
		try {
			for (const e of entries) await applyStateEntry(e);
			return await read();
		} finally {
			sm.revertTo(depth);
		}
	}

	/**
	 * WRITE ONE {@link StateEntry} into the top level. The ONE apply step shared by
	 * the RPC override path and the historical path.
	 *
	 * ORDER MATTERS, and each step re-reads the account so no step writes back a
	 * stale copy over the previous one:
	 *
	 *  1. CODE FIRST. `putCode` rewrites the account's `codeHash`, and CREATES an
	 *     empty account when there is none, so it must come before
	 *     anything that states the account.
	 *  2. THE ACCOUNT: a whole account replaces what `putCode` left (its `codeHash`
	 *     is K's own), and `balance` / `nonce` are a read-modify-write on top.
	 *  3. STORAGE: a clear, then the slots.
	 *  4. ABSENT LAST: `deleteAccount`, since `putCode` creates an account. It
	 *     clears the storage and the code too.
	 */
	async function applyStateEntry(e: StateEntry): Promise<void> {
		if (e.code !== undefined) await sm.putCode(e.address, e.code);
		if (e.account !== undefined) await sm.putAccount(e.address, e.account);
		if (e.balance !== undefined || e.nonce !== undefined) {
			const acc = (await sm.getAccount(e.address)) ?? new Account();
			if (e.balance !== undefined) acc.balance = e.balance;
			if (e.nonce !== undefined) acc.nonce = e.nonce;
			await sm.putAccount(e.address, acc);
		}
		if (e.clearStorage) await sm.clearStorage(e.address);
		for (const {key, value} of e.slots)
			await sm.putStorage(e.address, key, value);
		if (e.absent) await sm.deleteAccount(e.address);
	}

	/**
	 * geth's `eth_call` takes BLOCK overrides as a fourth parameter. This node does
	 * not implement them, so a request carrying them is refused rather than run
	 * against the real block environment.
	 */
	function refuseBlockOverrides(
		blockOverrides: unknown,
		method: string,
		where = '4th parameter',
	): void {
		if (blockOverrides == null) return;
		throw new RpcError(
			-32602,
			`block overrides are not supported by this node (${method}, ${where}). ` +
				`The call would otherwise run against the real block environment.`,
		);
	}

	// ---------- eth_call / estimateGas through the ENGINE's READ half (no signing) ----
	/**
	 * The node's single pure-read helper, and the read half of the engine seam: it
	 * normalises RPC params into a {@link ReadCallRequest} and hands them to the
	 * engine's `call`.
	 * Three dispatcher cases use it (`eth_call`, `eth_estimateGas` and
	 * `eth_fillTransaction`'s estimation).
	 *
	 * Keeping a read PURE is the engine's job, not this function's — the default
	 * `@ethereumjs/evm` engine checkpoints/reverts and resets EIP-2929 warmth
	 * because that EVM requires it; an engine that cannot commit pays for neither.
	 * See ./engine.ts.
	 *
	 * `block` is the block the call executes IN: the head's for a call at the
	 * head, block K's stored `Block` for a call pinned to K, so `NUMBER`,
	 * `TIMESTAMP`, `COINBASE`, `PREVRANDAO`, `BASEFEE` and `GASLIMIT` are K's. It
	 * also bounds `BLOCKHASH`: both engines answer zero for any number at or above
	 * the block's own, so a call at K cannot see the hash of K or of anything
	 * after it without any further mechanism (measured on both engines by
	 * `test/historical-call.spec.ts` and its revm twin).
	 */
	async function evmCall(
		params: any,
		block: Block,
		budget?: bigint,
		// Set by `eth_call` on a console-logging node, and by the estimation search
		// on its TOP probe alone when `consoleLog({estimateGas: 'first'})` asked for
		// it; never on any other probe (see {@link estimateGas}).
		recordCallsTo?: Address,
		// Set where a failure of this read is the answer the caller gets, and so not on
		// the probes of an estimate that are expected to fail.
		explained = false,
	): Promise<ReadCallResult & {trace?: FailureTrace}> {
		const from = params.from
			? createAddressFromString(params.from)
			: createAddressFromString('0x0000000000000000000000000000000000000000');
		const to = params.to ? createAddressFromString(params.to) : undefined;
		const data = params.data
			? hexToBytes(params.data)
			: params.input
				? hexToBytes(params.input)
				: new Uint8Array();
		const value = params.value ? BigInt(params.value) : 0n;
		// A bad request, and said before an engine sees it: one would throw, which reads as a
		// failure of its own (ADR 0025), and the others would run it.
		if (value < 0n)
			throw new RpcError(
				-32602,
				`value field cannot be negative, received ${value}`,
			);
		// THE DEFAULT READ BUDGET IS A CONSTANT, DELIBERATELY NOT `blockGasLimit`.
		// They are the same number by default (30,000,000) and it would be easy to
		// read the second off the first, but they answer different questions and are
		// DECIDED APART. That is recorded here because a `blockGasLimit` a consumer
		// may now have to raise (it is what buys back the block-gas-limit relaxation
		// the engines used to disagree about; see `refuseIfOverBlockGasLimit` above)
		// makes the link actively harmful:
		//  - A BLOCK GAS LIMIT is a property of the chain a transaction is mined into,
		//    visible to a contract as `GASLIMIT`. A READ BUDGET is how long an
		//    `eth_call` with no `gas` may run before it halts. Linking them means
		//    `createNode({blockGasLimit: 10_000_000_000n})` silently buys every
		//    unbudgeted `eth_call` a 300x longer runaway, and the browser tab that
		//    locks up is nowhere near the option that caused it.
		// A caller who wants a bigger budget passes `gas` on the call itself, which is
		// the standard `eth_call` field for exactly this and needs no configuration.
		//
		// THE SAME ON EVERY FORK, Osaka included: EIP-7825's cap is a rule about
		// transactions, and geth's `eth_call` skips it too (see the refusal below).
		//
		// `budget` OVERRIDES BOTH, and exactly one caller passes it: the
		// `estimateGas` search below, which is asking a different question from
		// "how long may this call run". It probes a candidate gas LIMIT, and the
		// gas that reaches the frame under that limit is the limit MINUS the
		// intrinsic cost the transaction pays first — so the search computes the
		// budget itself and this function must not re-derive one from `params.gas`,
		// which for `eth_estimateGas` is a CAP on the limit rather than a budget.
		const gasLimit =
			budget ?? (params.gas ? BigInt(params.gas) : DEFAULT_READ_BUDGET);
		const intrinsic = intrinsicGasOf(data, to === undefined, common);
		refuseReadBelowTheFloor(gasLimit + intrinsic, data);
		const request = {from, to, data, value, gasLimit, block};
		let result: ReadCallResult;
		try {
			result = await engine.call(
				recordCallsTo === undefined ? request : {...request, recordCallsTo},
			);
		} catch (e) {
			throw e instanceof RpcError ? e : new Broken('this call', e);
		}
		if (!explained || result.error === undefined || !failureTracer)
			return result;
		// RUN AGAIN, HERE: the state is still the one the read saw (a past block's, the
		// overrides, the delegations), and no other request can come in between.
		// `recordCallsTo` is left out, so `console.log` is not delivered twice.
		return {
			...result,
			trace: await failureTracer.trace({
				engine,
				request,
				result,
				params,
				common,
				getCode: (address) => sm.getCode(createAddressFromString(hex(address))),
			}),
		};
	}

	/**
	 * RUN A READ WITH ITS EIP-7702 AUTHORIZATION LIST APPLIED, the way the mined
	 * transaction would apply it before its first opcode, so that `eth_call` and
	 * `eth_estimateGas` execute the DELEGATED code a type-4 transaction runs.
	 *
	 * WHY THE NODE DOES IT, ABOVE THE SEAM. A read request carries no authorization
	 * list (`ReadCallRequest` has none, exactly as it has no access list), so an
	 * engine cannot apply one. Leaving the list out is not a small error: the usual
	 * type-4 transaction is sent to its own authority, which holds NO code until the
	 * list delegates it, so the read would execute nothing and the estimate would
	 * come back as a bare transfer, a gas limit at which the real transaction runs
	 * out of gas. So the delegations are written into a checkpoint the read runs
	 * in and reverts, through the same state the overrides use, which makes them
	 * identical on every engine.
	 *
	 * THE RULES ARE EIP-7702's, as `@ethereumjs/vm`'s `runTx` applies them, in list
	 * order: an entry is SKIPPED (never an error) when its chain id is neither 0 nor
	 * this chain's, its nonce cannot be bumped, its `s` is high or its `yParity` is
	 * not 0/1, it does not recover, the authority holds code that is not a
	 * delegation, or the authority's nonce is not the entry's (one more than the
	 * account's when the authority is the caller, whose own nonce the transaction
	 * bumps first). A valid entry bumps the authority's nonce and sets its code to
	 * `0xef0100 || address`, or clears it for the zero address.
	 *
	 * WHAT IT DOES NOT MODEL, both in the safe direction for an estimate: the
	 * 12,500 refunded per authority that already existed (the charge in
	 * {@link authorizationListGas} is the full 25,000), and the warming of each
	 * authority (a read touching one pays the cold price the mined transaction does
	 * not).
	 */
	async function withAuthorizations<T>(
		p: any,
		method: string,
		read: () => Promise<T>,
	): Promise<T> {
		const list = p.authorizationList;
		if (list == null) return read();
		if (!Array.isArray(list))
			throw new RpcError(
				-32602,
				`invalid authorizationList for ${method}: expected an array of {chainId, address, nonce, yParity, r, s}.`,
			);
		if (!common.isActivatedEIP(7702))
			throw new RpcError(
				-32602,
				`authorizationList is an EIP-7702 field, and this node runs '${hardfork}', which predates it. ` +
					`Create the node with hardfork: 'prague' or later, or omit the field.`,
			);
		if (!p.to)
			throw new RpcError(
				-32000,
				`EIP-7702 transaction cannot be used to create contract: a request carrying an authorizationList must name a \`to\`.`,
			);
		if (list.length === 0) return read();
		const caller = p.from
			? createAddressFromString(p.from)
			: createAddressFromString(ZERO_ADDRESS);
		const quantity = (v: unknown, what: string): bigint => {
			if (typeof v !== 'string' || !/^0x[0-9a-fA-F]*$/.test(v))
				throw new RpcError(
					-32602,
					`invalid authorizationList entry for ${method}: ${what} must be a hex quantity, got ${JSON.stringify(v)}.`,
				);
			return v === '0x' ? 0n : BigInt(v);
		};
		const {depth} = sm;
		await sm.checkpoint();
		try {
			for (const entry of list) {
				if (entry === null || typeof entry !== 'object')
					throw new RpcError(
						-32602,
						`invalid authorizationList entry for ${method}: expected {chainId, address, nonce, yParity, r, s}.`,
					);
				const e = entry as Record<string, unknown>;
				const entryChainId = quantity(e.chainId, 'chainId');
				const entryNonce = quantity(e.nonce, 'nonce');
				// viem sends `yParity`; an older shape carries `v` (27/28 or 0/1).
				const parityRaw =
					e.yParity !== undefined
						? quantity(e.yParity, 'yParity')
						: quantity(e.v, 'yParity');
				const yParity = parityRaw >= 27n ? parityRaw - 27n : parityRaw;
				const r = quantity(e.r, 'r');
				const s = quantity(e.s, 's');
				if (typeof e.address !== 'string')
					throw new RpcError(
						-32602,
						`invalid authorizationList entry for ${method}: address must be a 20-byte hex string.`,
					);
				const target = createAddressFromString(e.address);
				if (entryChainId !== 0n && entryChainId !== BigInt(chainId)) continue;
				if (entryNonce >= 2n ** 64n - 1n) continue;
				if (s > SECP256K1_N_DIV_2 || yParity > 1n) continue;
				let authority: Address;
				try {
					authority = eoaCode7702RecoverAuthority([
						bigIntToBytes(entryChainId),
						target.bytes,
						bigIntToBytes(entryNonce),
						bigIntToBytes(yParity),
						bigIntToBytes(r),
						bigIntToBytes(s),
					]);
				} catch {
					continue;
				}
				const account = (await sm.getAccount(authority)) ?? new Account();
				if (account.isContract()) {
					const code = await sm.getCode(authority);
					if (!equalsBytes(code.subarray(0, 3), DELEGATION_PREFIX)) continue;
				}
				const expected = authority.equals(caller)
					? account.nonce + 1n
					: account.nonce;
				if (entryNonce !== expected) continue;
				account.nonce += 1n;
				await sm.putAccount(authority, account);
				await sm.putCode(
					authority,
					target.isZero()
						? new Uint8Array()
						: concatBytes(DELEGATION_PREFIX, target.bytes),
				);
			}
			return await read();
		} finally {
			sm.revertTo(depth);
		}
	}

	/**
	 * A READ BELOW EIP-7623's CALLDATA FLOOR (Prague on) IS REFUSED here, in geth's
	 * words, before any engine sees it.
	 *
	 * `total` is what the read would carry as a transaction's gas limit: the
	 * execution budget plus the intrinsic gas an engine that charges it (revm)
	 * adds back. revm ENFORCES the floor on a read (`GasFloorMoreThanGasLimit`)
	 * and `runCall` on the default engine does not, so without this the same read
	 * would run on one engine and be refused on the other. geth refuses it too
	 * (`insufficient gas for floor data gas cost`, also for `eth_call`). The node
	 * therefore answers it for both, the same move it makes for a transaction's
	 * validity (`refuseIfBelowIntrinsicGas` and friends), and the reason the floor
	 * never crosses the engine seam: see
	 * `docs/adr/0015-the-forks-gas-rules-on-the-read-path-are-the-nodes-admission-and-intrinsic-gas-stays-off-the-seam.md`.
	 *
	 * EIP-7825's CAP IS DELIBERATELY NOT CHECKED HERE: geth skips it for
	 * `eth_call`, `runCall` never enforced it, and the revm engine lifts it on its
	 * reads (`disableTxGasLimitCap`, `revm-wasm@0.5.0`), so a read may run with the
	 * node's default 30,000,000 budget or more on every fork. The cap binds what
	 * the node ADMITS and RECOMMENDS: transactions at submit, and the upper bound
	 * of the `eth_estimateGas` search.
	 *
	 * `eth_estimateGas` never trips the floor: its search only probes limits at or
	 * above it (see {@link estimateGas}).
	 */
	function refuseReadBelowTheFloor(total: bigint, data: Uint8Array): void {
		const floor = calldataFloorGas(data, common);
		if (total < floor)
			throw new RpcError(
				-32000,
				`insufficient gas for floor data gas cost: have ${total}, want ${floor}. ` +
					`From Prague on, EIP-7623 makes a transaction pay at least 21000 plus 10 gas per calldata token, ` +
					`so a call carrying this calldata needs a gas limit of at least ${floor} ` +
					`(the figure is the call's gas plus the intrinsic gas a transaction with its calldata pays). ` +
					`Pass a larger \`gas\`, or omit it.`,
			);
	}

	/**
	 * THE SMALLEST GAS LIMIT AT WHICH THIS REQUEST SUCCEEDS — a SEARCH, not a
	 * measurement, and the difference is the whole point of this function.
	 *
	 * ## Why measuring is the wrong answer
	 *
	 * This method used to run the request once and report what it CONSUMED
	 * (`executionGasUsed` + intrinsic gas), which is exact and is not what the
	 * caller asked for. A client turns this number into a transaction's gas LIMIT,
	 * and under EIP-150's 63/64 rule a `CALL` or `CREATE` forwards at most 63/64 of
	 * the gas remaining at that point: a transaction whose limit equals its total
	 * consumption therefore starves its own sub-call by the 1/64 the outer frame
	 * keeps. Consumption is a LOWER BOUND on the limit, never the limit.
	 *
	 * That is not theoretical. Deploying through the standard CREATE2 factory
	 * (`0x4e59b448...`, a plain call whose body does one `CREATE2`) with a limit
	 * taken from this method returned a receipt with `status: 0x0` and no created
	 * contract, while the factory itself, the funding transfer and a proxy pointing
	 * at the address that was never deployed all mined fine — so the failure landed
	 * nowhere near its cause: a proxy delegatecalling an address with no code, which
	 * answers `0x` rather than failing. The same shape is recorded from the other
	 * side in `test/helpers/post-state.ts`, where an estimate-sized limit made an
	 * inner `SSTORE` run out of gas while the receipt still said success.
	 *
	 * So this searches for the smallest limit at which the request SUCCEEDS, which
	 * is what geth's `eth_estimateGas` has always done and for exactly this reason.
	 *
	 * ## The shape, and what each step costs
	 *
	 * 1. ONE RUN AT THE UPPER BOUND (the caller's `gas` if it named one, capped at
	 *    the block gas limit — see below). If the request fails there it fails
	 *    everywhere, and this method throws instead of returning a plausible number
	 *    that would fail on submission.
	 * 2. ONE PROBE AT THE MEASURED CONSUMPTION. A request that makes no sub-call and
	 *    no create succeeds at exactly what it consumed, so the common case (a
	 *    transfer, an `SSTORE`, a deployment) is answered EXACTLY, in one extra
	 *    execution, and the search below never runs. This is the short-circuit, and
	 *    it is a probe rather than a static "does this request call out?" test
	 *    because only the EVM knows: the answer lives in the callee's bytecode.
	 * 3. A SEARCH in `(consumption, upper bound]`, which brackets the answer from
	 *    BELOW at the scale of the 63/64 rule before bisecting, so a window that
	 *    starts 30,000,000 wide is never walked down from the top. Bounded by
	 *    {@link MAX_ESTIMATE_PROBES}; on exhaustion it returns the smallest limit it
	 *    has PROVEN to succeed, which over-estimates rather than under-estimates.
	 *
	 * ## Consumption as the lower bound, and the one case it is not one
	 *
	 * `low` starts at the measured consumption and is treated as KNOWN-FAILING
	 * (step 2 has just proven it), which is safe for every transaction whose cost
	 * does not depend on the gas it is given. A transaction that reads `GAS` and
	 * spends what it finds consumes MORE at a higher limit, so its consumption at
	 * the upper bound is not a lower bound on the minimum successful limit. geth
	 * documents the same caveat and makes the same choice: the alternative is to
	 * start the search at the intrinsic floor and pay ~11 more executions on every
	 * estimate, to serve a transaction whose "minimum" limit is meaningless anyway.
	 * The result stays a limit at which the transaction SUCCEEDS, which is the
	 * property that matters.
	 *
	 * ## The intrinsic terms are the search's floor, not an addend to its result
	 *
	 * `overhead` is what the transaction pays before its first opcode: the shared
	 * intrinsic formula (base + calldata + the EIP-3860 initcode term) PLUS the
	 * request's EIP-2930 access list, which the engine never sees (`ReadCallRequest`
	 * carries none on either engine), charged here by the one caller that has a
	 * request to read it off. Every candidate limit is probed as
	 * `budget = limit - overhead`, so the frame gets exactly the gas the mined
	 * transaction would give it, and every number this method can return is at least
	 * `overhead`. That last clause is load-bearing: `refuseIfBelowIntrinsicGas`
	 * points callers HERE for "the number a transaction needs", so the node must
	 * never refuse a limit it has just recommended.
	 *
	 * ## A block that comes later than now
	 *
	 * With `later`, the answer is tried once more in that block, and when it does not hold
	 * there it is raised to what does: a contract whose cost follows the clock would
	 * otherwise fail whenever a second passes between the estimate and the block. Measured
	 * on a game's tests: of 8,599 transactions, the 8,525 mined in the second they were
	 * estimated in all succeeded, and 6 of the 74 others ran out of gas. `later` only ever
	 * raises a limit: a request that fails there at every limit keeps its answer.
	 */
	async function estimateGas(
		p: any,
		block: Block,
		// The `source` of the console-log entries of the top probe, when
		// `consoleLog({estimateGas: 'first'})` records it. Undefined for the search in
		// `later`, whose request was recorded already.
		source: 'eth_estimateGas' | 'eth_fillTransaction' | undefined,
		later?: Block,
	): Promise<bigint> {
		const dataHex: string = p.data ?? p.input ?? '0x';
		const isCreate = !p.to;
		const intrinsic = intrinsicGas(dataHex, isCreate, common);
		// Everything the transaction pays before its first opcode that the engine's
		// read does NOT: the request's EIP-2930 access list and its EIP-7702
		// authorization list, charged here because the read request carries neither.
		const lists =
			accessListGas(p.accessList) + authorizationListGas(p.authorizationList);
		const overhead = intrinsic + lists;
		// THE LOWEST LIMIT WORTH PROBING, and why it can sit above `overhead` (Prague
		// on). EIP-7623's floor is a bound on the limit, so no limit below it is a
		// transaction at all. And the read underneath carries no lists, so its own
		// total is `limit - lists`, which must ALSO reach the floor or revm refuses
		// the read (`GasFloorMoreThanGasLimit`) where the default engine would run it.
		// So the search starts at `floor + lists`: exact without lists, and with them
		// at most `lists` above the protocol's `max(overhead, floor)`, the same on both
		// engines and in the safe direction. ADR 0015 records the trade.
		const floor = calldataFloorGas(
			hexToBytes(dataHex.startsWith('0x') ? dataHex : '0x' + dataHex),
			common,
		);
		const minimum =
			floor === 0n || floor + lists <= overhead ? overhead : floor + lists;

		// THE UPPER BOUND, and why it is capped at the block gas limit even when the
		// caller named a larger `gas`: a limit above it is REFUSED at submit by
		// `refuseIfOverBlockGasLimit`, so recommending one would be the node handing
		// back a number it will not accept. `gas` on an `eth_estimateGas` request is
		// geth's cap on the SEARCH ("do not consider limits above this"), which is a
		// different thing from `gas` on an `eth_call` ("let it run this long").
		//
		// AT A PAST BLOCK K THE CAP IS STILL THIS ONE, not K's own `gasLimit`,
		// deliberately (historical-eth-call): the number is for a transaction to be
		// SUBMITTED now, and what it meets is the limit of the blocks this node
		// mines, whatever K's was. `block` only decides what the probes execute in.
		//
		// FROM OSAKA ON IT IS CAPPED AGAIN, at EIP-7825's per-transaction limit, for
		// the same reason: a transaction above it is refused at submit
		// (`refuseIfOverTransactionGasCap`). geth's estimator applies the same cap.
		const supplied = p.gas != null ? BigInt(p.gas) : undefined;
		const txCap = transactionGasLimitCap(common);
		const ceiling =
			txCap !== undefined && txCap < minedBlockGasLimit
				? txCap
				: minedBlockGasLimit;
		const cap =
			supplied === undefined || supplied > ceiling ? ceiling : supplied;

		// Nothing to search: the cap cannot pay for the transaction's own bytes, so
		// no limit within it reaches an opcode. Said in the vocabulary of the refusal
		// that would meet such a limit at submit, and NOT as `execution reverted`:
		// nothing executed, and a client reading a revert here would look for return
		// data that does not exist.
		// WHICH ALLOWANCE IT WAS, for the two refusals below: the caller's `gas`, the
		// block gas limit (a node option), or EIP-7825's cap (the fork's rule, which
		// no option raises short of choosing another fork).
		const allowanceWasSupplied = supplied !== undefined && supplied <= ceiling;
		const allowanceIsTheTxCap =
			!allowanceWasSupplied && txCap !== undefined && ceiling === txCap;
		if (cap < minimum) {
			throw new RpcError(
				-32000,
				`gas required exceeds allowance (${cap}): this transaction pays ${minimum} gas ` +
					`for its 21000 base, its calldata and its access list before its first opcode ` +
					`runs, so no gas limit within the allowance could start it. ` +
					(allowanceWasSupplied
						? `The allowance is the \`gas\` you passed on the request; raise it or omit it.`
						: allowanceIsTheTxCap
							? `The allowance is EIP-7825's per-transaction gas cap, which this fork enforces on every transaction; no node option raises it.`
							: `The allowance is this node's block gas limit; raise it with createNode({blockGasLimit: ...}).`),
			);
		}

		const probe = (
			limit: bigint,
			recordCallsTo?: Address,
			explained?: boolean,
		) => evmCall(p, block, limit - overhead, recordCallsTo, explained);
		const answer = async (limit: bigint): Promise<bigint> => {
			if (!later || !(await evmCall(p, later, limit - overhead)).error)
				return limit;
			const raised = await estimateGas(p, later, undefined).catch(() => limit);
			return raised > limit ? raised : limit;
		};

		// 1) THE UPPER BOUND, run first: a request that cannot succeed with all the
		// gas there is cannot succeed at all, and the caller learns that here rather
		// than from a receipt.
		//
		// CONSOLE LOGGING RECORDS THIS EXECUTION AND NO OTHER, and only when
		// `consoleLog({estimateGas: 'first'})` asked (ADR 0018): the search
		// re-executes the request up to about thirty times, and viem estimates
		// before nearly every send. Its entries are delivered here, once the engine
		// has returned and BEFORE either refusal below is thrown, so a reverting
		// estimation still prints what it logged, as a reverting `eth_call` does.
		const recorded = source && estimateConsoleAddress;
		// In `later` nobody is told of a failure, so nothing explains it.
		const top = await probe(cap, recorded, source !== undefined);
		if (source && recorded)
			deliverConsoleLog(recordedCallsOf(top, source), (d) => ({
				...d,
				source,
			}));
		if (top.error) {
			// TWO WAYS TO FAIL AT THE TOP, AND THEY ARE DIFFERENT PROBLEMS. A request
			// that BURNED THE WHOLE ALLOWANCE and produced no callee bytes ran out of
			// gas: nothing reverted, there is no revert data to decode, and the caller's
			// problem is the allowance rather than the contract. geth says `gas required
			// exceeds allowance` to that, at -32000, which is what the `cap < overhead`
			// refusal above already says — so this branch keeps the two consistent
			// instead of flattening one of them into a revert a client would then hunt
			// for return data on.
			//
			// THE TEST IS STRUCTURAL, not a vocabulary: "did it consume everything it
			// was given, with nothing to show for it". Both engines report the whole
			// budget as spent when a frame halts for want of gas (revm's
			// `totalGasSpent` less the intrinsic the engine added back, the default
			// engine's `executionGasUsed`), and neither's WORDS for it are the other's
			// — matching on `out of gas` would be one engine's string asserted on both,
			// the mistake `rejectionMessage` in ./wasm-engine.ts exists to avoid. A REVERT
			// keeps its bytes and its gas, and a refusal BEFORE execution (an
			// unaffordable value) spends none, so both fall through to the clause below.
			// `budget > 0` because a zero budget makes "spent everything" vacuously
			// true, and a caller who passed `gas` equal to the intrinsic floor exactly
			// is better served by the engine's own words.
			const budget = cap - overhead;
			if (
				budget > 0n &&
				top.executionGasUsed >= budget &&
				top.returnValue.length === 0
			) {
				throw explaining(
					new RpcError(
						-32000,
						`gas required exceeds allowance (${cap}): the transaction consumed the ENTIRE ` +
							`allowance and still did not succeed, so it needs more gas than the allowance ` +
							`permits (or it cannot succeed at all — an invalid opcode also spends everything). ` +
							`Nothing reverted, so there is no revert reason to decode. ` +
							(allowanceWasSupplied
								? `The allowance is the \`gas\` you passed on the request; raise it or omit it.`
								: allowanceIsTheTxCap
									? `The allowance is EIP-7825's per-transaction gas cap, which this fork enforces on every transaction; no node option raises it. `
									: `The allowance is this node's block gas limit, which is also the most a transaction ` +
										`it mines may ask for; raise it with createNode({blockGasLimit: ...}). `) +
							`The engine reported: ${String(top.error)}.`,
					),
					top.trace,
				);
			}
			// A VALUE THE SENDER DOES NOT HAVE is no revert either: nothing ran. It is said
			// as at submit, since a wallet estimates before it sends, and `eth_sendTransaction`
			// without a `gas` does too.
			const caller = createAddressFromString(p.from ?? ZERO_ADDRESS);
			const held = (await sm.getAccount(caller))?.balance ?? 0n;
			const wanted = p.value ? BigInt(p.value) : 0n;
			if (held < wanted)
				throw new RpcError(
					-32000,
					`insufficient funds for transfer: address ${caller.toString()} have ` +
						`${held} want ${wanted}, before any gas. Lower the value, or fund the sender.`,
				);
			const reason = revertReason(top.returnValue);
			// The LEADING CLAUSE stays `execution reverted` and the return data stays
			// on `data`, because that pair is what a client decodes (viem turns it into
			// a typed revert error and reads the reason out of the bytes) and because
			// the node flattens every engine failure into it on the read path. What is
			// added is the part only this method knows: that the failure is not a
			// shortage of gas (the branch above owns that case), so there is no number
			// to report.
			throw explaining(
				new RpcError(
					3,
					`execution reverted: the transaction fails at EVERY gas limit up to ${cap}, ` +
						`so there is no limit that would make it succeed and no estimate to report. ` +
						(reason !== undefined
							? `Revert reason: ${reason}. `
							: top.returnValue.length > 0
								? `It reverted with data (see \`data\`), which is not a standard Error(string). `
								: `It returned no revert data. `) +
						`The engine reported: ${String(top.error)}.`,
					hex(top.returnValue),
				),
				top.trace,
			);
		}

		// 2) WHAT IT CONSUMED, and the probe that tests whether consumption is also a
		// workable limit. `consumed >= cap` means the request needs everything the
		// cap allows, and the cap has just been proven to work, so it IS the answer.
		// RAISED TO THE SEARCH'S `minimum` when the floor binds (Prague on): a request
		// whose execution is cheap next to its calldata is charged the floor, not its
		// consumption, and a limit below the floor is no transaction at all.
		const measured = top.executionGasUsed + overhead;
		const consumed = measured < minimum ? minimum : measured;
		if (consumed >= cap) return cap;
		if (!(await probe(consumed)).error) return answer(consumed);

		// 3) THE SEARCH, in two phases. `low` FAILS and `high` SUCCEEDS at every
		// point, so `high` is at all times a limit this transaction has been PROVEN
		// to succeed at — including when the probe budget runs out mid-search.
		let low = consumed;
		let high = cap;
		let probes = 0n;

		// PHASE 1 — BRACKET THE ANSWER FROM BELOW, at the scale of the rule that
		// causes the gap. A frame that hands 63/64 of its gas to a sub-call is short
		// by about 1/64 of what it held, and by about another 1/64 per nesting level
		// below that, so the first candidate above the measured consumption is
		// `low + low/64` and the step DOUBLES until it brackets the answer. Starting
		// at the top of the window instead (a plain bisection of `consumption`..`the
		// block gas limit`) means executing the request at 15,000,000 gas to learn
		// what a probe 3,000 gas above consumption would have said.
		let step = low / 64n;
		if (step < 1n) step = 1n;
		while (probes < MAX_ESTIMATE_PROBES && low + step < high) {
			const candidate = low + step;
			probes++;
			if ((await probe(candidate)).error) {
				low = candidate;
				step *= 2n;
			} else {
				high = candidate;
				break;
			}
		}

		// PHASE 2 — BISECT WHAT PHASE 1 BRACKETED, which is the ordinary binary
		// search and the only part that can make the answer EXACT.
		while (probes < MAX_ESTIMATE_PROBES && low + 1n < high) {
			const mid = low + (high - low) / 2n;
			probes++;
			if ((await probe(mid)).error) low = mid;
			else high = mid;
		}
		return answer(high);
	}

	// ---------- debug_traceTransaction / debug_traceCall ----------
	/** What traces, once it is loaded, and its loading. */
	let debugTracer: DebugTracer | undefined;
	let loadingTracer: Promise<void> | undefined;
	/** Loads it, before the request that needs it takes its turn: a download must hold up no other. */
	function loadTracer(): Promise<void> {
		return (loadingTracer ??= (async () => {
			try {
				debugTracer = await options.debugTrace!();
			} catch (e) {
				loadingTracer = undefined; // the next trace tries again
				throw new RpcError(
					-32603,
					`the tracer could not be loaded: ${(e as Error)?.message ?? e}`,
				);
			}
		})());
	}
	function tracerFor(method: string): DebugTracer {
		if (debugTracer) return debugTracer;
		throw new RpcError(
			-32601,
			`method not available: ${method} needs the debugTrace option: createNode({debugTrace: () => import('webevm/debug-trace').then(({debugTracer}) => debugTracer({wasm}))}), with evm2-wasm's module.`,
		);
	}
	/**
	 * What a trace is told of the node. The default engine answers BLOCKHASH of a number no
	 * block has (its numbering jumps, with `blockEnv.number`) with the hash of the head of
	 * the time, `head`, and a wasm engine with zero.
	 */
	const traceHost = (head: string, minedBy: string): TraceHost => ({
		common,
		stateManager: sm,
		getBlockHash: blockHashOf,
		noBlockHash: hexToBytes(
			minedBy === ETHEREUMJS_ENGINE_ID ? head : ZERO_HASH,
		),
	});
	/** Runs `trace` where all it writes is undone. */
	const undone = <T>(trace: () => Promise<T>) =>
		pureRead(async () => {
			await sm.checkpoint();
			return trace();
		}).catch((e: unknown) => {
			throw e instanceof RpcError ? e : new Broken('this trace', e, 'evm2');
		});

	/**
	 * A MINED TRANSACTION RUN AGAIN, as it ran: on the state the block's transactions
	 * started from, after those before it, in the same block (ADR 0024).
	 */
	async function traceTransaction(hash: unknown, config: unknown) {
		const method = 'debug_traceTransaction';
		const tracer = tracerFor(method);
		const traced = transactions.get(String(hash).toLowerCase());
		if (!traced) throw new RpcError(-32000, `transaction not found: ${hash}`);
		const {blockNumber: number, blockHash, transactionIndex} = traced;
		const stored = blockStore.get(number);
		const mined = stored?.header.transactions
			.slice(0, transactionIndex + 1)
			.map((h) => ({stx: transactions.get(h), receipt: receipts.get(h)}));
		// Each has to be the transaction that is there, and the last one the one asked for. A
		// batch that failed leaves the record of what it ran, whose block may have the hash of
		// the one mined in its place; one mined under the number of another replaces it; and a
		// transaction without a real signature can have the hash of another (ADR 0002).
		const isThere =
			mined?.length === transactionIndex + 1 &&
			stored?.header.hash === blockHash &&
			mined[transactionIndex].stx === traced &&
			mined.every(
				({stx, receipt}, i) =>
					receipt?.transactionIndex === i &&
					stx?.transactionIndex === i &&
					stx.blockHash === blockHash,
			);
		if (!isThere)
			throw new RpcError(
				-32000,
				`${method}: this transaction, or one before it in its block, is not where its record says (its block was replaced or never stored, or another transaction has the same hash), so it cannot be run again.`,
			);
		const position = sealed.findLastIndex((r) => r.number === number);
		const undo = sealed[position];
		if (!undo) {
			const oldest = sealed[0]?.number;
			throw new RpcError(
				-32000,
				`historical state not available: ${method} needs the state before block ${number}, which this node no longer holds. ` +
					(stateHistoryBlocks === undefined
						? 'It was created without stateHistory: with stateHistory: {blocks: N} the transactions of the last N blocks can be traced.'
						: (oldest === undefined
								? 'No block was mined since its state was loaded.'
								: `The oldest block it can trace is ${oldest} (stateHistory: {blocks: ${stateHistoryBlocks}}).`) +
							' Blocks loaded without their history cannot be traced.'),
			);
		}
		if (!undo.transactions)
			throw new RpcError(
				-32000,
				`historical state not available: block ${number} was saved by webevm 0.18 or before, which did not keep the state its transactions started from, so ${method} cannot run them again. Blocks mined since can be traced.`,
			);
		const minedBy = undo.engine;
		if (minedBy === undefined)
			throw new RpcError(
				-32000,
				`${method}: block ${number} was replayed when the chain was reopened, on another engine or as an older webevm mined it, so what its transactions saw is not known.`,
			);
		const later = sealed.slice(position + 1);
		if (later.some((r) => r.number <= number))
			throw new RpcError(
				-32000,
				`${method}: a block mined after block ${number} has a lower number (blockEnv.number), so what the transaction saw of the chain is not known.`,
			);
		const list = mined!.map(({stx, receipt}): MinedTransaction => {
			const raw = hexToBytes(stx!.raw);
			const tx = createTxFromRLP(raw, {common});
			const sender = createAddressFromString(stx!.from);
			return {
				tx,
				sender,
				receipt: receipt!,
				isImpersonated: () => isImpersonated({tx, raw, sender}),
			};
		});
		const entries = stateBefore([
			undo.transactions,
			...later.map((r) => r.changes),
		]);
		return undone(async () => {
			for (const e of entries) await applyStateEntry(e);
			return tracer.traceTransaction(
				traceHost(stored!.header.parentHash, minedBy),
				blockOf(stored!),
				list,
				config,
			);
		});
	}

	/** Whether the blocks after `k` follow it one by one, as the undo log takes them to. */
	function goesUpFrom(k: number): boolean {
		let before = blockStore.get(k)?.header.hash;
		for (const {number} of sealed.filter((r) => r.number > k)) {
			const header = blockStore.get(number)?.header;
			if (header?.parentHash !== before) return false;
			before = header?.hash;
		}
		return before === blockStore.get(latestNumber)?.header.hash;
	}

	/**
	 * A CALL THAT WAS NOT MINED, traced where `eth_call` would run it, or at `pending`
	 * where `eth_estimateGas` does: in the next block, after the queued transactions.
	 */
	async function traceCall(params: unknown, tag: unknown, config: unknown) {
		const method = 'debug_traceCall';
		const tracer = tracerFor(method);
		const c = (config ?? {}) as Record<string, unknown>;
		refuseBlockOverrides(c.blockOverrides, method, 'blockOverrides');
		if (c.txIndex != null)
			throw new RpcError(
				-32602,
				`txIndex is not supported by this node (${method}): the call runs after the whole block.`,
			);
		const overrides = parseStateOverrides(c.stateOverrides, method);
		const isNext = tag === 'pending';
		const k = isNext ? undefined : historicalBlock(tag, method);
		// The undo log is then not in the order of the numbers.
		if (k !== undefined && !goesUpFrom(k))
			throw new RpcError(
				-32000,
				`${method}: the block numbers of this chain do not go up one after the other (blockEnv.number), so the state of block ${k} is not known. Ask at 'latest'.`,
			);
		const entries = [
			...(k === undefined ? [] : historicalEntries(k)),
			...overrides,
		];
		const cap = transactionGasLimitCap(common);
		// The most a transaction may have, as an estimate; else the budget of a read.
		const gas = !isNext
			? DEFAULT_READ_BUDGET
			: cap !== undefined && cap < minedBlockGasLimit
				? cap
				: minedBlockGasLimit;
		const trace = (block: Block) =>
			undone(async () => {
				for (const e of entries) await applyStateEntry(e);
				return tracer.traceCall(
					traceHost(blockStore.get(latestNumber)!.header.hash, engine.id),
					block,
					params,
					gas,
					config,
				);
			});
		return isNext
			? pureRead(() => afterQueued(trace))
			: trace(blockOf(blockStore.get(k ?? latestNumber)!));
	}

	// ---------- the EIP-1193 dispatcher ----------
	async function request(args: RequestArguments): Promise<unknown> {
		const params = (args.params ?? []) as any[];
		switch (args.method) {
			case 'eth_chainId':
				return numHex(chainId);
			case 'net_version':
				return String(chainId);
			case 'eth_blockNumber':
				return numHex(latestNumber);

			case 'eth_getBlockByNumber': {
				const sb = blockStore.get(resolveBlockTag(params[0]));
				return sb ? blockToRpc(sb, Boolean(params[1])) : null;
			}
			case 'eth_getBlockByHash': {
				const num = blockByHash.get(String(params[0]).toLowerCase());
				const sb = num != null ? blockStore.get(num) : undefined;
				return sb ? blockToRpc(sb, Boolean(params[1])) : null;
			}

			// AT THE HEAD OR AT A BLOCK K IN THE `stateHistory` WINDOW, through the one
			// gate every state read uses (`historicalBlock`). At K the engine runs with
			// K's stored `Block` on K's state, written into a checkpoint the request
			// opens and reverts (`historicalEntries`, `withStateEntries`), with the
			// caller's state overrides applied ON TOP of it.
			case 'eth_call': {
				const k = historicalBlock(params[1], 'eth_call');
				refuseBlockOverrides(params[3], 'eth_call');
				const entries = [
					...(k === undefined ? [] : historicalEntries(k)),
					...parseStateOverrides(params[2], 'eth_call'),
				];
				const block = blockOf(blockStore.get(k ?? latestNumber)!);
				const r = await pureRead(() =>
					withStateEntries(entries, () =>
						withAuthorizations(params[0] ?? {}, 'eth_call', () =>
							evmCall(params[0] ?? {}, block, undefined, consoleAddress, true),
						),
					),
				);
				// console.log entries BEFORE the result is returned or the revert thrown,
				// so a reverting `eth_call` still delivers what it logged (ADR 0018).
				if (consoleAddress !== undefined)
					deliverConsoleLog(recordedCallsOf(r, 'eth_call'), (d) => ({
						...d,
						source: 'eth_call',
					}));
				if (r.error)
					throw explaining(
						new RpcError(3, 'execution reverted', hex(r.returnValue)),
						r.trace,
					);
				return hex(r.returnValue);
			}
			case 'eth_estimateGas': {
				// THE SMALLEST GAS LIMIT AT WHICH THIS REQUEST SUCCEEDS, found by
				// re-executing it. The whole method is {@link estimateGas} above,
				// including why it is a search rather than the run-and-measure it used to
				// be, and where the request's EIP-2930 access list is charged. The whole
				// search runs inside ONE checkpoint holding K's state (and the overrides).
				const k = historicalBlock(params[1], 'eth_estimateGas');
				refuseBlockOverrides(params[3], 'eth_estimateGas');
				const entries = [
					...(k === undefined ? [] : historicalEntries(k)),
					...parseStateOverrides(params[2], 'eth_estimateGas'),
				];
				const estimate = (block: Block, later?: Block) =>
					withStateEntries(entries, () =>
						withAuthorizations(params[0] ?? {}, 'eth_estimateGas', () =>
							estimateGas(params[0] ?? {}, block, 'eth_estimateGas', later),
						),
					);
				// By default, and at `pending`, after the queued transactions and in the next
				// block, as anvil and Hardhat do. `latest`, a number or a hash is the state of that block.
				const queued = params[1] == null || params[1] === 'pending';
				return numHex(
					await pureRead(() =>
						queued
							? afterQueued((block) => estimate(block, laterThan(block)))
							: estimate(blockOf(blockStore.get(k ?? latestNumber)!)),
					),
				);
			}

			case 'debug_traceTransaction':
				return traceTransaction(params[0], params[1]);
			case 'debug_traceCall':
				return traceCall(params[0], params[1], params[2]);

			case 'eth_fillTransaction': {
				// Fill the missing fields of a tx request and return {tx, raw} like geth
				// does (the `raw` is the UNSIGNED serialization — the node has no keys; a
				// client signs client-side). viem's prepareTransactionRequest probes this
				// to fill nonce/gas/fees in one round-trip; it reads the filled fields off
				// `tx` and re-signs itself, so an unsigned `raw` is correct here.
				const p = params[0] ?? {};
				const from = p.from
					? createAddressFromString(p.from)
					: createAddressFromString(
							'0x0000000000000000000000000000000000000000',
						);
				// The PENDING nonce, as geth fills it: the account's nonce advanced past
				// the transactions it already has queued.
				const nonce =
					p.nonce != null ? BigInt(p.nonce) : await pendingNonce(from);
				const value = p.value != null ? BigInt(p.value) : 0n;
				const dataHex: string = p.data ?? p.input ?? '0x';
				const isCreate = !p.to;
				// Gas: the SAME search `eth_estimateGas` runs, unless the caller fixed it.
				// It has to be the same one: what this method fills is a gas LIMIT, and a
				// limit equal to measured consumption starves a sub-call under EIP-150's
				// 63/64 rule exactly as it does there (see {@link estimateGas}).
				//
				// WITH THE ACCESS LIST DELIBERATELY DROPPED, which is this method's one
				// documented difference and is unchanged: the transaction it FILLS AND
				// RETURNS carries no access list (it builds a type-0 or type-2 envelope
				// and drops the field), so charging for a list its own answer does not
				// contain would hand back a gas limit for a different transaction. See
				// `accessListGas` in ./intrinsic-gas.ts.
				// A caller-supplied `gas` above EIP-7825's cap (Osaka on) is refused here,
				// in the same words as at submit, rather than by `createTx` below.
				if (p.gas != null) refuseGasLimitOverTheCap(BigInt(p.gas));
				const gas: bigint =
					p.gas != null
						? BigInt(p.gas)
						: await pureRead(() =>
								afterQueued((block) =>
									estimateGas(
										{
											...p,
											gas: undefined,
											accessList: undefined,
											authorizationList: undefined,
										},
										block,
										'eth_fillTransaction',
										laterThan(block),
									),
								),
							);
				// Fee fields: legacy iff caller passed gasPrice (and no 1559 fields),
				// otherwise EIP-1559 with the node's constant fee market.
				const isLegacy =
					p.gasPrice != null &&
					p.maxFeePerGas == null &&
					p.maxPriorityFeePerGas == null;
				const type = isLegacy ? 0 : 2;
				const txData: any = {
					nonce,
					gasLimit: gas,
					value,
					data: hexToBytes(dataHex.startsWith('0x') ? dataHex : '0x' + dataHex),
					to: p.to ?? undefined,
					type,
				};
				if (isLegacy) {
					txData.gasPrice = p.gasPrice != null ? BigInt(p.gasPrice) : gasPrice;
				} else {
					txData.maxFeePerGas =
						p.maxFeePerGas != null
							? BigInt(p.maxFeePerGas)
							: baseFeePerGas + maxPriorityFeePerGas;
					txData.maxPriorityFeePerGas =
						p.maxPriorityFeePerGas != null
							? BigInt(p.maxPriorityFeePerGas)
							: maxPriorityFeePerGas;
					txData.chainId = chainId;
				}
				const unsigned = createTx(txData, {common});
				// Build the RPC transaction object viem reads its filled fields off of.
				const tx = {
					from: from.toString(),
					to: p.to ?? null,
					nonce: numHex(nonce),
					gas: numHex(gas),
					value: numHex(value),
					input: hex(txData.data),
					type: numHex(type),
					chainId: numHex(chainId),
					gasPrice: isLegacy ? numHex(txData.gasPrice) : null,
					maxFeePerGas: isLegacy ? null : numHex(txData.maxFeePerGas),
					maxPriorityFeePerGas: isLegacy
						? null
						: numHex(txData.maxPriorityFeePerGas),
					// placeholders viem deletes from the formatted tx (blockHash etc.)
					hash: ZERO_HASH,
					blockHash: null,
					blockNumber: null,
					transactionIndex: null,
					v: '0x0',
					r: ZERO_HASH,
					s: ZERO_HASH,
				};
				return {raw: hex(unsigned.serialize()), tx};
			}

			// EVERY state read at a block is gated first: served at the head, served
			// from the undo log inside the `stateHistory` window (these four only,
			// through `historicalBlock`), and REFUSED below it, never answered from the
			// head for a block that is not the head.
			case 'eth_getBalance': {
				const k = historicalBlock(params[1], 'eth_getBalance');
				const address = createAddressFromString(params[0]);
				const acc =
					k === undefined
						? await sm.getAccount(address)
						: await accountAt(k, address);
				return numHex(acc?.balance ?? 0n);
			}
			case 'eth_getTransactionCount': {
				const k = historicalBlock(params[1], 'eth_getTransactionCount');
				const address = createAddressFromString(params[0]);
				if (k !== undefined)
					return numHex((await accountAt(k, address))?.nonce ?? 0n);
				// `pending` COUNTS THE QUEUED TRANSACTIONS, the one state read where it
				// differs from the head: a client picking a nonce asks for `pending`
				// (viem does by default), and without automine two sends
				// before a mine would otherwise get the SAME nonce, the second then
				// refused at mine time as a replay.
				return numHex(
					params[1] === 'pending'
						? await pendingNonce(address)
						: ((await sm.getAccount(address))?.nonce ?? 0n),
				);
			}
			case 'eth_getCode': {
				const k = historicalBlock(params[1], 'eth_getCode');
				const address = createAddressFromString(params[0]);
				return hex(
					k === undefined
						? await sm.getCode(address)
						: await codeAt(k, address),
				);
			}
			case 'eth_getStorageAt': {
				const k = historicalBlock(params[2], 'eth_getStorageAt');
				const addr = createAddressFromString(params[0]);
				const slot = setLengthLeft(bigIntToBytes(BigInt(params[1])), 32);
				const val =
					k === undefined
						? await sm.getStorage(addr, slot)
						: await storageAt(k, addr, slot);
				return hex(setLengthLeft(val, 32));
			}

			// ---- Runtime state cheats (anvil/hardhat-style; for tests/local tooling) ----
			// These MUTATE state directly (no tx). Honest about being non-standard: they
			// are `evm_*`-namespaced. They write the flat state only; on a `computeStateRoot` node the
			// open record names what they wrote, so the next getStateRoot() (or mined
			// block) rehashes it into the derived trie.
			//
			// UNDER HARDHAT'S AND ANVIL'S NAMES TOO (`hardhat_setBalance`,
			// `anvil_setBalance`, and so on for nonce, code and storage), per ADR 0016's
			// principle: a cheat answers under the names the other dev nodes give it,
			// so viem's test actions in `hardhat` and `anvil` mode, and tooling such as
			// rocketh's `fundImpersonatedAccounts`, reach it unchanged. An alias has
			// EXACTLY the `evm_*` cheat's effect (the same write, below); what differs
			// is what it answers and what it refuses, which follow the two nodes:
			//
			//   - RESULTS ARE ANVIL'S, under both names, as ADR 0016 set for
			//     `hardhat_mine`: `null` for balance, nonce and code, `true` for
			//     storage. anvil serves the `hardhat_*` names as serde aliases of its own
			//     requests (foundry crates/anvil/core/src/eth/mod.rs, `SetBalance`,
			//     `SetNonce`, `SetCode`, `SetStorageAt`) whose handlers return `()`,
			//     `()`, `()` and `true` (crates/anvil/src/eth/api.rs,
			//     `anvil_set_balance` .. `anvil_set_storage_at`), read at foundry
			//     875cf548. Hardhat answers `true` for all four (EDR ee0dece6,
			//     crates/edr_provider/src/requests/hardhat/state.rs), so a caller that
			//     tests a `hardhat_*` result for `=== true` sees `null` here, as it does
			//     on anvil. viem's test actions discard the result. The `evm_*` names
			//     keep answering `true`.
			//   - VALIDATION IS WHERE BOTH NODES AGREE: an address of 20 bytes; a
			//     balance and a slot below 2^256, a nonce below 2^64 (anvil's U256
			//     narrowed to u64, Hardhat's u64), each a JSON number or a hex or
			//     decimal string as anvil's `deserialize_number` takes it; code as whole
			//     hex bytes; and a storage VALUE of EXACTLY 32 bytes (anvil's `B256`,
			//     Hardhat's reference: "the value to write must be exactly 32 bytes
			//     long"), where `evm_setStorageAt` left-pads a shorter one. Anything
			//     else is `-32602` naming the method, before anything is written.
			//   - THE ONE DIFFERENCE FROM HARDHAT: a nonce LOWER than the account's is
			//     accepted, as anvil (and `evm_setNonce`) accepts it. Hardhat refuses it
			//     (`New nonce (..) must not be smaller than the existing nonce (..)`)
			//     and also refuses any nonce while its pool holds a transaction (EDR
			//     crates/edr_provider/src/data.rs, `set_nonce`); neither is done here.
			case 'evm_setBalance':
			case 'hardhat_setBalance':
			case 'anvil_setBalance': {
				// params: [address, valueHex]
				const m = args.method;
				const alias = m !== 'evm_setBalance';
				const addr = createAddressFromString(
					alias ? cheatHex(params[0], m, 'an address', 20) : params[0],
				);
				const balance = alias
					? quantity(params[1], m, 'wei', 256n)
					: BigInt(params[1]);
				await mutateAccount(addr, (acc) => {
					acc.balance = balance;
				});
				return alias ? null : true;
			}
			case 'evm_setNonce':
			case 'hardhat_setNonce':
			case 'anvil_setNonce': {
				// params: [address, nonceHex]
				const m = args.method;
				const alias = m !== 'evm_setNonce';
				const addr = createAddressFromString(
					alias ? cheatHex(params[0], m, 'an address', 20) : params[0],
				);
				const nonce = alias
					? quantity(params[1], m, 'transactions')
					: BigInt(params[1]);
				await mutateAccount(addr, (acc) => {
					acc.nonce = nonce;
				});
				return alias ? null : true;
			}
			case 'evm_setCode':
			case 'hardhat_setCode':
			case 'anvil_setCode': {
				// params: [address, codeHex]
				const m = args.method;
				const alias = m !== 'evm_setCode';
				const addr = createAddressFromString(
					alias ? cheatHex(params[0], m, 'an address', 20) : params[0],
				);
				const code = hexToBytes(
					alias ? cheatHex(params[1], m, 'code') : params[1],
				);
				await sm.putCode(addr, code);
				return alias ? null : true;
			}
			case 'evm_setStorageAt':
			case 'hardhat_setStorageAt':
			case 'anvil_setStorageAt': {
				// params: [address, slotHex, valueHex(32-byte)]
				const m = args.method;
				const alias = m !== 'evm_setStorageAt';
				const addr = createAddressFromString(
					alias ? cheatHex(params[0], m, 'an address', 20) : params[0],
				);
				const slot = setLengthLeft(
					bigIntToBytes(
						alias ? quantity(params[1], m, 'slot', 256n) : BigInt(params[1]),
					),
					32,
				);
				const value = alias
					? hexToBytes(cheatHex(params[2], m, 'a storage value', 32))
					: setLengthLeft(hexToBytes(params[2]), 32);
				await sm.putStorage(addr, slot, value);
				return true;
			}
			case 'evm_setAccount': {
				// params: [address, {balance?, nonce?, code?, storage?}] — set all at once.
				const addr = createAddressFromString(params[0]);
				const a = params[1] ?? {};
				await mutateAccount(addr, (acc) => {
					if (a.balance != null) acc.balance = BigInt(a.balance);
					if (a.nonce != null) acc.nonce = BigInt(a.nonce);
				});
				if (a.code != null && a.code !== '0x')
					await sm.putCode(addr, hexToBytes(a.code));
				for (const [slot, val] of Object.entries(a.storage ?? {})) {
					await sm.putStorage(
						addr,
						setLengthLeft(bigIntToBytes(BigInt(slot)), 32),
						setLengthLeft(hexToBytes(val as string), 32),
					);
				}
				return true;
			}

			// ---- Time cheats: move THE NODE'S CLOCK ----
			// They change what the NEXT mined block is stamped with and nothing
			// already mined; see the clock's own comment for the order a block reads
			// them in. Names, parameters and results are anvil's (hardhat and
			// ganache share the `evm_*` ones), so viem's test actions reach them;
			// mining goes through `mineBlock`, already inside the serialisation point.
			case 'evm_setNextBlockTimestamp': {
				// params: [timestamp] — the next block's, once; later than the head's.
				// Returns null, as anvil does.
				nextTimestamp = laterThanHead(params[0], 'evm_setNextBlockTimestamp');
				return null;
			}
			case 'evm_increaseTime': {
				// params: [seconds] — added to the offset. Returns the TOTAL offset in
				// seconds as a JSON number, as anvil and ganache do.
				timeOffset += quantity(params[0], 'evm_increaseTime');
				return Number(timeOffset);
			}
			case 'anvil_setBlockTimestampInterval': {
				// params: [seconds] — each block is its parent's plus this (0 repeats
				// the parent's); a next timestamp still wins for its block. Returns null.
				timestampInterval = quantity(
					params[0],
					'anvil_setBlockTimestampInterval',
				);
				return null;
			}
			case 'anvil_removeBlockTimestampInterval': {
				// Returns whether an interval was set, as anvil does.
				const was = timestampInterval !== undefined;
				timestampInterval = undefined;
				return was;
			}
			case 'evm_setAutomine':
			case 'anvil_setAutomine': {
				// params: [boolean], under anvil's two names. Returns null, as anvil does
				// (Hardhat: true).
				if (typeof params[0] !== 'boolean')
					throw new RpcError(
						-32602,
						`${args.method}: expected true or false, got ${JSON.stringify(params[0])}`,
					);
				await setAutomine(params[0]);
				return null;
			}
			case 'hardhat_getAutomine':
			case 'anvil_getAutomine':
				return automine;
			case 'evm_mine': {
				// params: [], [timestamp], or [{timestamp?, blocks?}] (anvil's and
				// ganache's options) — mine `blocks` (default 1) blocks NOW, the first
				// with whatever is pending (mostly nothing under automine, so an empty
				// block): the RPC form of `node.mine()`. A timestamp is
				// `evm_setNextBlockTimestamp` for the first. Returns "0x0", as anvil
				// and ganache do.
				const opt = params[0];
				let blocks = 1n;
				let timestamp: unknown;
				if (opt != null && typeof opt === 'object' && !Array.isArray(opt)) {
					const o = opt as {timestamp?: unknown; blocks?: unknown};
					if (o.blocks != null)
						blocks = quantity(o.blocks, 'evm_mine', 'blocks');
					timestamp = o.timestamp ?? undefined;
				} else if (opt != null) timestamp = opt;
				if (timestamp !== undefined)
					nextTimestamp = laterThanHead(timestamp, 'evm_mine');
				await mineBlocks(blocks);
				return '0x0';
			}
			case 'anvil_mine':
			case 'hardhat_mine': {
				// params: [blocks?, interval?] — `blocks` (default 1, 0 mines none)
				// blocks now; an interval moves the clock on by that many seconds a
				// block (see `mineBlocks`); viem's `mine()` sends both. Returns null,
				// as anvil does (which takes `hardhat_mine` as an alias).
				const blocks =
					params[0] == null ? 1n : quantity(params[0], args.method, 'blocks');
				const interval =
					params[1] == null ? undefined : quantity(params[1], args.method);
				await mineBlocks(blocks, interval);
				return null;
			}

			// ---- Snapshots: roll the whole chain back (see `takeSnapshot`) ----
			// anvil serves `anvil_snapshot` / `anvil_revert` with `evm_*` as serde
			// aliases (foundry crates/anvil/core/src/eth/mod.rs, `EvmSnapshot`,
			// `EvmRevert`), so the two names share one counter here as there.
			case 'evm_snapshot':
			case 'anvil_snapshot': {
				// params: [], and returns the new id as a quantity ("0x0" first).
				return takeSnapshot();
			}
			case 'evm_revert':
			case 'anvil_revert': {
				// params: [id], a quantity (hex or decimal string, or a JSON number).
				// Returns true, or false for an id this node does not hold.
				return revertToSnapshot(
					quantity(params[0], args.method, 'a snapshot id', 256n),
				);
			}

			case 'eth_gasPrice':
				return numHex(gasPrice);
			case 'eth_maxPriorityFeePerGas':
				return numHex(maxPriorityFeePerGas);
			case 'eth_feeHistory': {
				// params: [blockCount, newestBlock, rewardPercentiles]. `newestBlock` is
				// HONOURED (it used to be ignored, and the window always ended at the head),
				// and the per-block base fee and gas-used ratio are the stored blocks' own.
				// Only `reward` stays synthetic: this node's priority fee is a constant.
				const rawCount = params[0] ?? '0x1';
				const requested =
					typeof rawCount === 'number' && Number.isSafeInteger(rawCount)
						? rawCount
						: typeof rawCount === 'string' && /^0x[0-9a-fA-F]+$/.test(rawCount)
							? Number(BigInt(rawCount))
							: NaN;
				if (!(requested >= 0))
					throw new RpcError(
						-32602,
						`invalid eth_feeHistory blockCount: ${JSON.stringify(rawCount)}. Expected a hex quantity.`,
					);
				const newest = resolveBlockTag(params[1] ?? 'latest');
				if (newest > latestNumber)
					throw new RpcError(
						-32000,
						`request beyond head block: eth_feeHistory newestBlock is ${newest}, but the head of this node is block ${latestNumber}.`,
					);
				// geth caps a request at 1024 blocks, and nothing precedes block 0.
				const count = Math.max(0, Math.min(requested, 1024, newest + 1));
				const oldest = newest - count + 1;
				const nextBaseFee = (n: number): string => {
					const sb = blockStore.get(n);
					return sb ? sb.header.baseFeePerGas : numHex(minedBaseFee);
				};
				const ratio = (n: number): number => {
					// The header's own `gasUsed` is a documented 0x0 placeholder, so the
					// block's usage is summed from its receipts, which are real.
					const sb = blockStore.get(n);
					if (!sb) return 0;
					let used = 0n;
					for (const th of sb.header.transactions) {
						const r = receipts.get(th);
						if (r) used += BigInt(r.gasUsed);
					}
					const limit = BigInt(sb.header.gasLimit);
					return limit === 0n ? 0 : Number(used) / Number(limit);
				};
				// `reward` must carry ONE entry per requested percentile, per block. Returning a
				// single entry regardless of `rewardPercentiles` breaks any caller that asks for
				// several and indexes them: rocketh requests [10, 50, 80] and reads index 1 and 2,
				// which came back `undefined` and blew up as "Cannot mix BigInt and other types"
				// far from here. This node has a flat fee model, so every percentile is the same
				// value - but the SHAPE has to match the request.
				const percentiles = Array.isArray(params[2]) ? params[2] : [];
				const rewardPerBlock = (
					percentiles.length > 0 ? percentiles : [50]
				).map(() => numHex(maxPriorityFeePerGas));
				return {
					// An empty window is geth's empty answer, oldestBlock included.
					oldestBlock: numHex(count === 0 ? 0 : oldest),
					// One per block in the window PLUS the block after it, which is the
					// stored block when there is one and the next block this node will mine
					// when the window ends at the head.
					baseFeePerGas:
						count === 0
							? []
							: Array.from({length: count + 1}, (_, i) =>
									nextBaseFee(oldest + i),
								),
					gasUsedRatio: Array.from({length: count}, (_, i) =>
						ratio(oldest + i),
					),
					reward: Array.from({length: count}, () => rewardPerBlock),
				};
			}

			case 'eth_sendRawTransaction': {
				return submit(parseTx(params[0]), false);
			}
			case 'eth_sendRawTransactionSync': {
				// The fast path: send + mine + return receipt in ONE call. Default
				// behaviour pairs with auto mining (no receipt polling = the latency win).
				return submit(parseTx(params[0]), true);
			}

			// ---- Trusted-sender variants (senderMode:'trusted' ONLY) ----
			// Same as the eth_* pair above but take an explicit `from` and SKIP
			// ecrecover. `evm_`-namespaced because they are a cheat, not a standard
			// method: the signature on the wire is never verified.
			case 'evm_sendRawTransactionAs': {
				return submit(parseTx(params[0], params[1]), false);
			}
			case 'evm_sendRawTransactionSyncAs': {
				return submit(parseTx(params[0], params[1]), true);
			}

			case 'eth_getTransactionReceipt': {
				const r = receipts.get(String(params[0]).toLowerCase());
				return r ? receiptToRpc(r) : null;
			}
			case 'eth_getTransactionByHash': {
				const hash = String(params[0]).toLowerCase();
				const t = transactions.get(hash);
				if (t) return txToRpc(t);
				const waiting = pending.find((one) => txHashOf(one.tx) === hash);
				return waiting ? txToRpc(describe(waiting)) : null;
			}

			case 'eth_getLogs': {
				// PERF NOTE: this does a full linear scan + filter over `allLogs` (every
				// log ever emitted) on EVERY call — O(total_logs) per query, recomputed
				// each time, no index/cache. `allLogs` is appended in block order. For a
				// local chain this is fine (in-memory, sub-ms for thousands of logs); it
				// only matters for a long-lived session with huge log counts + frequent
				// polling. An optional index (block-range pre-slice / address / topic0)
				// is deferred — see tasks/slim-node-eth-getlogs-index.md. Keep this scan as
				// the authoritative semantics if/when an index is added.
				const f = params[0] ?? {};
				// `blockHash` (EIP-234) pins the query to ONE block. It used to be ignored,
				// which returned the logs of EVERY block. It excludes a range, as in geth,
				// and a hash no block has is an error rather than an empty result, so a
				// typo cannot read as "that block emitted nothing".
				let from: number;
				let to: number;
				if (f.blockHash != null) {
					if (f.fromBlock != null || f.toBlock != null)
						throw new RpcError(
							-32602,
							'invalid eth_getLogs filter: cannot specify both blockHash and fromBlock/toBlock.',
						);
					const n = blockByHash.get(String(f.blockHash).toLowerCase());
					if (n === undefined)
						throw new RpcError(
							-32000,
							`unknown block: eth_getLogs blockHash ${f.blockHash} is not a block on this node.`,
						);
					from = n;
					to = n;
				} else {
					// geth's default for an omitted `fromBlock` is `latest`, not 0; this
					// node has always defaulted to 0 and that is kept (changing it would
					// silently shrink every existing consumer's results).
					from = f.fromBlock != null ? resolveBlockTag(f.fromBlock) : 0;
					to = f.toBlock != null ? resolveBlockTag(f.toBlock) : latestNumber;
				}
				const addrFilter = f.address
					? (Array.isArray(f.address) ? f.address : [f.address]).map(
							(a: string) => a.toLowerCase(),
						)
					: null;
				const topics: (string | string[] | null)[] = f.topics ?? [];
				const out = allLogs.filter((l) => {
					if (l.blockNumber < from || l.blockNumber > to) return false;
					if (addrFilter && !addrFilter.includes(l.address.toLowerCase()))
						return false;
					for (let i = 0; i < topics.length; i++) {
						const want = topics[i];
						if (want == null) continue;
						const have = l.topics[i];
						if (have == null) return false;
						if (Array.isArray(want)) {
							if (
								!want.map((w) => w.toLowerCase()).includes(have.toLowerCase())
							)
								return false;
						} else if (want.toLowerCase() !== have.toLowerCase()) return false;
					}
					return true;
				});
				return out.map(logToRpc);
			}

			case 'eth_subscribe': {
				if (params[0] !== 'newHeads')
					throw new RpcError(
						-32601,
						`subscription type not supported: ${params[0]}`,
					);
				// Return an id; consumers using comlink should prefer onNewHead callback.
				const id = '0x' + Math.floor(Math.random() * 2 ** 48).toString(16);
				return id;
			}
			case 'eth_unsubscribe':
				return true;

			// ---- account/signing methods are intentionally NOT here ----
			case 'eth_sendTransaction':
			case 'eth_accounts':
			case 'eth_sign':
			case 'eth_signTransaction':
			case 'personal_sign':
			case 'personal_unlockAccount':
			case 'wallet_addEthereumChain':
			case 'wallet_switchEthereumChain':
				throw new RpcError(
					-32601,
					`method not supported (execution-only node — sign client-side and use eth_sendRawTransaction): ${args.method}`,
				);

			default:
				throw new RpcError(-32601, `method not found: ${args.method}`);
		}
	}

	// ---------- dump / load ----------
	async function dumpState(): Promise<SerializedState> {
		const accounts: Record<string, string> = {};
		const code: Record<string, string> = {};
		const storage: Record<string, Record<string, string>> = {};

		// EVERY NODE DUMPS THE SAME WAY, storage included: the account and code
		// stacks are plain Maps whose TOP frame is the live set, and storage is
		// per-account with per-checkpoint OVERLAYS, flattened by liveStorage(). A
		// `computeStateRoot` node runs on this same flat state, and its derived trie is NOT
		// serialised: `loadState` rebuilds it from the loaded flat state.
		//
		// THE SERIALISED FORMAT IS NOT THE INTERNAL LAYOUT and must not follow it:
		// this output is persisted data (IndexedDB, loadState fixtures) with existing
		// state behind it. It stays `{address: {slot: value}}` in 0x-hex, and
		// `test/storage-overlay.spec.ts` asserts it byte-identical to a dump taken
		// from the pre-overlay flat layout.
		const accMap = sm.accountStack[sm.accountStack.length - 1];
		const codeMap = sm.codeStack[sm.codeStack.length - 1];
		for (const [addr, acc] of accMap) {
			if (acc !== undefined) accounts[addr] = hex(acc.serialize());
		}
		for (const [addr, c] of codeMap) code[addr] = hex(c);
		for (const [addr, slots] of sm.liveStorage()) {
			for (const [slot, val] of slots) (storage[addr] ??= {})[slot] = hex(val);
		}

		const blocks: SerializedBlock[] = [];
		for (let i = 0; i <= latestNumber; i++) {
			const sb = blockStore.get(i);
			if (sb) blocks.push(sb.header);
		}

		return {
			version: 1,
			chainId,
			hardfork,
			accounts,
			code,
			storage,
			blocks,
			receipts: Object.fromEntries(receipts),
			transactions: Object.fromEntries(transactions),
			// ADDITIVE: a node without `stateHistory` writes no field at all, so its
			// dump is exactly what it was before history existed.
			...(stateHistoryBlocks === undefined ? {} : {history: dumpHistory()}),
		};
	}

	/**
	 * THE UNDO LOG AS THE DUMP CARRIES IT: one serialized record per sealed block,
	 * oldest first, with the OPEN record FOLDED INTO THE HEAD'S RECORD (older
	 * entry winning).
	 *
	 * WHY FOLD rather than dump the open record as a field of its own: `loadState`
	 * treats the loaded state as a baseline and CLEARS the open record, so the
	 * writes since the head was mined (`evm_set*` cheats, a batch that threw
	 * mid-block) become part of the loaded head, which reads them live exactly as
	 * it did before the dump. What must not be lost is their prior values, which
	 * every read BELOW the head consults after the sealed records. Folding keeps
	 * the per-key earliest-wins union over `undo[K+1] .. undo[head]` + open
	 * identical for every K below the head: a key the head's record already names
	 * keeps that (older) value; a key it does not name did not change in the head
	 * block, so its value at the end of the block before equals its value at the
	 * end of the head, which is what the open record holds. The alternative, a
	 * separate `open` field restored as the open record, would make the next mined
	 * block after a reload own writes made before it, and would have been a second
	 * new field for the same answers.
	 *
	 * With NO record for the head (the head is where history starts: genesis, or a
	 * loaded head nothing was mined on), no block below the head is servable, and
	 * the open record is dropped with nothing lost.
	 *
	 * Decisions around the format (this fold, the contiguous restore, `[]` vs no
	 * key) are recorded in
	 * `work/notes/observations/state-history-persistence-decisions.md`.
	 */
	function dumpHistory(): SerializedHistoryBlock[] {
		const out = sealed.map(serializeSealed);
		const open = changeSets?.peekChangeSet();
		const head = out[out.length - 1];
		if (
			open !== undefined &&
			head !== undefined &&
			head.number === latestNumber
		)
			for (const record of [head, head.transactions])
				if (typeof record === 'object')
					mergeSerializedOlderWins(
						record,
						serializeChangeSet(latestNumber, open),
					);
		return out;
	}

	/**
	 * RESTORE the undo log from a dump's `history` (see {@link dumpHistory}), after
	 * the rest of the state is loaded and {@link latestNumber} is the dump's head.
	 * Only the CONTIGUOUS run of records ending at the head block is kept, newest
	 * first, stopping at the first gap and at this node's window (a record at or
	 * below `head - N` serves no block in it, so a dump with more history than N
	 * is truncated to N, and one with less serves what it has). A dump the writer
	 * produced has no gap; a hand-edited or foreign one might, and a read below a
	 * gap would silently be answered from a later state, which is the one thing
	 * the history exists not to do. {@link historyFloor} becomes the block before
	 * the oldest record kept, or the head when none is.
	 */
	function loadHistory(history: SerializedHistoryBlock[], window: number) {
		const kept: SealedBlock[] = [];
		let expected = latestNumber;
		for (let i = history.length - 1; i >= 0; i--) {
			const record = history[i];
			if (record.number !== expected || record.number <= latestNumber - window)
				break;
			kept.push(deserializeSealed(record));
			expected--;
		}
		kept.reverse();
		sealed.push(...kept);
		historyFloor = kept.length > 0 ? kept[0].number - 1 : latestNumber;
	}

	/**
	 * What becomes of the code a load found without its account (ADR 0026). AFTER the
	 * history is there, so that it is recorded as a change made since the head, as a cheat
	 * is: a past block is read, and traced, as it was.
	 */
	async function settleLeftCode(leftCode: LeftCode): Promise<void> {
		if (leftCode === 'dropped') sm.dropLeftCode();
		if (leftCode !== 'given back') return;
		const [codes, accounts] = [sm.codeStack[0], sm.accountStack[0]];
		for (const [key, code] of [...codes])
			if (isLeft(accounts.get(key), hex(code)))
				await sm.putCode(createAddressFromString(key), code);
	}

	/**
	 * `leftCode` says what becomes of code whose account is gone or has none, which webevm
	 * 0.18 or before left in its saves (ADR 0026). The accounts are the truth, so it is
	 * dropped. Only a log it wrote after such a save needs it: see `restoreFromLog`.
	 */
	async function loadState(
		state: SerializedState,
		leftCode: LeftCode = 'dropped',
	): Promise<void> {
		// THE FORK IS PART OF THE CHAIN, so a dump from another one is REFUSED, before
		// anything is written. A block's hash covers the header fields its fork
		// defines (Prague adds `requestsHash`), and the headers below are rebuilt
		// with THIS node's `Common`, so a Cancun chain loaded into a Prague node
		// would come back with every block hash changed and a next block naming a
		// parent no lookup resolves. An unlabelled dump predates the field, when
		// every node ran Cancun. This also guards a persisted chain: a node restored
		// from IndexedDB after `hardfork` changed fails to come up, naming the option,
		// and leaves the stored chain untouched.
		const dumpedFork = state.hardfork ?? HARDFORK_OF_AN_UNLABELLED_DUMP;
		if (dumpedFork !== hardfork)
			throw new Error(
				`webevm: this state was dumped from a node running hardfork '${dumpedFork}'` +
					(state.hardfork === undefined
						? ` (it carries no hardfork, so it predates the option, when every node ran Cancun)`
						: ``) +
					` and this node runs '${hardfork}'. A chain's block hashes depend on its fork, so it ` +
					`cannot be loaded into a node on another one. Create the node with hardfork: '${dumpedFork}' to load it.`,
			);
		// Built first, so that a head no block can be made of is refused before
		// anything is written: every read at `latest` needs it.
		const headRecord = state.blocks.at(-1);
		const loadedHead =
			headRecord === undefined ? undefined : rebuildBlock(headRecord);
		// A pending next timestamp was set against the OLD head; the loaded one may
		// already be past it (the clock's offset and interval are node settings and
		// stay).
		nextTimestamp = undefined;
		// Rehydrate accounts/code/storage directly into SimpleStateManager.
		for (const [addr, accHex] of Object.entries(state.accounts)) {
			const acc = createAccountFromRLP(hexToBytes(accHex));
			await sm.putAccount(createAddressFromString(addr), acc);
		}
		// Kept while it loads, whatever becomes of it (below).
		sm.leavesCode = false;
		sm.hasLeftCode = false;
		for (const [addr, c] of Object.entries(state.code)) {
			const address = createAddressFromString(addr);
			if (isLeft(await sm.getAccount(address), c)) {
				sm.setCodeAt(address.toString(), hexToBytes(c));
				sm.hasLeftCode = true;
			} else await sm.putCode(address, hexToBytes(c));
		}
		for (const [addr, slots] of Object.entries(state.storage)) {
			for (const [slot, val] of Object.entries(slots)) {
				await sm.putStorage(
					createAddressFromString(addr),
					hexToBytes(slot),
					hexToBytes(val),
				);
			}
		}

		// Rebuild block list / receipts / tx / logs index.
		receipts.clear();
		transactions.clear();
		blockStore.clear();
		blockByHash.clear();
		allLogs = [];
		for (const [h, r] of Object.entries(state.receipts)) receipts.set(h, r);
		for (const [h, t] of Object.entries(state.transactions))
			transactions.set(h, t);

		for (const sh of state.blocks) {
			// Collect this block's logs from receipts (preserves order).
			const logs: SerializedLog[] = [];
			for (const th of sh.transactions) {
				const r = receipts.get(th);
				if (r) logs.push(...r.logs);
			}
			// A dump from before `SerializedBlock` had a bloom gets one REBUILT rather
			// than defaulted to zero: its receipts carry their own blooms, so the block
			// bloom is derivable, and an old state that pre-filtered to nothing would be
			// the very defect this field was added to close.
			const header: SerializedBlock =
				sh.logsBloom === undefined
					? {...sh, logsBloom: bloomOfReceipts(sh.transactions)}
					: sh;
			blockStore.set(sh.number, {
				header,
				timestamp: BigInt(sh.timestamp),
				logs,
			});
			blockByHash.set(sh.hash, sh.number);
			allLogs.push(...logs);
			latestNumber = sh.number;
		}
		if (loadedHead !== undefined) {
			headBlock = {
				header: blockStore.get(latestNumber)!.header,
				block: loadedHead,
			};
			parentHash = loadedHead.hash();
		}

		// A LOADED STATE IS A BASELINE, NOT HISTORY: the record is cleared, like the
		// construction baselines at genesis. The dump carries no change set for its
		// head, so there is none to report for it either.
		changeSets?.takeChangeSet();
		headBlockChangeSet = undefined;
		// ...and the history the node held described the state this load just
		// replaced, so it goes. What replaces it is the dump's own history, when the
		// dump carries one and this node keeps any: otherwise history starts again at
		// the loaded head (an older dump, or a node without `stateHistory`, which
		// ignores the field).
		sealed.length = 0;
		historyFloor = latestNumber;
		if (stateHistoryBlocks !== undefined && state.history !== undefined)
			loadHistory(state.history, stateHistoryBlocks);
		await settleLeftCode(leftCode);
		// ...and the derived trie described that replaced state too. It is REBUILT
		// from the loaded flat state, once, exactly as at construction: the dump
		// carries no trie (it never has to: the flat state determines it), and a
		// load is a baseline in no change set, so nothing else would put it there.
		if (computeStateRoot)
			derivedTrie = await DerivedStateTrie.build(sm, common);
	}

	/**
	 * SNAPSHOTS: `evm_snapshot` returns an id for the chain as it stands, and
	 * `evm_revert(id)` puts it back, under anvil's names too (`anvil_snapshot` /
	 * `anvil_revert`). Why the core and why these names: ADR 0016's principle (a
	 * cheat that is not account policy, under the names the other dev nodes use),
	 * applied in ADR 0017.
	 *
	 * BUILT ON THE NODE'S OWN `dumpState` / `loadState`: a snapshot holds a dump,
	 * a revert empties the state and loads it, so everything a dump carries
	 * (state, blocks, receipts, transactions, logs, the `stateHistory` window) is
	 * restored by construction, and the derived trie is rebuilt. Both run here,
	 * inside the serialisation point every request runs in (ADR 0012). The cost is
	 * O(state) per snapshot and per revert; it is measured and stated in the
	 * README (docs/spikes/snapshots-in-the-core/measurement.md). A cheaper
	 * mechanism over the undo log (ADR 0013) is a later change if that asks for one.
	 *
	 * WHAT A DUMP DOES NOT CARRY, AND A SNAPSHOT DOES, because a snapshot is of
	 * this NODE rather than a portable chain:
	 *
	 *   - the undo log EXACTLY, and the open record (writes since the head was
	 *     mined). A dump folds the open record into the head's record and a load
	 *     makes those writes part of the head (`dumpHistory`), which answers every
	 *     read the same until the next block is mined, but then the old head would
	 *     read the cheats where a node that never reverted reads the values before
	 *     them. So the records are kept unfolded and put back after the load.
	 *   - the PENDING transactions (when they wait for a block): Hardhat restores
	 *     its mem pool (EDR crates/edr_provider/src/data.rs, `make_snapshot` /
	 *     `revert_to_snapshot`, `mem_pool`) and anvil its pool (foundry
	 *     crates/anvil/src/eth/api.rs, `evm_snapshot` / `evm_revert`,
	 *     `pool_snapshots`).
	 *   - THE CLOCK (ADR 0016), decided as anvil does it: a pending NEXT TIMESTAMP
	 *     and the OFFSET are restored, the INTERVAL is kept. anvil's `TimeSnapshot`
	 *     holds the offset and the next timestamp but not the interval
	 *     (crates/anvil/src/eth/backend/time.rs, `snapshot` / `restore`). Hardhat
	 *     restores its next timestamp and its offset too (it has no interval), but
	 *     ADDS the wall-clock seconds elapsed since the snapshot to the offset, so
	 *     that its clock reads what it read at the snapshot (EDR `data.rs`: "now +
	 *     new_offset == snapshot_date + old_offset"). That is not done here: anvil
	 *     is this node's reference where the two differ (ADR 0016), and on a pinned
	 *     `blockEnv.timestamp`, the clock a reproducible test uses, there is no wall
	 *     time to compensate for.
	 *
	 * IDS AND CONSUMPTION ARE ANVIL'S: one counter for both names, the first id
	 * "0x0" (anvil's `StateSnapshots` starts at zero, foundry
	 * crates/evm/core/src/state_snapshot.rs; Hardhat's starts at 1, as ganache's
	 * did, and is a `U64` quantity too), never reissued. Reverting to an id
	 * CONSUMES it and every id after it, earlier ones staying usable (both nodes:
	 * anvil `StateSnapshots::remove` and `revert_state_snapshot`'s `retain`, EDR's
	 * `split_off`); an id not held is `false`, not an error, on both. viem sends
	 * `evm_snapshot` / `evm_revert` in every test-client mode and discards the
	 * revert's result.
	 *
	 * NOT DONE, on purpose: a revert emits no `newHeads` (the head moves back, and
	 * the subscription is for new heads; anvil emits removed logs to log filters,
	 * which this node has none of). A `loadState` leaves snapshots held, since
	 * each is a whole chain of its own, so a revert after a load brings back the
	 * chain from before it. Snapshots live in memory and are not persisted.
	 */
	interface NodeSnapshot {
		readonly state: SerializedState;
		readonly sealed: SerializedHistoryBlock[];
		readonly historyFloor: number;
		readonly open: SerializedHistoryBlock | undefined;
		readonly headBlock: SerializedHistoryBlock | undefined;
		readonly pending: SubmittedTx[];
		readonly nextTimestamp: bigint | undefined;
		readonly timeOffset: bigint;
	}
	const snapshots = new Map<bigint, NodeSnapshot>();
	let nextSnapshotId = 0n;

	async function takeSnapshot(): Promise<string> {
		const open = changeSets?.peekChangeSet();
		const id = nextSnapshotId++;
		snapshots.set(id, {
			state: await dumpState(),
			sealed: sealed.map(serializeSealed),
			historyFloor,
			open: open && serializeChangeSet(latestNumber, open),
			headBlock:
				headBlockChangeSet &&
				serializeChangeSet(latestNumber, headBlockChangeSet),
			pending: [...pending],
			nextTimestamp,
			timeOffset,
		});
		return numHex(id);
	}

	async function revertToSnapshot(id: bigint): Promise<boolean> {
		const snapshot = snapshots.get(id);
		if (snapshot === undefined) return false;
		for (const held of [...snapshots.keys()])
			if (held >= id) snapshots.delete(held);
		// A load writes over what is there and removes nothing, so the state is
		// emptied first: an account created after the snapshot must not survive.
		sm.clearState();
		await loadState(snapshot.state);
		sealed.length = 0;
		sealed.push(...snapshot.sealed.map(deserializeSealed));
		historyFloor = snapshot.historyFloor;
		if (snapshot.open !== undefined)
			sm.replaceChangeSet(deserializeChangeSet(snapshot.open));
		headBlockChangeSet =
			snapshot.headBlock && deserializeChangeSet(snapshot.headBlock);
		pending.splice(0, pending.length, ...snapshot.pending);
		nextTimestamp = snapshot.nextTimestamp;
		timeOffset = snapshot.timeOffset;
		return true;
	}

	// ---------- persistence auto-load on creation ----------
	if (dumpAdapter) {
		const saved = await dumpAdapter.load();
		if (saved && saved.chainId === chainId) await loadState(saved);
	}

	// The dump is taken inside the chain, so it is a snapshot of a settled state,
	// and the hook is AWAITED inside it too, so a request does not resolve before
	// its state is durable (`test/persistence-reload.spec.ts` reloads the page on
	// the strength of that). A request arriving while the hook runs simply queues.
	async function persistIfNeeded() {
		if (!dumpAdapter) return;
		await dumpAdapter.save(await dumpState());
	}

	/**
	 * LOAD A LOGGED CHAIN, at construction (ADR 0019): the base dump, then every
	 * record after the one it covers, each block rebuilt under the header fields
	 * it RECORDED (so its hash comes out as it did) and checked against its three
	 * witnesses. Anything that would make the replayed chain differ from the saved
	 * one is REFUSED, failing `createNode`, and nothing is written: a record of an
	 * unknown format, a gap in `seq`, records with no base dump, a block whose
	 * parent is not the head, a transaction the replay refuses, or a block whose
	 * hash, receipts or state root come out different.
	 *
	 * A store holding nothing OWES a base dump of this node's genesis
	 * ({@link baseOwed}), so the base a log replays onto is always written down
	 * rather than rebuilt from options that may have changed. One whose base dump
	 * is UNTAGGED (written by `save()` or by a webevm before the log) is loaded,
	 * and owes it re-written tagged, which drops any record it holds: such a base
	 * dump replaced whatever the log said. One whose base dump is another chain's
	 * (`chainId`) owes this genesis in its place, as the whole-dump path replaces
	 * it on its first save. NOTHING IS WRITTEN HERE: the owed base dump is written
	 * by the first job that changes state, so a node that only reads (a probe that
	 * opens the store to look, then disposes) leaves the store exactly as it was,
	 * and a later node with other genesis options builds its own genesis.
	 */
	async function restoreFromLog(adapter: LogPersistenceAdapter): Promise<void> {
		const saved = await adapter.loadLog();
		const records = saved?.records ?? [];
		const lastSeq = records.reduce((m, r) => Math.max(m, r.seq ?? 0), 0);
		if (saved === null || saved.base === null) {
			if (records.length > 0)
				throw refuseReplay(
					`the store holds ${records.length} log record(s) and no base dump to replay them onto`,
				);
			baseOwed = true;
			return;
		}
		if (saved.base.chainId !== chainId) {
			logSeq = lastSeq;
			baseOwed = true;
			return;
		}
		// The base dump IS the state: what this node built at genesis from its own
		// options goes first, so an account the saved chain never had cannot
		// survive into it (a load alone writes over and removes nothing).
		//
		const {base, covers} = saved;
		const next = records.filter((r) => covers !== undefined && r.seq > covers);
		const holdsLeftCode = Object.entries(base.code).some(([address, code]) => {
			const account = base.accounts[address];
			return isLeft(
				account === undefined
					? undefined
					: createAccountFromRLP(hexToBytes(account)),
				code,
			);
		});
		const blocks = next.filter((r) => r.kind === 'block');
		const rooted = blocks.findLast((r) => r.stateRoot !== ZERO_ROOT);
		/** Reads it all. What refuses it, or the state root it has where `rooted` is. */
		const read = (leftCode: LeftCode, wantsRoot = false) =>
			replayLog(
				base,
				covers,
				records,
				lastSeq,
				leftCode,
				wantsRoot ? rooted : undefined,
			).then(
				(root) => ({root, refusal: undefined}),
				(refusal: unknown) => ({root: undefined, refusal}),
			);
		const orRefused = async (...readings: LeftCode[]) => {
			let first: unknown;
			for (const leftCode of readings) {
				const {refusal} = await read(leftCode);
				if (refusal === undefined) return;
				first ??= refusal;
			}
			throw first;
		};
		if (next.length === 0 || next[next.length - 1].leavesNoCode)
			await orRefused('dropped');
		else if (!holdsLeftCode) await orRefused('kept', 'dropped');
		else {
			// A LOG THAT 0.18 OR BEFORE WROTE LAST, WITH LEFT CODE (ADR 0026). That version reads
			// it by giving the code back to its account, and may have gone on from there. Or the
			// log was not reopened since, and it is what was mined that replays: with the code
			// left where it was, and the accounts as they were. Often only one of them holds.
			const mined = await read('kept', true);
			const reopened = await read('given back', true);
			const tell = (how: string) =>
				console.warn(
					'webevm: the saved chain was written by webevm 0.18 or before, and can be read in two ways: ' +
						'a contract that was destroyed, or an EIP-7702 delegation that was removed, is there again or not. ' +
						`It is opened ${how}. See ADR 0026.`,
				);
			// Another engine, or roots from some block on, is another visit.
			const wasReopened =
				new Set(blocks.map((r) => `${r.engine} ${r.stateRoot === ZERO_ROOT}`))
					.size > 1;
			if (reopened.refusal !== undefined) {
				await orRefused('kept', 'dropped').catch(() => {
					throw reopened.refusal;
				});
				if (wasReopened)
					tell('as it was mined, without it, since the other way is refused');
			} else if (mined.refusal === undefined) {
				// Both do. If there is no sign of another visit, a state root says which it was.
				// It never refuses the chain.
				const root = rooted?.stateRoot;
				const isKnown = root !== undefined && reopened.root === root;
				if (!wasReopened && !isKnown) {
					if (root !== undefined && mined.root === root)
						await orRefused('kept');
					else
						tell('as the version that wrote it opens it, with it there again');
				}
			} else if (!wasReopened && blocks.some((r) => r.engine !== engine.id))
				// Another engine may refuse what was mined for its own reasons.
				tell(
					'as the version that wrote it opens it, with it there again, since the other way is refused on this engine',
				);
		}
		// From here on it is as this version leaves it. A store that held such code is written
		// anew before the next change, now that the chain has opened, so that no record of this
		// version ever follows it.
		if (holdsLeftCode || sm.hasLeftCode) baseOwed = true;
		sm.dropLeftCode();
	}

	/**
	 * One reading of a saved log, from its base dump. Throws when it is not the chain saved.
	 * Gives the state root after `rooted`.
	 */
	async function replayLog(
		base: SerializedState,
		covers: number | undefined,
		records: readonly PersistedLogRecord[],
		lastSeq: number,
		leftCode: LeftCode,
		rooted: PersistedLogRecord | undefined,
	): Promise<string | undefined> {
		let root: string | undefined;
		recordsSinceCompaction = 0;
		sm.clearState();
		await loadState(base, 'kept');
		// The history the base dump folded, put back apart (see `dumpForLog`).
		if (stateHistoryBlocks !== undefined && base.unfolded !== undefined) {
			const {head, open} = base.unfolded;
			const last = sealed[sealed.length - 1];
			if (
				head !== undefined &&
				last !== undefined &&
				last.number === head.number
			)
				sealed[sealed.length - 1] = deserializeSealed(head);
			sm.replaceChangeSet(deserializeChangeSet(open));
		}
		await settleLeftCode(leftCode);
		if (covers === undefined) {
			logSeq = lastSeq;
			baseOwed = true;
			return;
		}
		logSeq = covers;
		logTip = base.logTip ?? ZERO_HASH;
		for (const r of records) {
			if (r.seq <= covers) continue;
			if (r.format !== PERSISTED_LOG_FORMAT)
				throw refuseReplay(
					`record ${r.seq} has format ${JSON.stringify(r.format)}, and this webevm reads format ${PERSISTED_LOG_FORMAT} only`,
				);
			if (r.seq !== logSeq + 1)
				throw refuseReplay(
					`the log jumps from record ${logSeq} to record ${r.seq}, so a record is missing`,
				);
			if (r.prev !== logTip)
				throw refuseReplay(
					`record ${r.seq} does not follow the record before it (two nodes wrote this store at once, or the log is damaged)`,
				);
			// As the version that wrote it did, or the one that read it all since.
			if (!r.leavesNoCode || leftCode !== 'dropped') sm.leavesCode = true;
			else if (sm.leavesCode) sm.dropLeftCode();
			if (r.kind === 'block') {
				await replayBlock(r);
				if (r === rooted)
					root = hex((await DerivedStateTrie.build(sm, common)).root());
			} else if (r.kind === 'cheat') {
				if (!LOGGED_CHEATS.has(r.method))
					throw refuseReplay(
						`record ${r.seq} is a cheat '${r.method}', which is not a state cheat this webevm logs`,
					);
				try {
					await request({method: r.method, params: r.params});
				} catch (e) {
					throw refuseReplay(
						`record ${r.seq}, the cheat '${r.method}', fails on replay (${(e as Error)?.message ?? e})`,
					);
				}
			} else
				throw refuseReplay(
					`record ${(r as PersistedLogRecord).seq} is of unknown kind ${JSON.stringify((r as {kind?: unknown}).kind)}`,
				);
			logSeq = r.seq;
			logTip = recordDigest(r);
			recordsSinceCompaction++;
		}
		return root;
	}

	/**
	 * WRITE THE BASE DUMP THE STORE IS OWED ({@link baseOwed}: a fresh store,
	 * another chain's, an untagged one), just BEFORE the first change this node
	 * makes: a block about to be mined, a state cheat about to run. It is the
	 * state as this node opened it, under a fresh tip (it replaces whatever the
	 * store held), covering every record the store held; the change's own record
	 * then follows it. A crash between the two leaves that base dump, which is
	 * the chain as of the last request that resolved.
	 *
	 * A write that fails does not fail the change: the base dump is then owed as
	 * a compaction ({@link compactionNeeded}), so the job's flush writes one
	 * covering the change too (failing the request if the store still cannot be
	 * written), and still nothing is appended. No record is ever appended over a
	 * base dump that does not cover what came before it (an untagged one would
	 * drop it on load).
	 */
	async function payOwedBase(): Promise<void> {
		if (!baseOwed) return;
		baseOwed = false;
		try {
			logTip = freshLogTip(logTip);
			await logAdapter!.compactLog(await dumpForLog(), logSeq);
		} catch {
			compactionNeeded = true;
		}
	}

	/** Rebuild one logged block and hold it to its witnesses. */
	async function replayBlock(r: PersistedBlockRecord): Promise<void> {
		const at = `block ${r.number} (record ${r.seq}, mined by the '${r.engine}' engine, replayed on '${engine.id}')`;
		if (r.parentHash !== hex(parentHash))
			throw refuseReplay(
				`${at} names parent ${r.parentHash}, and the chain's head is ${hex(parentHash)}`,
			);
		let out: Awaited<ReturnType<typeof executeAndMine>>;
		try {
			const txs = r.transactions.map(({raw, sender}) => {
				const bytes = raw instanceof Uint8Array ? raw : hexToBytes(String(raw));
				return {
					tx: createTxFromRLP(bytes, {common}),
					raw: bytes,
					sender: createAddressFromString(sender),
				};
			});
			out = await executeAndMine(txs, {replay: r});
		} catch (e) {
			throw refuseReplay(
				`${at} cannot be replayed: ${(e as Error)?.message ?? e}`,
			);
		}
		if (out.blockHash !== r.hash)
			throw refuseReplay(
				`${at} comes out with hash ${out.blockHash}, and the log recorded ${r.hash}`,
			);
		const outcome = receiptsDigest(out.txHashes.map((h) => receipts.get(h)!));
		if (outcome !== r.outcome)
			throw refuseReplay(
				`${at} comes out with different receipts (status, gas, logs or created address) than the ones it was mined with`,
			);
		// Roots are compared only when both sides computed one: `computeStateRoot`
		// changes no execution, so turning it on or off between writing and
		// reloading is not a different chain (a block written without it carries
		// the zero placeholder).
		const root = blockStore.get(out.blockNumber)!.header.stateRoot;
		if (root !== ZERO_ROOT && r.stateRoot !== ZERO_ROOT && root !== r.stateRoot)
			throw refuseReplay(
				`${at} comes out with state root ${root}, and the log recorded ${r.stateRoot}`,
			);
	}

	/**
	 * END A JOB'S PERSISTENCE (log adapters only): append the records the job
	 * produced, in one call the job's own request awaits, so the request resolves
	 * only once its blocks are durable, exactly as the whole-dump `save` made it.
	 * When the log alone can no longer reproduce the state ({@link compactionNeeded})
	 * a base dump is written instead, and awaited too, since it IS the durable copy
	 * of what the job did. Then the compaction policy: past `compactEvery` records
	 * one is queued as a job of its own, and the idle timer is re-armed.
	 *
	 * `changed` says whether THIS job changed state (it produced records, or it
	 * made a compaction necessary). A job that did not, a read, still writes a
	 * base dump the node owes (after an append that failed), so that what it
	 * serves is durable; but when that write fails it reports it and resolves,
	 * and later reads do not retry until a state-changing job has. A store that
	 * cannot be written fails the requests that need it, not every read.
	 */
	async function flushLog(changed: boolean): Promise<void> {
		if (logAdapter === undefined) return;
		// A change made while the store's base dump is still owed (one
		// `payOwedBase` did not precede: a `loadState`, a revert, a failure) is
		// written as a base dump covering it, never appended. A job that changed
		// nothing leaves it owed, and writes nothing.
		if (baseOwed && changed) compactionNeeded = true;
		if (compactionNeeded) {
			if (!changed && compactionFailedOnRead) return;
			try {
				await (
					await compactNow()
				).written;
				compactionFailedOnRead = false;
			} catch (e) {
				if (changed) throw e;
				compactionFailedOnRead = true;
				reportCompactionFailure(e);
			}
			return;
		}
		if (journal.length === 0) return;
		const batch = journal.splice(0, journal.length);
		try {
			await logAdapter.appendLog(batch);
		} catch (e) {
			// The batch may not be durable, and the next one must not leave a gap:
			// the next flush writes a base dump covering all of it.
			compactionNeeded = true;
			armIdleCompaction();
			throw e;
		}
		recordsSinceCompaction += batch.length;
		if (recordsSinceCompaction >= compactEvery)
			void serialise(() => compactIfDue(compactEvery)).catch(
				reportCompactionFailure,
			);
		armIdleCompaction();
	}

	const compactEvery =
		logAdapter?.compactEvery !== undefined &&
		Number.isSafeInteger(logAdapter.compactEvery) &&
		logAdapter.compactEvery > 0
			? logAdapter.compactEvery
			: DEFAULT_COMPACT_EVERY;
	const compactWhenIdle =
		logAdapter?.compactWhenIdle === false
			? undefined
			: (logAdapter?.compactWhenIdle ?? DEFAULT_COMPACT_WHEN_IDLE);
	let idleTimer: ReturnType<typeof setTimeout> | undefined;
	let disposed = false;

	function armIdleCompaction(): void {
		if (compactWhenIdle === undefined || disposed) return;
		if (idleTimer !== undefined) clearTimeout(idleTimer);
		idleTimer = setTimeout(() => {
			idleTimer = undefined;
			void serialise(() =>
				compactIfDue(Math.max(1, compactWhenIdle.minRecords)),
			).catch(reportCompactionFailure);
		}, compactWhenIdle.afterMs);
	}

	function reportCompactionFailure(e: unknown): void {
		console.error(
			'webevm: a persistence write failed outside the request that caused it. The base dump and the records written before it are intact, and the next compaction will try again.',
			e,
		);
	}

	/**
	 * A POLICY COMPACTION, as a job of its own: taken when `min` records wait and
	 * no base dump is being written (then the idle timer is re-armed, so it is
	 * taken later rather than never). The node is held only while the dump is
	 * built; the write goes on in the background, and the requests behind it run
	 * meanwhile. It can be taken at ANY moment, a cheat since the head included,
	 * because the base dump carries the history it would otherwise fold
	 * ({@link dumpForLog}).
	 */
	async function compactIfDue(min: number): Promise<void> {
		if (logAdapter === undefined) return;
		// Nothing changed since the store was opened: nothing to write.
		if (baseOwed && !compactionNeeded) return;
		if (compactionNeeded) {
			await (
				await compactNow()
			).written;
			return;
		}
		if (recordsSinceCompaction < min) return;
		if (compactionWrite !== undefined) {
			armIdleCompaction();
			return;
		}
		const {written} = await compactNow();
		written.catch(reportCompactionFailure);
	}

	/**
	 * THE BASE DUMP OF A PERSISTENCE LOG: `dumpState()`, plus, on a node with
	 * `stateHistory`, the head's undo record and the open record UNFOLDED
	 * (`unfolded`). A dump folds the open record (cheats since the head) into the
	 * head's record, which answers every read the same until the next block and
	 * then attributes those cheats to the old head; a log carries on mining after
	 * its base dump, so it needs them apart, as `evm_snapshot` keeps them
	 * (`takeSnapshot`). The folded `history` stays in the dump as well, so any
	 * other reader of it (`loadState`, the adapter's `load()`) is right as before.
	 */
	async function dumpForLog(): Promise<SerializedState> {
		const state: SerializedState = {
			...(await dumpState()),
			logTip,
			leavesNoCode: true,
		};
		if (stateHistoryBlocks === undefined || changeSets === undefined)
			return state;
		const open = changeSets.peekChangeSet();
		const head = sealed[sealed.length - 1];
		if (open === undefined) return state;
		return {
			...state,
			unfolded: {
				open: serializeChangeSet(latestNumber, open),
				...(head !== undefined && head.number === latestNumber
					? {head: serializeSealed(head)}
					: {}),
			},
		};
	}

	/**
	 * DUMP NOW and start writing it as the base dump covering every record so far.
	 * Returns once the dump is taken; `written` settles with the write. Base dumps
	 * are written one after another, never two at once. A write that fails puts
	 * back what it was to clear: the count of records waiting, and the need for a
	 * base dump if there was one.
	 */
	async function compactNow(): Promise<{written: Promise<void>}> {
		const adapter = logAdapter!;
		const covers = logSeq;
		const needed = compactionNeeded;
		const waiting = recordsSinceCompaction;
		// Everything the journal holds is in this dump.
		journal.length = 0;
		// A base dump that REPLACES what the log said (a `loadState`, a revert, a
		// change no record describes, a failed append) starts a new chain: no
		// record written on the old tip (by another tab on this store) may follow
		// it. Safe, since nothing is appended while a compaction is owed.
		if (needed) logTip = freshLogTip(logTip);
		const state = await dumpForLog();
		compactionNeeded = false;
		// This base dump replaces whatever the store held, so it is no longer owed
		// (and if its write fails, `compactionNeeded` comes back instead).
		baseOwed = false;
		recordsSinceCompaction = 0;
		if (idleTimer !== undefined) clearTimeout(idleTimer);
		idleTimer = undefined;
		const previous = compactionWrite;
		const written = (async () => {
			if (previous !== undefined) await previous.catch(swallow);
			await adapter.compactLog(state, covers);
		})();
		const tracked: Promise<void> = written.then(
			() => {
				if (compactionWrite === tracked) compactionWrite = undefined;
			},
			() => {
				if (compactionWrite === tracked) compactionWrite = undefined;
				if (needed) compactionNeeded = true;
				recordsSinceCompaction += waiting;
			},
		);
		compactionWrite = tracked;
		return {written};
	}

	/**
	 * A JOB, WITH ITS PERSISTENCE: on a log adapter the job's records are flushed
	 * when it ends, failed or not (a `mine` of several blocks that fails on the
	 * second has a first to keep). Without one, the job as it was.
	 */
	async function logged<T>(job: () => Promise<T>): Promise<T> {
		if (logAdapter === undefined) return job();
		const neededBefore = compactionNeeded;
		changedUnrecorded = false;
		const changed = () =>
			journal.length > 0 ||
			changedUnrecorded ||
			(compactionNeeded && !neededBefore);
		let out: T;
		try {
			out = await job();
		} catch (e) {
			await flushLog(changed()).catch(reportCompactionFailure);
			throw e;
		}
		await flushLog(changed());
		return out;
	}

	// The logged chain is restored HERE rather than beside the whole-dump load
	// above, once everything it uses is declared, and still before the interval
	// timer is armed, for the reason that timer is armed last.
	if (logAdapter) await restoreFromLog(logAdapter);

	/**
	 * ARM INTERVAL MINING, once the node is otherwise built.
	 *
	 * COALESCED, which a plain `setInterval` is not. The timer keeps firing while
	 * the chain is busy, so without this a period shorter than the work in flight
	 * (say `intervalMs: 50` against the 209 ms `eth_estimateGas` search ADR 0012
	 * measures) appends a mine per tick and they drain afterwards as a burst of
	 * empty blocks — and if mining outruns the period the queue never stops growing.
	 * At most ONE tick is ever waiting: the flag is cleared when the job STARTS, so
	 * a tick that arrives during a mine still schedules the next one.
	 *
	 * It goes THROUGH the serialisation point like every other way a block gets
	 * mined, because a timer is a concurrency source the consumer never sees: it
	 * fires whenever the event loop reaches it, which before this meant in the
	 * middle of whatever `eth_call` happened to be executing.
	 */
	let minePending = false;
	if (miningConfig.type === 'interval') {
		const {intervalMs} = miningConfig;
		nextTick = Date.now() + intervalMs;
		intervalTimer = setInterval(() => {
			nextTick = Date.now() + intervalMs;
			if (minePending) return;
			minePending = true;
			// The flag is cleared as the job STARTS rather than when it finishes, so a
			// tick arriving during a mine still schedules the next one, and a mine that
			// THROWS cannot strand the flag and silently stop interval mining.
			void serialise(() => {
				minePending = false;
				return logged(mineBlock);
			}).catch(reportCompactionFailure);
		}, intervalMs);
	}

	// wrap mine() to persist
	async function mineAndPersist() {
		if (logAdapter !== undefined) return logged(mineBlock);
		const r = await mineBlock();
		await persistIfNeeded();
		return r;
	}

	// wrap request so state-changing methods persist after mining
	/** {@link request}, where a state cheat is written whole or not at all. */
	async function baseRequest(args: RequestArguments): Promise<unknown> {
		if (!LOGGED_CHEATS.has(args.method)) return request(args);
		const undo = sm.openUndo();
		try {
			const out = await request(args);
			undo.keep();
			return out;
		} catch (e) {
			undo.undo();
			throw e;
		}
	}
	async function persistingRequest(args: RequestArguments): Promise<unknown> {
		if (logAdapter !== undefined) return logged(() => loggingRequest(args));
		const mined = blocksMined;
		let out: unknown;
		try {
			out = await baseRequest(args);
		} catch (e) {
			// Refused, and the block of the others was mined all the same. The refusal is
			// what this caller hears, whatever the store says.
			if (blocksMined !== mined)
				await persistIfNeeded().catch((failed) =>
					console.error('webevm: the chain could not be saved.', failed),
				);
			throw e;
		}
		if (
			// Whatever mined: a transaction, a mining cheat, automine turned on.
			blocksMined !== mined ||
			// (told to mine none, they save all the same)
			args.method === 'evm_mine' ||
			args.method === 'anvil_mine' ||
			args.method === 'hardhat_mine' ||
			// A revert replaces the chain, so the store must hold the reverted one
			// (an id the node did not hold changed nothing).
			((args.method === 'evm_revert' || args.method === 'anvil_revert') &&
				out === true)
		) {
			await persistIfNeeded();
		}
		return out;
	}

	/**
	 * A REQUEST ON A LOG ADAPTER: a state cheat becomes a record (its parameters
	 * cloned BEFORE it runs, so a parameter that cannot be stored refuses the
	 * cheat rather than leaving a change no record describes), and a revert that
	 * replaced the chain asks for a base dump. Blocks record themselves where they
	 * are mined (`executeAndMine`), whichever request mined them.
	 */
	async function loggingRequest(args: RequestArguments): Promise<unknown> {
		const cheat = LOGGED_CHEATS.has(args.method);
		let params: unknown[] = [];
		if (cheat) {
			try {
				params = structuredClone((args.params as unknown[] | undefined) ?? []);
			} catch (e) {
				throw new RpcError(
					-32602,
					`${args.method}: its parameters cannot be persisted (${(e as Error)?.message ?? e})`,
				);
			}
			// The store's base dump, if it is owed, goes before the cheat's change
			// (and its record after it). A cheat that then refuses its parameters
			// has had the base dump written for nothing, which is harmless.
			await payOwedBase();
		}
		const out = await baseRequest(args);
		if (cheat) {
			pushRecord({
				format: PERSISTED_LOG_FORMAT,
				seq: ++logSeq,
				prev: logTip,
				kind: 'cheat',
				method: args.method,
				params,
				leavesNoCode: true,
			});
		}
		if (
			(args.method === 'evm_revert' || args.method === 'anvil_revert') &&
			out === true
		)
			needsBaseDump();
		return out;
	}

	/** `node.loadState` on a log adapter: the loaded chain becomes the base dump. */
	async function loadStateAndPersist(state: SerializedState): Promise<void> {
		if (logAdapter === undefined) return loadState(state);
		return logged(async () => {
			try {
				await loadState(state);
			} finally {
				// Even a load that failed part way may have written state.
				needsBaseDump();
			}
		});
	}

	// The idle timer may only fire once the node is built (see the interval
	// timer above for why): a log replayed at construction arms it here.
	if (recordsSinceCompaction > 0) armIdleCompaction();

	// THE PUBLIC SURFACE, AND THE ONLY PLACE THE LOCK IS TAKEN. Everything above
	// this line calls the node's internals DIRECTLY and never through here, which is
	// what makes one promise chain safe: `persistingRequest` reaches `baseRequest`,
	// `mineAndPersist` reaches `mineBlock` and `persistIfNeeded` reaches `dumpState`,
	// none of them re-entering a wrapper. Add an entry point below and it must be
	// serialised too; call one of these wrappers from inside the node and it will
	// wait for itself forever.
	//
	// `dispose` is deliberately NOT serialised: it stops the interval timer and drops
	// the newHeads subscribers, touches no state, and would be useless at the back of
	// a queue it is meant to wind down. Note what that does NOT mean: it does not
	// CANCEL anything already queued. Work accepted before `dispose` still runs to
	// completion, including a `persistence.save()`, and only the timer stops adding
	// more. A caller that needs the node quiet should stop issuing requests and await
	// the ones it holds.
	//
	// `serveOn` is not serialised either, for the reason `dispose` is not: it
	// touches no state. It only relays `request`, which IS serialised, so a request
	// arriving over a served port queues exactly like one made directly.
	const inTurn = (args: RequestArguments) =>
		serialise(() => persistingRequest(args));
	const publicRequest = (args: RequestArguments) =>
		options.debugTrace && !debugTracer && args.method?.startsWith('debug_trace')
			? loadTracer().then(() => inTurn(args))
			: inTurn(args);
	const node: SlimNode = {
		request: publicRequest,
		mine: () => serialise(mineAndPersist),
		dumpState: () => serialise(dumpState),
		loadState: (state: SerializedState) =>
			serialise(() => loadStateAndPersist(state)),
		computeStateRoot,
		senderMode,
		// Identity only: the engine object itself stays internal, so the reading is a
		// plain value that survives a Worker/comlink boundary unchanged.
		engine: {id: engine.id},
		async getStateRoot() {
			if (!computeStateRoot) {
				throw new RpcError(
					-32004,
					'no state root: this node was created without computeStateRoot. Create it with computeStateRoot: true for a real Merkle-Patricia root',
				);
			}
			// SERIALISED like the rest, because this one READS BY WRITING: it applies
			// the open record to the derived trie, which reads the COMMITTED flat state
			// and refuses to run with a checkpoint open, so a root taken
			// mid-transaction would report a state no block (or cheat) produced.
			return serialise(currentStateRoot);
		},
		onNewHead(cb) {
			headSubs.add(cb);
			return () => headSubs.delete(cb);
		},
		// Shaped like `onNewHead`, and not serialised for the same reason: it touches
		// no state. Refused on a node without `consoleLog`, where a subscriber would
		// never be called and a contract that logs would look like one that does not.
		onConsoleLog(cb) {
			if (consoleLog === undefined) throw new Error(CONSOLE_LOG_NOT_ENABLED);
			consoleSubs.add(cb);
			return () => {
				consoleSubs.delete(cb);
			};
		},
		// SERVE `request` ON A HANDED PORT, via `@eip-1193/over-port`, so a consumer
		// on another thread uses this node through `providerOverPort(otherEnd)`.
		//
		// IT LIVES ON THE CORE NODE, NOT ONLY IN `webevm/worker-host`, so the two
		// kinds of node stay interchangeable: `SlimNode` carries it, the one worker
		// proxy forwards it (its `Required<SlimNode>` annotation demands that), and a
		// main-thread node answers the same call in place. The price is that the
		// core imports `@eip-1193/over-port` (about 6 kB of unminified JS, no
		// runtime dependency of its own), which `webevm/worker-client` and
		// `webevm/revm` still do not: the client only TRANSFERS the port, and
		// the consumer brings its own `providerOverPort`.
		//
		// Only `request` is served, bound to the SERIALISED entry point above.
		async serveOn(port: MessagePort) {
			const server = serveProvider({request: publicRequest}, port);
			servedPorts.add(server);
			return {
				async close() {
					server.close();
					servedPorts.delete(server);
				},
			};
		},
		async dispose() {
			if (intervalTimer) clearInterval(intervalTimer);
			disposed = true;
			if (idleTimer !== undefined) clearTimeout(idleTimer);
			idleTimer = undefined;
			// PERSISTENCE FINISHES BEFORE `dispose` RESOLVES: the jobs already queued
			// (a compaction the policy queued included) and a base dump still being
			// written. Otherwise a caller that disposes and then clears the store, or
			// opens a new node on it, could have the old node's base dump land after
			// that and bring the old chain back. Queued work was always going to run
			// (see above); this only waits for it. A disposed node queues no new
			// compaction.
			if (logAdapter !== undefined) {
				for (let t = tail; ; t = tail) {
					await t;
					if (t === tail) break;
				}
				await compactionWrite?.catch(swallow);
			}
			headSubs.clear();
			consoleSubs.clear();
			// A disposed node stops answering on every port it was serving, so a
			// consumer is not left talking to a node its owner has let go of.
			for (const server of servedPorts) server.close();
			servedPorts.clear();
		},
	};
	changeSetProbes.set(node, () => ({
		recording: changeSets !== undefined,
		sealedBlocks: sealed.map((r) => r.number),
		headBlock: headBlockChangeSet,
		open: changeSets?.peekChangeSet(),
	}));
	return node;
}
