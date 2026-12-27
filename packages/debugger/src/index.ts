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
	/** The `request` of the app's EIP-1193 provider. Not needed with `recorded`. */
	request?: (args: {method: string; params?: any}) => Promise<unknown>;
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

function recordingOf(options: DebuggerOptions): Promise<Recorded> {
	if ('recorded' in options) return Promise.resolve(options.recorded);
	const {request} = options;
	if (!request)
		throw new TypeError('openDebugger needs `request`, to ask for the trace');
	return 'transaction' in options
		? fromNode(request, options.transaction)
		: fromCall(request, options.call, options.block);
}

/** By debugger, what had the focus when it was opened. */
const focusBefore = new WeakMap<Element, Element | null>();

/** What to do about it, where there is something to do. */
const ADVICE: Partial<Record<TraceError['problem'], string>> = {
	'no-traces':
		'webevm needs its debugTrace option, and a live network a node that serves debug_traceTransaction.',
};

export function openDebugger(options: DebuggerOptions): Debugger {
	const {element, sources, wasm = wasmUrl, onClose} = options;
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
		session?.close();
		if (root instanceof HTMLDialogElement && root.open) root.close();
		root.remove();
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
		'Reading the transaction…',
	);
	const header = el('header', {}, el('h2', {}, 'Debugger'), button);
	root.append(header, waiting);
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
			const recorded = await recordingOf(options);
			if (isClosed) return;
			const opened = await openSession(recorded, {wasm, sources});
			if (isClosed) return opened.close();
			session = opened;
			const panel = new Panel(opened, close);
			root.addEventListener('keydown', (event) => {
				panel.onKey(event);
				// it is for this debugger alone, not for the app behind it
				event.stopPropagation();
			});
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
