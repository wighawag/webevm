---
'@webevm/node': patch
---

`webevm-node` says how long each answer is (`Content-Length`) instead of sending it in chunks, so clients that do not read chunks can use it. SolDB, the debugger Foundry has since 1.9, is one.
