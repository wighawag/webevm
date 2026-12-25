---
'@webevm/node': minor
---

`webevm-node --deployments ./deployments/localhost` names the contracts in the log, from the records rocketh saves there: `Registry.setMessage("hello")`, the events with their arguments, and `reverted with InvalidMessage("")`, for the transactions of a web app or a wallet as for a deploy's. The folder is read again when it changes.

A hook can now give the contracts it knows (`contracts`), for the node to name them, and its `onEntry` is optional. The messages of `require` and panics are shown without any ABI.

**Behaviour change:** control characters in the log are printed as `\u001b`, since contracts and web pages choose some of its text. That includes the colours of a hook's own lines.
