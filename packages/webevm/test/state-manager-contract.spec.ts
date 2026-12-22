/**
 * state-manager-contract.spec.ts: what `OverlayStorageStateManager` inherits
 * from upstream, held to a list.
 *
 * The node keeps state its own way, so something inherited that reaches upstream's
 * own structures is wrong here, and it arrives with no compile error. If it reads
 * the flat storage map it throws. If it reads `accountStack[0]` or `codeStack[0]`
 * directly, it answers from the wrong level, silently.
 *
 * A failure here means: read what is new, override it if it touches state other
 * than through something overridden, and only then add it to the list. What this
 * CANNOT see is a changed body under a name already listed, so re-read those at
 * every upgrade.
 *
 * No page: both classes run in the test runner's own process.
 */
import {test, expect} from '@playwright/test';
import {createEVM} from '@ethereumjs/evm';
import {SimpleStateManager} from '@ethereumjs/statemanager';
import {Account, Address, bytesToHex} from '@ethereumjs/util';
import {OverlayStorageStateManager} from '../src/state-manager.js';

/** Inherited on purpose, and why each is safe. */
const INHERITED = [
	// Read through topAccountStack / topCodeStack / getStorageSync, all overridden.
	'getBinaryAccountSync',
	'getCode',
	'getCodeSize',
	'getCodeSync',
	'getOriginalStorageSync',
	// Goes through putAccount / deleteAccount, both overridden.
	'putBinaryAccount',
	// Go through the public interface only. They hand `putStorage` 32-byte padded
	// values, which would dump differently from ours; nothing in the node calls them.
	'consumeBAL',
	'consumeBALBatch',
	// Hold no state, or throw "not implemented".
	'clearCaches',
	'flush',
	'getStateRoot',
	'hasStateRoot',
	'setStateRoot',
	// Unreadable here: `storageStack` throws (src/state-manager.ts).
	'topStorageStack',
	// Pure key formatting.
	'accountKey',
	'storageKey',
	// Upstream's own undo log. Only the methods overridden here reach it.
	'commitUndoStack',
	'revertUndoFrame',
	'snapshotAccount',
	'snapshotCode',
	'snapshotStorage',
];

const methodsOf = (prototype: object) =>
	Object.getOwnPropertyNames(prototype).filter((n) => n !== 'constructor');

test.beforeEach(({}, testInfo) => {
	test.skip(
		testInfo.project.name !== 'chromium',
		'no page: the browser project does not matter, so it runs once',
	);
});

test('every method inherited from SimpleStateManager is a known one', () => {
	const own = new Set(methodsOf(OverlayStorageStateManager.prototype));
	const inherited = methodsOf(SimpleStateManager.prototype).filter(
		(name) => !own.has(name),
	);
	expect(inherited.sort()).toEqual([...INHERITED].sort());
});

test('SimpleStateManager has no other place to inherit from, or keep state in', () => {
	// A base class would hide its methods from the list above.
	expect(Object.getPrototypeOf(SimpleStateManager.prototype)).toBe(
		Object.prototype,
	);
	// Instance fields: a new one may be a new place state lives, or a method.
	expect(Object.getOwnPropertyNames(new SimpleStateManager()).sort()).toEqual([
		'_addrKeyCache',
		'_undoStack',
		'accountStack',
		'codeStack',
		'common',
		'originalStorageCache',
		'storageStack',
	]);
});

const address = new Address(new Uint8Array(20).fill(0xaa));
const slot = new Uint8Array(32).fill(0x01);
const bytes = (n: number) => Uint8Array.of(n);

