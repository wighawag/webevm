/**
 * Elements, with text as text. Everything a debugger shows can come from a contract, so
 * nothing in this package ever reads a string as HTML.
 */
type Child = Node | string | false | null | undefined;

export function el<K extends keyof HTMLElementTagNameMap>(
	tag: K,
	attributes: Record<string, string | boolean | undefined> = {},
	...children: Child[]
): HTMLElementTagNameMap[K] {
	const made = document.createElement(tag);
	for (const [name, value] of Object.entries(attributes))
		if (value !== undefined && value !== false)
			made.setAttribute(name, value === true ? '' : value);
	made.append(
		...(children.filter((child) => child || child === '') as (Node | string)[]),
	);
	return made;
}

/**
 * What a contract chose to say, made safe to read: characters that cannot be seen, or that
 * turn the text around them, are written as their numbers. Tabs and new lines are kept.
 */
export function plain(text: string): string {
	return text.replace(
		/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u034f\u061c\u115f\u1160\u17b4\u17b5\u180b-\u180e\u200b-\u200f\u2028-\u202e\u2060-\u206f\u3164\ufe00-\ufe0f\ufeff\uffa0\ufff9-\ufffb\u{e0000}-\u{e0fff}]/gu,
		(c) => `\\u{${c.codePointAt(0)!.toString(16)}}`,
	);
}

/** What went wrong, from an error or from what a provider throws in place of one. */
export function messageOf(error: unknown): string {
	const message = (error as {message?: unknown} | null | undefined)?.message;
	return plain(typeof message === 'string' ? message : String(error));
}
