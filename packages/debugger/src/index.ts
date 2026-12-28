/**
 * `@webevm/debugger`: opens a transaction in its Solidity source, at the line that failed.
 *
 * It only asks: no request it makes changes the chain.
 */
import {
	fromCall,
	fromNode,
	openSession,
	TraceError,
	type CallRequest,
	type FindSources,
	type Hex,
	type Recorded,
	type Session,
	type WasmSource,
} from 'solidity-debug-wasm';
import {wasmUrl} from 'solidity-debug-wasm/wasm-url';
import {addColours} from './colours.js';
import {el, messageOf} from './dom.js';
import {Panel} from './panel.js';

export type {
	CallRequest,
	FindSources,
	Hex,
	Recorded,
} from 'solidity-debug-wasm';

/** What is debugged: one of these. */
export type Subject =
	/** A mined transaction, by its hash. */
	| {transaction: Hex}
	/** A call that was refused before it was sent, run again on the chain as it is now. */
	| {call: CallRequest; block?: string}
	/** A recording from anywhere else. */
	| {recorded: Recorded | Promise<Recorded>};

export type DebuggerOptions = Subject & {
	/** Asks the app's own node, not the wallet of the user. Not needed with `recorded`. */
	request?: (
		args: {method: string; params?: any},
		/** Aborted when the debugger is closed: a `request` can stop its download with it. */
		options?: {signal?: AbortSignal},
	) => Promise<unknown>;
	/** The chain the transaction is on. A node of another one is refused, and said so. */
	chainId?: number;
	/** What the app calls its contracts, by address: for those that have no source. */
	names?: Record<string, string> | ((address: Hex) => string | undefined);
	/** An object, or a function that is asked once it is known which codes ran. */
	sources?: FindSources;
	/** Where it goes. Without it, a dialog over the page. */
	element?: HTMLElement;
	/** Where `solidity_debug.wasm` is, when the app serves it from somewhere else. */
	wasm?: WasmSource;
	onClose?: () => void;
};

export interface Debugger {
	/** Settled once the transaction is shown, or once it says why it cannot be. */
	readonly ready: Promise<void>;
	close(): void;
}

async function recordingOf(
	options: DebuggerOptions,
	signal: AbortSignal,
): Promise<Recorded> {
	if ('recorded' in options) return options.recorded;
	const {request, chainId} = options;
	if (!request)
		throw new TypeError('openDebugger needs `request`, to ask for the trace');
	return 'transaction' in options
		? fromNode(request, options.transaction, {signal, chainId})
		: fromCall(request, options.call, options.block, {signal, chainId});
}

/** By debugger, what had the focus when it was opened. */
const focusBefore = new WeakMap<Element, Element | null>();

function nameOf(names: DebuggerOptions['names']) {
	if (typeof names === 'function') return names;
	const known = new Map(
		Object.entries(names ?? {}).map(([address, name]) => [
			address.toLowerCase(),
			name,
		]),
	);
	return (address: Hex) => known.get(address.toLowerCase());
}

/** What to do about it, where there is something to do. */
const ADVICE: Partial<Record<TraceError['problem'], string>> = {
	'no-traces':
		'It takes a node that serves debug_traceTransaction. For webevm that is its debugTrace option. On a live network it is a node that offers it, and not the wallet.',
	'no-steps': 'Then send the transaction again.',
	'too-large':
		'A tab cannot hold it in the format of this node. webevm in the page records it in a smaller one.',
	'not-found':
		'If it was just sent, wait until it is mined. If it is older, the node may have started again since, or be of another chain.',
	'other-chain': 'Point the debugger at a node of the chain it was sent on.',
	failed:
		'The node may have dropped the state of that block. One that is older than its history cannot be traced.',
};

export function openDebugger(options: DebuggerOptions): Debugger {
	const {element, sources, wasm = wasmUrl, names, onClose} = options;
	const stopping = new AbortController();
	const root = element ? el('section', {tabindex: '-1'}) : el('dialog');
	root.className = 'webevm-debugger';
	root.setAttribute('aria-label', 'Transaction debugger');
	const before = document.activeElement;
	const around = before?.closest?.('.webevm-debugger');
	if (around && before instanceof HTMLElement)
		focusBefore.set(root, focusBefore.get(around) ?? null);
	let session: Session | undefined;
	let isClosed = false;
	const close = () => {
		if (isClosed) return;
		isClosed = true;
		stopping.abort();
		session?.close();
		if (root instanceof HTMLDialogElement && root.open) root.close();
		root.remove();
		removeColours();
		if (!element) {
			// what had the focus may be in a debugger that is closed since
			const back = before?.isConnected ? before : focusBefore.get(root);
			if (back instanceof HTMLElement) back.focus();
		}
		onClose?.();
	};
	root.addEventListener('close', close);

	const button = el('button', {type: 'button', class: 'wd-close'}, 'Close');
	button.addEventListener('click', close);
	const waiting = el(
		'p',
		{class: 'wd-waiting', role: 'status'},
		'Reading the transaction… A long one can take several seconds.',
	);
	const header = el('header', {}, el('h2', {}, 'Debugger'), button);
	root.append(header, waiting);
	let onKey: ((event: KeyboardEvent) => void) | undefined;
	const pressed = new Set<string>();
	root.addEventListener('keydown', (event) => {
		// one that repeats was pressed before this opened, or is in it
		if (!event.repeat) pressed.add(event.code);
		onKey?.(event);
		// it is for this debugger alone, from the start: Escape while it loads is not for a
		// modal of the app behind
		event.stopPropagation();
	});
	// The release of a key pressed here is not for the app either. That of one it was
	// holding when this opened is, or it would think it still held.
	root.addEventListener('keyup', (event) => {
		if (pressed.delete(event.code)) event.stopPropagation();
	});
	// What is done in it is no business of the app behind: a modal there would take a click
	// or a focus here for one outside itself, and close.
	for (const type of [
		'pointerdown',
		'mousedown',
		'touchstart',
		'click',
		'focusin',
	])
		root.addEventListener(type, (event) => event.stopPropagation());
	const removeColours = addColours();
	(element ?? document.body).append(root);
	if (root instanceof HTMLDialogElement) root.showModal();
	focusBefore.set(root, focusBefore.get(root) ?? before);
	/** Not from a person who is at something else in the app meanwhile. */
	const mayFocus = () => {
		const at = document.activeElement;
		return !element || !at || at === document.body || root.contains(at);
	};

	const ready = (async () => {
		try {
			const recorded = await recordingOf(options, stopping.signal);
			if (isClosed) return;
			const opened = await openSession(recorded, {
				wasm,
				sources,
				signal: stopping.signal,
			});
			if (isClosed) return opened.close();
			session = opened;
			const panel = new Panel(opened, close, nameOf(names), 'call' in options);
			onKey = (event) => panel.onKey(event);
			const isFocused = mayFocus();
			// in the page first: a line can only be scrolled to where it is laid out
			root.replaceChildren(...panel.elements);
			if (isFocused) panel.focus();
			await panel.start();
		} catch (error) {
			if (isClosed) return;
			const advice = error instanceof TraceError && ADVICE[error.problem];
			session?.close();
			const isFocused = mayFocus();
			root.replaceChildren(header, waiting);
			waiting.setAttribute('role', 'alert');
			waiting.replaceChildren(
				el('strong', {}, 'This transaction cannot be shown.'),
				el('span', {}, messageOf(error)),
				...(advice ? [el('span', {}, advice)] : []),
			);
			if (isFocused) button.focus();
		}
	})();
	return {ready, close};
}
