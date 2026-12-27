/** One session on the screen: where it is, how to move, and what there is to see. */
import type {
	Hex,
	Running,
	Session,
	Variable,
	View,
	Way,
} from 'solidity-debug-wasm';
import {Code} from './code.js';
import {el, messageOf, plain} from './dom.js';

const WAYS: [way: Way, label: string, key: string, about: string][] = [
	['back', 'Back', 'b', 'the line before'],
	['next', 'Next', 'n', 'the next line, over calls'],
	['into', 'Into', 'i', 'the next line, into a call'],
	['out', 'Out', 'o', 'the end of this function'],
];
const LONG = 160;

export class Panel {
	readonly #session: Session;
	readonly #nameOf: (address: Hex) => string | undefined;
	readonly #code = new Code();
	readonly #heading: HTMLElement;
	readonly #file = el('p', {class: 'wd-file'});
	readonly #said = el('p', {class: 'wd-said', role: 'status'});
	readonly #note = el('p', {class: 'wd-note', hidden: true});
	readonly #lists = {
		variables: el('div', {class: 'wd-list'}),
		state: el('div', {class: 'wd-list'}),
		calls: el('ol', {class: 'wd-calls'}),
	};
	readonly #buttons = new Map<Way, HTMLButtonElement>();
	readonly #toFailure = el('button', {type: 'button'}, 'Failure');
	readonly elements: HTMLElement[];
	/** Where it is, or is going to be once that is read. */
	#step = 0;
	#isClosed = false;
	#turn = 0;

	constructor(
		session: Session,
		close: () => void,
		nameOf: (address: Hex) => string | undefined,
	) {
		this.#session = session;
		this.#nameOf = nameOf;
		const {failure} = session;
		const why = failure?.error ?? failure?.reason;
		this.#heading = el(
			'h2',
			{tabindex: '-1', 'data-failed': !!failure},
			failure ? 'Failed: ' : 'Succeeded',
			failure && plain(shorten(why ?? 'it did not say why')),
		);
		const closing = el('button', {type: 'button', class: 'wd-close'}, 'Close');
		closing.addEventListener('click', () => {
			this.#isClosed = true;
			close();
		});
		const bar = el('div', {
			class: 'wd-bar',
			role: 'toolbar',
			'aria-label': 'Move',
		});
		for (const [way, label, key, about] of WAYS) {
			const button = el(
				'button',
				{
					type: 'button',
					title: `To ${about} (${key})`,
					'aria-keyshortcuts': key,
				},
				label,
			);
			button.addEventListener('click', () => this.#go(way));
			this.#buttons.set(way, button);
			bar.append(button);
		}
		if (failure) {
			this.#toFailure.title = 'To where it failed (f)';
			this.#toFailure.setAttribute('aria-keyshortcuts', 'f');
			this.#toFailure.addEventListener('click', () =>
				this.#toStep(failure.step),
			);
			bar.append(this.#toFailure);
		}
		const section = (title: string, list: HTMLElement) =>
			el('details', {open: true}, el('summary', {}, title), list);
		const body = el(
			'div',
			{class: 'wd-body'},
			el(
				'div',
				{class: 'wd-source'},
				this.#file,
				this.#note,
				this.#code.element,
				bar,
			),
			el(
				'div',
				{class: 'wd-sides'},
				section('Variables', this.#lists.variables),
				section('Calls', this.#lists.calls),
				section('State', this.#lists.state),
				...session.notes.map((note) =>
					el('p', {class: 'wd-note'}, plain(note)),
				),
			),
		);
		this.elements = [
			el('header', {}, this.#heading, closing),
			body,
			this.#said,
		];
	}

	async start() {
		const {failure} = this.#session;
		if (failure) return this.#show(failure.step);
		// the first line that has a source
		const first = await this.#session.at(0);
		await this.#show(first.place ? 0 : (this.#session.move(0, 'into') ?? 0));
	}

	focus() {
		this.#heading.focus({preventScroll: true});
	}

	onKey(event: KeyboardEvent) {
		if (
			event.ctrlKey ||
			event.metaKey ||
			event.altKey ||
			event.defaultPrevented
		)
			return;
		const key = event.key.toLowerCase();
		const way = WAYS.find(([, , of]) => of === key)?.[0];
		if (way) this.#go(way);
		else if (key === 'f' && this.#session.failure)
			this.#toStep(this.#session.failure.step);
		else return;
		event.preventDefault();
	}

	#go(way: Way) {
		this.#trying(async () => {
			const to = this.#session.move(this.#step, way);
			if (to === undefined)
				this.#say(way === 'back' ? 'This is the start.' : 'This is the end.');
			else await this.#show(to);
		});
	}

	#toStep(step: number, calledFrom?: Running) {
		this.#trying(() => this.#show(step, calledFrom));
	}

	/** Says what went wrong, but for what a closed session refuses. */
	#trying(run: () => Promise<void>) {
		const from = this.#step;
		run().catch((error) => {
			if (this.#isClosed || !this.#code.element.isConnected) return;
			this.#step = from;
			this.#note.hidden = false;
			this.#note.textContent = `This could not be shown: ${messageOf(error)}`;
			this.#say(this.#note.textContent);
		});
	}

	#say(text: string) {
		this.#said.textContent = text;
	}

	/** `calledFrom` is the caller of the function at `step`, to look at without moving. */
	async #show(step: number, calledFrom?: Running) {
		const turn = ++this.#turn;
		// the next press goes on from there, though it is not on the screen yet
		this.#step = step;
		const view = await this.#session.at(calledFrom?.step ?? step);
		const here = calledFrom ? await this.#session.at(step) : view;
		// another key was pressed meanwhile
		if (turn !== this.#turn) return;
		const failedAt = this.#session.failure?.step;
		const kind = calledFrom ? 'called' : step === failedAt ? 'failed' : 'here';
		this.#showPlace(view, kind);
		// not `disabled`, which would take the focus away
		this.#toFailure.setAttribute(
			'aria-disabled',
			String(step === failedAt && !calledFrom),
		);
		this.#showCalls(here.path, calledFrom?.step ?? step, step);
		const list = this.#lists;
		fill(
			list.variables,
			view.variables,
			view.noSource ?? view.noVariables,
			'None here.',
		);
		fill(list.state, view.state, view.noSource ?? view.noState, 'It has none.');
	}

	#showPlace(view: View, kind: 'failed' | 'here' | 'called') {
		const {place} = view;
		const text = place && this.#session.textOf(place);
		this.#note.hidden = !view.approximate;
		this.#note.textContent = view.approximate
			? `The line may be off: ${plain(view.approximate)}.`
			: '';
		const names = {failed: 'Failed at', here: 'At', called: 'Called at'};
		if (!place) {
			const of = view.path[0]?.address;
			const name = of && this.#nameOf(of);
			this.#file.textContent = of
				? `${name ? `${plain(name)}, ` : 'Contract '}${of}`
				: '';
			this.#code.say(
				el('strong', {}, 'This code has no source here.'),
				el(
					'span',
					{},
					`Reason: ${plain(view.noSource ?? 'the compiler added it')}.`,
				),
				...(view.noSource
					? [
							el(
								'span',
								{},
								'If it is a contract of yours, the one deployed and the sources are not of one build: deploy it again, or write the sources again.',
							),
						]
					: []),
			);
			this.#say(`${names[kind]} code without source.`);
			return;
		}
		this.#file.textContent = `${plain(place.file)}:${place.line}`;
		if (text === undefined)
			this.#code.say(
				el('strong', {}, 'The build does not hold the text of this file.'),
			);
		else this.#code.show(text, place.line, kind);
		const line = text?.split(/\r\n?|\n/)[place.line - 1]?.trim();
		this.#say(
			`${names[kind]} line ${place.line}${line ? `: ${plain(line)}` : ''}`,
		);
	}

	#called(address: Hex | null): string {
		return (address && this.#nameOf(address)) || shortAddress(address);
	}

	#showCalls(path: Running[], shown: number, step: number) {
		const buttons = [...this.#lists.calls.querySelectorAll('button')];
		const focused = buttons.indexOf(
			document.activeElement as HTMLButtonElement,
		);
		this.#lists.calls.replaceChildren(
			...path.map((one, index) => {
				const name = `${one.contract ?? this.#called(one.address)}${one.function ? `.${one.function}` : ''}`;
				const button = el(
					'button',
					{type: 'button', 'aria-current': one.step === shown && 'true'},
					el('span', {}, plain(name)),
					el('small', {}, one.place ? `line ${one.place.line}` : 'no source'),
				);
				button.addEventListener('click', () =>
					this.#toStep(step, index === 0 ? undefined : one),
				);
				return el('li', {}, button);
			}),
		);
		if (focused >= 0) {
			const made = this.#lists.calls.querySelectorAll('button');
			(made[Math.min(focused, made.length - 1)] ?? this.#heading).focus({
				preventScroll: true,
			});
		}
	}
}

