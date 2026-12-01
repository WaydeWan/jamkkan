# 잠깐 Jamkkan

**Hold the price, then ask a person.** An AI trading agent for HSKSwap on HSK Chain that cannot spend your money. All it can spend is the fee for asking you.

[한국어](README.ko.md) · [简体中文](README.zh-CN.md) · HSK Chain Horizon Hackathon Seoul, Track 1 (AI Agent Trading)

[Demo video (3:59)](https://youtu.be/8j4wu_Mt5Es) · [Live page: what would the agent do right now?](https://waydewan.github.io/jamkkan/)

![The page: a held price on the phone, the market, the money](docs/img/page.png)

*Jamkkan* is what Koreans say to stop somebody for a moment: hold on.

## The problem

A trading agent is fast and a person is slow. So people pick one of two bad options: hand the agent the money, or let it ask and lose the price while they think.

How much does asking cost? We measured it on HSKSwap with up to seven months of pool data against the exchanges. Take every moment when a 200 USDT order was at least 0.2% better than the exchanges, all costs included, and see what the same order cost after the person answered:

| Order | answer after 30 min | after 1 h | after 4 h | after 8 h | 1 time in 20, after 4 h | discount gone after 4 h |
|---|---|---|---|---|---|---|
| sell WETH | 0.12% | 0.22% | 0.60% | 0.89% | 3.2% | 31% |
| buy WETH | 0.05% | 0.09% | 0.25% | 0.43% | 1.8% | 14% |
| sell WBTC | 0.04% | 0.09% | 0.27% | 0.47% | 2.2% | 16% |
| buy WBTC | 0.01% | 0.02% | 0.08% | 0.15% | 0.0% | 3% |
| sell WHSK | 0.05% | 0.09% | 0.31% | 0.48% | 1.7% | 25% |
| buy WHSK | 0.08% | 0.14% | 0.36% | 0.62% | 2.0% | 31% |

The average looks small until you sleep. The tail does not.

## The idea

When the agent finds a trade, **the swap happens at once, with somebody else's money**. A writer's desk contract swaps on HSKSwap and keeps the tokens with your name on them, at exactly that price, for up to eight hours. You get a question on your phone.

- **Yes**: one signature, no gas. You pay the held price and receive the held tokens, whatever the market did meanwhile.
- **No**: you pay the asking fee for the minutes used. If the hold is ahead, its gain is still yours: the agent cashes it out, or keeps trying for as long as there is one.
- **Silence**: you pay the asking fee, and nothing else can happen to you. If the price moved your way, the agent trades the held tokens back some minutes before the end, the desk gets its price, and the difference lands in your purse. That needs none of your money.

A hold is a right, never a duty. The most any question can cost is written on the card before you answer: about 0.1 to 0.2 USDT for a 100 USDT order held for two hours.

```
 agent finds an order            desk contract (HoldDesk)                     you
 better than the exchanges ──▶ swaps on HSKSwap with its own USDT ──▶ question with the held price
                               locks the tokens under your name         yes: Permit2 signature ──▶ tokens at the held price
                               fee from your asking purse               no / silence ───────────▶ the fee, or the gain in USDT
```

## What the AI can and cannot do

| | AI agent's key | Pricing key | Desk owner | You |
|---|---|---|---|---|
| Open a hold with your asking purse, inside your limits per question and per day | yes | | | yes |
| Say yes | **no** | **no** | **no** | one signature |
| Touch your wallet | **no** | **no** | **no** | yes |
| Take money out of your purse | **no** | **no** | **no** | any time |
| Let a hold go, or cash its gain into your purse | yes | | | yes |
| Set prices and fees for new holds | | yes, inside on-chain limits | | |
| Take back tokens that are on hold | | | **no** | |

The page has a panel that tries all of this with stolen keys on the fork. The contract's own answers are shown.

The language model writes the question, talks with you in English, Korean or Chinese, opens a hold when you ask for one, and drafts settings. It has no tool for yes, and a settings draft changes nothing until you press Apply.

## When is a hold worth its fee?

Not always, and the agent says so. The fee is a short insurance premium. Where a pool sleeps for days, waiting is free and the agent asks without a hold. It knows your quiet hours and how fast you have been answering, estimates when you will answer, and compares the fee for that time with what waiting that long has cost in the last 30 days.

Replayed in time order on the data, 1,175 questions to a person in Seoul who sleeps at night, every decision made only from data before it:

| | average cost of asking | 1 time in 20 | 1 time in 100 |
|---|---|---|---|
| ask and wait, no holds | 0.105% | 0.56% | 2.98% |
| the agent's choice of holds | **0.082%** | **0.35%** | **0.87%** |

In the same replay the writer breaks even (+0.2 bps a hold) against the worst possible customer, one who takes every hold that won and drops exactly those that lost. It is not free money for either side: in three of the six markets (both WHSK directions and buying WBTC) asking cost a little more on average with holds than without, in exchange for smaller bad cases. It pays clearly for WETH and for selling WBTC. All numbers, the settings grid and the limits are in [docs/RESEARCH.md](docs/RESEARCH.md).

Why can it work at all? HSKSwap runs behind the exchanges, so the desk buys at a discount and is not standing at zero when you walk away. That cushion is what makes a held price cheap here.

## Run it

Needs Node 24 and [Foundry](https://getfoundry.sh) (for `anvil`).

```bash
git clone https://github.com/WaydeWan/jamkkan && cd jamkkan
npm ci
npm run demo          # private fork of HSK Chain mainnet, http://127.0.0.1:8801
npm run watch         # read only, on mainnet: what would the agent do right now?
npm test              # 16 unit tests
JAMKKAN_FORK=1 npm test    # plus 25 end-to-end tests on a fork
cd contracts && forge test                                             # 76 unit, fuzz and invariant tests
HSK_RPC_URL=https://mainnet.hsk.xyz forge test --match-path "test/fork/*"   # 13 tests on real pools and Permit2
```

Set `OPENAI_API_KEY` for the language model. Without a key the page uses built-in wording and simple commands, everything else is the same. The agent knows that a person in Seoul sleeps at night and holds prices longer then; `npm run demo -- --ahead 8` starts the fork's clock eight hours ahead.

## What is real and what is simulated

| Real | Simulated |
|---|---|
| HSKSwap pools, tokens and Permit2, as they are on HSK Chain mainnet (forked at the latest block) | balances and keys, made up for the fork and gone when it stops |
| exchange prices, live from five public APIs | the other trader who moves the pool, and the jumps in time (a panel says so) |
| every contract call, signature and revert on the page | the person's wallet: a demo key signs when you press the button |

The contract is not deployed on mainnet yet. Nothing in this repository sends a transaction to the real chain.

## Track 1, point by point

| Asked for | Here |
|---|---|
| monitor markets, analyse on-chain data | three HSKSwap pools against five exchanges every few seconds, order-size quotes with fee and impact |
| identify signals, spot spreads in real time | pool against the exchange median, with the waiting cost of that market |
| execute orders autonomously | the desk swaps on HSKSwap the moment the agent decides; cash-outs run without the person |
| strict risk controls and stop-loss | the loss of every idea is capped by construction at a fee known in advance, with limits per question, per day and per size in the contract; only orders at least as good as the exchanges are held |
| conversational interface for positions and P&L | chat in three languages with live numbers |
| adjust size, frequency, risk appetite, assets | settings drafted in chat, applied by the person |

## Repository

```
contracts/  HoldDesk.sol, 89 tests
src/        agent, pricing, private fork, language model, server (TypeScript, viem only)
web/        the page, three languages
research/   the studies behind the numbers (Python standard library)
docs/       ARCHITECTURE, SECURITY, RESEARCH, SUBMISSION
```

## Limits

- One writer per desk in this version. Anyone can deploy a desk and quote; a market of several desks is the next step.
- The fee rule was tuned on up to seven usable months of one venue. It is not a promise.
- The desk owner carries price risk on what people let go, and needs inventory for sell holds.
- The quoting key can misprice within the on-chain guards (average-price band, size, exposure and daily limits), see [docs/SECURITY.md](docs/SECURITY.md).
- Not audited. An independent reviewer attacked it three times and found ten problems in the first version, eight in the next and six in the one after. What was done about each, and what is left, is in [docs/SECURITY.md](docs/SECURITY.md#what-three-reviews-found); the attacks are tests now.

By [WaydeWan](https://github.com/WaydeWan). The market data set and the exchange readers come from our other entry, [Nunchi](https://github.com/WaydeWan/HSK-Agent). MIT licence.
