/**
 * The debugger in a page that has webevm in it, on Chromium and WebKit, under a policy
 * that allows no inline script or style and no string as HTML (`page/serve.ts`).
 */
import {expect, test as base, type Page} from '@playwright/test';
import {readFileSync} from 'node:fs';
import {serve} from './page/serve.js';

/* eslint-disable @typescript-eslint/no-explicit-any */
const lineOf = (file: string, text: string) => {
	const lines = readFileSync(
		new URL(`fixtures/${file}`, import.meta.url),
		'utf8',
	).split('\n');
	return lines.findIndex((line) => line.includes(text)) + 1;
};

const test = base.extend<
	{app: Page; errors: string[]},
	{server: {url: string}}
>({
	server: [
		// eslint-disable-next-line no-empty-pattern
		async ({}, use) => {
			const server = await serve();
			await use(server);
			server.close();
		},
		{scope: 'worker'},
	],
	errors: async ({page}, use) => {
		const errors: string[] = [];
		page.on('pageerror', (error) => errors.push(error.message));
		// what the policy refuses is said on the console
		page.on('console', (message) => {
			if (message.type() === 'error') errors.push(message.text());
		});
		await use(errors);
		expect(errors).toEqual([]);
	},
	app: async ({page, server, errors: _}, use) => {
		await page.goto(server.url);
		await page.waitForSelector('body[data-ready]');
		await use(page);
	},
});

const PLAYER = `0x${'be'.repeat(20)}`;
const RUN = [42, -6, PLAYER, [1, 2, 3], 'a note'];

/** Sends a transaction to a contract, and opens it. */
const open = (
	page: Page,
	contract: string,
	method: string,
	args: unknown[] = [],
	more: {build?: string; hasTracer?: boolean; [other: string]: unknown} = {},
) =>
	page.evaluate(
		async ([contract, method, args, {build, hasTracer, ...more}]) => {
			const scope = globalThis as any;
			scope.app = await scope.start(build, hasTracer);
			scope.hash = await scope.app.transact(contract, method, args);
			await scope.app.show({transaction: scope.hash}, more);
		},
		[contract, method, args, more] as const,
	);

const marked = (page: Page) => page.locator('.wd-line[aria-current]');
const lineNumber = async (page: Page) =>
	Number(await marked(page).locator('.wd-number').textContent());
const list = (page: Page, title: string) =>
	page.locator('.wd-sides > details', {
		has: page.locator(`summary:text-is("${title}")`),
	});
const valueOf = (page: Page, title: string, name: string) =>
	list(page, title)
		.locator('dl > div', {
			has: page.locator('dt', {
				hasText: new RegExp(
					`^${name}(u?int|address|bool|string|Phase|Piece|enum|mapping|struct|bytes)`,
				),
			}),
		})
		.locator('dd');

test('opens at the line that failed, with its variables, its calls and its state', async ({
	app,
}) => {
	await open(app, 'Store', 'run', RUN);
	await expect(
		app.getByRole('dialog', {name: 'Transaction debugger'}),
	).toBeVisible();
	await expect(app.getByRole('heading')).toHaveText(
		`Failed: Bad(127, ${PLAYER})`,
	);
	expect(await lineNumber(app)).toBe(lineOf('Variables.sol', '// run 6'));
	await expect(marked(app)).toBeInViewport();
	await expect(marked(app)).toHaveAttribute('data-kind', 'failed');
	await expect(valueOf(app, 'Variables', 'delta')).toHaveText('-6');
	await expect(valueOf(app, 'Variables', 'note')).toHaveText('"a note"');
	await expect(valueOf(app, 'State', 'small')).toHaveText('11');
	await expect(valueOf(app, 'State', 'pieces')).toHaveText('a mapping');
	await expect(list(app, 'Calls').getByRole('button')).toHaveText([
		/^Store\.run/,
	]);
	await expect(app.getByRole('status')).toHaveText(
		/^Failed at line \d+: if \(far\) revert/,
	);
});

