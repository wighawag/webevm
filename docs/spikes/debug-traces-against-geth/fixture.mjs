// Writes packages/webevm/test/fixtures/geth-traces.json: the transactions of scenarios.mjs, and
// what geth says of each, digested. GETH=/path/to/geth node fixture.mjs
import {writeFileSync} from 'node:fs';
import {execFileSync} from 'node:child_process';
import {digestOf, TRACE_CONFIGS} from '../../../packages/webevm/test/helpers/trace-digest.ts';
import {makers, stopAll} from './nodes.mjs';
import {accounts, scenarios} from './scenarios.mjs';

const {blocks} = await scenarios();
const masked = new Set(accounts.map((a) => a.address.toLowerCase()));
try {
	const geth = await makers.geth(accounts);
	const out = [];
	for (const block of blocks) {
		const receipts = await geth.mine(block);
		if (new Set(receipts.map((r) => r.blockHash)).size > 1) throw new Error('geth split a block: run it again');
		const coinbase = (await geth.q('eth_getBlockByNumber', receipts[0].blockNumber, false)).miner.toLowerCase();
		const txs = [];
		for (const [i, {name, raw}] of block.entries()) {
			const traces = {};
			for (const [key, config] of Object.entries(TRACE_CONFIGS))
				traces[key] = await geth.q('debug_traceTransaction', receipts[i].transactionHash, config);
			const geth_ = digestOf(traces, masked, coinbase);
			// it reads the number of its block, which is another on this geth
			if (name === 'env') delete geth_.steps;
			// geth leaves out the account a delegation that this transaction makes points to, whose code it runs
			if (name.startsWith('7702') && name !== '7702 account called later') {
				delete geth_.pre;
				delete geth_.bare;
			}
			txs.push({name, raw, gasUsed: Number(receipts[i].gasUsed), geth: geth_});
		}
		out.push(txs);
	}
	const [version] = execFileSync(process.env.GETH ?? 'geth', ['version'], {encoding: 'utf8'}).match(/Version: .*/);
	writeFileSync(
		new URL('../../../packages/webevm/test/fixtures/geth-traces.json', import.meta.url),
		JSON.stringify({madeWith: `geth ${version}, commit ${process.env.GETH_COMMIT ?? 'unknown'}`, chainId: 1337, accounts: [...masked], blocks: out}, null, '\t') + '\n',
	);
} finally {
	stopAll();
}
process.exit();
