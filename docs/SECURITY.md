# Security

Not audited. This is what we designed against, and where the limits are.

## Who can do what

| If this is stolen or turns bad | Worst case | Why |
|---|---|---|
| the AI agent's key, or the model | spends the asking purse on questions, up to your daily limit; lets holds go that you wanted | `open` from the agent is limited per hold, per day and per size in the contract; `take` is only for the trader, `takeWithSignature` needs the trader's Permit2 signature; purse withdrawals pay the caller's own purse |
| the pricing key | sells holds too cheaply or at bad prices to a friend, up to the desk's daily volume times the price band (3%) | quotes need a minimum fee; holds have a size limit, an exposure limit, a daily volume limit and a window limit; the pool must be near its 30-minute average at the moment of the swap. It can move nothing out of the desk and cannot unwind inventory |
| the desk owner | stops new holds, withdraws free inventory | `free` excludes held tokens, purses and reserved fees; the pool and the averaging window of a market can never change and its closing guard can only be loosened; pausing does not touch open holds |
| a relayer of your yes | nothing | the signature names the hold, the price and the delivery; tokens go to the trader; a used nonce or a closed hold reverts |
| a stranger | closes holds that have run out | that frees the desk's tokens and costs the trader the fee that was due anyway |

## Attacks considered

- **Pushing the pool, then asking the desk to buy there.** The average-price guard refuses when the pool is more than 3% away from its own 30-minute average (fork test `testForkManipulationInOneTransactionIsRefused`). Inside the band the loss is at most the band times the size, and the quote's minimum output is tighter than the band.
- **Sandwiching a cash-out.** The agent passes a minimum gain, the desk must get its price back or the call reverts, and the guard applies (9%).
- **Free options.** A trader who always drops losing holds is what the fee is priced for. A hold on a price worse than the exchange pays the difference up front. A minimum fee is charged even for an instant answer.
- **Locking the desk's money.** Limits on holds per trader and on total exposure; the fee floor grows with time.
- **Churning the desk.** Letting go frees exposure but not the day's volume, so opening and dropping holds in a loop stops at the daily limit.
- **Replaying a quote or a yes.** Quotes are single use and bound to chain and desk; Permit2 nonces are single use and the witness is bound to the hold.
- **Signature malleability**: high-s signatures are refused.
- **Reentrancy and fake callbacks**: one lock for all state changes; the pool callback only answers the pool of the swap in progress.
- **Prompt injection.** The model reads numbers the program prepared, not web pages. Its tools cannot say yes, move money or change settings. A veto it invents is ignored.
- **Other websites driving the demo.** The server listens on 127.0.0.1 and refuses other origins.

## Tests

57 contract tests: unit and fuzz tests for every entry point, an invariant test with two traders, agents, owner, quoter, a moving price and time (books balance, the desk always holds what it owes, every open hold can be taken for exactly its price), and 7 tests on a fork of HSK Chain mainnet with the real pools and the real Permit2. 14 unit tests and 6 end-to-end tests for the software.

## Known limits

- The desk owner trusts the pricing key within the limits above. Keep the limits small.
- The average-price guard needs a pool with an observation history; the three markets have one.
- Tokens that charge on transfer are not supported (the three markets do not).
- A person's yes can be relayed only while the hold is open; a sequencer outage in the last minutes can make it late.
- If nobody calls `letGo`, an expired hold stays locked until somebody does. Anyone can.