test('goes from line to line, by button and by key', async ({app}) => {
	await open(app, 'Store', 'run', RUN);
	const failed = await lineNumber(app);
	const button = (name: string) => app.getByRole('button', {name, exact: true});
	await expect(button('Failure')).toHaveAttribute('aria-disabled', 'true');
	await button('Back').click();
	await expect.poll(() => lineNumber(app)).toBe(failed - 1);
	await button('Next').click();
	await expect.poll(() => lineNumber(app)).toBe(failed);
	for (let i = 1; i <= 3; i++) {
		await app.keyboard.press('b');
		await expect.poll(() => lineNumber(app)).toBe(failed - i);
	}
	await app.keyboard.press('b');
	await expect
		.poll(() => lineNumber(app))
		.toBe(lineOf('Variables.sol', '// run 4'));
	await app.keyboard.press('i');
	await expect.poll(() => lineNumber(app)).toBeLessThan(10);
	await expect(list(app, 'Calls').getByRole('button')).toHaveCount(2);
	await app.keyboard.press('o');
	await expect.poll(() => lineNumber(app)).toBeGreaterThan(60);
	await app.keyboard.press('f');
	await expect.poll(() => lineNumber(app)).toBe(failed);
	await app.keyboard.press('n');
	await expect(app.getByRole('status')).toHaveText('This is the end.');
	// the browser's own keys are left alone
	await app.keyboard.press('Control+b');
	expect(await lineNumber(app)).toBe(failed);
});

test('shows where each caller is, through a proxy', async ({app}) => {
	await open(app, 'Game', 'nestedRequire', [1000]);
	await expect(app.getByRole('heading')).toHaveText('Failed: Vault: too much');
	const calls = list(app, 'Calls').getByRole('button');
	await expect(calls).toHaveText([
		/^Vault\._check/,
		/^Vault\.take/,
		/^Game\.nestedRequire/,
		/^Proxy\.fallback/,
	]);
	await calls.nth(2).click();
	await expect
		.poll(() => lineNumber(app))
		.toBe(lineOf('Failures.sol', 'vault.take(amount)'));
	await expect(marked(app)).toHaveAttribute('data-kind', 'called');
	await expect(valueOf(app, 'State', 'plays')).toHaveText('1');
	await expect(calls).toHaveCount(4);
	await calls.nth(0).click();
	await expect(marked(app)).toHaveAttribute('data-kind', 'failed');
});

test('shows a call that was refused before it was sent', async ({app}) => {
	await app.evaluate(async () => {
		const scope = globalThis as any;
		scope.app = await scope.start();
		await scope.app.show({
			call: scope.app.callOf('Game', 'customError', [5]),
		});
	});
	await expect(app.getByRole('heading')).toHaveText(
		/^Failed: NotEnough\(0x[0-9a-f]{40}, 5, 0\)$/i,
	);
	await expect(app.locator('.wd-sides')).toContainText(
		'may have changed since',
	);
});

test('shows a transaction that did not fail', async ({app}) => {
	await open(app, 'Game', 'fine');
	await expect(app.getByRole('heading')).toHaveText('Succeeded');
	await expect(app.getByRole('button', {name: 'Failure'})).toHaveCount(0);
	expect(await lineNumber(app)).toBeGreaterThan(0);
});

test('does not say of a call that it succeeded, since it was never sent', async ({
	app,
}) => {
	await app.evaluate(async () => {
		const node = await (globalThis as any).start();
		await node.show({call: node.callOf('Game', 'fine')});
	});
	await expect(app.getByRole('heading')).toHaveText(
		'It did not fail when it was run again',
	);
});

test('changes nothing on the chain, and asks for nothing that could', async ({
	app,
}) => {
	const seen = await app.evaluate(async () => {
		const scope = globalThis as any;
		const node = (scope.app = await scope.start());
		const transaction = await node.transact('Game', 'nestedRequire', [1000]);
		const look = async () => {
			const block = await node.request({
				method: 'eth_getBlockByNumber',
				params: ['latest', true],
			});
			return JSON.stringify(block);
		};
		const before = await look();
		await node.show({transaction});
		const asked = [...node.asked];
		node.close();
		await node.show({call: node.callOf('Game', 'nestedRequire', [1000])});
		asked.push(...node.asked);
		return {
			isSame: before === (await look()),
			asked: [...new Set<string>(asked)].sort(),
		};
	});
	expect(seen.isSame).toBe(true);
	for (const method of seen.asked)
		expect(method).toMatch(
			/^(eth_get\w+|eth_blockNumber|web3_clientVersion|debug_trace(Transaction|Call))$/,
		);
});

