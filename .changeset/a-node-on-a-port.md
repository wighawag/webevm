---
'@webevm/node': minor
---

First release: `webevm-node`, a local Ethereum node on a port, for wallets, web apps and deploy tools. It serves webevm as JSON-RPC over HTTP, with funded accounts, interval mining, impersonation and the usual `evm_*`, `hardhat_*` and `anvil_*` methods, and logs each transaction, each failed call and Solidity's `console.log`. Hooks (`--hook`) can explain its log. `startNode` starts the same node from a script.
