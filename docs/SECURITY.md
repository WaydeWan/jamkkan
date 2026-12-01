# Security

Not audited. This is what we designed against, what an independent review of the first version found, and where the limits are.

## Who can do what

| If this is stolen or turns bad | Worst case | Why |
|---|---|---|
| the AI agent's key, or the model | spends the asking purse on questions, up to your daily limit; lets holds go that you wanted, so that you lose what they had gained; with a push of the pool it can turn part of a gain into its own, all of it in the last minute of a hold. Never more than the gain and the fee | `open` from the agent is limited per hold, per day and per size in the contract; `take` is only for the trader, `takeWithSignature` needs the trader's Permit2 signature; purse withdrawals pay the caller's own purse; until a minute before the end a cash-out of the agent must not leave the pool more than 5% worse than its average, and the real agent has normally taken the gain by then |
| the pricing key | sells holds too cheaply or at bad prices to a friend. With the limits in `script/Deploy.s.sol` pushing the pool to the edge of the band and back costs the desk at most 2.3% of the 2,000 USDT limit (a fork test loses 35 USDT with large holds, the reviewer 44 with small ones), and the limit fills up again evenly, so at most twice in 24 hours. A patient thief can push a quiet pool step by step, because the average follows within minutes; then only the daily volume limits the loss | quotes need a minimum fee and a kept part; holds have a size limit, an exposure limit, a window of at least five minutes, and a volume limit for the desk and for each trader; an order must not end more than 2% worse than the pool's 7-minute average. It can move nothing out of the desk and cannot unwind inventory. Keep the desk and the limits small, watch the meter, pause on surprise |
| the desk owner | stops new holds, withdraws free inventory | `free` excludes held tokens, purses and reserved fees; pools come from HSKSwap's factory and never change; the averaging window never changes and the closing guard can only be loosened; during a swap the desk pays one token, once, up to the amount it decided on, and counts what arrived, not what a pool reports; pausing does not touch open holds |
| a relayer of your yes | nothing | the signature names the hold, the price and the delivery; tokens go to the trader; a used nonce or a closed hold reverts |
| a stranger | closes holds that have run out | that frees the desk's tokens and costs the trader the fee that was due anyway |

## Attacks considered

- **Pushing the pool, then asking the desk to buy there.** An order of the desk must not end at a price more than 2 to 3% worse than the pool's own 7-minute average, its own impact included (`testForkManipulationInOneTransactionIsRefused`). Better than the average is allowed: that is what the agent looks for, and pushing a pool there costs whoever does it.
- **Blinding the guard.** The three pools remember 240 prices, one per block, eight minutes. Somebody who writes one into every block makes a longer average impossible to read. So `setMarket` refuses a window the pool cannot remember block by block, and the window is seven minutes (`testForkWritingAPriceInEveryBlockDoesNotBlindTheGuard`).
- **Sandwiching a cash-out.** The desk must get its price back or the call reverts. The agent passes a minimum gain, and until the last minute its sale must not end more than 5% below the average; a jump in the trader's favour is never blocked, and the trader's own call needs no average at all.
- **Pushing the pool against a gain.** Whoever owns the desk would keep the tokens of a hold that ends ahead, and anybody would like the agent to sell into a pool they have pushed down and can pull back. The agent takes the gain some minutes before the end, at a moment only it knows; until the last minute it does not sell far under the average; in the last minute it may, so that a push does not simply make the gain run out (`testForkPushingThePoolAtTheEndDoesNotMakeTheGainRunOut`), and while the pool is far from the exchanges it waits until about half a minute is left. What remains: somebody who pushes the pool before that moment and holds it there, with nobody trading against it. The reviewer measured what that brings in the thin WETH pool: with a hold of 100 USDT the pusher loses 2 USDT, with 200 USDT it earns 6 and leaves the trader 3 of 18, with 500 USDT it earns 33 and leaves 7 of 45. A push larger than the gain leaves nothing. So holds must stay small against the pool: the deployment script allows 100 USDT. Larger ones belong in deeper pools.
- **"No" that gives the gain away.** The agent asks the contract whether there is a gain, and drops a hold only if the contract says no; a node that does not answer is not a no. If the gain cannot be taken at that moment, the hold stays open and the agent keeps trying, until it has been gone for five minutes.
- **Free options.** A trader who always drops losing holds is what the fee is priced for. The pricing service refuses an order that is worse than the exchanges, priced at its real size at that moment and again after the model wrote its text, and the quote's minimum output is never below the exchange price. So dropping a hold at once costs the dropper, not the desk, as long as the exchange prices are right.
- **Locking the desk's money, closing it for the day.** Limits on holds per trader, on total exposure, and on volume per trader and per desk. The volume meter drains evenly, so there is no doubling around midnight (24 hours can still take twice the limit), and holds that are paid for give their volume back. Several addresses together can still use up a day's volume; the reviewer did it with two for 0.20 USDT and gas. Nobody loses money by it.
- **Replaying a quote or a yes.** Quotes are single use and bound to chain and desk; Permit2 nonces are single use, the witness is bound to the hold, and the page signs for two minutes.
- **Signature malleability**: high-s signatures are refused.
- **Reentrancy and fake callbacks**: one lock on everything that moves tokens; the callback answers only the pool of the swap in progress.
- **Prompt injection.** The model reads numbers the program prepared, not web pages. Its tools cannot say yes, move money or change settings; holds it opens in the chat obey the person's markets, directions, limits and daily budget. A veto it invents is ignored.
- **Other websites driving the demo.** The server listens on 127.0.0.1, refuses other origins and other host names, cannot be framed, and answers odd addresses with an error. The fork's own port (8745) has no such protection: a page open in your browser could reach it. It holds made-up balances and throw-away keys only.

