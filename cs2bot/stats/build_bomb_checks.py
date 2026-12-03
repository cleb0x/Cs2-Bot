"""Check the simulator's defuse range and C4 blast rules on the pro data -> web/data/stats/bomb_checks.json.

    python -m cs2bot.stats.build_bomb_checks [--jobs 2]

Two rules of world.js are checked here, on the 40 annotated matches (train + val + test; no model is fitted, so
nothing is held out):

Defuse range (world.js DEFUSE_RANGE, inDefuseRange): the defuser's distance to the planted bomb at `bomb_defused`
(every defuse) and at `bomb_begindefuse` (only some matches record it). The bomb position is the planter's position
at the round's last `bomb_planted` before the event; the defuser's position is the event's, or his tick row when the
event has none. 2-D distance and dz (defuser minus bomb).

C4 blast (world.js c4Blast): the blast hurts are the `player_hurt` events with no attacker within 2 s (128 ticks)
after `bomb_exploded` in the same round (the pro data records them 0.4-0.9 s after the explosion, so a cut at the
explosion tick misses them). For each: dmg_health, dmg_armor, the victim's health and armor on his last tick row
before the hurt and his last row up to 3 ticks after it, alive or not after it, his team, and his 3-D distance to
the bomb (the planter's position at the plant, as above). Reported: the counts (plants, explosions, hurts,
explosions with a hurt, hurts with dmg_armor > 0, blast deaths by side), the hurt delay, armor before / after for
the survivors, and the median health damage of the armored survivors by distance band next to what world.js
c4Blast (CS:GO formula: 500 damage, Gaussian sigma 1750 / 3 u, armor halves) gives at the band's centre.
"""
from __future__ import annotations

import argparse
import json
import math
import time
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

import numpy as np
import pandas as pd

from cs2bot.attribution import ATTRIBUTION
from cs2bot.data import load as L

from . import common as SC

OUT = SC.OUT_DIR / "bomb_checks.json"
HURT_WINDOW_TICKS = 128                    # 2 s after bomb_exploded
ARMOR_WINDOW_TICKS = 3                     # tick rows around a hurt
BANDS = [(0, 1300), (1300, 1500), (1500, 1700), (1700, 1900), (1900, 2100), (2100, 2400), (2400, 3500)]
C4_DAMAGE, C4_SIGMA = 500.0, 1750.0 / 3.0  # world.js c4Blast (CS:GO: radius 3.5 x damage, sigma = radius / 3)
Q = [0.0, 0.1, 0.5, 0.9, 0.99, 1.0]


def c4_formula(d, armored):
    raw = C4_DAMAGE * math.exp(-d * d / (2.0 * C4_SIGMA * C4_SIGMA))
    return raw * 0.5 if armored else raw


def _bomb_at(ev, round_idx, tick):
    pl = ev[(ev.event == "bomb_planted") & (ev.round_idx == round_idx) & (ev.tick <= tick)]
    if not len(pl):
        return None
    b = pl.iloc[-1]
    if pd.isna(b.player_x):
        return None
    return float(b.player_x), float(b.player_y), float(b.player_z)


def match_rows(mid: str, split: str) -> dict:
    ev = L.load_events(mid)
    teams = {int(r.round_idx): r.teams for r in L.rounds(mid).itertuples()}
    ticks = None

    def tick_rows():
        nonlocal ticks
        if ticks is None:
            ticks = L.load_ticks(mid, columns=["pos_x", "pos_y", "pos_z", "health", "armor_value", "player_alive"], pandas=True)
        return ticks

    defuse = []
    for kind in ("bomb_defused", "bomb_begindefuse"):
        for r in ev[ev.event == kind].itertuples():
            b = _bomb_at(ev, r.round_idx, r.tick)
            if b is None:
                continue
            px, py, pz = r.player_x, r.player_y, r.player_z
            if pd.isna(px):
                t = tick_rows()
                s = t[(t.round_idx == r.round_idx) & (t.player_id == r.player_id) & (t.tick == r.tick)]
                if not len(s):
                    continue
                px, py, pz = s.iloc[0].pos_x, s.iloc[0].pos_y, s.iloc[0].pos_z
            defuse.append(dict(match=mid, split=split, kind=kind, d2=float(np.hypot(px - b[0], py - b[1])), dz=float(pz - b[2])))

    plants = int((ev.event == "bomb_planted").sum())
    explosions = ev[ev.event == "bomb_exploded"]
    hurts_all = ev[(ev.event == "player_hurt") & ev.attacker_id.isna()]
    hurts = []
    for x in explosions.itertuples():
        b = _bomb_at(ev, x.round_idx, x.tick)
        h = hurts_all[(hurts_all.round_idx == x.round_idx) & (hurts_all.tick >= x.tick) & (hurts_all.tick <= x.tick + HURT_WINDOW_TICKS)]
        for q in h.itertuples():
            row = dict(match=mid, split=split, round=int(x.round_idx), pid=int(q.player_id), dt=int(q.tick - x.tick),
                       dmg_health=float(q.dmg_health), dmg_armor=float(q.dmg_armor), hitgroup=str(q.hitgroup),
                       team=teams.get(int(x.round_idx), {}).get(int(q.player_id)))
            t = tick_rows()
            s = t[(t.round_idx == x.round_idx) & (t.player_id == q.player_id) &
                  (t.tick.between(q.tick - ARMOR_WINDOW_TICKS, q.tick + ARMOR_WINDOW_TICKS))].sort_values("tick")
            bef, aft = s[s.tick < q.tick], s[s.tick >= q.tick]
            if len(bef) and len(aft):
                bb, aa = bef.iloc[-1], aft.iloc[-1]
                row.update(hp0=float(bb.health), hp1=float(aa.health), armor0=float(bb.armor_value), armor1=float(aa.armor_value),
                           alive1=bool(aa.player_alive))
                if b is not None:
                    row["d"] = float(math.dist((bb.pos_x, bb.pos_y, bb.pos_z), b))
            hurts.append(row)
    return dict(defuse=defuse, hurts=hurts, plants=plants, explosions=int(len(explosions)),
                explosions_hurt=int(sum(((hurts_all.round_idx == x.round_idx) & (hurts_all.tick >= x.tick) &
                                         (hurts_all.tick <= x.tick + HURT_WINDOW_TICKS)).any() for x in explosions.itertuples())))


