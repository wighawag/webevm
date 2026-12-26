# @webevm/node

## 0.6.0

### Minor Changes

- eb4d8c2: The log says why and where a call failed. A failure that comes with no data gets its reason (`the contract has no function 0x..., and no fallback`, `ran out of gas`), and one inside another contract gets the calls it went through, by the names the deployment records give.

  A hook may now have `solidityBuild`, what the contracts were compiled from, and the log then has the Solidity file and line of each of those calls. `webevm-node --hook @rocketh/forge/webevm-node` gives it for a project compiled with forge.

  What the clients are answered does not change. The entries a hook receives have `trace`, webevm's record of what ran.

## 0.5.1

### Patch Changes

- Updated dependencies [1e60c27]
  - webevm@0.18.0

## 0.5.0

### Minor Changes

- 15b963a: Gas estimates are measured in the next block, and allow for its time to be a second later or the one the `--block-time` timer sets, so a contract whose cost follows the clock rarely runs out of gas any more. One sent later than that can still need more. Also, `eth_getTransactionByHash` gives a transaction's signature, lists and `gasPrice`, which ethers needs (webevm 0.17).

### Patch Changes

- 8fd9ebd: `webevm-node` says how long each answer is (`Content-Length`) instead of sending it in chunks, so clients that do not read chunks can use it. SolDB, the debugger Foundry has since 1.9, is one.
- Updated dependencies [15b963a]
- Updated dependencies [15b963a]
  - webevm@0.17.0

## 0.4.0

### Minor Changes

- a61d0dc: With `--block-time`, a transaction that waits for its block is found by its hash, and a wallet can speed it up or cancel it: one with the same nonce and both fees at least 10% higher replaces it, and one that pays less is refused (webevm 0.16). Before, an app could show a transaction it had just sent as not found, and a cancelled one was mined all the same.

  An impersonated contract can send transactions, as on anvil and Hardhat.

### Patch Changes

- Updated dependencies [a61d0dc]
  - webevm@0.16.0

## 0.3.0

### Minor Changes

- 6b95eb2: With `--block-time`, a transaction that cannot be mined is refused when it is sent, with an error that viem and wallets recognise (webevm 0.15). Before, the node returned its hash and dropped it, so a wallet or a web app waited for ever for an account without funds. The same goes for a nonce already used and a fee below the base fee.

### Patch Changes

- Updated dependencies [6b95eb2]
  - webevm@0.15.0

## 0.2.0

### Minor Changes

- 36b1a79: `webevm-node --deployments ./deployments/localhost` names the contracts in the log, from the records rocketh saves there: `Registry.setMessage("hello")`, the events with their arguments, and `reverted with InvalidMessage("")`, for the transactions of a web app or a wallet as for a deploy's. The folder is read again when it changes.

  A hook can now give the contracts it knows (`contracts`), for the node to name them, and its `onEntry` is optional. The messages of `require` and panics are shown without any ABI.

  **Behaviour change:** control characters in the log are printed as `\u001b`, since contracts and web pages choose some of its text. That includes the colours of a hook's own lines.

- 668672a: With `--block-time`, a transaction with a wrong nonce no longer loses the other transactions of its block, and gas estimates count the transactions that are waiting (webevm 0.14).

### Patch Changes

- Updated dependencies [668672a]
  - webevm@0.14.0

## 0.1.0

### Minor Changes

- c55b067: First release: `webevm-node`, a local Ethereum node on a port, for wallets, web apps and deploy tools. It serves webevm as JSON-RPC over HTTP, with funded accounts, interval mining, impersonation and the usual `evm_*`, `hardhat_*` and `anvil_*` methods, and logs each transaction, each failed call and Solidity's `console.log`. Hooks (`--hook`) can explain its log. `startNode` starts the same node from a script.