test('takes nothing a contract says for HTML', async ({app}) => {
	const note = '<img src=x onerror="document.title=1"><b>bold</b>\u202e\u0007';
	await open(app, 'Store', 'run', [42, -6, PLAYER, [], note]);
	await expect(valueOf(app, 'Variables', 'note')).toContainText('<b>bold</b>');
	// characters that hide or turn text round are shown as what they are
	const shown = await valueOf(app, 'Variables', 'note').textContent();
	expect(shown).not.toContain('\u202e');
	expect(shown).not.toContain('\u0007');
	await expect(app.locator('dialog img, dialog b, dialog script')).toHaveCount(
		0,
	);
	expect(await app.title()).toBe('An app');
	expect(await app.locator('dialog [style], dialog style').count()).toBe(0);
});

test('says plainly what it cannot show, and why', async ({app}) => {
	await open(app, 'Store', 'run', RUN, {build: 'optimized'});
	await expect(app.locator('.wd-source .wd-note')).toHaveText(
		/The line may be off: .*optimizer/,
	);
	await expect(list(app, 'Variables')).toContainText(/Not shown: .*optimizer/);
	await expect(valueOf(app, 'State', 'small')).toHaveText('11');
	await app.evaluate(() => (globalThis as any).app.close());

	await open(app, 'Store', 'run', RUN, {hasSources: false});
	await expect(app.getByRole('heading')).toHaveText(/^Failed/);
	await expect(app.locator('.wd-code')).toContainText(
		'This code has no source here.',
	);
	await expect(list(app, 'Variables')).toContainText(
		'Not shown: no sources were given.',
	);
	await expect(app.locator('.wd-code')).not.toContainText('deploy it again');
	await app.evaluate(() => (globalThis as any).app.close());

	await open(app, 'Store', 'run', RUN, {hasTracer: false});
	await expect(app.getByRole('alert')).toContainText(
		'This transaction cannot be shown.',
	);
	await expect(app.getByRole('alert')).toContainText('debugTrace');
	await app.getByRole('button', {name: 'Close'}).click();
	await expect(app.locator('dialog')).toHaveCount(0);
});

test('is a dialog: it takes the focus, keeps it, and gives it back', async ({
	app,
}) => {
	await app.locator('#move').focus();
	await open(app, 'Store', 'run', RUN);
	await expect(app.getByRole('heading')).toBeFocused();
	for (let i = 0; i < 14; i++) {
		await app.keyboard.press('Tab');
		expect(
			await app.evaluate(() => {
				const at = document.activeElement!;
				return at === document.body || !!at.closest('dialog');
			}),
		).toBe(true);
	}
	await app.keyboard.press('Escape');
	await expect(app.locator('dialog')).toHaveCount(0);
	await expect(app.locator('#move')).toBeFocused();
	expect(await app.evaluate(() => (globalThis as any).app.closed())).toBe(1);
	await app.evaluate(() => (globalThis as any).app.close());
	expect(await app.evaluate(() => (globalThis as any).app.closed())).toBe(1);
});

test('goes in an element of the app too', async ({app}) => {
	await open(app, 'Store', 'run', RUN, {isInline: true});
	await expect(app.locator('main > section.webevm-debugger')).toBeVisible();
	await expect(app.locator('dialog')).toHaveCount(0);
	await expect(marked(app)).toBeInViewport();
	await app.getByRole('button', {name: 'Close'}).click();
	await expect(app.locator('main')).toBeEmpty();
});

