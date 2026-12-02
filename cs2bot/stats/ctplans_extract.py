"""Per-round extraction for the CT plan layer measurement (cs2bot/stats/build_ctplans.py).

One record per valid round (cs2bot.brain.rounddata: no missing player rows, 10 players), sampled at 4 Hz (every
16 ticks from the freeze end):

  pos [S,10,3], alive, hp, yaw, place (index into PLACES, the nav.json places), kit, spd (2-D u/s), nades [S,10,4]
  (flash, he, smoke, molotov counts from inventory_ids), awp (holds an AWP), area (nav area index, -1 off mesh)
  view_age / view_pos / view_seen [S,10,10(,3)]: what each player knows about each enemy (docs/BRAIN.md knowledge
      rules): his own perception at once (seen: frustum + static LOS + smokes; heard: shots within 3000 u / 1000 u
      suppressed, running footsteps within 1100 u, from his own position) and his teammates' perception CALL_DELAY_S
      later (the measured callout delay, web/data/stats/comms.json once sim/team-decisions is on main); the newer
      information wins. Age in s (inf = never), position = where the enemy was at that information.
  deaths: (t, victim, killer, x, y, z); nades: enemy grenade detonations with the side that perceived them (the sim's
      heardNades rule: flash / HE within 3000 u of an alive player, smoke / molotov within 1100 u, or in LOS within
      3000 u); throws: every grenade of the round (cs2bot/stats/build_utility.py cache: thrower, release and
      detonation tick and position).
  meta: winner, reason, plant (t, site, x, y, z), bomb end, score, previous round's winner, team equipment values
      (economy.json rule: prices of every item held + armor 650 / 1000 + kit 400 at the freeze end), AWPs, kits.
"""
from __future__ import annotations

import json
import math
import pickle

import numpy as np
import pandas as pd
import polars as pl

from cs2bot.brain import constants as BC
from cs2bot.brain import knowledge as K
from cs2bot.brain import rounddata as RD
from cs2bot.data import load as L

from . import common as SC

CACHE = SC.PROC / "ctplans"
VERSION = 4   # 4: exact-position area lookups (deterministic)
HZ = 4
STEP = BC.TICK_RATE // HZ                       # 16 ticks
KSTEP = BC.TICK_RATE // BC.KNOWLEDGE_HZ         # 4 ticks (knowledge steps)
SUB = STEP // KSTEP                             # every 4th knowledge step
NADE_IDS = {43: 0, 44: 1, 45: 2, 46: 3, 48: 3}  # flash, he, smoke, molotov / incendiary
NADE_KINDS = ("flash", "he", "smoke", "molotov")
AWP_ID = 9
KEVLAR, VESTHELM, KIT = 650, 1000, 400


def call_delay() -> float:
    """The measured callout delay (comms.json `call.delay_s`, cs2bot/stats/build_comms.py); else the brain constant."""
    f = SC.OUT_DIR / "comms.json"
    if f.exists():
        try:
            d = json.loads(f.read_text())
            if isinstance(d.get("call"), dict) and "delay_s" in d["call"]:
                return float(d["call"]["delay_s"])
            for k in ("call_delay_s", "delay_s"):
                if k in d:
                    return float(d[k])
            if "fit" in d and "call_delay_s" in d["fit"]:
                return float(d["fit"]["call_delay_s"])
        except Exception:
            pass
    return float(getattr(BC, "CALL_DELAY_S", 0.8125))


