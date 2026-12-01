# Architecture

## One question, end to end

1. **Read.** Every few seconds: five exchange APIs (median of the sane quotes), and for each HSKSwap pool the price an order of your size would really get, from QuoterV2 (`src/feeds.ts`, `src/chain.ts`).
2. **Decide.** For each market and direction: is it better than the exchanges by your minimum? When will you answer? What has waiting that long cost here, and what would a hold cost for that time? Hold, just ask, or leave it (`src/pricing.ts`, `src/person.ts`). Every decision is on the page with its numbers.
3. **Write.** The language model writes the headline and the note from those numbers. It may veto, but a veto only counts if it is true in the numbers (`src/llm.ts`). Writing takes seconds, so the price is read and checked again before anything is opened.
4. **Hold.** The order is priced again at its real size, against exchange prices read at that moment; one that is worse than the exchanges is refused. It is simulated against the desk before any model writes about it. The pricing key signs a quote (EIP-712) whose minimum output is never below the exchange price. The agent key sends it to `HoldDesk.open` with the hash of the decision's facts. In that transaction the desk checks the quote and the limits, swaps on the pool with its own money, checks where the price ended, and locks what arrived under your address. The fee is reserved from your asking purse.
5. **Ask.** The card shows what you pay, what you receive, the pool price now, the time left as a barrier tape, and the most it can cost.
6. **Answer.**
   - Yes: you sign a Permit2 transfer whose witness names the hold, the token and the amount you receive. Anyone may relay it; the tokens can only go to you.
   - No: the agent calls `letGo`, the unused part of the fee goes back to the purse. If the hold is ahead it calls `cashOut` instead, so the gain is yours; if that fails, the hold stays open and the agent keeps trying, until the gain has been gone for five minutes.
   - Silence: some minutes before the end, at a moment only the agent knows (the card says when), it calls `cashOut` if the hold is ahead, and keeps trying until the end. It waits while the signature is on your screen, up to half a minute before the end. The desk trades the held tokens back on the pool, keeps its price, and credits the difference to your purse. Otherwise the hold runs out.
   - Yes to a question without a hold: the price on the screen is held first, then you sign its exact amounts. If the price got worse meanwhile, you see the new one and decide again.

The agent books what the contract's events say. A hold closed by somebody else (your own wallet, or anybody after it ran out) is noticed and booked the same way, and a hold of yours that is on no card gets one.

## Contract

`contracts/src/HoldDesk.sol`, one file, no dependencies.

| Part | What it holds |
|---|---|
| `Quote` | trader, asset, direction, amount in, minimum out, fee, minimum fee, window, deadline, salt. Signed by the quoter, single use, bound to desk and chain. |
| `Hold` | what the trader pays (`price`), what waits for them (`held`), fee, times, status. A buy hold is priced in USDT and holds the asset, a sell hold is priced in the asset and holds USDT. |
| `Purse` | a trader's prepaid asking money, the agent's key, its expiry, limits per question, per day and per size. |
| `free(token)` | balance minus locked tokens minus purses minus reserved fees. The only thing the owner can withdraw. |
| `Meter` | how much of a daily limit is used, for the desk and for each trader. Drains evenly, a full limit in a day; a hold that was paid for gives its part back. |

The swap is made directly on the pool, so the price in a hold is an executed price, not a promise. The pool is the one HSKSwap's factory names. During the swap the desk pays one token, once, up to the amount it decided on, and it counts the tokens that arrived instead of believing the pool. After the swap the pool must not be much worse than its own 7-minute average for that side (2% in the deployment script), which stops anyone from pushing the pool and asking the desk to buy there. A pool that is better than its average is fine: that is the moment worth holding.

Why seven minutes: the three pools remember 240 prices, one per block, and HSK Chain makes a block every two seconds. `setMarket` refuses an average the pool could be made to forget.

## Software

```
src/config.ts    chain, pools, tokens                  src/engine.ts   the loop, cards, results
src/feeds.ts     exchange prices, volatility           src/llm.ts      the model: writes questions, talks
src/chain.ts     quotes, EIP-712 messages, reads       src/fork.ts     the private fork for the demo
src/pricing.ts   fee of a hold, hold/ask/leave         src/server.ts   page, API, event stream
src/person.ts    when will this person answer          src/main.ts     demo and watch modes
src/settings.ts  checked settings
```

TypeScript run by Node 24 as it is, one dependency (viem). The page is plain HTML, CSS and JavaScript.

## From the demo to mainnet

- `contracts/script/Deploy.s.sol` deploys a desk with the three HSKSwap markets, small limits and opening paused. Simulated against HSK Chain mainnet on December 1 (about 6.3M gas, 3.2 HSK at 500 gwei); not broadcast. Then the writer funds it and starts the quoter and the agent with two separate keys.
- The page talks to the person's own wallet for the Permit2 signature (`eth_signTypedData_v4`) instead of the demo key.
- Questions go out as push messages; the card is already a phone layout.
- Several desks: the agent collects quotes and takes the cheapest. The contract does not change.