test('keeps the focus where a person is, and its keys to itself', async ({
	app,
}) => {
	await app.evaluate(() => {
		(globalThis as any).heard = [];
		addEventListener('keydown', (event) =>
			(globalThis as any).heard.push(event.key),
		);
	});
	await open(app, 'Game', 'nestedRequire', [1000]);
	const failed = await lineNumber(app);
	const button = app.getByRole('button', {name: 'Failure'});
	await app.keyboard.press('b');
	await expect.poll(() => lineNumber(app)).not.toBe(failed);
	await button.focus();
	await app.keyboard.press('Enter');
	await expect(marked(app)).toHaveAttribute('data-kind', 'failed');
	await expect(button).toBeFocused();
	const caller = list(app, 'Calls').getByRole('button').nth(1);
	await caller.focus();
	await app.keyboard.press('Enter');
	await expect(marked(app)).toHaveAttribute('data-kind', 'called');
	await expect(caller).toBeFocused();
	await valueOf(app, 'Variables', 'amount').click();
	await app.keyboard.press('b');
	await expect(marked(app)).toHaveAttribute('data-kind', 'here');
	expect(await app.evaluate(() => (globalThis as any).heard)).toEqual([]);
});

test('keeps the focus when a long value it was on goes', async ({app}) => {
	await app.evaluate(() => {
		const heard: string[] = ((globalThis as any).heard = []);
		for (const type of ['keydown', 'keyup'])
			addEventListener(type, (event) => heard.push((event as any).key));
	});
	await open(app, 'Store', 'run', [42, -6, PLAYER, [], 'long '.repeat(60)]);
	const failed = await lineNumber(app);
	await valueOf(app, 'Variables', 'note').locator('summary').click();
	await app.keyboard.press('b');
	await expect.poll(() => lineNumber(app)).toBe(failed - 1);
	await expect(app.getByRole('heading')).toBeFocused();
	await app.keyboard.press('b');
	await expect.poll(() => lineNumber(app)).toBe(failed - 2);
	expect(await app.evaluate(() => (globalThis as any).heard)).toEqual([]);
});

test('leaves the app the release of a key it was holding', async ({app}) => {
	await app.evaluate(() => {
		(globalThis as any).released = [];
		addEventListener('keyup', (event) =>
			(globalThis as any).released.push(event.key),
		);
	});
	await app.keyboard.down('w');
	await open(app, 'Store', 'run', RUN);
	await app.keyboard.down('w'); // it repeats
	await app.keyboard.up('w');
	expect(await app.evaluate(() => (globalThis as any).released)).toEqual(['w']);
});

test('counts each of several quick presses', async ({app}) => {
	await open(app, 'Store', 'run', RUN);
	const seen: number[] = [];
	for (let i = 0; i < 4; i++) {
		await app.keyboard.press('b');
		await app.waitForTimeout(60);
		seen.push(await lineNumber(app));
	}
	await app.keyboard.press('f');
	await expect(marked(app)).toHaveAttribute('data-kind', 'failed');
	await app.evaluate(() => {
		for (let i = 0; i < 4; i++)
			document.activeElement!.dispatchEvent(
				new KeyboardEvent('keydown', {key: 'b', bubbles: true}),
			);
	});
	await expect.poll(() => lineNumber(app)).toBe(seen[3]);
});

test('takes no focus from a person who types in the app', async ({app}) => {
	await app.evaluate(() => {
		const input = document.createElement('input');
		document.body.append(input);
		input.focus();
	});
	await open(app, 'Store', 'run', RUN, {isInline: true});
	await expect(app.locator('input')).toBeFocused();
	await app.keyboard.type('bnb');
	await expect(app.locator('input')).toHaveValue('bnb');
	await expect(marked(app)).toHaveAttribute('data-kind', 'failed');
});

test('closes at any moment, and leaves nothing behind', async ({app}) => {
	await open(app, 'Game', 'nestedRequire', [1000]);
	await app.evaluate(() => {
		const scope = globalThis as any;
		(document.querySelectorAll('.wd-calls button')[2] as HTMLElement).click();
		scope.app.close();
	});
	await app.waitForTimeout(100);
	await expect(app.locator('.webevm-debugger')).toHaveCount(0);
	for (const wait of [0, 1, 5, 20]) {
		await app.evaluate(async (wait) => {
			const scope = globalThis as any;
			const ready = scope.app.show({transaction: scope.hash});
			await new Promise((done) => setTimeout(done, wait));
			scope.app.close();
			await ready;
		}, wait);
		await expect(app.locator('.webevm-debugger')).toHaveCount(0);
	}
});

