/**
 * deployments.ts: the hook that knows the contracts rocketh deployed, from the records it saved.
 */
import {readdir, readFile, stat} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import type {KnownContract} from '@rocketh/core';
import type {HookSource} from './hooks.js';

async function readJSON(
	file: string,
): Promise<Record<string, unknown> | undefined> {
	try {
		return JSON.parse(await readFile(file, 'utf-8'));
	} catch {
		return undefined; // not there, or being written
	}
}

/**
 * The records in `folder` (`deployments/localhost`), read again when they change. A record names the
 * contract it is of by its file, and has its `address` and `abi`: rocketh publishes that format.
 *
 * `.chain` says which chain the records are of. Until the first deploy on a new chain it is still the
 * last one's, so records of another block 0 are not used.
 */
export function rockethDeployments(folder: string): HookSource {
	const dir = resolve(folder);
	return async ({request}) => {
		const {hash: genesisHash} = (await request({
			method: 'eth_getBlockByNumber',
			params: ['0x0', false],
		})) as {hash: string};
		const none: KnownContract[] = [];
		let known = none;
		let seen: string | undefined;

		/** What changes when a record does. */
		async function stateOf(files: string[]): Promise<string> {
			const stats = await Promise.all(
				files.map((file) =>
					stat(join(dir, file)).then(
						({mtimeMs, size}) => `${file} ${mtimeMs} ${size}`,
						() => file,
					),
				),
			);
			return stats.join('\n');
		}

		return {
			async contracts() {
				const files = (await readdir(dir).catch(() => [])).sort();
				const state = await stateOf(files);
				if (state === seen) return known;
				const chain = await readJSON(join(dir, '.chain'));
				if (chain?.genesisHash !== genesisHash) {
					seen = undefined;
					return (known = none);
				}
				const read: KnownContract[] = [];
				for (const file of files) {
					if (file.startsWith('.') || !file.endsWith('.json')) continue;
					const record = await readJSON(join(dir, file));
					if (typeof record?.address === 'string' && Array.isArray(record.abi))
						read.push({
							name: file.slice(0, -'.json'.length),
							address: record.address as `0x${string}`,
							abi: record.abi,
						});
				}
				// A record still being written was left out: its state changes when it is done.
				seen = state;
				return (known = read);
			},
		};
	};
}
