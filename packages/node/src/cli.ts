#!/usr/bin/env node
import {parseArgs} from 'node:util';
import {DEFAULT_MNEMONIC} from '@webevm/devnode';
import {rockethDeployments} from './deployments.js';
import {loadHook} from './hooks.js';
import {
	DEFAULT_ACCOUNTS,
	DEFAULT_CHAIN_ID,
	DEFAULT_HOST,
	DEFAULT_PORT,
	startNode,
	version,
} from './start.js';

const HELP = `webevm-node: a local Ethereum node, for wallets, web apps and deploy tools

  -p, --port <port>          the port to listen on (default ${DEFAULT_PORT}; 0 takes a free one)
      --host <address>       the address to listen on (default ${DEFAULT_HOST}: this machine only)
  -c, --chain-id <id>        the chain id (default ${DEFAULT_CHAIN_ID})
  -b, --block-time <seconds> mine a block every so many seconds (default: one per transaction)
  -a, --accounts <count>     how many funded accounts (default ${DEFAULT_ACCOUNTS})
  -m, --mnemonic <words>     what the accounts come from (default: the usual test mnemonic)
      --deployments <folder> name the contracts in the log, from the records rocketh saves there
                             (deployments/localhost, say)
      --hook <module>        a module that explains or observes what the node logs (repeatable)
  -h, --help
  -v, --version

Each start is a new, empty chain.`;

function numberOf(name: string, value: string | undefined): number | undefined {
	if (value === undefined) return undefined;
	const number = value.trim() === '' ? Number.NaN : Number(value);
	if (Number.isNaN(number))
		throw new Error(`--${name} takes a number, got "${value}"`);
	return number;
}

async function main() {
	const {values} = parseArgs({
		options: {
			port: {type: 'string', short: 'p'},
			host: {type: 'string'},
			'chain-id': {type: 'string', short: 'c'},
			'block-time': {type: 'string', short: 'b'},
			accounts: {type: 'string', short: 'a'},
			mnemonic: {type: 'string', short: 'm'},
			deployments: {type: 'string'},
			hook: {type: 'string', multiple: true},
			help: {type: 'boolean', short: 'h'},
			version: {type: 'boolean', short: 'v'},
		},
	});
	if (values.help) return console.log(HELP);
	if (values.version) return console.log(version);

	const blockTime = numberOf('block-time', values['block-time']);
	const node = await startNode({
		port: numberOf('port', values.port),
		host: values.host,
		chainId: numberOf('chain-id', values['chain-id']),
		blockTime,
		accounts: numberOf('accounts', values.accounts),
		mnemonic: values.mnemonic,
		hooks: [
			...(values.deployments === undefined
				? []
				: [rockethDeployments(values.deployments)]),
			...(await Promise.all((values.hook ?? []).map((hook) => loadHook(hook)))),
		],
	});

	let closing = false;
	// SIGHUP is a closed terminal, or a stopped zellij session.
	for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const)
		process.on(signal, () => {
			// Closing takes 2 s at most, and npx may pass on the Ctrl-C the terminal
			// already sent here.
			if (closing) return;
			closing = true;
			node.close().then(
				() => process.exit(0),
				(error) => {
					console.error(error);
					process.exit(1);
				},
			);
		});

	console.log(`webevm-node ${version}`);
	if (node.accounts.length > 0) {
		console.log(
			values.mnemonic === undefined
				? `\nAccounts, 10000 ETH each, from the mnemonic "${DEFAULT_MNEMONIC}".` +
						`\nEveryone knows it: never send these accounts anything real.`
				: `\nAccounts, 10000 ETH each, from the mnemonic given:`,
		);
		node.accounts.forEach((address, i) => console.log(`  ${i}: ${address}`));
	}
	console.log(
		`\nChain ${node.chainId}, ${blockTime === undefined ? 'a block per transaction' : `a block every ${blockTime} s`}` +
			`\nListening on ${node.url}\n`,
	);
}

main().catch((error: Error) => {
	console.error(`webevm-node: ${error.message}`);
	process.exit(1);
});
