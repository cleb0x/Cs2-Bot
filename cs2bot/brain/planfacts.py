"""The plan facts a pro knows about his own team, measured on pro rounds with the SAME event definitions the
simulator's plan layers use (docs/SIM.md "Rule brain: measured decisions", "T plans", "CT plan layer"):

T (before the plant; tplan.js / cs2bot/stats/build_tplans.py):
  target site   the plant site, else the site of the team's first entry (build_tplans.commit_of)
  entered       the first T on the target site (the commit: nav place BombsiteX of the area under him inside the
                map.json bombsite outline; tplan.js onSite / P.entered)
  left          the team has left for the site (tplan.js _commitClock: P.commitAt): the first time t at which the
                planned entry is no farther away than the way of the team's quickest player onto the site,
                t + min_j L_j(t) >= t_entry, L_j = his path distance to his own first position on the target site
                (else the site centre) over the nav area graph at the running speed of the weapon in his hand
  to_entry      seconds until the planned entry (pros: the commit time; bots: P.arrive), 0 after it
  dist          his path distance to the target site centre (the area-graph field of ctplans.json `sites`)
  on_target     he stands on the target site now
CT (before the plant; ctplan.js / cs2bot/stats/build_ctplans.py):
  rotating      inside a rotation event: from his last sample at the station he left (build_ctplans.rotation_of)
                until he reaches the target site (path distance < r_at) or dies, at most win_s (25 s)
  rot_since     seconds since the rotation started
  rot_dist      his path distance to the rotation's site centre

Pro facts use the pro's realised round (the commit, the entry points, the rotation's end): the plan the team carried
out. The simulator computes the same facts from its own plan (tplan.js `planFacts`, ctplan.js `rotationFacts`).
Data: the 4 Hz per-round extraction of cs2bot/stats/ctplans_extract.py (the rounds of cs2bot.brain.rounddata, the
decision samples' grid: every 16 ticks from the freeze end).
"""
from __future__ import annotations

import json
from functools import lru_cache

import numpy as np

from . import constants as C

SITES = ("A", "B")
FIELDS = ("T_known", "T_left", "T_entered", "T_to_entry", "T_since_entry", "T_dist", "T_on_target",
          "CT_rot", "CT_rot_since", "CT_rot_dist")


@lru_cache(maxsize=1)
def _ctplans_doc() -> dict:
    return json.loads((C.ROOT / "web" / "data" / "stats" / "ctplans.json").read_text())


@lru_cache(maxsize=1)
def _weapon_speed() -> dict:
    return {int(k): float(v.get("max_speed") or 250.0) for k, v in C.weapons().items()}


@lru_cache(maxsize=1)
def _polys():
    from matplotlib.path import Path as MPath
    mj = C.map_meta()
    return {s: MPath(np.asarray(mj["bombsites"][s]["poly"], float)) for s in SITES}


class Fields:
    """Area-graph path distances (ctplans_extract.Nav: edges = 2-D distances between area centres, both directions;
    the field of a point = the distance from the area under it to its centre plus the graph distance), with scipy."""

    def __init__(self, N):
        import scipy.sparse as sp
        self.N = N
        E = {}
        for i, adj in enumerate(N.adj):
            for j, d in adj:                 # an edge listed by both areas appears twice: keep one (csr sums duplicates)
                E[(i, j)] = max(d, 1e-6)
        rows, cols = zip(*E)
        self.G = sp.csr_matrix((list(E.values()), (rows, cols)), shape=(N.n, N.n))
        doc = _ctplans_doc()
        self.site = {s: np.asarray(doc["sites"][s], float) for s in SITES}
        self.site_field = {s: self.field(*self.site[s]) for s in SITES}

    def field(self, x, y, z):
        from scipy.sparse.csgraph import dijkstra
        a = self.N.find(x, y, z)
        d0 = float(np.hypot(self.N.c[a, 0] - x, self.N.c[a, 1] - y))
        return dijkstra(self.G, directed=False, indices=a) + d0


def on_site_codes(N, area, pos):
    """[S, 10] 0 / 1 (A) / 2 (B): nav place BombsiteX of his area and inside the map.json outline (tplan.js onSite)."""
    P = _polys()
    out = np.zeros(area.shape, np.int8)
    names = np.array(N.place + [""], dtype=object)
    pl = names[np.where(area >= 0, area, len(N.place))]
    for k, s in enumerate(SITES):
        m = pl == "Bombsite" + s
        if m.any():
            ins = P[s].contains_points(pos[m][:, :2])
            idx = np.argwhere(m)[ins]
            out[idx[:, 0], idx[:, 1]] = k + 1
    return out


