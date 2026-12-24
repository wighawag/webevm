# @webevm/node

A local Ethereum node on a port, for wallets, web apps and deploy tools. It is [webevm](https://github.com/wighawag/webevm) behind JSON-RPC over HTTP, and takes the place of `hardhat node` or `anvil` during development.

```sh
npx @webevm/node
```

or, as a dev dependency:

```sh
pnpm add -D @webevm/node
webevm-node --port 8545 --chain-id 31337 --block-time 3
```

It needs Node.js 22 or later, and nothing else: no Foundry, no Hardhat.

## Options

| option | default | meaning |
|---|---|---|
| `-p`, `--port` | 8545 | the port to listen on; `0` takes a free one |
| `--host` | `127.0.0.1` | the address to listen on. The default is reachable from this machine only |
| `-c`, `--chain-id` | 31337 | the chain id |
| `-b`, `--block-time` | none | mine a block every so many seconds, instead of one per transaction |
| `-a`, `--accounts` | 20 | how many accounts to fund, with 10,000 ETH each |
| `-m`, `--mnemonic` | the usual test one | what the accounts come from |
| `--hook` | none | a module that explains or observes what the node logs, see [Hooks](#hooks). Repeatable |

**Each start is a new, empty chain**, and its block 0 has a hash no other start has, so tools that recognise a chain by it see that the node restarted. Block 0 has a date in the past for that reason. A first empty block, dated now, follows it.

Ctrl-C, a closed terminal and a normal `kill` all stop it cleanly.

## The log

One entry per transaction, one per call that fails or that writes to `console.log`, and one per transaction the node refuses:

```text
transaction 0x5c50...e1a7 in block 12
  from 0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266
  to 0x5fbdb2315678afecb367f032d93f642f64180aa3 (function 0x368b8772)
  gas used 45123 of 60000
  console.log: setting the message
FAILED eth_call to 0x5fbdb2315678afecb367f032d93f642f64180aa3 (function 0x368b8772)
  execution reverted
  data: 0xb427cbbb...
REFUSED eth_sendRawTransaction
  nonce too low ...
```

Empty blocks and calls that succeed are not logged. The node knows no ABI, so functions are shown by selector and errors by their raw data. A hook can say more.

For a mined transaction that failed, the node finds the revert data by running it again on the block that mined it.

## Hooks

A hook sees each entry of the log as data, and may return lines to print under it:

```js
// my-hook.mjs
export default ({chainId, request}) => ({
	onEntry(entry) {
		if (entry.kind === 'transaction' && entry.reverted) {
			return [`look at ${entry.to} on ${chainId}`];
		}
	},
});
```

```sh
webevm-node --hook ./my-hook.mjs
```

The module exports by default an object with an `onEntry` function, or a function that returns one. That function is given the `chainId` and a `request` to ask the node with, and what it reads through it is not logged. A transaction it sends is, so a hook that answers each transaction with another never ends. `--hook` takes a path, or the name of a package installed in the folder the command runs in. `entry.kind` is `transaction`, `call`, `refused` or `unsupported`, and the package exports the types (`NodeHook`, `LogEntry`).

A hook may be asynchronous. The next entry waits for it, the clients of the node do not. A hook that throws is reported, and changes nothing else. One that takes more than 5 seconds is reported and no longer called.

## What it answers

Everything [webevm](https://github.com/wighawag/webevm#readme) and [`@webevm/devnode`](https://github.com/wighawag/webevm/tree/main/packages/devnode#readme) answer: accounts and signing, impersonation, the `evm_*`, `hardhat_*` and `anvil_*` methods for time, mining, balances, code, storage and snapshots, and state at any of the last 256 blocks. It runs mainnet's current rules (Osaka), so one transaction may use 16,777,216 gas at most.

What it does not have, compared with anvil or `hardhat node`:

- **Forking a live network.**
- **Keeping the chain across restarts.**
- WebSocket and `eth_subscribe`. viem and ethers poll over HTTP.
- Filters (`eth_newFilter`): viem polls `eth_getLogs` instead.
- `eth_getProof`, traces (`debug_*`), `hardhat_reset`, and changing how it mines while it runs.

Those answer a real `-32601` error, and the log names each one once.

## From a script

```js
import {startNode} from '@webevm/node';

const node = await startNode({port: 0});
console.log(node.url, node.accounts);
await node.close();
```

`startNode` takes `port`, `host`, `chainId`, `blockTime`, `accounts`, `mnemonic`, `hooks`, and `print`, where the log goes. A script or a test that needs no port can use `@webevm/devnode` directly.

## License

MIT
