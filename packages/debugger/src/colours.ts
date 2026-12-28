/**
 * The colours, as custom properties that an app can set.
 *
 * Not in `style.css`: an app's bundler may write `light-dark()` in another way for older
 * browsers, as Vite does in a production build. What it writes works only where a style
 * file sets `color-scheme`, and in an app that sets it from its page there was no colour
 * at all. A bundler leaves this text as it is.
 *
 * `:where` weighs nothing, so what an app sets on `.webevm-debugger` wins. A sheet made
 * this way is not inline, for a content security policy.
 */
const COLOURS = `:where(.webevm-debugger) {
	--wd-back: light-dark(#ffffff, #16181d);
	--wd-raised: light-dark(#f3f4f7, #20232b);
	--wd-line: light-dark(#d5d8e0, #373c48);
	--wd-text: light-dark(#1b1e26, #e7e9ef);
	--wd-quiet: light-dark(#5b6170, #a3a9b8);
	--wd-accent: light-dark(#1f56c4, #8db4ff);
	--wd-here: light-dark(#dce8ff, #22355c);
	--wd-failed: light-dark(#b3261e, #ff9d94);
	--wd-failed-back: light-dark(#fde4e1, #512421);
	--wd-number: light-dark(#8a4b08, #f0b878);
	--wd-keyword: light-dark(#7a2ba8, #d3a2f2);
	--wd-type: light-dark(#0b6a63, #7fd3ca);
}`;

/** Adds them to the page, and gives back what takes them away. */
export function addColours(): () => void {
	const sheet = new CSSStyleSheet();
	sheet.replaceSync(COLOURS);
	document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
	return () => {
		document.adoptedStyleSheets = document.adoptedStyleSheets.filter(
			(one) => one !== sheet,
		);
	};
}