const shorten = (text: string) =>
	text.length > 300 ? `${text.slice(0, 300)}…` : text;
const shortAddress = (address: string | null) =>
	address ? `${address.slice(0, 8)}…${address.slice(-4)}` : 'a contract';

function fill(
	list: HTMLElement,
	variables: (Variable & {contract?: string})[] | undefined,
	why: string | undefined,
	none: string,
) {
	if (!variables?.length) {
		const text = variables
			? none
			: `Not shown: ${plain(why ?? 'they are not known')}.`;
		list.replaceChildren(el('p', {class: 'wd-why'}, text));
		return;
	}
	const names = variables.map(({name}) => name);
	const isShared = (name: string) =>
		names.indexOf(name) !== names.lastIndexOf(name);
	list.replaceChildren(
		el(
			'dl',
			{},
			...variables.map((one) =>
				shownVariable(one, isShared(one.name) ? one.contract : undefined),
			),
		),
	);
}

/** `contract` tells apart two private variables of one name. */
function shownVariable(variable: Variable, contract?: string) {
	return el(
		'div',
		{},
		el(
			'dt',
			{},
			plain(variable.name),
			el(
				'small',
				{},
				plain(contract ? `${variable.type}, of ${contract}` : variable.type),
			),
		),
		el('dd', {}, valueOf(variable)),
	);
}

function valueOf(variable: Variable): HTMLElement {
	if ('unknown' in variable)
		return el(
			'span',
			{class: 'wd-why'},
			`Not known: ${plain(variable.unknown)}`,
		);
	if ('isMapping' in variable)
		return el('span', {class: 'wd-why'}, 'a mapping');
	if ('length' in variable)
		return el(
			'span',
			{class: 'wd-why'},
			`${variable.length} item${variable.length === 1 ? '' : 's'}`,
		);
	const value = plain(variable.value);
	if (value.length <= LONG) return el('span', {}, value);
	return el(
		'details',
		{},
		el('summary', {}, `${value.slice(0, LONG)}…`),
		el('span', {}, value),
	);
}