test('is light or dark as the page is, not as the system', async ({app}) => {
	const back = () =>
		app
			.locator('dialog')
			.evaluate((one) => getComputedStyle(one).backgroundColor);
	await app.emulateMedia({colorScheme: 'light'});
	await open(app, 'Game', 'fine');
	const light = await back();
	await app.evaluate(() => {
		const sheet = new CSSStyleSheet();
		sheet.replaceSync(':root{color-scheme:dark}');
		document.adoptedStyleSheets.push(sheet);
	});
	expect(await back()).not.toBe(light);
});

test('has its colours whatever a bundler does to its style file, and lets an app change them', async ({
	app,
}) => {
	const style = readFileSync(
		new URL('../src/style.css', import.meta.url),
		'utf8',
	);
	// Vite writes it for older browsers, in a way that needs more of the app
	expect(style).not.toContain('light-dark(');
	await app.evaluate(() => {
		const sheet = new CSSStyleSheet();
		sheet.replaceSync('.webevm-debugger { --wd-back: rgb(1, 2, 3) }');
		document.adoptedStyleSheets = [sheet];
	});
	await open(app, 'Game', 'fine');
	await expect(app.locator('dialog')).toHaveCSS(
		'background-color',
		'rgb(1, 2, 3)',
	);
	await expect(app.locator('dialog')).toHaveCSS('color', 'rgb(27, 30, 38)');
	await app.keyboard.press('Escape');
	await expect(app.locator('dialog')).toHaveCount(0);
	// its own went with it
	expect(await app.evaluate(() => document.adoptedStyleSheets.length)).toBe(1);
});

test('draws no source that is not what it looks like', async ({app}) => {
	await app.evaluate(async () => {
		const scope = globalThis as any;
		const node = (scope.app = await scope.start());
		const transaction = await node.transact('Store', 'run', [
			42,
			-6,
			`0x${'be'.repeat(20)}`,
			[],
			'',
		]);
		await node.show(
			{transaction},
			{
				change: [
					'if (far) revert Bad(result, who);',
					'if (far)/*\u202e} \u2066*/revert Bad(result,who);',
				],
			},
		);
	});
	const line = (await marked(app).textContent())!;
	expect(line).toContain('\\u{202e}');
	expect(line).not.toMatch(/[\u202e\u2066]/);
	expect(await app.locator('.wd-said').textContent()).not.toMatch(
		/[\u202e\u2066]/,
	);
});

test('says what a provider throws, an error or not', async ({app}) => {
	await app.evaluate(async () => {
		const scope = globalThis as any;
		scope.app = await scope.start();
		await scope.app.show(
			{transaction: `0x${'1'.repeat(64)}`},
			{throws: {code: 4900, message: 'gone'}},
		);
	});
	await expect(app.getByRole('alert')).toContainText('gone');
	await expect(app.getByRole('button', {name: 'Close'})).toBeFocused();
});

test('shows the marked line whole, and no indentation that all have', async ({
	app,
}) => {
	await app.setViewportSize({width: 360, height: 700});
	await open(app, 'Store', 'run', RUN);
	const look = () =>
		marked(app).evaluate((row) => {
			const box = row.closest('.wd-code')!.getBoundingClientRect();
			const range = document.createRange();
			const text = row.querySelector('code')!;
			range.selectNodeContents(text);
			const words = [...range.getClientRects()].filter(({width}) => width > 0);
			// where the text of the line before it starts
			const near = row.previousElementSibling!.querySelector('code')!;
			range.selectNodeContents(near);
			range.setStart(near, 1);
			return {
				text: text.textContent,
				isWhole: words.every(
					({left, right}) => left >= box.left && right <= box.right,
				),
				before: range.getBoundingClientRect().left - box.left,
			};
		});
	const failed = await look();
	expect(failed).toMatchObject({
		text: '    if (far) revert Bad(result, who); // run 6',
		isWhole: true,
	});
	// the number, the space before the text, and one level of indentation
	expect(failed.before).toBeLessThan(95);
	// a longer one, which is wrapped
	await app.keyboard.press('b');
	await expect
		.poll(async () => (await look()).text)
		.toMatch(/^ {4}result .* run 5$/);
	expect((await look()).isWhole).toBe(true);
	await app.keyboard.press('f');
	await expect.poll(async () => (await look()).text).toBe(failed.text);
	// what is not marked any more has its indentation again
	expect(
		await marked(app).evaluate(
			(row) => row.previousElementSibling!.querySelector('code')!.textContent,
		),
	).toMatch(/^ {8}result/);
});

