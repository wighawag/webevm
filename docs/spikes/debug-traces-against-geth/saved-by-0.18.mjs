// Writes packages/webevm/test/fixtures/chain-saved-by-0.18.json: a chain as webevm 0.18.0 saves it, by
// `dumpState` and in the log. In a folder where webevm@0.18.0 and viem are installed:
//   node /path/to/saved-by-0.18.mjs
import {writeFileSync} from 'node:fs';
import {createRequire} from 'node:module';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';
import {memoryLog, readsOf, runUndoLogScenario, undoLogOptions, COUNTS} from '../../../packages/webevm/test/helpers/undo-log-scenario.ts';

const from = createRequire(join(process.cwd(), 'noop.js'));
const load = (name) => import(pathToFileURL(from.resolve(name)).href);
const {createNode} = await load(process.env.WEBEVM ?? 'webevm');
const {privateKeyToAccount} = await load('viem/accounts');
const account = privateKeyToAccount(`0x${'11'.repeat(32)}`);
const raws = [];
for (let nonce = 0; nonce < 6; nonce++)
	raws.push(await account.signTransaction({chainId: 31337, type: 'legacy', nonce, to: COUNTS, gas: 100_000n, gasPrice: 2n * 10n ** 9n}));
const chain = {sender: account.address, raws};
const store = memoryLog();
const node = await createNode({...undoLogOptions(chain), persistence: store.adapter});
const ask = (method, ...params) => node.request({method, params});
await runUndoLogScenario(ask, chain);
// bytes are not JSON
for (const {transactions} of store.held.records) for (const tx of transactions ?? []) tx.raw = `0x${Buffer.from(tx.raw).toString('hex')}`;
const out = {madeBy: 'webevm 0.18.0', chain, reads: await readsOf(ask), dump: await node.dumpState(), log: store.held};
writeFileSync(new URL('../../../packages/webevm/test/fixtures/chain-saved-by-0.18.json', import.meta.url), JSON.stringify(out, null, '\t') + '\n');
await node.dispose();
