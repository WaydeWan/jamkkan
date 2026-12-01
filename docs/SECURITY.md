# Security

Not audited. This is what we designed against, what an independent review of the first version found, and where the limits are.

## Who can do what

| If this is stolen or turns bad | Worst case | Why |
|---|---|---|
| the AI agent's key, or the model | spends the asking purse on questions, up to your daily limit; lets holds go that you wanted, so that you lose what they had gained | `open` from the agent is limited per hold, per day and per size in the contract; `take` is only for the trader, `takeWithSignature` needs the trader's Permit2 signature; purse withdrawals pay the caller's own purse; it cannot cash out more than 5% below the pool's average |
| the pricing key | sells holds too cheaply or at bad prices to a friend. With the limits in `script/Deploy.s.sol` a fork test loses 35 USDT of a day's 2,000 USDT by pushing the pool to the edge of the band and back (`testForkStolenPricingKeyWorstCase`). A patient thief can push a quiet pool step by step, because the average follows within minutes; then only the daily volume limits the loss | quotes need a minimum fee and a kept part; holds have a size limit, an exposure limit, a window of at least five minutes, and a volume limit for the desk and for each trader; an order must not end more than 2% worse than the pool's 7-minute average. It can move nothing out of the desk and cannot unwind inventory. Keep the desk and the limits small, watch the meter, pause on surprise |
| the desk owner | stops new holds, withdraws free inventory | `free` excludes held tokens, purses and reserved fees; pools come from HSKSwap's factory and never change; the averaging window never changes and the closing guard can only be loosened; during a swap the desk pays one token, once, up to the amount it decided on, and counts what arrived, not what a pool reports; pausing does not touch open holds |
| a relayer of your yes | nothing | the signature names the hold, the price and the delivery; tokens go to the trader; a used nonce or a closed hold reverts |
| a stranger | closes holds that have run out | that frees the desk's tokens and costs the trader the fee that was due anyway |

## Attacks considered

- **Pushing the pool, then asking the desk to buy there.** An order of the desk must not end at a price more than 2 to 3% worse than the pool's own 7-minute average, its own impact included (`testForkManipulationInOneTransactionIsRefused`). Better than the average is allowed: that is what the agent looks for, and pushing a pool there costs whoever does it.
- **Blinding the guard.** The three pools remember 240 prices, one per block, eight minutes. Somebody who writes one into every block makes a longer average impossible to read. So `setMarket` refuses a window the pool cannot remember block by block, and the window is seven minutes (`testForkWritingAPriceInEveryBlockDoesNotBlindTheGuard`).
- **Sandwiching a cash-out.** The desk must get its price back or the call reverts. The agent passes a minimum gain and cannot sell more than 5% below the average; a jump in the trader's favour is never blocked, and the trader's own call needs no average at all.
- **Free options.** A trader who always drops losing holds is what the fee is priced for. The pricing service refuses an order that is worse than the exchanges, priced at its real size at that moment, and the quote's minimum output is never below the exchange price. So dropping a hold at once costs the dropper, not the desk.
- **Locking the desk's money, closing it for the day.** Limits on holds per trader, on total exposure, and on volume per trader and per desk. The volume meter drains evenly, so there is no doubling around midnight, and holds that are paid for give their volume back. Several addresses together can still use up a day's volume; it costs them the kept part (1 bp) of it and gas, and nobody loses money.
- **Replaying a quote or a yes.** Quotes are single use and bound to chain and desk; Permit2 nonces are single use, the witness is bound to the hold, and the page signs for two minutes.
- **Signature malleability**: high-s signatures are refused.
- **Reentrancy and fake callbacks**: one lock on everything that moves tokens; the callback answers only the pool of the swap in progress.
- **Prompt injection.** The model reads numbers the program prepared, not web pages. Its tools cannot say yes, move money or change settings; holds it opens in the chat obey the person's markets, directions, limits and daily budget. A veto it invents is ignored.
- **Other websites driving the demo.** The server listens on 127.0.0.1, refuses other origins and other host names, and cannot be framed. The fork answers no other origin.

## What a review found in the first version

On December 1 an independent reviewer attacked the first published version and found ten problems. All are fixed, and the attacks are regression tests.

1. **The owner could empty the desk**, purses and held tokens included, with a pool and a token of their own: the callback paid whatever token and amount the pool named, and the desk believed the output a pool reported (`testOwnerCannotDrainWithAPoolOfTheirOwn`, `testPhantomOutputIsNotBelieved`, `testPoolsComeFromTheFactoryOnly`).
2. **Dropping a hold could cost the desk ten times the fee**, because the part an order is worse than the exchanges was refunded. Such orders are no longer held, and the price check runs on the real size.
3. **A 30-minute average could be blinded** for the price of 240 dust writes, which blocked cash-outs; and a jump in the trader's favour blocked them too.
4. A hold closed by somebody else stopped the agent's loop. The agent now reads the chain first and books the contract's events, card by card.
5. The agent took the newest hold for its own. It now reads the number from its own receipt.
6. An order the desk refused was tried again and again, with a paid model call each time. It is now simulated first and left alone for ten minutes.
7. One trader could close the desk for the day.
8. A stolen pricing key could trade one-second holds, and twice a day's volume around midnight.
9. Yes to a question without a hold took whatever price came; no to a hold that was ahead gave the gain to the desk; two clicks could collide.
10. Smaller things: an invented "repeat" veto counted, the chat could hold outside the settings, the local server accepted other host names.

Each fix was checked by breaking it again: 30 broken versions of the contract, one change each, run against the tests. The tests caught all but one, which removes a second line of defence that the first one already covers.

## Tests

83 contract tests: 69 unit and fuzz tests for every entry point and for pools that lie, an invariant suite with two traders, agents, owner, quoter, a moving price and time (books balance, the desk always holds what it owes, every open hold can be taken for exactly its price), and 12 tests on a fork of HSK Chain mainnet with the real pools, factory and Permit2. 15 unit tests and 16 end-to-end tests for the software.

## Known limits

- The desk owner trusts the pricing key within the limits above. There is no fresh price oracle on HSK Chain to check it against.
- Exchange prices come from public APIs over the internet. The median of at least two is used; a wrong median is a wrong quote.
- Tokens that charge on transfer are not supported (the three markets do not).
- A person's yes can be relayed only while the hold is open; a sequencer outage in the last minutes can make it late.
- The agent's software keeps its cards in memory; holds are on chain and stay takeable if it stops.
- If nobody calls `letGo`, an expired hold stays locked until somebody does. Anyone can.
