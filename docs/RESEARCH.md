# Research

Two questions decide whether this product makes sense. What does it cost to ask a person before trading on HSKSwap? And can somebody hold the price for less than that?

Data: HSKSwap pool states every ten minutes and five-minute exchange closes, January 30 to November 27, 2026, collected in this hackathon and published in [our other repository](https://github.com/WaydeWan/HSK-Agent/tree/main/research/data/extended). Only periods with enough liquidity count: WHSK from April 20, WETH and WBTC from June 5 (215, 169 and 169 days). Scripts use the Python standard library:

```bash
git clone https://github.com/WaydeWan/HSK-Agent
python research/cost_of_asking.py HSK-Agent/research/data/extended 200
python research/agent_replay.py   HSK-Agent/research/data/extended 200
python research/export_stats.py   HSK-Agent/research/data/extended 200 src/data/stats.json
```

Outputs are kept in `research/results/`.

## 1. What asking costs

Every ten-minute sample where a 200 USDT order on the pool, fee and price impact included, was at least 20 bps better than the exchange. The cost is the difference between trading at once and trading the same order at the pool d minutes later.

| Market | after 10 min | 30 min | 1 h | 2 h | 4 h | 8 h | discount gone after 4 h | 1 in 20 after 4 h |
|---|---|---|---|---|---|---|---|---|
| WHSK buy (1,493 samples, 77 days) | 0.03% | 0.08% | 0.14% | 0.21% | 0.36% | 0.62% | 31% | 2.0% |
| WHSK sell (1,990, 87) | 0.02% | 0.05% | 0.09% | 0.17% | 0.31% | 0.48% | 25% | 1.7% |
| WETH buy (4,101, 72) | 0.02% | 0.05% | 0.09% | 0.15% | 0.25% | 0.43% | 14% | 1.8% |
| WETH sell (1,948, 47) | 0.04% | 0.12% | 0.22% | 0.39% | 0.60% | 0.89% | 31% | 3.2% |
| WBTC buy (13,455, 118) | 0.00% | 0.01% | 0.02% | 0.05% | 0.08% | 0.15% | 3% | 0.0% |
| WBTC sell (3,747, 51) | 0.02% | 0.04% | 0.09% | 0.16% | 0.27% | 0.47% | 16% | 2.2% |

It grows with the waiting time in every market. It is an average over calm and busy times: the last 40% of the period was more expensive than the first 60% for WETH and WBTC (selling WETH, 4 h: 0.71% against 0.13%), and cheaper for WHSK.

Samples are ten minutes apart and overlap, so they are not independent. The replay below asks at most once per four hours, market and direction.

## 2. What a hold costs

A person who lets a hold go leaves the writer with the tokens. The worst customer for the writer is strategic: takes every hold that is ahead of the exchange price, drops exactly the ones that are behind. The mean loss to that customer is the fair fee.

The rule in `src/pricing.ts`:

- fee per hour = 2 × the mean loss per hour to a strategic customer over the last 30 days in that market and direction, scaled up when the last 24 hours were more volatile than the 30-day normal, at least 2 bps;
- charged by the second, at least a tenth of the window's fee;
- an order that is hardly better than the exchanges (under 0.2%) pays more per hour; one that is worse is not held at all, because whoever dropped it at once would leave the desk with the difference.

The agent expects an answer after D minutes (quiet hours plus the pace of the last answers), asks for a window of about 2 D, and holds only when waiting D minutes cost more over the last 30 days (mean plus a quarter of the distance to the 95th percentile) than the fee for D minutes. Otherwise it asks without a hold.

## 3. The replay

`agent_replay.py` walks through the history in time order. Everything used at time t comes from data before t, the first 30 days only fill the memory. A person in Seoul answers after a log-normal delay (median 20 minutes), sleeps from midnight to 07:30, 50 random runs. An answer after the window trades at the pool price of that moment and loses the fee.

| Market | questions | held | paid per hold | asking costs: never hold | always hold | agent's choice | 1 in 20: never → agent | 1 in 100 | writer against a strategic customer | months better |
|---|---|---|---|---|---|---|---|---|---|---|
| WHSK buy | 130 | 81% | 14.9 bps | 5.7 | 17.8 | 13.7 | 88 → 41 | 401 → 515 | −7.0 | 3 of 7 |
| WHSK sell | 170 | 96% | 7.9 | 10.5 | 16.1 | 11.6 | 80 → 41 | 229 → 117 | −2.9 | 4 of 6 |
| WETH buy | 143 | 93% | 10.9 | 24.6 | 13.5 | 11.6 | 229 → 54 | 481 → 94 | +5.6 | 3 of 5 |
| WETH sell | 109 | 100% | 11.2 | 23.6 | 13.7 | 13.7 | 218 → 56 | 503 → 91 | −0.2 | 4 of 4 |
| WBTC buy | 482 | 19% | 8.7 | 1.7 | 5.9 | 2.5 | 0 → 11 | 38 → 45 | +3.8 | 3 of 5 |
| WBTC sell | 141 | 79% | 8.1 | 20.2 | 8.6 | 10.7 | 210 → 29 | 419 → 216 | +2.6 | 2 of 3 |
| **all** | **1,175** | | | **10.5** | **10.7** | **8.2** | **56 → 35** | **298 → 87** | **+0.2** | |

All costs in bps of the order. Read it like an insurance: the average falls by a fifth, the one-in-a-hundred case by two thirds, and the writer is about even against the worst customer. Holds clearly pay for WETH and for selling WBTC. They do not pay for WHSK, where the agent holds too often, and hardly matter for buying WBTC, where the agent mostly asks without one. Always holding is no better than never holding: the choice is the point.

With 100 USDT orders: 8.8 → 7.6 bps, one in a hundred 270 → 87. With 500 USDT: 15.8 → 9.8, 418 → 117.

### Other settings

All twenty combinations of the writer's load (1 to 3), floor (1 or 2 bps an hour) and the agent's risk weight (0 or 0.25) are in `research/results/grid.txt`. The agent's choice is under the cost of never holding in 18 of 20; the two above it (10.5 and 10.6) are the two dearest fees. The writer is above zero against the strategic customer in 7 of 20, all with a load of 2 or more. We chose load 2, floor 2, risk 0.25 because it is the cheapest setting where the writer does not lose.

A textbook alternative, pricing the hold as a put with a normal model and realised volatility (`PRICING=model LOAD=1`), gives 9.3 bps for the person and +1.7 for the writer. It does not know that the pool lags, so it overcharges.

### What the replay does not show

- Inventory: what people let go is marked to the exchange at that moment. A writer without an exchange account has to sell it on the pool later.
- Competition for the same discount: our orders are small and the replay assumes the price was there to take.
- Gas (about 0.4M for opening a hold, 0.15M for a signed yes; a cent or two on HSK Chain).
- One venue, up to seven usable months, one kind of person.