test('keeps the marked line in line with the others, on a wide screen and a narrow one', async ({
	app,
}) => {
	await open(app, 'Store', 'run', RUN);
	for (const width of [1500, 1280, 900, 600, 360]) {
		await app.setViewportSize({width, height: 700});
		// both are statements of one function
		await expect
			.poll(() =>
				marked(app).evaluate((row) => {
					const start = (line: Element) => {
						const code = line.querySelector('code')!;
						const range = document.createRange();
						range.selectNodeContents(code);
						range.setStart(code, 1);
						return range.getClientRects()[0].left;
					};
					return Math.abs(start(row) - start(row.previousElementSibling!));
				}),
			)
			.toBeLessThan(1.5);
	}
});

test('calls contracts without a source what the app calls them', async ({
	app,
}) => {
	await app.evaluate(async () => {
		const scope = globalThis as any;
		const node = (scope.app = await scope.start());
		const transaction = await node.transact('Game', 'nestedRequire', [1000]);
		const {Game, Vault} = node.places;
		await node.show(
			{transaction},
			{
				without: ['Proxy', 'Vault'],
				names: {
					[Game]: 'Game (proxy)',
					[`0x${Vault.slice(2).toUpperCase()}`]: 'Vault',
				},
			},
		);
	});
	await expect(list(app, 'Calls').getByRole('button')).toHaveText([
		/^Vaultno source$/,
		/^Game\.nestedRequireline/,
		/^Game \(proxy\)no source$/,
	]);
	await expect(app.locator('.wd-code')).toContainText(
		'write the sources again',
	);
	await expect(app.locator('.wd-file')).toHaveText(/^Vault, 0x/);
});

test('goes into what a proxy calls', async ({app}) => {
	for (const without of [[], ['Proxy']]) {
		await app.evaluate(async (without) => {
			const scope = globalThis as any;
			const node = (scope.app = await scope.start());
			await node.show(
				{transaction: await node.transact('Game', 'fine')},
				{without},
			);
		}, without);
		const inGame = list(app, 'Calls').getByRole('button', {
			name: /^Game\.fine/,
		});
		for (let i = 0; i < 12 && !(await inGame.count()); i++) {
			// never a stop in code that has no source
			await expect(marked(app)).toHaveCount(1);
			await app.keyboard.press('i');
			await app.waitForTimeout(60);
		}
		await expect(inGame).toHaveCount(1);
		await app.evaluate(() => (globalThis as any).app.close());
	}
});

test('stops what is under way when it is closed while it loads', async ({
	app,
}) => {
	const seen = await app.evaluate(async () => {
		const scope = globalThis as any;
		const node = (scope.app = await scope.start());
		const transaction = await node.transact('Game', 'fine');
		const ready = node.show({transaction}, {hangs: 'debug_traceTransaction'});
		await new Promise((done) => setTimeout(done, 100));
		const waiting = document.querySelector('.wd-waiting')!.textContent;
		node.close();
		await ready;
		return {waiting, asked: node.asked.at(-1), stopped: node.stopped()};
	});
	expect(seen).toEqual({
		waiting: expect.stringContaining('Reading the transaction'),
		asked: 'debug_traceTransaction',
		stopped: 1,
	});
	await expect(app.locator('.webevm-debugger')).toHaveCount(0);
});

