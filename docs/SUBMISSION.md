# Jamkkan (잠깐)

**Hold the price, then ask a person.** An AI trading agent for HSKSwap that cannot spend your money. All it can spend is the fee for asking you. Track 1, AI Agent Trading.

*Jamkkan* is what Koreans say to stop somebody for a moment: hold on. Live page, read only, on mainnet data: https://waydewan.github.io/jamkkan/

![A held price on the phone, the market, and where the money is](https://raw.githubusercontent.com/WaydeWan/jamkkan/main/docs/img/page.png)

## The problem

An agent is fast, a person is slow. Either you hand it the money, or it asks and the price is gone by the time you answer. We measured that on HSKSwap with up to seven months of pool data against the exchanges: every moment when a 200 USDT order was at least 0.2% better than the exchanges, all costs included, and what the same order cost after the answer came.

- **Sell WETH**: 0.22% if the answer takes 1 hour, 0.60% after 4 hours, 0.89% after 8. Worst 1 in 20 after 4 hours: 3.2%. The advantage was gone in 31% of the cases.
- **Buy WETH**: 0.09%, 0.25%, 0.43%. Worst 1 in 20: 1.8%. Gone in 14%.
- **Sell WBTC**: 0.09%, 0.27%, 0.47%. Worst 1 in 20: 2.2%. Gone in 16%.
- **Buy WHSK**: 0.14%, 0.36%, 0.62%. Worst 1 in 20: 2.0%. Gone in 31%.

## The idea

When the agent finds a trade, **the swap happens at once, with somebody else's money**. A writer's desk contract swaps on HSKSwap and keeps the tokens under your name, at exactly that price, for up to eight hours. Your phone gets a question.

- **Yes**: one Permit2 signature, no gas. You pay the held price and receive the held tokens, whatever the market did meanwhile.
- **No**: the asking fee for the minutes used. If the hold is ahead, its gain is still yours.
- **Silence**: the asking fee, and nothing else can happen to you. If the price moved your way, the agent trades the held tokens back some minutes before the end, the desk gets its price, and the difference goes to your purse, without any of your money.

A hold is a right, never a duty. The most a question can cost is on the card before you answer: about 0.1 to 0.2 USDT for a 100 USDT order held for two hours. No stop order can slip, because the loss of every idea is capped by construction.

## What is new

We went through the names and summaries of the 133 projects listed on December 1. The trading agents keep the AI inside a vault with limits, or let it ask and take what is left. We found none that lets the agent act at machine speed while the person keeps the yes. On HSKSwap this is affordable for a specific reason we measured: the pools run behind the exchanges, so the desk buys at a discount and is not standing at zero when you walk away.

## What the AI can and cannot do

Its key can open holds with your prepaid asking purse (limits per question, per day and per size in the contract), let holds go, cash gains into your purse, and relay your signature. It cannot say yes, touch your wallet, or withdraw from the purse. The pricing key can only sign prices and fees for new holds. The desk owner cannot take back held tokens or plug in a fake pool: pools come from HSKSwap's factory, and the desk counts what arrived instead of believing a pool. The page has a panel that tries all of this with stolen keys; the answers are the contract's own.

The language model writes each question, talks in English, Korean and Chinese, opens a hold when you ask for one, and drafts settings (order size, questions per day, budget, markets, quiet hours) that apply only when you press Apply.

## When is a hold worth its fee?

Not always, and the agent says so: it knows your quiet hours and how fast you answer, and compares the fee for that time with what waiting that long cost in the last 30 days. Where a pool sleeps it just asks. Replayed in time order, 1,175 questions to a person in Seoul, every decision only from earlier data:

- average cost of asking: 0.105% when it only asks and waits, **0.082%** with the agent's choice of holds
- worst 1 in 20: 0.56% → **0.35%**
- worst 1 in 100: 2.98% → **0.87%**

The writer is about even (+0.2 bps a hold) against the worst possible customer, who takes every winner and drops every loser. Holds pay clearly for WETH and for selling WBTC; for WHSK and for buying WBTC they cost a little more on average in exchange for smaller bad cases. Settings grid, other sizes and limits: docs/RESEARCH.md.

## What is in the repository

- `HoldDesk.sol`: holds, purses, signed quotes, average-price guard, daily meters, Permit2 yes, cash-out. 88 tests (unit, fuzz, invariants, pools that lie, and 13 on a fork of HSK Chain mainnet with the real pools, factory and Permit2).
- The agent in TypeScript: five exchange feeds, pool quotes with fee and impact, fee model, hold/ask/leave decision, private-fork demo, page in three languages. 16 unit and 22 end-to-end tests.
- docs/SECURITY.md: who can do what, measured worst cases, and what an independent reviewer found in two rounds (ten problems in the first version, eight in the fixed one), what was done, and what is left. The attacks are tests.
- The research scripts and their outputs.

## Run it

```bash
git clone https://github.com/WaydeWan/jamkkan && cd jamkkan
npm ci
npm run demo     # private fork of HSK Chain mainnet (needs Foundry's anvil), http://127.0.0.1:8801
npm run watch    # read only, on mainnet: what would the agent do right now?
```

## What is real and what is simulated

Real: HSKSwap pools, tokens and Permit2 as they are on HSK Chain mainnet (forked at the latest block), live exchange prices, every contract call, signature and revert. Simulated: balances and keys made for the fork, the other trader who moves the pool, and jumps in time. The contract is not deployed on mainnet yet; it is ready to be, and nothing in the repository sends a transaction to the real chain. Not audited.

## Next

An audit, a desk on HSK Chain, the person's own wallet in place of the demo key, push messages, and several desks competing for the same question.
