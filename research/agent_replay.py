"""Chronological replay of the whole loop: the writer prices every hold, the agent decides whether a hold is
worth its fee, a person in Seoul answers when they can.

Everything used for a decision at time t comes from data before t.
  writer   a hold that is let go leaves the writer with the tokens. Fee per hour = LOAD x what a strategic trader
           (lets go of exactly the losing holds) cost per hour over the last 30 days in that market and direction,
           scaled up when the exchange is more volatile than its 30-day normal, at least FLOOR bps per hour.
           Charged by the second, at least a tenth of the window's fee. PRICING=model uses a normal-model put
           value instead.
  agent    expects the answer after D minutes (it knows the person's clock), asks for a window of about twice
           that, compares the fee for D minutes with what waiting D minutes cost over the last 30 days (mean
           plus RISK x the gap to the 95th percentile) and holds only when waiting is dearer
  person   answers after a log-normal delay (median 20 minutes), asleep 00:00-07:30 in Seoul, 50 random runs
  late     an answer after the window has closed trades at the pool price of that moment, fee lost

Standard library only:  python agent_replay.py <data-dir> [size]
LOAD, FLOOR and RISK can be set through the environment; docs/RESEARCH.md has the grid.
"""
import bisect
import json
import math
import os
import random
import statistics as st
from collections import defaultdict
from datetime import datetime, timezone

import cost_of_asking as ca
import hold_study as hs

LOOKBACK = 30 * 144      # 30 days of ten-minute samples
HORIZONS = (10, 20, 30, 60, 120, 240, 480)
WINDOWS = (30, 60, 120, 240, 480)
RISK = float(os.environ.get("RISK", "0.25"))
LOAD = float(os.environ.get("LOAD", "2"))
FLOOR = float(os.environ.get("FLOOR", "2"))
PRICING = os.environ.get("PRICING", "empirical")
MIN_SHARE = 0.1
SEEDS = 50


def put_bps(edge, sigma_hour, hours):
    """normal-model value, in bps, of the right to walk away from a price that is `edge` bps better than the exchange"""
    s = sigma_hour * math.sqrt(hours)
    if s <= 0:
        return max(0.0, -edge)
    x = edge / s
    pdf = math.exp(-x * x / 2) / math.sqrt(2 * math.pi)
    return s * (pdf - x * 0.5 * math.erfc(x / math.sqrt(2)))


class Vol:
    """realised volatility per hour in bps from five-minute closes"""

    def __init__(self, cex):
        self.ts, px = cex
        self.cum = [0.0]
        for a, b in zip(px, px[1:]):
            r = math.log(b / a) * 1e4
            self.cum.append(self.cum[-1] + r * r)

    def at(self, t, spans=(24, 168)):
        i = bisect.bisect_right(self.ts, t) - 1
        out = 0.0
        for hours in spans:
            j = bisect.bisect_left(self.ts, t - hours * 3600)
            if i > j:
                out = max(out, math.sqrt((self.cum[i] - self.cum[j]) / hours))
        return out


def expected_delay(t):
    local = datetime.fromtimestamp(t, ca.KST)
    minutes = local.hour * 60 + local.minute
    wake = 450
    if minutes < wake:
        return min(480.0, wake - minutes + 33)
    if minutes > 23 * 60 + 25:
        return min(480.0, 24 * 60 - minutes + wake + 33)
    return 33.0


def window_for(d):
    return next((w for w in WINDOWS if w >= 2 * d), WINDOWS[-1])


def nearest(d):
    return min(HORIZONS, key=lambda h: abs(math.log(h / d)))