test('keeps Escape to itself while it loads, and when it cannot show it', async ({
	app,
}) => {
	await app.evaluate(async () => {
		const scope = globalThis as any;
		scope.heard = [];
		document.addEventListener('keydown', (event) =>
			scope.heard.push(event.key),
		);
		scope.app = await scope.start();
		scope.hash = await scope.app.transact('Game', 'fine');
		void scope.app.show(
			{transaction: scope.hash},
			{hangs: 'debug_traceTransaction'},
		);
	});
	await expect(app.locator('dialog')).toBeVisible();
	await app.keyboard.press('Escape');
	await expect(app.locator('dialog')).toHaveCount(0);
	await app.evaluate(() => {
		const scope = globalThis as any;
		return scope.app.show({transaction: scope.hash}, {chainId: 1});
	});
	await expect(app.getByRole('alert')).toBeVisible();
	await app.keyboard.press('Escape');
	await expect(app.locator('dialog')).toHaveCount(0);
	expect(await app.evaluate(() => (globalThis as any).heard)).toEqual([]);
});

test('says what is wrong, and what to do about it', async ({app}) => {
	const said = (more: object, transaction?: string) =>
		app.evaluate(
			async ([more, transaction]) => {
				const node = await (globalThis as any).start();
				const hash = transaction ?? (await node.transact('Game', 'fine'));
				await node.show({transaction: hash}, more);
				const text = document.querySelector('[role=alert]')!.textContent;
				node.close();
				return text;
			},
			[more, transaction] as const,
		);
	expect(await said({chainId: 1})).toMatch(
		/chain 31337.*chain 1.*Point the debugger/,
	);
	expect(await said({}, `0x${'1'.repeat(64)}`)).toMatch(
		/does not know.*wait until it is mined/,
	);
});

test('fits where the page keeps room for its scrollbar', async ({app}) => {
	await app.setViewportSize({width: 390, height: 700});
	await app.evaluate(() => {
		const sheet = new CSSStyleSheet();
		sheet.replaceSync(
			'html{overflow-y:scroll;scrollbar-gutter:stable both-edges}',
		);
		document.adoptedStyleSheets = [sheet];
	});
	await open(app, 'Store', 'run', RUN);
	const {left, right, room} = await app.locator('dialog').evaluate((one) => {
		const {left, right} = one.getBoundingClientRect();
		return {left, right, room: document.documentElement.clientWidth};
	});
	expect(right - left).toBeLessThanOrEqual(room);
	expect(left).toBeGreaterThanOrEqual(0);
});

test('works over a modal of the app, which turned the page off', async ({
	app,
}) => {
	await app.evaluate(() => {
		const sheet = new CSSStyleSheet();
		sheet.replaceSync('body{pointer-events:none;user-select:none}');
		document.adoptedStyleSheets = [sheet];
		// and keeps the focus in itself, as such libraries do
		const modal = document.createElement('div');
		modal.id = 'modal';
		modal.tabIndex = -1;
		document.body.append(modal);
		modal.focus();
		document.addEventListener('focusin', (event) => {
			if (!modal.contains(event.target as Node)) modal.focus();
		});
	});
	await app.evaluate(() => {
		const seen: string[] = ((globalThis as any).seen = []);
		for (const type of ['pointerdown', 'mousedown', 'click'])
			document.addEventListener(type, () => seen.push(type));
	});
	await open(app, 'Store', 'run', RUN);
	const failed = await lineNumber(app);
	await app.getByRole('button', {name: 'Back', exact: true}).click();
	await expect.poll(() => lineNumber(app)).toBe(failed - 1);
	await app.keyboard.press('b');
	await expect.poll(() => lineNumber(app)).toBe(failed - 2);
	expect(await app.evaluate(() => (globalThis as any).seen)).toEqual([]);
	await app.keyboard.press('Escape');
	await expect(app.locator('dialog')).toHaveCount(0);
});

test('has one column in a narrow place, and scrolls as one on a low screen', async ({
	app,
}) => {
	await app.evaluate(() => {
		const sheet = new CSSStyleSheet();
		sheet.replaceSync('main{width:360px}');
		document.adoptedStyleSheets = [sheet];
	});
	await open(app, 'Store', 'run', RUN, {isInline: true});
	const width = (name: string) =>
		app.locator(name).evaluate((one) => one.clientWidth);
	expect(await width('.wd-sides')).toBeGreaterThan(340);
	await app.evaluate(() => (globalThis as any).app.close());
	await app.setViewportSize({width: 640, height: 360});
	await open(app, 'Store', 'run', RUN);
	await expect(marked(app)).toBeInViewport();
	expect(
		await app.locator('.wd-code').evaluate((one) => one.clientHeight),
	).toBeGreaterThan(180);
});

