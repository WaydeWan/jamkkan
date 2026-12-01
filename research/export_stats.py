"""Writes what the agent and the writer know about each market from the last 30 days of the dataset.

Standard library only:  python export_stats.py <data-dir> 200 ../src/data/stats.json
"""
import json
import statistics as st
import sys

import agent_replay as ar
import cost_of_asking as ca
import hold_study as hs


def main():
    out = {"size": hs.SIZE, "edgeBps": ca.EDGE, "horizons": list(ar.HORIZONS), "load": 2, "floorBpsPerHour": 2, "risk": 0.25, "markets": {}}
    last_ts = 0
    for asset in hs.ASSETS:
        obs = hs.observations(asset)
        recent = obs[-ar.LOOKBACK:]
        last_ts = max(last_ts, recent[-1][0])
        vol = ar.Vol(hs.load_cex(hs.ASSETS[asset]["cex"]))
        sigma = vol.at(recent[-1][0], (720,))
        for side in ("buy", "sell"):
            rows, _ = ar.prepare(recent, side)
            sig = [r for r in rows if r is not None]
            m = {"samples": len(sig), "days": len({o[0] // 86400 for o, r in zip(recent, rows) if r is not None}), "sigmaPerHour": round(sigma, 1)}
            num = den = 0.0
            wait = {}
            for h in ar.HORIZONS:
                w = [r[1][h] for r in sig if h in r[1]]
                l = [r[2][h] for r in sig if h in r[2]]
                if len(w) >= 20:
                    gone = sum(x > r[0] for x, r in zip(w, [r for r in sig if h in r[1]])) / len(w)
                    wait[str(h)] = {"mean": round(st.mean(w), 2), "p95": round(hs.pct(w, .95), 1), "gone": round(gone, 3)}
                    num += h / 60 * st.mean(l)
                    den += (h / 60) ** 2
            m["lossPerHour"] = round(num / den, 2) if den else None
            m["wait"] = wait
            out["markets"][f"{asset}:{side}"] = m
            print(asset, side, m["samples"], "samples", m["days"], "days, loss/h", m["lossPerHour"], "wait 60m", wait.get("60"), "wait 480m", wait.get("480"), "vol", m["sigmaPerHour"])
    out["asOf"] = last_ts
    with open(sys.argv[3], "w") as f:
        json.dump(out, f, indent=1)


if __name__ == "__main__":
    main()
