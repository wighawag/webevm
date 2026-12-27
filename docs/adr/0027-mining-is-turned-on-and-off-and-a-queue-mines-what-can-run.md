# ADR 0027: mining is turned on and off, and every queue mines what can run

**Status:** accepted

## Context

`miningConfig` was fixed when the node is created. A test that puts several transactions in one block turns mining off, sends them, mines, and turns it on again (`evm_setAutomine`), as it does on anvil and Hardhat. ADR 0016 left that as its own change.

It makes manual mining something any client can meet. And there `mine()` failed on the first transaction that could not run (ADR 0022), while what ran before it stayed in the state: money moved, a nonce was spent, a receipt named a block that did not exist, and the transactions after it were gone without a word.

anvil 1.7.1 and Hardhat 3 (EDR) were asked the same things, over HTTP:

| | anvil | Hardhat | here |
|---|---|---|---|
| a queue with a nonce that skips one | the others are mined, it waits | the same | the same |
| a queue where a sender spends its money twice | the others are mined, the second is dropped | `evm_mine` fails, now and every time after, and nothing is mined | as anvil |
| a sender who cannot pay, or a used nonce | refused when it is sent | the same | the same |
| automine turned on while some wait | those that can run are mined at once, in one block | they are mined with the next one sent | as anvil |
| under automine, a nonce that skips one | accepted, and waits | refused | refused, as before |
| `evm_revert` | the setting stays, what waited is not put back | the setting stays, what waited is put back | as Hardhat |
| order in a block | as sent, for equal `maxFeePerGas` | by tip | as sent, as before |
| a timer, with automine on | the two exclude each other | both go on | as Hardhat |

## Decision

**A queue mines what can run**, whatever the mining. One that cannot is left out: it waits when an earlier nonce of its sender may still come, and is dropped with a `console.warn` otherwise. That was the rule for a timer. A caller of `mine()` who mixed one bad transaction with good ones gets a block, as on both nodes for the common case, a nonce too high. When a sender spends its money twice, Hardhat keeps failing with every good transaction stuck behind it, and no test wants that.

**What would be dropped is refused when it is sent**, whenever transactions wait (ADR 0022, for a timer). The caller hears it there, as on both nodes. `manual` mining used to accept it and fail later.

**`evm_setAutomine(true)` mines what waits**, when something can run. If it left them for the next one sent, a client that waits for a receipt would wait for ever. No block is mined when none could be sent now, but what one would drop is dropped, with the same `console.warn`: nothing else may mine for long. Under automine, a transaction that still waits, sent again, is mined if it can run. It answers with its hash if it waits for a nonce, and otherwise it is dropped and its sender told why. `eth_sendRawTransactionSync` cannot give a receipt, so it fails, and says that the transaction still waits.

**What still waits then may run with a later one**, in the same block. A transaction sent meanwhile is judged at its turn, after what waits and can run, as an estimate and the `pending` transaction count already assume. After an `evm_revert` something can wait that is ready to run: the node has its nonce counted, and must not refuse the next one. When the node does refuse it, the reason is the one it has at its turn. A replacement of it follows the same rule as before (10% more).

**The setting is the node's**, not the chain's: no snapshot, dump or log holds it. A reloaded node starts as its `miningConfig` says, and what waited is gone, as it always was.

**An engine that fails still fails `mine()`** under manual mining, and names the transaction (ADR 0025). So does one whose answer cannot be used, whatever mines, and the others wait for the next block. Those its sender sent after it now wait, like any that lacks a nonce. A state that cannot be read is no transaction's fault: nothing is dropped.

`anvil_setAutomine` is the same, as on anvil. The answer is `null`, as on anvil (Hardhat: `true`). `hardhat_getAutomine` and `anvil_getAutomine` say whether it is on.

## Not done

**`evm_setIntervalMining`.** Hardhat takes milliseconds, and anvil seconds under the same name. viem sends one or the other by the mode of the client. A node that guessed wrong would mine a thousand times too often or too rarely.

**Hardhat's order.** A test that races two transactions by their tip passes on Hardhat only, unless their `maxFeePerGas` differ on anvil. Here the order is the one they were sent in, and a replacement keeps the place of the one it replaces (ADR 0022).

**`pending` for reads** is still the head, except for the transaction count, estimates and `debug_traceCall`.
