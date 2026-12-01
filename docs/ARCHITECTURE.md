# Architecture

## One question, end to end

1. **Read.** Every few seconds: five exchange APIs (median of the sane quotes), and for each HSKSwap pool the price an order of your size would really get, from QuoterV2 (`src/feeds.ts`, `src/chain.ts`).
2. **Decide.** For each market and direction: is it better than the exchanges by your minimum? When will you answer? What has waiting that long cost here, and what would a hold cost for that time? Hold, just ask, or leave it (`src/pricing.ts`, `src/person.ts`). Every decision is on the page with its numbers.
3. **Write.** The language model writes the headline and the note from those numbers. It may veto, but a veto only counts if it is true in the numbers (`src/llm.ts`).
4. **Hold.** The pricing key signs a quote (EIP-712). The agent key sends it to `HoldDesk.open` with the hash of the decision's facts. In that transaction the desk checks the quote, the limits and the price guard, swaps on the pool with its own money and locks the result under your address. The fee is reserved from your asking purse.
5. **Ask.** The card shows what you pay, what you receive, the pool price now, the time left as a barrier tape, and the most it can cost.
6. **Answer.**
   - Yes: you sign a Permit2 transfer whose witness names the hold, the token and the amount you receive. Anyone may relay it; the tokens can only go to you.
   - No: the agent calls `letGo`, the unused part of the fee goes back to the purse.
   - Silence: in the last two minutes the agent calls `cashOut` if the hold is ahead. The desk trades the held tokens back on the pool, keeps its price, and credits the difference to your purse. Otherwise the hold runs out.

## Contract

`contracts/src/HoldDesk.sol`, one file, no dependencies.

| Part | What it holds |
|---|---|
| `Quote` | trader, asset, direction, amount in, minimum out, fee, minimum fee, window, deadline, salt. Signed by the quoter, single use, bound to desk and chain. |
| `Hold` | what the trader pays (`price`), what waits for them (`held`), fee, times, status. A buy hold is priced in USDT and holds the asset, a sell hold is priced in the asset and holds USDT. |
| `Purse` | a trader's prepaid asking money, the agent's key, its expiry, limits per question, per day and per size. |
| `free(token)` | balance minus locked tokens minus purses minus reserved fees. The only thing the owner can withdraw. |

The swap is made directly on the pool with a checked callback, so the price in a hold is an executed price, not a promise. Before every swap the pool's price must be near its own 30-minute average, which stops anyone from pushing the pool and asking the desk to buy there in the same block.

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

- `contracts/script/Deploy.s.sol` deploys a desk with the three HSKSwap markets, small limits and opening paused. Simulated against HSK Chain mainnet on December 1 (about 5.3M gas, 2.7 HSK at 500 gwei); not broadcast. Then the writer funds it and starts the quoter and the agent with two separate keys.
- The page talks to the person's own wallet for the Permit2 signature (`eth_signTypedData_v4`) instead of the demo key.
- Questions go out as push messages; the card is already a phone layout.
- Several desks: the agent collects quotes and takes the cheapest. The contract does not change.
