/**
 * hooks.ts: how code from outside sees, and explains, what the node reports.
 */
import {resolve} from 'node:path';
import {createRequire} from 'node:module';
import {pathToFileURL} from 'node:url';
import type {KnownContract} from '@rocketh/core';
import type {SolidityBuild} from '@rocketh/core/solidity-trace';
import type {LogEntry} from './entries.js';
import type {RequestFunction} from './server.js';

export interface NodeHook {
	/**
	 * The contracts this hook knows, for the node to name the calls, events and errors in
	 * its log. Asked for each entry, and several times for one about a contract nobody
	 * knows yet, so it gives the same array until something changes.
	 */
	contracts?(): readonly KnownContract[] | Promise<readonly KnownContract[]>;
	/**
	 * What the contracts were compiled from, for the node to say where in the Solidity source
	 * a call failed. Asked for each entry that failed.
	 */
	solidityBuild?():
		| SolidityBuild
		| undefined
		| Promise<SolidityBuild | undefined>;
	/**
	 * Called for each entry, in order. The lines it returns are printed under the
	 * entry. The next entry waits for it, for 5 seconds at most, after which the
	 * hook is dropped. The node's clients never wait.
	 */
	onEntry?(
		entry: LogEntry,
	): readonly string[] | void | Promise<readonly string[] | void>;
}

export interface HookContext {
	chainId: number;
	/**
	 * Ask the node something. A read asked here is not reported, a transaction sent
	 * here is, as any other: a hook that answers one with another never ends.
	 */
	request: RequestFunction;
}

/** A hook, or what makes one for a node that starts. */
export type HookSource =
	| NodeHook
	| ((context: HookContext) => NodeHook | Promise<NodeHook>);

/**
 * Where a package installed in `folder` is, as an `import` there would find it. `import`
 * itself looks next to this file. A Node too old for the option resolves as `require`
 * does, which misses a package that only exports ES modules.
 */
function packageIn(folder: string, name: string): string {
	const options = {conditions: new Set(['node', 'import'])};
	return createRequire(resolve(folder, 'noop.js')).resolve(
		name,
		options as object,
	);
}

/** The default export of a module: a path from `cwd`, or a package installed there. */
export async function loadHook(
	specifier: string,
	cwd = process.cwd(),
): Promise<HookSource> {
	const isPath = /^(\.{0,2}[\\/]|[a-zA-Z]:[\\/])/.test(specifier);
	let hook: unknown;
	try {
		const file = isPath ? resolve(cwd, specifier) : packageIn(cwd, specifier);
		hook = (await import(pathToFileURL(file).href)).default;
		// CommonJS compiled from an ES module: its `default` is one level down.
		if ((hook as {__esModule?: unknown} | undefined)?.__esModule)
			hook = (hook as {default?: unknown}).default;
	} catch (error) {
		throw new Error(
			`the hook ${specifier} could not be loaded: ${(error as Error).message}`,
			{cause: error},
		);
	}
	if (
		typeof hook !== 'function' &&
		typeof (hook as NodeHook | undefined)?.onEntry !== 'function' &&
		typeof (hook as NodeHook | undefined)?.contracts !== 'function' &&
		typeof (hook as NodeHook | undefined)?.solidityBuild !== 'function'
	)
		throw new Error(
			`the hook ${specifier} must export by default an object with an onEntry, a contracts or a solidityBuild function, or a function that returns one`,
		);
	return hook as HookSource;
}