test('the synchronous accessors see the same state as the async ones, at every depth', async () => {
	const sm = new OverlayStorageStateManager();
	const both = async () => {
		const sync = bytesToHex(sm.getStorageSync(address.bytes, slot));
		expect(bytesToHex(await sm.getStorage(address, slot))).toBe(sync);
		return sync;
	};
	await sm.putStorage(address, slot, bytes(1));
	expect(await both()).toBe('0x01');
	await sm.checkpoint();
	sm.putStorageSync(address.bytes, slot, bytes(2));
	expect(await both()).toBe('0x02');
	await sm.checkpoint();
	await sm.clearStorage(address);
	expect(await both()).toBe('0x');
	await sm.revert();
	expect(await both()).toBe('0x02');
	// The ORIGINAL value is the one first seen, whatever is written after.
	expect(bytesToHex(sm.getOriginalStorageSync(address.bytes, slot))).toBe(
		'0x02',
	);
	await sm.commit();
	expect(await both()).toBe('0x02');

	await sm.checkpoint();
	await sm.putCode(address, bytes(0xfe));
	expect(bytesToHex(sm.getCodeSync(address.bytes))).toBe('0xfe');
	expect(sm.getBinaryAccountSync(address.bytes)).not.toBeNull();
	await sm.revert();
	expect(bytesToHex(sm.getCodeSync(address.bytes))).toBe('0x');
	expect(sm.getBinaryAccountSync(address.bytes)).toBeNull();
});

test('a synchronous write is in the change set, with its prior', async () => {
	const sm = new OverlayStorageStateManager();
	await sm.putStorage(address, slot, bytes(1));
	sm.enableChangeSets();
	await sm.checkpoint();
	sm.putStorageSync(address.bytes, slot, bytes(2));
	await sm.commit();
	const [[, slots]] = [...sm.takeChangeSet()!.storage];
	expect([...slots.values()]).toEqual([bytes(1)]);
});

test('an account handed out or handed in is a copy', async () => {
	for (const depth of [0, 1, 2]) {
		const sm = new OverlayStorageStateManager();
		for (let i = 0; i < depth; i++) await sm.checkpoint();
		const given = new Account(0n, 5n);
		await sm.putAccount(address, given);
		given.balance = 6n;
		(await sm.getAccount(address))!.balance = 7n;
		expect((await sm.getAccount(address))!.balance).toBe(5n);
	}
});

test("upstream's binary interpreter runs on this state", async () => {
	// PUSH0 SLOAD PUSH1 1 ADD DUP1 PUSH0 SSTORE PUSH0 MSTORE PUSH1 32 PUSH0 RETURN
	const increment = Uint8Array.from([
		0x5f, 0x54, 0x60, 0x01, 0x01, 0x80, 0x5f, 0x55, 0x5f, 0x52, 0x60, 0x20,
		0x5f, 0xf3,
	]);
	const slot0 = new Uint8Array(32);
	for (const binary of [false, true]) {
		const sm = new OverlayStorageStateManager();
		await sm.putCode(address, increment);
		await sm.putStorage(address, slot0, bytes(41));
		const evm = await createEVM({stateManager: sm, binary});
		const run = async () =>
			(await evm.runCall({to: address, gasLimit: 100_000n})).execResult;

		await sm.checkpoint();
		const result = await run();
		expect(result.exceptionError).toBeUndefined();
		expect(result.returnValue.at(-1)).toBe(42);
		expect(await sm.getStorage(address, slot0)).toEqual(bytes(42));
		await sm.revert();
		expect(await sm.getStorage(address, slot0)).toEqual(bytes(41));
	}
});

test('an unbalanced commit or revert is refused, and the state survives it', async () => {
	const sm = new OverlayStorageStateManager();
	sm.enableChangeSets();
	await sm.putAccount(address, new Account(0n, 5n));
	await sm.putStorage(address, slot, bytes(1));
	const intact = async () => {
		expect((await sm.getAccount(address))?.balance).toBe(5n);
		expect(await sm.getStorage(address, slot)).toEqual(bytes(1));
	};
	await expect(sm.commit()).rejects.toThrow(
		/commit\(\) with no checkpoint open/,
	);
	await intact();
	await expect(sm.revert()).rejects.toThrow(
		/revert\(\) with no checkpoint open/,
	);
	await intact();
	await sm.checkpoint();
	await intact();
	await sm.revert();
	await intact();
});
