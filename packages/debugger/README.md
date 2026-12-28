# @webevm/debugger

Opens a transaction in its Solidity source, in the page that sent it, at the line that failed: the variables, the calls, the state, and one line at a time forwards or back. No framework.

```bash
npm install @webevm/debugger
```

```ts
import {openDebugger} from '@webevm/debugger';
import '@webevm/debugger/style.css';

const debug = openDebugger({
	request: (args) => node.request(args), // your app's own node
	transaction: hash,
	sources, // see below
	onClose: () => {},
});
debug.close();
```

It is a dialog over the page, or goes in an `element` you give it. For a call that was refused before it was sent, as most are when a wallet estimates its gas, give `call: {from, to, data}` in place of `transaction`: it is run again on the chain as it is now.

**It changes nothing on the chain.** It reads, and asks for traces.

**`request` asks your app's own node, not the wallet of the user**: a wallet may refuse the methods that trace, or ask the user about them. Its second argument is `{signal}`, aborted when the debugger is closed, with which it can stop a download. `chainId` makes it refuse a node of another chain, and say so.

`names` gives your contracts a name by address, `{[address]: 'Game (proxy)'}` or a function, for those without a source, such as a proxy.

## What the node needs

| node | |
| --- | --- |
| webevm | the [`debugTrace`](https://github.com/wighawag/webevm#readme) option, and `stateHistory` for transactions that are mined |
| Hardhat 3 | nothing |
| anvil | to be started with `--steps-tracing` |
| a live network | to serve `debug_traceTransaction` |

Anything else can give a recording itself, as `recorded`: see [`solidity-debug-wasm`](https://github.com/wighawag/evm-wasm/tree/main/packages/solidity-debug-wasm#readme), which does the work.

## Sources

`sources` is an object, or a function that is given the codes that ran and returns one, or a promise of one. `solidity-debug-sources`, a command of `solidity-debug-wasm`, writes it from what Hardhat or forge compiled, with a module that a production build leaves out:

```bash
solidity-debug-sources --root contracts --output src/generated/solidity-debug
```

```ts
import {sources} from './generated/solidity-debug/index.js';

if (sources) openDebugger({request, transaction, sources}); // not in production
```

Run it after each compilation, or with `--watch` beside your development server, which then reloads the page. A contract that is not the one the sources are of is said to be so.

Import `@webevm/debugger` only when a person asks for it: with its WebAssembly it is about 235 kB compressed.

## What it shows

A variable whose place on the stack the recording does not confirm is not shown, and it says why. So an optimized build shows no local variables or parameters, only lines, calls, errors and state, and a contract without sources shows only its calls and the reason. What is confirmed, what is only tested, and which builds show what, is in the [README of `solidity-debug-wasm`](https://github.com/wighawag/evm-wasm/tree/main/packages/solidity-debug-wasm#what-it-shows-and-what-it-does-not).

Keys: `b` back, `n` next line, `i` into a call, `o` out of this function, `f` the failure. Escape closes the dialog. They work while the focus is in the debugger, and do not reach the app from there.

## Content security policy

Nothing is inline, and nothing is read as HTML: a contract can put any text in its errors and its values. It works with `require-trusted-types-for 'script'`, and needs `script-src 'wasm-unsafe-eval'` for the WebAssembly, `style-src` for its style file, and `connect-src` for the `.wasm`. If your bundler does not serve that file, say where it is with `wasm`.

## Its look

It follows the `color-scheme` of the page, and is light without one: an app that is dark by a class of its own has to set `color-scheme: dark` with it. Its colours are custom properties on `.webevm-debugger`, all starting with `--wd-`.
