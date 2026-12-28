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

interface Line {
	row: HTMLElement;
	/** Holds what it is indented by, or less of it. */
	space: HTMLElement;
	indent: string;
	/** Whether a function starts on it. */
	isHeader: boolean;
}

/** How wide an indentation is on the screen, tabs and all. */
function widthOf({space}: Line, indent: string): number {
	const before = space.textContent;
	space.textContent = indent;
	const {width} = space.getBoundingClientRect();
	space.textContent = before;
	return width;
}

export class Code {
	readonly element = el('div', {
		class: 'wd-code',
		role: 'region',
		'aria-label': 'Source',
		tabindex: '0',
	});
	readonly #drawn = new Map<string, Line[]>();
	#text: string | undefined;
	#lines: Line[] = [];
	/** Counted from 0. */
	#marked = -1;

	constructor() {
		// a phone that is turned keeps its line in sight
		new ResizeObserver(() => this.#reveal()).observe(this.element);
	}

	#draw(text: string): Line[] {
		const rows =
			this.#drawn.get(text) ??
			linesOf(text.replace(/\r\n?/g, '\n')).map((parts, index): Line => {
				const [first] = parts;
				const indent =
					typeof first === 'string' ? /^[ \t]*/.exec(first)![0] : '';
				const rest =
					typeof first === 'string'
						? [first.slice(indent.length), ...parts.slice(1)]
						: parts;
				const space = el('span', {}, indent);
				const row = el(
					'div',
					{class: 'wd-line'},
					el(
						'span',
						{class: 'wd-number', 'aria-hidden': 'true'},
						`${index + 1}`,
					),
					el('code', {}, space, ...rest),
				);
				const isHeader =
					/^(function|constructor|modifier|receive|fallback)\b/.test(
						row.lastElementChild!.textContent!.trimStart(),
					);
				return {row, space, indent, isHeader};
			});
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
			this.#unmark();
			this.#lines = this.#draw(text);
			this.element.replaceChildren(...this.#lines.map(({row}) => row));
		}
		this.#unmark();
		this.#marked = line - 1;
		const marked = this.#lines[this.#marked]?.row;
		marked?.setAttribute('aria-current', 'true');
		marked?.setAttribute('data-kind', kind);
		this.#reveal();
	}

	#unmark() {
		const marked = this.#lines[this.#marked];
		this.#marked = -1;
		if (!marked) return;
		marked.row.removeAttribute('aria-current');
		marked.row.removeAttribute('data-kind');
		marked.space.textContent = marked.indent;
	}

	#reveal() {
		const marked = this.#lines[this.#marked];
		if (!marked) return;
		// What its function is indented by takes no room. The lines are scrolled by it, and
		// the marked one, which stays in place and is wrapped, is without it.
		const least = this.#functionOf(marked);
		const room = widthOf(least, least.indent);
		marked.space.textContent = marked.indent.slice(least.indent.length);
		this.element.scrollLeft = room;
		if (Math.abs(this.element.scrollLeft - room) > 1) {
			// lines that fit are not scrolled, and then none is without its indentation
			this.element.scrollLeft = 0;
			marked.space.textContent = marked.indent;
		}
		// only this box moves, never the page around it
		const {offsetTop, offsetHeight} = marked.row;
		const {scrollTop, clientHeight} = this.element;
		const margin = Math.min(clientHeight / 4, 4 * offsetHeight);
		if (
			offsetTop < scrollTop + margin ||
			offsetTop + offsetHeight > scrollTop + clientHeight - margin
		)
			this.element.scrollTop = offsetTop - clientHeight / 3;
	}

	/** The line its function starts on, or itself when it is in none. */
	#functionOf(marked: Line): Line {
		return (
			this.#lines
				.slice(0, this.#marked)
				.findLast(
					({isHeader, indent}) =>
						isHeader && indent.length < marked.indent.length,
				) ?? marked
		);
	}

	/** Says why there is nothing to show. */
	say(...why: (string | HTMLElement)[]) {
		this.#text = undefined;
		this.#unmark();
		this.#lines = [];
		this.element.replaceChildren(el('div', {class: 'wd-empty'}, ...why));
	}
}