def _q(v):
    return [round(float(x), 1) for x in np.quantile(np.asarray(v, dtype=np.float64), Q)] if len(v) else None


def summarize(parts, ms) -> dict:
    d = pd.DataFrame([r for p in parts for r in p["defuse"]])
    h = pd.DataFrame([r for p in parts for r in p["hurts"]])
    defuse = {}
    for kind, g in d.groupby("kind"):
        defuse[kind] = dict(n=int(len(g)), matches=int(g.match.nunique()), quantiles=Q, d2=_q(g.d2), dz=_q(g.dz),
                            abs_dz_max=round(float(g.dz.abs().max()), 1))
    has = h.dropna(subset=["alive1"])
    dead = has[~has.alive1.astype(bool)]
    surv = has[has.alive1.astype(bool)]
    armored = surv[surv.armor0 > 0]
    bands = []
    for lo, hi in BANDS:
        g = armored[(armored.d >= lo) & (armored.d < hi)]
        c = (lo + hi) / 2.0
        bands.append(dict(lo=lo, hi=hi, n=int(len(g)),
                          median_dmg_health=round(float(g.dmg_health.median()), 1) if len(g) else None,
                          c4blast_at_centre=round(c4_formula(c, True), 1)))
    blast = dict(
        plants=int(sum(p["plants"] for p in parts)),
        explosions=int(sum(p["explosions"] for p in parts)),
        explosions_with_hurt=int(sum(p["explosions_hurt"] for p in parts)),
        hurts=int(len(h)),
        hurts_dmg_armor_gt0=int((h.dmg_armor > 0).sum()),
        hitgroups={k: int(v) for k, v in h.hitgroup.value_counts().items()},
        delay_ticks=dict(p10=float(h.dt.quantile(0.1)), p50=float(h.dt.quantile(0.5)), p90=float(h.dt.quantile(0.9))),
        hurts_with_tick_rows=int(len(has)),
        deaths=dict(total=int(len(dead)), T=int((dead.team == "T").sum()), CT=int((dead.team == "CT").sum())),
        survivors=dict(total=int(len(surv)), armored=int(len(armored)),
                       armored_lost_armor=int((armored.armor1 < armored.armor0).sum()),
                       unarmored=int((surv.armor0 <= 0).sum())),
        armored_survivors_by_distance=bands,
        formula=dict(damage=C4_DAMAGE, sigma=round(C4_SIGMA, 2), armor_factor=0.5, source="world.js c4Blast (CS:GO)"),
    )
    return dict(defuse=defuse, c4_blast=blast,
                matches=dict(train=int((ms.split == "train").sum()), val=int((ms.split == "val").sum()),
                             test=int((ms.split == "test").sum())))


def main(argv=None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--jobs", type=int, default=2)
    ap.add_argument("--out", default=str(OUT))
    args = ap.parse_args(argv)
    ms = SC.matches()
    t0 = time.time()
    with ProcessPoolExecutor(max_workers=args.jobs) as ex:
        parts = list(ex.map(match_rows, ms.match_id, ms.split))
    doc = dict(version=1, source="cs2bot/stats/build_bomb_checks.py",
               definitions=__doc__.strip().split("\n\n", 1)[1])
    doc.update(summarize(parts, ms))
    doc["seconds"] = round(time.time() - t0, 1)
    doc.update(ATTRIBUTION)
    Path(args.out).write_text(json.dumps(doc, indent=1))
    print(json.dumps({k: doc[k] for k in ("defuse", "c4_blast", "matches")}, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