# ---------------------------------------------------------------- nav areas, places and path distance
class Nav:
    """nav.json areas: point -> area (same rule as nav.js findArea, z picks the floor), places, and Dijkstra distance
    fields over the area graph (edge = 2-D distance between area centres, both directions; ctplan.js does the same)."""

    def __init__(self):
        nav = json.loads((SC.ASSETS / "de_dust2" / "nav.json").read_text())
        self.areas = nav["areas"]
        self.n = len(self.areas)
        self.id2i = {a["id"]: i for i, a in enumerate(self.areas)}
        self.c = np.array([a["c"] for a in self.areas], dtype=float)
        self.place = [a["place"] or "" for a in self.areas]
        self.places = sorted({p for p in self.place if p})
        self.place_idx = np.array([self.places.index(p) if p else -1 for p in self.place], dtype=np.int16)
        self.polys = [np.asarray(a["poly"], dtype=float) for a in self.areas]
        bb = np.array([[p[:, 0].min(), p[:, 0].max(), p[:, 1].min(), p[:, 1].max()] for p in self.polys])
        self.bb = bb
        self.CELL = 64.0
        self.x0, self.y0 = bb[:, 0].min() - 1, bb[:, 2].min() - 1
        self.gnx = int(math.ceil((bb[:, 1].max() - self.x0 + 2) / self.CELL))
        self.gny = int(math.ceil((bb[:, 3].max() - self.y0 + 2) / self.CELL))
        self.cells = [[] for _ in range(self.gnx * self.gny)]
        for i, b in enumerate(bb):
            for j in range(self._cy(b[2] - 1), self._cy(b[3] + 1) + 1):
                for k in range(self._cx(b[0] - 1), self._cx(b[1] + 1) + 1):
                    self.cells[j * self.gnx + k].append(i)
        self.adj = [[] for _ in range(self.n)]
        for i, a in enumerate(self.areas):
            for cid in a["conn"]:
                j = self.id2i.get(cid)
                if j is None:
                    continue
                d = float(np.hypot(*(self.c[i, :2] - self.c[j, :2])))
                self.adj[i].append((j, d))
                self.adj[j].append((i, d))
        self._cache = {}

    def _cx(self, x):
        return max(0, min(self.gnx - 1, int((x - self.x0) // self.CELL)))

    def _cy(self, y):
        return max(0, min(self.gny - 1, int((y - self.y0) // self.CELL)))

    @staticmethod
    def _inside(poly, x, y, eps=0.35):
        n = len(poly)
        s = 0.0
        for k in range(n):
            j = (k + 1) % n
            s += poly[k, 0] * poly[j, 1] - poly[j, 0] * poly[k, 1]
        sgn = 1.0 if s >= 0 else -1.0
        for k in range(n):
            j = (k + 1) % n
            ex, ey = poly[j, 0] - poly[k, 0], poly[j, 1] - poly[k, 1]
            L_ = math.hypot(ex, ey)
            if L_ < 1e-9:
                continue
            if sgn * (ex * (y - poly[k, 1]) - ey * (x - poly[k, 0])) / L_ < -eps:
                return False
        return True

    def find(self, x, y, z):
        # cached on the exact position (players standing still repeat it); a cache on a coarser grid made the answer
        # depend on which point of the cell came first, i.e. on the order the matches were processed
        key = (float(x), float(y), float(z))
        r = self._cache.get(key)
        if r is not None:
            return r
        best, bd = -1, 1e18
        for i in self.cells[self._cy(y) * self.gnx + self._cx(x)]:
            b = self.bb[i]
            if x < b[0] - 0.35 or x > b[1] + 0.35 or y < b[2] - 0.35 or y > b[3] + 0.35:
                continue
            if not self._inside(self.polys[i], x, y):
                continue
            h = float(self.c[i, 2])
            dz = (h - z) * 2 if h > z + 8 else z - h
            if dz < bd:
                bd, best = dz, i
        if best < 0:
            # off mesh (jumping, edges): the closest area centre on the same level
            d = np.hypot(self.c[:, 0] - x, self.c[:, 1] - y) + 2 * np.abs(self.c[:, 2] - z)
            best = int(np.argmin(d))
        self._cache[key] = best
        return best

    def dist_field(self, x, y, z):
        """Path distance (u) from every area centre to the point (x, y, z) over the area graph."""
        import heapq
        s = self.find(x, y, z)
        dist = np.full(self.n, np.inf)
        d0 = float(np.hypot(self.c[s, 0] - x, self.c[s, 1] - y))
        dist[s] = d0
        h = [(d0, s)]
        while h:
            d, u = heapq.heappop(h)
            if d > dist[u]:
                continue
            for v, w in self.adj[u]:
                nd = d + w
                if nd < dist[v]:
                    dist[v] = nd
                    heapq.heappush(h, (nd, v))
        return dist


_NAV = None


def nav() -> Nav:
    global _NAV
    if _NAV is None:
        _NAV = Nav()
    return _NAV


# ---------------------------------------------------------------- knowledge
def listener_heard(rd, kn) -> np.ndarray:
    """heard[k, i, j]: listener i heard player j at knowledge step k (his own ears; the knowledge sound rule)."""
    Kn = len(kn["idx"])
    out = np.zeros((Kn, 10, 10), dtype=bool)
    rows = []
    for k, lst in enumerate(kn["sounds"]):
        for s in lst:
            rows.append((k, s["j"], s["x"], s["y"], s["z"], s["kind"] == "shot", s.get("weapon_id", 0)))
    if not rows:
        return out
    a = np.array([(r[0], r[1], r[2], r[3], r[4], r[5], r[6]) for r in rows], dtype=float)
    k, j = a[:, 0].astype(int), a[:, 1].astype(int)
    shot = a[:, 5] > 0
    rad = np.where(shot, np.where(np.isin(a[:, 6].astype(int), BC.SUPPRESSED_IDS), BC.SHOT_RADIUS_SUPPRESSED, BC.SHOT_RADIUS), BC.STEP_RADIUS)
    P = kn["P"][k]                                                         # [M,10,3]
    d2 = ((P - a[:, None, 2:5]) ** 2).sum(-1)
    ok = (d2 <= (rad ** 2)[:, None]) & kn["alive"][k] & kn["alive"][k, j][:, None]
    team = rd.team
    enemy = team[None, :] != team[j][:, None]
    ok &= enemy
    mi, li = np.nonzero(ok)
    out[k[mi], li, j[mi]] = True
    return out


def views(rd, kn, delay_s: float):
    """Per player i and enemy e at every knowledge step: index of the step of the newest information in i's view
    (his own perception now, his teammates' after the call delay), -1 if none; and whether it was a sighting."""
    Kn = len(kn["idx"])
    seen = kn["seen"]                                                      # [K, obs, tgt]
    heard = listener_heard(rd, kn)                                          # [K, lis, src]
    obs = seen | heard
    D = int(round(delay_s * BC.KNOWLEDGE_HZ))
    ar = np.arange(Kn)[:, None]
    team = rd.team
    last = np.full((Kn, 10, 10), -1, dtype=np.int32)
    lseen = np.zeros((Kn, 10, 10), dtype=bool)
    for side in ("T", "CT"):
        own = np.nonzero(team == side)[0]
        en = np.nonzero(team != side)[0]
        tob = obs[:, own][:, :, en].any(1)                                  # [K, 5e] team observed
        tse = seen[:, own][:, :, en].any(1)
        tl = np.maximum.accumulate(np.where(tob, ar, -1), axis=0)            # [K,5e]
        tld = np.full_like(tl, -1)
        if D < Kn:
            tld[D:] = tl[:Kn - D]
        for i in own:
            dl = np.maximum.accumulate(np.where(obs[:, i, en], ar, -1), axis=0)
            use_d = dl >= tld
            L_ = np.where(use_d, dl, tld)
            li = np.clip(L_, 0, None)
            cols = np.arange(len(en))[None, :]
            sd = seen[li, i, en[None, :]]
            st = tse[li, cols]
            last[:, i, en] = L_
            lseen[:, i, en] = np.where(use_d, sd, st) & (L_ >= 0)
    return last, lseen


def perceived_nades(rd, det, alive16, P16):
    """Which side perceived each detonation (the sim's heardNades rule, team level, at the detonation)."""
    out = []
    if not det:
        return out
    A = []
    for q in det:
        k = int(round((q["tick"] - rd.start_tick) / KSTEP))
        k = min(max(k, 0), len(alive16) - 1)
        A.append(k)
    los_q = []
    for n_, q in enumerate(det):
        k = A[n_]
        for side in ("T", "CT"):
            if side == q["side"]:
                continue
            lis = np.nonzero((rd.team == side) & alive16[k])[0]
            if not len(lis):
                continue
            d = np.sqrt(((P16[k, lis] - np.array([q["x"], q["y"], q["z"]])) ** 2).sum(-1))
            r = 3000.0 if q["kind"] in ("flash", "he") else 1100.0
            heard = bool((d <= r).any())
            out.append(dict(q, by=side, heard=heard))
            if not heard:
                for i in lis[d <= 3000.0]:
                    los_q.append((len(out) - 1, P16[k, i] + np.array([0, 0, 64.0]), np.array([q["x"], q["y"], q["z"] + (0 if q["kind"] == "flash" else 24)])))
    if los_q:
        ok = K.los_many(np.array([a for _, a, _ in los_q]), np.array([b for _, _, b in los_q]), threads=2)
        for (n_, _, _), v in zip(los_q, ok):
            if v:
                out[n_]["heard"] = True
    return [o for o in out if o["heard"]]


# ---------------------------------------------------------------- per match
def _prices():
    w = json.loads((SC.ASSETS / "weapons.json").read_text())
    return {int(k): (0 if v["category"] in ("knife", "c4") else int(v.get("price") or 0)) for k, v in w.items()}


def extract(mid: str, split: str) -> dict:
    N = nav()
    rdf = L.rounds(mid)
    rounds = RD.load_match(mid, rdf)
    prev_winner = {}
    order = sorted(rdf.round_idx.tolist())
    win = dict(zip(rdf.round_idx, rdf.winner))
    for a_, b_ in zip(order[:-1], order[1:]):
        prev_winner[b_] = win.get(a_)
    score = {int(r.round_idx): (int(r.t_score), int(r.ct_score)) for r in rdf.itertuples()}
    reason = {int(r.round_idx): r.reason for r in rdf.itertuples()}
    tk = L.load_ticks(mid, columns=["last_place_name", "inventory_ids"])
    ev = L.load_events(mid)
    prices = _prices()
    ucache = SC.PROC / "utility" / f"{mid}.json"
    throws_all = json.loads(ucache.read_text())["throws"] if ucache.exists() else []
    delay = call_delay()
    out = []
    for rd in rounds:
        n = rd.n
        idx = np.arange(0, n, STEP)
        S = len(idx)
        a = rd.a
        P = np.stack([a["pos_x"], a["pos_y"], a["pos_z"]], -1)
        pos = P[idx].astype(np.float32)
        alive = a["player_alive"][idx]
        pidx = {int(p): i for i, p in enumerate(rd.pids)}
        # inventory and places at the sample ticks
        sub = tk.filter((pl.col("round_idx") == rd.round_idx) & ((pl.col("tick") - rd.start_tick) % STEP == 0)
                        & (pl.col("tick") >= rd.start_tick) & (pl.col("tick") <= rd.last_tick)
                        & pl.col("player_id").is_in([int(p) for p in rd.pids])).to_pandas()
        nades = np.zeros((S, 10, 4), dtype=np.int8)
        awp = np.zeros((S, 10), dtype=bool)
        place = np.full((S, 10), -1, dtype=np.int16)
        pl_index = {p: i for i, p in enumerate(N.places)}
        for r_ in sub.itertuples():
            s = (int(r_.tick) - rd.start_tick) // STEP
            j = pidx[int(r_.player_id)]
            inv = r_.inventory_ids
            if inv is not None:
                for it in inv:
                    q = NADE_IDS.get(int(it))
                    if q is not None:
                        nades[s, j, q] += 1
                    if int(it) == AWP_ID:
                        awp[s, j] = True
            place[s, j] = pl_index.get(r_.last_place_name, -1)
        # equipment value at the freeze end
        t0 = tk.filter((pl.col("round_idx") == rd.round_idx) & (pl.col("tick") == rd.start_tick)).to_pandas()
        val = {"T": 0, "CT": 0}
        for r_ in t0.itertuples():
            j = pidx.get(int(r_.player_id))
            if j is None:
                continue
            v = sum(prices.get(int(i), 0) for i in (r_.inventory_ids if r_.inventory_ids is not None else []))
            arm = float(a["armor_value"][0, j])
            v += 0 if arm <= 0 else (VESTHELM if a["has_helmet"][0, j] else KEVLAR)
            v += KIT if a["has_defuser"][0, j] else 0
            val[str(rd.team[j])] += v
        # knowledge (16 Hz) -> views -> 4 Hz
        kn = K.round_knowledge(rd)
        last, lseen = views(rd, kn, delay)
        last4 = last[::SUB][:S]
        lseen4 = lseen[::SUB][:S]
        t16 = kn["idx"] / BC.TICK_RATE
        t4 = idx / BC.TICK_RATE
        age = np.where(last4 >= 0, t4[:, None, None] - t16[np.clip(last4, 0, None)], np.inf).astype(np.float32)
        vpos = kn["P"][np.clip(last4, 0, None), np.arange(10)[None, None, :]]
        vpos = np.where((last4 >= 0)[..., None], vpos, np.nan).astype(np.float32)
        # nav areas
        area = np.full((S, 10), -1, dtype=np.int16)
        for s in range(S):
            for j in range(10):
                if alive[s, j]:
                    area[s, j] = N.find(float(pos[s, j, 0]), float(pos[s, j, 1]), float(pos[s, j, 2]))
        # events
        e = ev[(ev.round_idx == rd.round_idx) & (ev.tick >= rd.start_tick) & (ev.tick <= rd.end_tick)]
        deaths = []
        for d in e[e.event == "player_death"].itertuples():
            if pd.isna(d.player_id) or int(d.player_id) not in pidx:
                continue
            v = pidx[int(d.player_id)]
            ti = int(d.tick) - rd.start_tick
            killer = pidx.get(int(d.attacker_id)) if not pd.isna(d.attacker_id) else None
            deaths.append((ti / 64.0, v, -1 if killer is None else killer, *P[max(ti - 1, 0), v].tolist()))
        thr = []
        for q in throws_all:
            if q["round_idx"] != rd.round_idx or q["pid"] not in pidx:
                continue
            thr.append(dict(kind=q["kind"], side=q["side"], j=pidx[q["pid"]], t_det=q["t"], x=q["x"], y=q["y"], z=q["z"],
                            tick=q["tick"], t_rel=(q["t"] - q["flight"]) if "flight" in q else None,
                            rx=q.get("rx"), ry=q.get("ry"), rz=q.get("rz")))
        alive16 = kn["alive"]
        det = [dict(kind=q["kind"], side=q["side"], tick=q["tick"], t=q["t_det"], x=q["x"], y=q["y"], z=q["z"]) for q in thr]
        nperc = perceived_nades(rd, det, alive16, kn["P"])
        plant = None
        if rd.plant:
            plant = dict(t=(rd.plant["tick"] - rd.start_tick) / 64.0, site=rd.plant["site"], x=rd.plant["x"], y=rd.plant["y"], z=rd.plant["z"],
                         j=pidx.get(rd.plant["pid"]))
        carrier = np.where(a["has_bomb"][idx].any(1), a["has_bomb"][idx].argmax(1), -1).astype(np.int8)
        out.append(dict(
            match=mid, split=split, round_idx=rd.round_idx, n=n, S=S, t=t4.astype(np.float32), team=rd.team.copy(), pids=rd.pids.copy(),
            winner=rd.winner, reason=reason.get(rd.round_idx), score=score.get(rd.round_idx), prev_winner=prev_winner.get(rd.round_idx),
            value=val, plant=plant, bomb_end=(rd.bomb_end[0], (rd.bomb_end[1] - rd.start_tick) / 64.0) if rd.bomb_end else None,
            end_t=(rd.end_tick - rd.start_tick) / 64.0,
            pos=pos, alive=alive, hp=a["health"][idx].astype(np.int16), yaw=a["yaw"][idx].astype(np.float32), place=place,
            kit=a["has_defuser"][idx], spd=np.hypot(a["vel_x"][idx], a["vel_y"][idx]).astype(np.float32), nades=nades, awp=awp,
            carrier=carrier, area=area, view_age=age, view_pos=vpos, view_seen=lseen4,
            deaths=deaths, throws=thr, nades_perceived=nperc,
            armor=a["armor_value"][idx].astype(np.int16), weapon=a["active_weapon_id"][idx].astype(np.int16),
        ))
    return dict(version=VERSION, match=mid, split=split, delay=delay, rounds=out)


def load(mid: str, split: str, use_cache: bool = True) -> dict:
    f = CACHE / f"{mid}.pkl"
    if use_cache and f.exists():
        try:
            d = pickle.loads(f.read_bytes())
            if d.get("version") == VERSION:
                return d
        except Exception:
            pass
    d = extract(mid, split)
    CACHE.mkdir(parents=True, exist_ok=True)
    f.write_bytes(pickle.dumps(d, protocol=5))
    return d
