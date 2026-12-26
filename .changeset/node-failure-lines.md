---
'@webevm/node': minor
---

The log says why and where a call failed. A failure that comes with no data gets its reason (`the contract has no function 0x..., and no fallback`, `ran out of gas`), and one inside another contract gets the calls it went through, by the names the deployment records give.

A hook may now have `solidityBuild`, what the contracts were compiled from, and the log then has the Solidity file and line of each of those calls. `webevm-node --hook @rocketh/forge/webevm-node` gives it for a project compiled with forge.

What the clients are answered does not change. The entries a hook receives have `trace`, webevm's record of what ran.