def prepare(obs, side):
    idx = {o[0] // 600: i for i, o in enumerate(obs)}
    rows = []
    for o in obs:
        e = ca.edge_of(o, side)
        if e < ca.EDGE:
            rows.append(None)
            continue
        w, l = {}, {}
        for h in HORIZONS:
            j = idx.get(o[0] // 600 + h // 10)
            if j is not None:
                w[h] = e - ca.later_edge(o, obs[j], side)
                l[h] = ca.strategic_loss(o, obs[j], side)
        rows.append((e, w, l))
    return rows, idx


def month(t):
    return datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m")


def main():
    total = defaultdict(list)
    out = {}
    for asset in hs.ASSETS:
        obs = hs.observations(asset)
        vol = Vol(hs.load_cex(hs.ASSETS[asset]["cex"]))
        for side in ("buy", "sell"):
            rows, idx = prepare(obs, side)
            known = []
            last_q = 0
            for i, o in enumerate(obs):
                if rows[i] is None or o[0] < last_q + 4 * 3600 or i < LOOKBACK:
                    continue
                last_q = o[0]
                d = expected_delay(o[0])
                w = window_for(d)
                h = nearest(d)
                sigma = vol.at(o[0])
                # only outcomes that were already visible at time t
                past = [(obs[j][0], rows[j]) for j in range(i - LOOKBACK, i) if rows[j] is not None]
                seen = [r[1][h] for at, r in past if h in r[1] and at + h * 60 <= o[0]]
                if PRICING == "model":
                    fee = max(FLOOR * w / 60, LOAD * put_bps(rows[i][0], sigma, w / 60))
                else:
                    num = den = 0.0
                    for hh in HORIZONS:
                        losses = [r[2][hh] for at, r in past if hh in r[2] and at + hh * 60 <= o[0]]
                        if len(losses) >= 20:
                            num += hh / 60 * st.mean(losses)
                            den += (hh / 60) ** 2
                    normal = vol.at(o[0], (720,)) or sigma
                    rate = LOAD * num / den * max(1.0, vol.at(o[0], (24,)) / normal) if den else 5.0
                    fee = max(FLOOR, rate) * w / 60
                expected_fee = max(MIN_SHARE, min(1.0, d / w)) * fee
                if len(seen) >= 20:
                    m = st.mean(seen)
                    need = m + RISK * max(0.0, hs.pct(seen, .95) - m)
                else:
                    need = expected_fee + 1          # no history yet: hold
                known.append((i, w, fee, need > expected_fee, sigma))
            acc = defaultdict(list)
            months = defaultdict(lambda: defaultdict(list))
            writer, writer_fees = [], []
            for seed in range(SEEDS):
                rng = random.Random(seed)
                for i, w, fee, do_hold, sigma in known:
                    o = obs[i]
                    d = ca.answer_delay(o[0], rng)
                    j = idx.get(o[0] // 600 + max(1, round(d / 10)))
                    if j is None:
                        continue
                    wait = rows[i][0] - ca.later_edge(o, obs[j], side)
                    in_time = d <= w
                    paid = fee * max(MIN_SHARE, min(1.0, d / w))
                    held = paid if in_time else fee + wait
                    acc["never"].append(wait)
                    acc["always"].append(held)
                    acc["agent"].append(held if do_hold else wait)
                    acc["held"].append(1.0 if do_hold else 0.0)
                    acc["late"].append(0.0 if in_time else 1.0)
                    months[month(o[0])]["never"].append(wait)
                    months[month(o[0])]["agent"].append(held if do_hold else wait)
                    if do_hold:
                        k = idx.get(o[0] // 600 + max(1, round(min(d, w) / 10)))
                        if k is not None:
                            writer.append(paid - ca.strategic_loss(o, obs[k], side))
                            writer_fees.append(paid)
            if not acc["never"]:
                continue
            r = {k: st.mean(v) for k, v in acc.items()}
            r.update(p95_never=hs.pct(acc["never"], .95), p95_agent=hs.pct(acc["agent"], .95),
                     p99_never=hs.pct(acc["never"], .99), p99_agent=hs.pct(acc["agent"], .99), questions=len(known),
                     fee=st.mean(k[2] for k in known), sigma=st.mean(k[4] for k in known), writer=st.mean(writer) if writer else 0.0,
                     paid=st.mean(writer_fees) if writer_fees else 0.0,
                     months_better=sum(st.mean(v["agent"]) <= st.mean(v["never"]) + 1e-9 for v in months.values()), months=len(months))
            out[f"{asset} {side}"] = r
            for k in ("never", "always", "agent"):
                total[k] += acc[k]
            total["writer"] += writer
            print(f"{asset} {side:4}: {len(known):3} questions, held {100 * r['held']:3.0f}%, paid {r['paid']:4.1f} bps, late {100 * r['late']:2.0f}%, "
                  f"vol {r['sigma']:3.0f} | never {r['never']:5.1f}, always {r['always']:5.1f}, agent {r['agent']:5.1f} | "
                  f"p95 {r['p95_never']:3.0f}->{r['p95_agent']:3.0f}, p99 {r['p99_never']:3.0f}->{r['p99_agent']:3.0f} | "
                  f"writer {r['writer']:+5.1f} | months {r['months_better']}/{r['months']}")
    t = dict(never=st.mean(total["never"]), always=st.mean(total["always"]), agent=st.mean(total["agent"]), writer=st.mean(total["writer"]),
             p95_never=hs.pct(total["never"], .95), p95_agent=hs.pct(total["agent"], .95),
             p99_never=hs.pct(total["never"], .99), p99_agent=hs.pct(total["agent"], .99))
    print(f"ALL LOAD={LOAD} FLOOR={FLOOR} RISK={RISK}: never {t['never']:.1f} bps, always {t['always']:.1f}, agent {t['agent']:.1f}; "
          f"p95 {t['p95_never']:.0f}->{t['p95_agent']:.0f}; p99 {t['p99_never']:.0f}->{t['p99_agent']:.0f}; writer {t['writer']:+.1f} a hold")
    out["all"] = t
    out["settings"] = dict(LOAD=LOAD, FLOOR=FLOOR, RISK=RISK, size=hs.SIZE)
    json.dump(out, open("agent_replay.json", "w"), indent=1)


if __name__ == "__main__":
    main()