## What three reviews found

On December 1 an independent reviewer attacked the first published version and found ten problems, then the fixed one and found eight, then the next one and found six. The attacks are regression tests now. What is left of them is written above and under known limits.

First round:

1. **The owner could empty the desk**, purses and held tokens included, with a pool and a token of their own: the callback paid whatever token and amount the pool named, and the desk believed the output a pool reported (`testOwnerCannotDrainWithAPoolOfTheirOwn`, `testPhantomOutputIsNotBelieved`, `testPoolsComeFromTheFactoryOnly`).
2. **Dropping a hold could cost the desk ten times the fee**, because the part an order is worse than the exchanges was refunded. Such orders are no longer held, and the price check runs on the real size.
3. **A 30-minute average could be blinded** for the price of 240 dust writes, which blocked cash-outs; and a jump in the trader's favour blocked them too. The average is over seven minutes, and the guards look at one side only.
4. A hold closed by somebody else stopped the agent's loop. The agent now reads the chain first and books the contract's events, card by card.
5. The agent took the newest hold for its own. It now reads the number from its own receipt.
6. An order the desk refused was tried again and again, with a paid model call each time. It is now simulated first and left alone for ten minutes.
7. One trader could close the desk for the day. There is a limit per trader now.
8. A stolen pricing key could trade one-second holds, and twice a day's volume around midnight. Holds last at least five minutes and the limit drains evenly.
9. Yes to a question without a hold took whatever price came; no to a hold that was ahead gave the gain to the desk; two clicks could collide. The price on the screen is held first, the gain is cashed out, and cards and keys have queues.
10. Smaller things: an invented "repeat" veto counted, the chat could hold outside the settings, the local server accepted other host names.

Second round:

1. "No" still gave the gain away when the one attempt to take it failed. It stays open until the gain is taken.
2. The agent's cash-out could be blocked by pushing the pool for the last two minutes, for about 10 USDT, and the guard looked before the sale instead of after it. See "pushing the pool against a gain" above.
3. The price was not read again after the model wrote, up to twelve seconds later. Now it is, and the old words are dropped if it moved.
4. A hold could get lost if the node failed right after it was opened. Its card is filled from its own event, and holds on no card are found on chain.
5. One odd address (`GET //`) from any page stopped the local server.
6. Lowering the limits let old holds give volume back too fast.
7. Texts and bookkeeping around a yes without a hold; its cost was not shown; two orders at once could pass the same budget.
8. The agent took a gain while the person was about to sign. It waits for a signature that is on the screen, until half a minute before the end.

Third round:

1. "No" could keep a hold open, and its fee running, for the whole window after the gain was gone. It is let go after five minutes.
2. One failed read and a "no" dropped a hold that was ahead. The contract is asked instead.
3. The end of the guard could be sold to a stranger who pushed the pool. It is one minute now, the agent waits while the pool is far from the exchanges, and the holds of the deployment script are small enough.
4. Exchange prices up to five seconds old were used again after the model wrote. They are read again for every order.
5. A yes whose answer got lost made a second card, and a second yes a second hold. The hold stays with its question.
6. The text promised that holds come back after a restart; a restart of this demo makes a new fork and a new desk.

The tests were checked by breaking the contract on purpose: 43 broken versions, one change each, the ones the reviewer tried among them. The tests notice every one, and two more that the reviewer found unnoticed afterwards (no lock on `take` and on `fundPurse`).

## Tests

89 contract tests: 74 unit and fuzz tests for every entry point and for pools that lie, an invariant suite with two traders, agents, owner, quoter, a moving price and time (books balance, the desk always holds what it owes, every open hold can be taken for exactly its price), and 13 tests on a fork of HSK Chain mainnet with the real pools, factory and Permit2. 16 unit tests and 25 end-to-end tests for the software.

## Known limits

- The desk owner trusts the pricing key within the limits above. There is no fresh price oracle on HSK Chain to check it against.
- Exchange prices come from public APIs over the internet. The median of at least two is used; a wrong median is a wrong quote.
- The desk's owner can add a market for a token of their own, through a pool made with HSKSwap's factory. With it they can lose their own inventory, not anybody's purse or hold.
- Tokens that charge on transfer are not supported (the three markets do not).
- A person's yes can be relayed only while the hold is open; a sequencer outage in the last minutes can make it late.
- The agent's software keeps its cards in memory; holds are on chain and stay takeable if it stops. A restart of this demo makes a new fork and a new desk. A gain nobody takes before the end stays with the desk.
- If nobody calls `letGo`, an expired hold stays locked until somebody does. Anyone can.
