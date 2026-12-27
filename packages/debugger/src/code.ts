/** The source of a file, with its lines numbered and one of them marked. */
import {el, plain} from './dom.js';

const TOKEN =
	/(\/\/.*|\/\*[\s\S]*?(?:\*\/|$))|("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')|\b(0x[0-9a-fA-F]+|\d[\d_.]*)\b|\b(abstract|as|assembly|break|calldata|case|catch|constant|constructor|continue|contract|default|delete|do|else|emit|enum|error|event|external|fallback|false|for|function|if|immutable|import|indexed|interface|internal|is|let|library|mapping|memory|modifier|new|override|payable|pragma|private|public|pure|receive|return|returns|revert|require|storage|struct|switch|this|throw|true|try|type|unchecked|using|view|virtual|while)\b|\b((?:u?int|bytes)\d*|address|bool|string)\b/g;
const KINDS = ['comment', 'string', 'number-value', 'keyword', 'type'];

/** The lines of a source, each as the elements it is made of. */
function linesOf(text: string): (string | HTMLElement)[][] {
	const lines: (string | HTMLElement)[][] = [[]];
	const put = (piece: string, kind?: string) => {
		piece.split('\n').forEach((part, index) => {
			if (index > 0) lines.push([]);
			if (!part) return;
			const said = plain(part);
			lines.at(-1)!.push(kind ? el('span', {class: `wd-${kind}`}, said) : said);
		});
	};
	let from = 0;
	for (const match of text.matchAll(TOKEN)) {
		put(text.slice(from, match.index));
		put(
			match[0],
			KINDS[match.slice(1).findIndex((group) => group !== undefined)],
		);
		from = match.index + match[0].length;
	}
	put(text.slice(from));
	return lines;
}

/** How many files are kept as they were drawn: a step may go between two. */
const KEPT = 6;

export class Code {
	readonly element = el('div', {
		class: 'wd-code',
		role: 'region',
		'aria-label': 'Source',
		tabindex: '0',
	});
	readonly #drawn = new Map<string, HTMLElement[]>();
	#text: string | undefined;
	#rows: HTMLElement[] = [];
	#marked: HTMLElement | undefined;

	constructor() {
		// a phone that is turned keeps its line in sight
		new ResizeObserver(() => this.#reveal()).observe(this.element);
	}

	#draw(text: string): HTMLElement[] {
		const rows =
			this.#drawn.get(text) ??
			linesOf(text.replace(/\r\n?/g, '\n')).map((parts, index) =>
				el(
					'div',
					{class: 'wd-line'},
					el(
						'span',
						{class: 'wd-number', 'aria-hidden': 'true'},
						`${index + 1}`,
					),
					el('code', {}, ...parts),
				),
			);
		// the last one used is the last in it
		this.#drawn.delete(text);
		this.#drawn.set(text, rows);
		if (this.#drawn.size > KEPT)
			this.#drawn.delete(this.#drawn.keys().next().value!);
		return rows;
	}

	/** Marks a line. */
	show(text: string, line: number, kind: 'failed' | 'here' | 'called') {
		if (this.#text !== text) {
			this.#text = text;
			this.#rows = this.#draw(text);
			this.element.replaceChildren(...this.#rows);
		}
		this.#marked?.removeAttribute('aria-current');
		this.#marked?.removeAttribute('data-kind');
		this.#marked = this.#rows[line - 1];
		this.#marked?.setAttribute('aria-current', 'true');
		this.#marked?.setAttribute('data-kind', kind);
		this.#reveal();
	}

	#reveal() {
		if (!this.#marked) return;
		// only this box moves, never the page around it
		const {offsetTop, offsetHeight} = this.#marked;
		const {scrollTop, clientHeight} = this.element;
		const margin = Math.min(clientHeight / 4, 4 * offsetHeight);
		if (
			offsetTop < scrollTop + margin ||
			offsetTop + offsetHeight > scrollTop + clientHeight - margin
		)
			this.element.scrollTop = offsetTop - clientHeight / 3;
	}

	/** Says why there is nothing to show. */
	say(...why: (string | HTMLElement)[]) {
		this.#text = undefined;
		this.#rows = [];
		this.#marked = undefined;
		this.element.replaceChildren(el('div', {class: 'wd-empty'}, ...why));
	}
}
