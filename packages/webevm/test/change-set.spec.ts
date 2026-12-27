/**
 * change-set.spec.ts: the per-block CHANGE SET (src/state-manager.ts) holds, for
 * every key a block changed, the value it had at the end of the block before, on
 * the DEFAULT engine. The battery is helpers/change-set.ts (a dumpState
 * differential through the public surface); the revm half is
 * revm-change-set.spec.ts, held to the same assertions (change-set-expected.ts).
 * The state-manager-only checks (the shape guard, checkpoint semantics) run here
 * once, since they involve no engine; so do the checks of WHEN revm's store
 * writes code at an address, which drive the store by hand.
 */
import {test, expect} from '@playwright/test';
import {fileURLToPath} from 'node:url';
import {dirname, resolve} from 'node:path';
import {mountHarness} from 'playwright-browser-harness';
import {assertChangeSets} from './change-set-expected.js';

const here = dirname(fileURLToPath(import.meta.url));
const cut = resolve(here, './helpers/cut.ts');

test('the change set records every changed key with its previous value (default engine)', async ({
	page,
}) => {
	const h = await mountHarness(page, {
		cut,
		coi: false,
		nodePolyfills: ['buffer', 'process', 'global'],
	});
	const r = await h.run({phase: 'once', params: {mode: 'change-set'}});

	console.log('\n[change-set] errors:', r.errors);
	const c = r.results.changeSet as Record<string, any>;
	console.log('[change-set]', JSON.stringify(c, null, 2));
	expect(r.errors).toEqual([]);

	expect(c.battery.differential.engineId).toBe('@ethereumjs/evm');
	assertChangeSets(c.battery, '@ethereumjs/evm');

	const s = c.stateManager;
	// assertStateShape refuses a manager lacking the synchronous writers, by name.
	expect(s.shapeAcceptsNodeManager).toBe('accepted');
	expect(s.shapeRefusesWithoutSetAccountAt).toContain('setAccountAt()');
	expect(s.shapeRefusesWithoutSetCodeAt).toContain('setCodeAt()');
	expect(s.shapeRefusesWithoutRemoveAccountAt).toContain('removeAccountAt()');
	for (const name of ['setAccountAt()', 'setCodeAt()', 'removeAccountAt()'])
		expect(s.shapeRefusesWithoutAll).toContain(name);
	// A reverted level leaves nothing; committed levels record the value from
	// before the OUTERMOST level opened, despite the in-place mutation inside.
	expect(s.revertedLevelLeavesNoRecord).toEqual({
		accounts: {},
		code: {},
		storage: {},
		storageCleared: [],
	});
	expect(s.committedLevelsRecordTheOuterPrior).toBe('0x1');
	expect(s.committedLevelsLiveValue).toBe('3');
	expect(s.suspendedCommitIntoBottomRefused).toContain('suspended');
	expect(s.depthAfterRefusal).toBe(2);
	expect(s.depthAfterRevert).toBe(1);
	expect(s.takeWithCheckpointOpen).toContain('checkpoint open');
	expect(s.bottomLevelReadIsACopy).toBe(true);

	// revm's store writes code at an address only when the commit CHANGES it.
	const w = c.revmStoreCodeWrites;
	expect(w.creationRecord).toEqual({[w.a]: null});
	expect(w.creationWrote).toBe(true);
	// A call: the callee's code is handed back, and goes nowhere.
	expect(w.callRecordCode).toEqual({});
	expect(w.callRecordedTheAccount).toBe('0x0');
	expect(w.callKeptTheHeldArray).toBe(true);
	expect(w.indexServesTheHeldArray).toBe(true);
	// A code change, a second address, code missing at the address, a re-creation.
	expect(w.hashChangeRecord).toEqual({[w.a]: w.code1});
	expect(w.hashChangeWrote).toBe(true);
	expect(w.secondAddressRecord).toEqual({[w.b]: null});
	expect(w.secondAddressWrote).toBe(true);
	expect(w.missingCodeRecord).toEqual({[w.c]: null});
	expect(w.missingCodeWrote).toBe(true);
	expect(w.recreatedRecord).toEqual({[w.b]: null}); // its code had gone with it

	await h.dispose();
});
