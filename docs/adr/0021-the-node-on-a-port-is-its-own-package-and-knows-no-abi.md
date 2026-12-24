# The node on a port is its own package, `@webevm/node`, and it knows no ABI: hooks explain its log

A wallet, a web app and a deploy command need a node they can reach on a port. Projects ran `hardhat node` or anvil for it, next to webevm in their tests and their pages. A throwaway server in front of webevm passed jolly-roger's browser and MetaMask suites, so webevm can be that node. Decided with the maintainer on 2026-12-24.

- **A package of its own, `@webevm/node`, with the command `webevm-node`.** It runs in Node only and installs all it needs, `evm2-wasm` included. webevm and `@webevm/devnode` run in a browser and stay free of `node:http`, and a command needs dependencies where they have optional peers. Rejected: a subcommand of rocketh, which would tie the node to one of its clients.
- **HTTP only.** The clients it is for poll. webevm answers `eth_subscribe` with an id, which would be a lie on a transport that cannot push, so the server refuses it.
- **The node knows no ABI, and a hook is where one comes in.** It reports what happened as data (`LogEntry`), and hooks return the lines that explain it. This is ADR 0018's line, raw facts below and decoding above, drawn once more at the process's edge. The hook that reads rocketh's saved deployments is to be built in, as one hook among others.
- **It keeps the state of 256 blocks.** MetaMask asks for state at the block number it last saw, not at `latest`, so a node on an interval that keeps only its head refuses it.
- **Each start has its own block 0.** Clients recognise a restarted chain by the hash of block 0, whose only free field is a date in seconds, so the date is drawn at random from the past ten years and an empty block with the current time follows. rocketh's in-process chain does the same.
- **20 accounts, as Hardhat**, rather than anvil's 10: the first ten are the same, and projects moving from Hardhat use the others.