test('gives its memory back when it is closed', async ({app, browserName}) => {
	test.skip(
		browserName !== 'chromium',
		'only Chromium can be asked to collect',
	);
	const kept = await app.evaluate(async () => {
		const {instantiate} = WebAssembly;
		const memories: WeakRef<object>[] = [];
		const keep = (instance: any) => {
			const memory = instance?.exports?.memory;
			if (memory) memories.push(new WeakRef(memory));
			return instance;
		};
		(WebAssembly as any).instantiate = async (...args: any[]) => {
			const made = await (instantiate as any)(...args);
			keep(made.instance ?? made);
			return made;
		};
		const scope = globalThis as any;
		scope.memories = memories;
		scope.app = await scope.start();
		const transaction = await scope.app.transact('Game', 'fine');
		for (let i = 0; i < 5; i++) {
			await scope.app.show({transaction});
			scope.app.close();
		}
		return memories.length;
	});
	expect(kept).toBeGreaterThanOrEqual(5);
	const session = await app.context().newCDPSession(app);
	await expect
		.poll(async () => {
			await session.send('HeapProfiler.collectGarbage');
			return app.evaluate(
				() =>
					(globalThis as any).memories.filter((one: WeakRef<object>) =>
						one.deref(),
					).length,
			);
		})
		.toBeLessThanOrEqual(1);
});

for (const colorScheme of ['light', 'dark'] as const)
	test(`fits a phone, and can be read, in ${colorScheme}`, async ({app}) => {
		await app.setViewportSize({width: 360, height: 640});
		await app.evaluate((colorScheme) => {
			const sheet = new CSSStyleSheet();
			sheet.replaceSync(`:root{color-scheme:${colorScheme}}`);
			document.adoptedStyleSheets = [sheet];
		}, colorScheme);
		await open(app, 'Game', 'nestedRequire', [1000]);
		await expect(marked(app)).toBeInViewport();
		const found = await app.evaluate(() => {
			const root = document.querySelector('dialog')!;
			const canvas = new OffscreenCanvas(1, 1).getContext('2d')!;
			const rgb = (color: string) => {
				canvas.clearRect(0, 0, 1, 1);
				canvas.fillStyle = color;
				canvas.fillRect(0, 0, 1, 1);
				return [...canvas.getImageData(0, 0, 1, 1).data];
			};
			const light = (color: number[]) => {
				const [r, g, b] = color.slice(0, 3).map((part) => {
					const c = part / 255;
					return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
				});
				return 0.2126 * r + 0.7152 * g + 0.0722 * b;
			};
			const behind = (of: Element): number[] => {
				for (let at: Element | null = of; at; at = at.parentElement) {
					const color = rgb(getComputedStyle(at).backgroundColor);
					if (color[3] === 255) return color;
				}
				return [255, 255, 255, 255];
			};
			const faint: string[] = [];
			for (const one of root.querySelectorAll('*')) {
				const hasText = [...one.childNodes].some(
					(node) => node.nodeType === 3 && node.textContent!.trim(),
				);
				if (!hasText || one.getAttribute('aria-disabled') === 'true') continue;
				const [a, b] = [
					light(rgb(getComputedStyle(one).color)),
					light(behind(one)),
				].sort((x, y) => y - x);
				if ((a + 0.05) / (b + 0.05) < 4.5)
					faint.push(
						`${one.className || one.tagName} ${one.textContent!.slice(0, 20)}`,
					);
			}
			const small = [
				...root.querySelectorAll('button, .wd-sides > details > summary'),
			].flatMap((one) => {
				const {width, height} = one.getBoundingClientRect();
				return width < 44 || height < 44
					? [`${one.textContent} ${width} x ${height}`]
					: [];
			});
			return {
				faint: [...new Set(faint)],
				small,
				isWide:
					root.scrollWidth > innerWidth ||
					document.documentElement.scrollWidth > innerWidth,
				codeHeight: root.querySelector('.wd-code')!.clientHeight,
			};
		});
		expect(found).toMatchObject({faint: [], small: [], isWide: false});
		expect(found.codeHeight).toBeGreaterThan(120);
	});
