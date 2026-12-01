"""What does it cost to wait for a human, and what does a hold cost to write?

Data: 10-minute HSKSwap pool states and 5-minute exchange closes collected during this
hackathon, published in https://github.com/WaydeWan/HSK-Agent under research/data/extended.
Standard library only:  python hold_study.py <data-dir> [size in USDT]
"""
import bisect
import csv
import statistics as st
import sys

DATA = sys.argv[1]
SIZE = float(sys.argv[2]) if len(sys.argv) > 2 else 500.0
FEE = 0.003
Q96 = 2 ** 96
ASSETS = {
    "WHSK": dict(dec=18, cex="HSK_mexc.csv", start=1776643200),     # 2026-04-20
    "WETH": dict(dec=18, cex="ETH_binance.csv", start=1780617600),  # 2026-06-05
    "WBTC": dict(dec=8, cex="BTC_binance.csv", start=1780617600),
}


def load_cex(name):
    ts, px = [], []
    with open(f"{DATA}/cex/{name}") as f:
        for row in csv.reader(f):
            try:
                t, p = int(row[0]), float(row[1])
            except ValueError:
                continue
            ts.append(t + 300)  # a five-minute close is usable once the bar is over
            px.append(p)
    return ts, px


def ref(cex, t):
    ts, px = cex
    i = bisect.bisect_right(ts, t) - 1
    if i < 0 or t - ts[i] > 900:
        return None
    return px[i]


def load_pool(asset):
    col = asset.lower()
    rows = []
    with open(f"{DATA}/onchain_10min.csv") as f:
        for r in csv.DictReader(f):
            if not r[f"sq_{col}"] or not r[f"l_{col}"]:
                continue
            rows.append((int(r["ts"]), int(r[f"sq_{col}"]) / Q96, float(r[f"l_{col}"])))
    return rows


def buy_cost(sqrt_p, liq, usdt, dec):
    """effective USDT per token when buying with `usdt` (fee and impact included)"""
    amt = usdt * 1e6 * (1 - FEE)
    s2 = sqrt_p + amt / liq
    out = liq * (1 / sqrt_p - 1 / s2)
    return usdt / (out / 10 ** dec)


def sell_price(sqrt_p, liq, usdt, dec):
    """effective USDT per token when selling about `usdt` worth of the asset"""
    mid = sqrt_p ** 2 * 10 ** (dec - 6)
    raw = usdt / mid * 10 ** dec
    s2 = 1 / (1 / sqrt_p + raw * (1 - FEE) / liq)
    usd = liq * (sqrt_p - s2) / 1e6
    return usd / (usdt / mid)


def pct(xs, p):
    xs = sorted(xs)
    return xs[min(len(xs) - 1, int(p * len(xs)))] if xs else float("nan")


def observations(asset):
    cfg = ASSETS[asset]
    cex = load_cex(cfg["cex"])
    obs = []
    for t, sp, liq in load_pool(asset):
        if t < cfg["start"] or liq <= 0:
            continue
        mid = sp * sp * 10 ** (cfg["dec"] - 6)
        k, b = buy_cost(sp, liq, SIZE, cfg["dec"]), sell_price(sp, liq, SIZE, cfg["dec"])
        if k / mid - 1 > 0.02:  # too thin for this size
            continue
        s = ref(cex, t)
        if s is not None:
            obs.append((t, mid, k, b, s))
    return obs


def main():
    for asset in ASSETS:
        obs = observations(asset)
        idx = {o[0] // 600: i for i, o in enumerate(obs)}
        cost = 1e4 * st.median([o[2] / o[1] - 1 for o in obs])
        print(f"\n{asset}: {len(obs)} usable samples, {len(obs) / 144:.0f} days, size {SIZE:.0f} USDT, "
              f"median cost over mid {cost:.0f} bps")
        for side in ("buy", "sell"):
            for lo, hi in ((20, 50), (50, 100), (100, 1e9), (20, 1e9)):
                sig = []
                for i, (t, mid, k, b, s) in enumerate(obs):
                    edge = (s / k - 1) * 1e4 if side == "buy" else (b / s - 1) * 1e4
                    if lo <= edge < hi:
                        sig.append(i)
                if len(sig) < 30:
                    continue
                label = f"{lo}+" if hi > 1e6 else f"{lo}-{int(hi)}"
                line = f"  {side:4} edge {label:>7} n={len(sig):5}"
                for mins in (30, 60, 240):
                    worse, gone, put, lapses, n = [], 0, [], 0, 0
                    for i in sig:
                        t, mid, k, b, s = obs[i]
                        j = idx.get(t // 600 + mins // 10)
                        if j is None:
                            continue
                        _, _, k2, b2, s2 = obs[j]
                        n += 1
                        if side == "buy":
                            worse.append((k2 / k - 1) * 1e4)      # price paid later against now
                            gone += s2 < k2                       # the discount is gone
                            loss = max(0.0, (k - s2) / k) * 1e4   # a lapsed hold marked to the exchange
                        else:
                            worse.append((b / b2 - 1) * 1e4)
                            gone += b2 < s2
                            loss = max(0.0, (s2 - b) / b) * 1e4
                        put.append(loss)
                        lapses += loss > 0
                    line += (f" | {mins}m: wait {st.mean(worse):6.1f} (p90 {pct(worse, .9):5.0f}) "
                             f"gone {100 * gone / n:4.1f}% fair fee {st.mean(put):5.1f} lapse {100 * lapses / n:4.1f}%")
                print(line)


if __name__ == "__main__":
    main()
