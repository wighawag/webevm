# ADR 0026: an account's code goes with it, and a load gives none back

**Status:** accepted

## Context

The state keeps code by address, beside the accounts. When an account went, its code stayed: a contract destroyed in the transaction that made it (EIP-6780), on the default engine, and an EIP-7702 delegation that is removed, on revm and evm2. Three things were wrong with that.

- `@ethereumjs/evm` reads code by address, so it went on running a contract that was destroyed.
- `eth_getCode` answered the delegation that was removed.
- `loadState` wrote each code entry with `putCode`, which makes the account when there is none. So a reload, an `evm_revert` and a `loadState` brought the contract or the delegation back.

On a persistence log (ADR 0019) the last one is serious. The blocks after the base dump were then replayed on a state they were not mined on: the chain was refused at every visit, or it opened a little different, and nothing said so.

## Decision

**The code goes with the account**, in the one place every engine writes accounts through (`setAccountAt`): when the account is removed, or is written with the empty code hash.

**A load believes the accounts.** Code whose account is absent, or says it has none, is dropped. A dump always held the truth about them. The drop is recorded as a change made since the head, as a cheat is, so that a past block still reads as it was.

**A log says who wrote it.** The base dump and each record carry `leavesNoCode`. Without it they are of webevm 0.18 or before, and are replayed as that version ran them, with code left behind.

**A log that 0.18 wrote last, on a save with such code, is read both ways**: as 0.18 reads it, with the code given back, since it may have gone on from there; and as it was mined, with the code left where it was. Each is held to every block's hash and receipts. When only one holds, that is it, which opens the chains 0.18 refuses.

**When both hold, 0.18's reading is taken, unless a state root in the log says that it is the other.** The root is looked at on a node that computes none too. It chooses, and never refuses: 0.18 may have written it before a reopening, which shows when the engine or the roots change along the log. Nothing is written before a reading holds.

**Then it is written anew.** A store with such code gets a base dump of this version just before its next change, and is read one way from then on.

**A refusal says that the data is there**, and to keep it. It used to advise the version that wrote it, which refused it too.

## Considered options

- **Only stop `loadState` from making accounts.** Chains that 0.18 had reopened would be refused, and the default engine would still run destroyed contracts.
- **Leave the code out of `dumpState`.** The same.
- **Read the log as it was mined first.** A chain that 0.18 had reopened, and that passes both readings, would lose what its player had.
- **A new record format.** 0.18 would refuse every log of this version. An old tab may still be open.

## Consequences

- A log without a state root can hold in both readings. It is then opened as 0.18 opens it, which is right if that version had reopened it. If not, the account is back, and what a later block stored about it can differ (its code hash, for example), as in 0.18. Nothing in the log can tell, so a `console.warn` says it.
- 0.18 opens what this version saves, a dump or a log. One case is refused: on the default engine, when a block of the log uses a contract destroyed in an earlier one, since 0.18 runs its code again. The store is left as it is, and this version opens it.
- A dump written by hand needs an account for each code it carries, with its code hash. Without one the code is dropped, where an account used to be made for it.
