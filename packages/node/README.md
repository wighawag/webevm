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
| `--deployments` | none | a folder of rocketh's deployment records (`deployments/localhost`), to [name the contracts](#names) in the log |
| `--hook` | none | a module that explains or observes what the node logs, see [Hooks](#hooks). Repeatable |

**Each start is a new, empty chain**, and its block 0 has a hash no other start has, so tools that recognise a chain by it see that the node restarted. Block 0 has a date in the past for that reason. A first empty block, dated now, follows it.

**A transaction that cannot be mined is refused when it is sent**, with or without `--block-time`: a sender that cannot pay, a nonce already used, a fee below the base fee, a gas limit too low or too high. viem and wallets show the reason as they do for any node.

With `--block-time`, a transaction waits for the next block, and one case is only known then: it could run when it was sent, and no longer can, because its sender spent the money in between. It is dropped, the log says why, and its client gets no receipt. Sending the same transaction again returns the reason. A transaction whose nonce is ahead is kept until the ones before it come, if its sender can pay for it.

Until then `eth_getTransactionByHash` returns it without a block, and a wallet can speed it up or cancel it: a transaction with the same nonce replaces it when both its fees are at least 10% higher, and is refused (`replacement transaction underpriced`) when they are not. anvil accepts less, Hardhat and geth do not.

An impersonated account may be a contract. A transaction signed by the key of an account that is a contract is refused, as on a real network.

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

Empty blocks and calls that succeed are not logged.

### Names

The node knows no ABI, so by default it shows functions by selector and errors by their raw data, except the messages of `require` and panics. Give it the folder where [rocketh](https://rocketh.dev) saves its deployments, and it names what those contracts do:

```sh
webevm-node --deployments ./deployments/localhost
```

```text
transaction 0x5c50...e1a7 in block 12
  from 0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266
  Registry.setMessage("hello")
  gas used 45123 of 60000
  Registry emitted MessageChanged(user: 0xf39f..., message: "hello")
FAILED eth_estimateGas Registry.setMessage("")
  reverted with InvalidMessage("")
```

The folder may be empty or missing at first: it is read again when it changes, whoever sent the transaction. Records of another chain (the last one, before you deploy again) are ignored.

A deploy sends its transactions before it saves its records. So an entry about a contract nobody knows waits up to two seconds for its record, and is then printed with raw codes. Only the log waits, never a client.

The records say nothing of an `evm_revert`: a contract deployed at the address of one that was taken away keeps the old name until its own record is written.

An error is looked for in the contract that was called, then in every known one, since it may come from a contract further down the call. When several declare that code with another meaning, all are shown.

For a mined transaction that failed, the node finds the revert data by running it again on the block that mined it. When the transaction may have run out of gas, the log says no more than that, and when it has an access list or authorizations and running it again does not tell why it failed, it gives no reason.

### Why and where a call failed

A failure that comes with no data gets the reason, when what ran shows it: an address without code, value sent to a function that takes none, no gas left. To say that a function does not exist, the node needs the contract's build, which the hook below gives. One that went through several contracts shows them, innermost first, by name with `--deployments`.

In a project compiled with [forge](https://getfoundry.sh), with [`@rocketh/forge`](https://rocketh.dev) installed, the log also has the Solidity lines. Run it in the folder of `foundry.toml`:

```sh
webevm-node --hook @rocketh/forge/webevm-node
```

```text
FAILED eth_call to 0x9fe46736679d2d9a65f0992f2272de9f3c7fa6e0 (function 0x01ec445f)
  reverted with Error("Vault: too much")
  at Vault._check (src/Vault.sol:63:9)
  at Vault.take (src/Vault.sol:58:9)
  at Game.nestedRequire (src/Game.sol:147:9)
```

It reads `out/` again after each `forge build`. The names of internal functions need `ast = true` in `foundry.toml`. With the optimizer or `via_ir`, every line says `approximately`, and some calls have none. A mined transaction that ran out of gas, or reached an `INVALID` instruction, has none either, nor one that cost no more than the least its data is charged: running it again does not tell where it stopped. The clients of the node are answered as before.

## Hooks

A hook sees each entry of the log as data, and may return lines to print under it. It may also give the contracts it knows, for the node to name them as above:

```js
// my-hook.mjs
const contracts = [{name: 'Registry', address: '0x...', abi: [/* ... */]}];

export default ({chainId, request}) => ({
	onEntry(entry) {
		if (entry.kind === 'transaction' && entry.reverted) {
			return [`look at ${entry.to} on ${chainId}`];
		}
	},
	contracts: () => contracts,
});
```

```sh
webevm-node --hook ./my-hook.mjs
```

The module exports by default an object with at least one of `onEntry`, `contracts` and `solidityBuild`, or a function that returns one. `contracts` is asked for each entry, so it should answer fast and give the same array until something changes. That function is given the `chainId` and a `request` to ask the node with, and what it reads through it is not logged. A transaction it sends is, so a hook that answers each transaction with another never ends. `--hook` takes a path, or the name of a package installed in the folder the command runs in. `solidityBuild` gives what the contracts were compiled from (a `SolidityBuild` of `@rocketh/core/solidity-trace`), and is asked for each entry that failed. `entry.kind` is `transaction`, `call`, `refused` or `unsupported`, and the package exports the types (`NodeHook`, `LogEntry`).

A hook may be asynchronous. The next entry waits for it, the clients of the node do not. A hook that throws is reported, and changes nothing else; one whose `contracts` or `solidityBuild` throws is not asked for it again. A contract with no address or no ABI yet is left out. One that takes more than 5 seconds is reported and no longer called. Its lines are plain text: colour codes are printed as they are written.

## What it answers

Everything [webevm](https://github.com/wighawag/webevm#readme) and [`@webevm/devnode`](https://github.com/wighawag/webevm/tree/main/packages/devnode#readme) answer: accounts and signing, impersonation, the `evm_*`, `hardhat_*` and `anvil_*` methods for time, mining, balances, code, storage and snapshots, state at any of the last 256 blocks, and [traces](https://github.com/wighawag/webevm#traces-debug_tracetransaction-debug_tracecall) (`debug_traceTransaction`, `debug_traceCall`) of what was mined in them. So `cast run <hash>` and SolDB work on it. A trace of about 2 million steps or more is refused, with what to ask for instead. It runs mainnet's current rules (Osaka), so one transaction may use 16,777,216 gas at most.

What it does not have, compared with anvil or `hardhat node`:

- **Forking a live network.**
- **Keeping the chain across restarts.**
- WebSocket and `eth_subscribe`. viem and ethers poll over HTTP.
- Filters (`eth_newFilter`): viem polls `eth_getLogs` instead.
- `eth_getProof`, `debug_traceBlockByNumber` and `debug_traceBlockByHash`, tracers written in JavaScript, `hardhat_reset`, and changing how it mines while it runs.

The methods it lacks answer a real `-32601` error, and the log names each one once.

## From a script

```js
import {startNode} from '@webevm/node';

const node = await startNode({port: 0});
console.log(node.url, node.accounts);
await node.close();
```

`startNode` takes `port`, `host`, `chainId`, `blockTime`, `accounts`, `mnemonic`, `hooks` (`rockethDeployments(folder)` is the one behind `--deployments`), and `print`, where the log goes. A script or a test that needs no port can use `@webevm/devnode` directly.

## License

MIT