def t_plan(r, F, code):
    """The T team's plan of one round: dict(site, t_entry, t_left) or None (no T stepped onto a site)."""
    S, t = r["S"], r["t"]
    isT = r["team"] == "T"
    alive = r["alive"]
    plant_s = int(round(r["plant"]["t"] * 4)) if r["plant"] else S
    first = {}
    for k, s in enumerate(SITES):
        hit = (code == k + 1) & alive & isT[None, :]
        rows = np.flatnonzero(hit.any(1))
        first[s] = int(rows[0]) if len(rows) else None
    if r["plant"]:
        tgt = r["plant"]["site"]
        if first[tgt] is None:
            return None
    else:
        cand = [(v, s) for s, v in first.items() if v is not None]
        if not cand:
            return None
        tgt = min(cand)[1]
    sc = first[tgt]
    if sc > plant_s:
        return None
    k = SITES.index(tgt) + 1
    # each T's way onto the site: to his own first position on the target site, else the site centre
    spd = _weapon_speed()
    L = np.full((S, 10), np.inf)
    for j in np.flatnonzero(isT):
        on = np.flatnonzero((code[:, j] == k) & alive[:, j])
        fld = F.field(*r["pos"][on[0], j]) if len(on) else F.site_field[tgt]
        ar = r["area"][:, j]
        d = np.where(ar >= 0, fld[np.clip(ar, 0, None)], np.inf)
        v = np.array([spd.get(int(wid), 250.0) for wid in r["weapon"][:, j]])
        L[:, j] = np.where(alive[:, j], d / np.maximum(v, 1.0), np.inf)
    lead = L.min(1)
    ok = np.flatnonzero(np.isfinite(lead[:sc + 1]) & (t[:sc + 1] + lead[:sc + 1] >= t[sc] - 1e-9))
    sl = int(ok[0]) if len(ok) else sc
    return dict(site=tgt, s_entry=sc, t_entry=float(t[sc]), s_left=sl, t_left=float(t[sl]), plant_s=plant_s)


def ct_rotations(r, tracks):
    """Per CT: [(site, s_start, s_end)] with the build_ctplans rotation event; s_end = first sample at the site
    (path distance < r_at) or his death, at most win_s after the start."""
    from cs2bot.stats import build_ctplans as BC
    out = {}
    win = int(BC.ROT_WIN * 4)
    for j, tr in tracks.items():
        rows = []
        for x in tr["rots"]:
            if x is None:
                continue
            site, s0 = x
            d = r["dA"][:, j] if site == "A" else r["dB"][:, j]
            end = min(r["S"], s0 + 1 + win)
            s1 = end
            for u in range(s0 + 1, end):
                if not r["alive"][u, j]:
                    s1 = u
                    break
                if np.isfinite(d[u]) and d[u] < BC.R_AT:
                    s1 = u
                    break
            rows.append((site, s0, s1))
        out[j] = rows
    return out


def round_facts(r, N, F) -> dict:
    """Raw plan facts [S, 10] per sample and player of one 4 Hz round record (ctplans_extract cache)."""
    from cs2bot.stats import build_ctplans as BC
    S, t = r["S"], r["t"]
    code = on_site_codes(N, r["area"], r["pos"])
    plant_s = int(round(r["plant"]["t"] * 4)) if r["plant"] else S
    pre = (np.arange(S) < plant_s)[:, None]
    isT = (r["team"] == "T")[None, :]
    out = {k: np.zeros((S, 10), np.float32) for k in FIELDS}
    out["T_to_entry"][:] = np.inf
    TP = t_plan(r, F, code)
    if TP is not None:
        k = SITES.index(TP["site"]) + 1
        fld = F.site_field[TP["site"]]
        ar = r["area"]
        dist = np.where(ar >= 0, fld[np.clip(ar, 0, None)], 3000.0)
        tt = t[:, None]
        m = pre & isT
        out["T_known"][m] = 1
        out["T_left"][m & (tt >= TP["t_left"])] = 1
        ent = m & (tt >= TP["t_entry"])
        out["T_entered"][ent] = 1
        out["T_to_entry"] = np.where(m, np.maximum(TP["t_entry"] - tt, 0.0), np.inf).astype(np.float32)
        out["T_since_entry"] = np.where(ent, tt - TP["t_entry"], 0.0).astype(np.float32)
        out["T_dist"] = np.where(m, dist, 0.0).astype(np.float32)
        out["T_on_target"] = (m & (code == k)).astype(np.float32)
    else:
        # no T stepped onto a site: the plan is unknown; distance to the nearer site
        ar = r["area"]
        dist = np.minimum(*(np.where(ar >= 0, F.site_field[s][np.clip(ar, 0, None)], 3000.0) for s in SITES))
        out["T_dist"] = np.where(pre & isT, dist, 0.0).astype(np.float32)
    # CT rotations (build_ctplans.prep needs dA / dB / hold; tracks gives the rotation events)
    if "dA" not in r:
        BC.prep([r], N, {s: F.site_field[s] for s in SITES})
    rots = ct_rotations(r, BC.tracks(r))
    for j, rows in rots.items():
        for site, s0, s1 in rows:
            fld = F.site_field[site]
            for u in range(s0, min(s1, plant_s)):
                if not r["alive"][u, j]:
                    break
                out["CT_rot"][u, j] = 1
                out["CT_rot_since"][u, j] = t[u] - t[s0]
                a = r["area"][u, j]
                out["CT_rot_dist"][u, j] = fld[a] if a >= 0 else 3000.0
    out["_plan"] = TP
    out["_rots"] = rots
    # holding an area (the plan layers' hold rule: every position within +-2 s within 150 u; T route holds, CT stations):
    # what the plan says at that moment on the pro's own round (the gate study's plan proxy; not a model input)
    out["_hold"] = r["hold"].copy()
    return out
