"""The cost of asking a person first, with and without a hold.

For every sample where an order is at least 20 bps better than the exchange (pool fee and price impact
included), compare two ways to run it when the answer arrives d minutes later:
  wait      ask, then trade at the pool price of that moment
  hold      ask, trade at the price of the moment the agent asked, pay 5 bps an hour, charged by the minute
Both are measured against trading at once, so the numbers are "what asking costs".

The writer's side is judged against the worst possible customer: a trader who lets go of exactly the holds
that lost money against the exchange, and takes all the others.

Standard library only:  python cost_of_asking.py <data-dir> [size]
"""
import json
import math
import random
import statistics as st
import sys
from datetime import datetime, timedelta, timezone

import hold_study as hs

DELAYS = (10, 20, 30, 60, 120, 240, 480)
RATE = 5.0   # bps per hour, the same for every market and side
EDGE = 20.0
KST = timezone(timedelta(hours=9))


def edge_of(o, side):
    _, _, k, b, s = o
    return (s / k - 1) * 1e4 if side == "buy" else (b / s - 1) * 1e4


def strategic_loss(o, o2, side):
    k, b, s2 = o[2], o[3], o2[4]
    return max(0.0, (k - s2) / k) * 1e4 if side == "buy" else max(0.0, (s2 - b) / b) * 1e4


def later_edge(o, o2, side):
    """the same order traded later, against the exchange price at signal time"""
    return (o[4] / o2[2] - 1) * 1e4 if side == "buy" else (o2[3] / o[4] - 1) * 1e4


def table(obs, side):
    idx = {o[0] // 600: i for i, o in enumerate(obs)}
    sig = [o for o in obs if edge_of(o, side) >= EDGE]
    rows = []
    for d in DELAYS:
        cost, gone, loss = [], 0, []
        for o in sig:
            j = idx.get(o[0] // 600 + d // 10)
            if j is None:
                continue
            o2 = obs[j]
            cost.append(edge_of(o, side) - later_edge(o, o2, side))
            loss.append(strategic_loss(o, o2, side))
            gone += edge_of(o2, side) < 0
        fee = RATE * d / 60
        rows.append(dict(delay=d, n=len(cost), wait=st.mean(cost), p95=hs.pct(cost, .95), gone=gone / len(cost), hold=fee,
                         writer=fee - st.mean(loss)))
    return rows, len({o[0] // 86400 for o in sig}), len(sig)


def answer_delay(t, rng):
    """minutes until a person in Seoul answers: median 20 minutes awake, asleep from midnight to 07:30"""
    local = datetime.fromtimestamp(t, KST)
    d = rng.lognormvariate(math.log(20), 1.0)
    minutes = local.hour * 60 + local.minute
    wake = 7 * 60 + 30
    if minutes < wake:
        d += wake - minutes
    elif minutes + d >= 24 * 60:            # would answer after midnight: next morning instead
        d = 24 * 60 - minutes + wake + rng.lognormvariate(math.log(20), 1.0)
    return min(d, 480.0)


def person(obs, side, seeds=50):
    idx = {o[0] // 600: i for i, o in enumerate(obs)}
    wait, hold, gone, delays, n, saved = [], [], 0, [], 0, []
    for seed in range(seeds):
        rng = random.Random(seed)
        free = 0
        for o in obs:
            if o[0] < free or edge_of(o, side) < EDGE:
                continue
            free = o[0] + 4 * 3600          # one question per four hours and side
            d = answer_delay(o[0], rng)
            j = idx.get(o[0] // 600 + max(1, round(d / 10)))
            if j is None:
                continue
            o2 = obs[j]
            c = edge_of(o, side) - later_edge(o, o2, side)
            wait.append(c)
            hold.append(RATE * d / 60)
            delays.append(d)
            saved.append(c - RATE * d / 60)
            gone += edge_of(o2, side) < 0
            n += 1
    return dict(orders=n // seeds, delay=st.mean(delays), wait=st.mean(wait), hold=st.mean(hold), gone=gone / n,
                p95=hs.pct(wait, .95), worst=max(wait))


def main():
    out = {"size": hs.SIZE, "rate_bps_per_hour": RATE, "edge_bps": EDGE, "cells": {}, "person": {}}
    cheaper = cells = writer_ok = 0
    for asset in hs.ASSETS:
        obs = hs.observations(asset)
        cut = int(len(obs) * 0.6)
        for side in ("buy", "sell"):
            rows, days, n = table(obs, side)
            first, _, _ = table(obs[:cut], side)
            last, _, _ = table(obs[cut:], side)
            print(f"\n{asset} {side}: {n} samples on {days} days, {hs.SIZE:.0f} USDT")
            for r, a, b in zip(rows, first, last):
                cells += 1
                cheaper += r["hold"] < r["wait"]
                writer_ok += r["writer"] >= 0
                print(f"  {r['delay']:>3} min: wait {r['wait']:6.1f} bps (first 60% {a['wait']:5.1f}, last 40% {b['wait']:5.1f}; 1 in 20 {r['p95']:4.0f}; "
                      f"gone {100 * r['gone']:4.1f}%) | hold {r['hold']:5.1f} | writer {r['writer']:+5.1f} ({a['writer']:+5.1f}, {b['writer']:+5.1f})")
            out["cells"][f"{asset} {side}"] = rows
            p = person(obs, side)
            out["person"][f"{asset} {side}"] = p
            print(f"  person in Seoul: {p['orders']} questions, mean answer {p['delay']:.0f} min, asking costs {p['wait']:.1f} bps without a hold, "
                  f"{p['hold']:.1f} with; discount gone {100 * p['gone']:.0f}%, 1 in 20 {p['p95']:.0f} bps, worst {p['worst']:.0f}")
    print(f"\n{cheaper} of {cells} cells: a hold is cheaper than waiting. {writer_ok} of {cells}: the writer does not lose "
          f"even to a strategic trader.")
    out["cheaper"], out["writer_ok"], out["n_cells"] = cheaper, writer_ok, cells
    json.dump(out, open("cost_of_asking.json", "w"), indent=1)


if __name__ == "__main__":
    main()
