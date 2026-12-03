"""Who saw / heard what, and what a team remembers about its enemies.

Mirrors web/js/brain/knowledge.js exactly (same constants from constants.py, same rules):

seen(observer, target): both alive; the observer is not flash-blinded (is_blind: remaining blind time > BLIND_SEE_FRAC x
  the flash's total and the total >= BLIND_MIN_S, the simulator's rule); some body point of the target (z + 64/40/12 standing, z + 46/30/12
  ducking) is inside the observer's camera frustum (pinhole camera, tan half-angles 4/3 horizontally and
  3/4 vertically, pitch > 0 looks down) with a segment from the observer's eye (z + 64, or z + 46 when
  ducking) to that point that is clear of static geometry; AND none of the eye->body-point segments passes
  within 144 u of an active smoke centre (a smoke touching any part of the body blocks, as the dataset's
  `smoke_possible` does; this matched visibility.parquet best, see docs/BRAIN.md).

Sounds: a shot is heard by a listener within SHOT_RADIUS (SHOT_RADIUS_SUPPRESSED for M4A1-S / USP-S);
  footsteps are produced by a grounded player moving horizontally faster than WALK_FRAC x his weapon's
  max speed and are heard within STEP_RADIUS. Distances are 3D from the listener's feet.

TeamMemory (team-shared, pros call everything out): per enemy the last known position, the time of that
  info, its source (seen > heard > none) and whether the enemy is known dead (kill feed), plus the enemy
  alive count (scoreboard). Update rule, per call:
    1. every enemy: dead = not alive; seen_by = []
    2. for [o, e] in seenPairs: o alive own player, e alive enemy -> pos = true pos, t = now, source = seen,
       seen_by += [o]
    3. for each sound (in list order) from an alive enemy not seen in this update: if an alive own player
       is within its radius -> pos = sound pos, t = now, source = heard (later sounds overwrite earlier)
    4. enemies_alive = number of alive enemies
  An enemy with no info yet sits at its team's spawn centroid with t = time of the first update.
"""
from __future__ import annotations

import math

import numpy as np

from . import constants as C

# ----------------------------------------------------------------------------- geometry helpers


def eye_z(ducking) -> np.ndarray:
    return np.where(np.asarray(ducking), C.EYE_DUCK, C.EYE_STAND)


def body_offsets(ducking) -> np.ndarray:
    """[..., 3] z offsets of the target body points."""
    d = np.asarray(ducking)[..., None]
    return np.where(d, np.array(C.BODY_Z_DUCK), np.array(C.BODY_Z_STAND))


def in_frustum(eye, yaw_deg, pitch_deg, pt) -> np.ndarray:
    """Vectorised pinhole frustum test. eye/pt [..., 3], yaw/pitch [...] in degrees."""
    yaw = np.radians(np.asarray(yaw_deg, dtype=np.float64))
    pit = np.radians(np.asarray(pitch_deg, dtype=np.float64))
    d = np.asarray(pt, dtype=np.float64) - np.asarray(eye, dtype=np.float64)
    cp, sp, cy, sy = np.cos(pit), np.sin(pit), np.cos(yaw), np.sin(yaw)
    fw = d[..., 0] * cp * cy + d[..., 1] * cp * sy - d[..., 2] * sp
    rt = d[..., 0] * sy - d[..., 1] * cy
    up = d[..., 0] * sp * cy + d[..., 1] * sp * sy + d[..., 2] * cp
    return (fw > 0) & (np.abs(rt) <= C.FOV_TAN_H * fw) & (np.abs(up) <= C.FOV_TAN_V * fw)


def smoke_blocked(a, b, smokes) -> np.ndarray:
    """a, b [..., 3]; smokes [S, 3]. True where segment a->b passes within SMOKE_RADIUS of a smoke centre."""
    a = np.asarray(a, dtype=np.float64)
    b = np.asarray(b, dtype=np.float64)
    out = np.zeros(a.shape[:-1], dtype=bool)
    if smokes is None or len(smokes) == 0:
        return out
    ab = b - a
    L2 = np.maximum((ab * ab).sum(-1), 1e-12)
    for s in np.asarray(smokes, dtype=np.float64).reshape(-1, 3):
        t = np.clip(((s - a) * ab).sum(-1) / L2, 0.0, 1.0)
        q = a + t[..., None] * ab - s
        out |= (q * q).sum(-1) < C.SMOKE_RADIUS * C.SMOKE_RADIUS
    return out


_VC = None


def visibility_checker():
    """awpy VisibilityChecker for de_dust2 / awpy-data 2000951 (cached)."""
    global _VC
    if _VC is None:
        from cs2bot import paths
        paths.set_awpy_env()
        from awpy import VisibilityChecker
        _VC = VisibilityChecker("de_dust2", version=2000951)
    return _VC


def los_many(a, b, threads: int = 2) -> np.ndarray:
    a = np.ascontiguousarray(np.asarray(a, dtype=np.float64).reshape(-1, 3))
    b = np.ascontiguousarray(np.asarray(b, dtype=np.float64).reshape(-1, 3))
    if len(a) == 0:
        return np.zeros(0, dtype=bool)
    return visibility_checker().is_visible_many(a, b, threads=threads).to_numpy().astype(bool)


def is_blind(flash_remaining, flash_total):
    """A flash-blinded player sees nobody: remaining > BLIND_SEE_FRAC x total and total >= BLIND_MIN_S (vectorised)."""
    f = np.asarray(flash_remaining, dtype=np.float64)
    tot = np.asarray(flash_total, dtype=np.float64)
    return (f > 0) & (tot >= C.BLIND_MIN_S) & (f > C.BLIND_SEE_FRAC * tot)


# ----------------------------------------------------------------------------- scalar API (mirrors JS)


def seen(obs: dict, tgt: dict, los_fn=None, smokes=()) -> bool:
    """obs/tgt are CONTRACTS world players (`flash` = remaining blind s, `flash_total` = that flash's total, optional).
    los_fn(ax,ay,az,bx,by,bz)->bool (default awpy)."""
    if not obs["alive"] or not tgt["alive"]:
        return False
    if bool(is_blind(obs.get("flash", 0.0) or 0.0, obs.get("flash_total", 0.0) or 0.0)):
        return False
    ez = obs["z"] + (C.EYE_DUCK if obs["ducking"] else C.EYE_STAND)
    offs = C.BODY_Z_DUCK if tgt["ducking"] else C.BODY_Z_STAND
    eye = (obs["x"], obs["y"], ez)
    pts = [(tgt["x"], tgt["y"], tgt["z"] + oz) for oz in offs]
    if smokes is not None and len(smokes) and any(bool(smoke_blocked(eye, pt, smokes)) for pt in pts):
        return False
    for pt in pts:
        if not bool(in_frustum(eye, obs["yaw"], obs["pitch"], pt)):
            continue
        ok = los_fn(*eye, *pt) if los_fn is not None else bool(visibility_checker().is_visible(eye, pt))
        if ok:
            return True
    return False


def seen_pairs(world: dict, los_fn=None, smokes=()) -> list[list[int]]:
    ps = world["players"]
    out = []
    for o in ps:
        for e in ps:
            if o["team"] != e["team"] and seen(o, e, los_fn, smokes):
                out.append([o["pid"], e["pid"]])
    return out


def max_speed(weapon_id: int) -> float:
    w = C.weapons().get(str(int(weapon_id)))
    return float(w["max_speed"]) if w and w.get("max_speed") else C.STEP_DEFAULT_MAX_SPEED


def is_grounded(p: dict) -> bool:
    if "grounded" in p and p["grounded"] is not None:
        return bool(p["grounded"])
    return abs(p.get("vz", 0.0)) < C.GROUNDED_VZ


def makes_footsteps(p: dict) -> bool:
    return bool(p["alive"]) and is_grounded(p) and math.hypot(p["vx"], p["vy"]) > C.WALK_FRAC * max_speed(p["weapon_id"])


def footstep_sounds(world: dict) -> list[dict]:
    return [dict(pid=p["pid"], x=p["x"], y=p["y"], z=p["z"], kind="step") for p in world["players"] if makes_footsteps(p)]


def is_shot_weapon(weapon_id: int) -> bool:
    w = C.weapons().get(str(int(weapon_id)))
    return bool(w) and w["category"] in C.SHOT_CATEGORIES


def sound_radius(sound: dict, shooter: dict | None) -> float:
    if sound["kind"] == "shot":
        if shooter is not None and int(shooter["weapon_id"]) in C.SUPPRESSED_IDS:
            return C.SHOT_RADIUS_SUPPRESSED
        return C.SHOT_RADIUS
    return C.STEP_RADIUS


class TeamMemory:
    """Sequential knowledge of one team (identical rules to knowledge.js TeamMemory).

    Two layers (docs/BRAIN.md "Knowledge model"):
      direct  per own player: what HE saw or heard himself, known to him at once;
      called  the team's shared knowledge: an observation by any teammate reaches the team CALL_DELAY_S seconds
              later (the measured callout delay, cs2bot/stats/build_comms.py). `enemies` holds this layer, plus the
              kill-feed `dead` flag and `seen_by` (the own players who see the enemy now, i.e. their direct sight).
    `view(pid)` merges both for one player (the newer information wins, direct on a tie). Damage the team dealt is
    known to the shooter at once and to the team after the same delay (`known_hp`). Teammates' state is read from
    the world (HUD / scoreboard); the enemy alive count is the scoreboard (instant).
    """

    def __init__(self, side: str, call_delay: float | None = None):
        self.side = side
        self.delay = C.CALL_DELAY_S if call_delay is None else float(call_delay)
        self.enemies: dict[int, dict] = {}
        self.direct: dict[int, dict[int, dict]] = {}      # own pid -> enemy pid -> {x, y, z, t, source}
        self.pending: list[dict] = []                     # observations not yet called (time order)
        self.dmg_pending: list[dict] = []                 # damage not yet called {t, obs, pid, dmg}
        self.enemies_alive = 0
        self.t = None

    def _entry(self, p, t):
        if p["pid"] not in self.enemies:
            sx, sy, sz = C.SPAWN_CENTROID[p["team"]]
            self.enemies[p["pid"]] = dict(pid=p["pid"], x=sx, y=sy, z=sz, t=t, source="none", dead=False, seen_by=[], dmg=0.0)
        return self.enemies[p["pid"]]

    def update(self, world: dict, seen_pairs_list, sounds, hurts=()) -> "TeamMemory":
        """hurts: [{attacker, victim, dmg}] health damage dealt since the last update (dmg capped at the victim's HP)."""
        t = world["t"]
        self.t = t
        byid = {p["pid"]: p for p in world["players"]}
        own = {p["pid"] for p in world["players"] if p["team"] == self.side}
        for p in world["players"]:
            if p["team"] != self.side:
                e = self._entry(p, t)
                e["dead"] = not p["alive"]
                e["seen_by"] = []
        team_obs: dict[int, dict] = {}
        for o, tg in seen_pairs_list:
            po, pt = byid.get(o), byid.get(tg)
            if po is None or pt is None or o not in own or tg in own or not po["alive"] or not pt["alive"]:
                continue
            e = self.enemies[tg]
            e["seen_by"].append(o)
            obs = dict(x=pt["x"], y=pt["y"], z=pt["z"], t=t, source="seen")
            self.direct.setdefault(o, {})[tg] = dict(obs)
            team_obs[tg] = obs
        listeners = [p for p in world["players"] if p["team"] == self.side and p["alive"]]
        for s in sounds:
            src = byid.get(s["pid"])
            if src is None or s["pid"] in own or not src["alive"]:
                continue
            e = self.enemies[s["pid"]]
            r2 = sound_radius(s, src) ** 2
            heard = False
            for q in listeners:
                if (q["x"] - s["x"]) ** 2 + (q["y"] - s["y"]) ** 2 + (q["z"] - s["z"]) ** 2 <= r2:
                    heard = True
                    if q["pid"] not in e["seen_by"]:
                        self.direct.setdefault(q["pid"], {})[s["pid"]] = dict(x=s["x"], y=s["y"], z=s["z"], t=t, source="heard")
            if heard and not e["seen_by"]:
                team_obs[s["pid"]] = dict(x=s["x"], y=s["y"], z=s["z"], t=t, source="heard")
        for pid in sorted(team_obs):
            self.pending.append(dict(team_obs[pid], pid=pid))
        for h in hurts:
            a, v = h["attacker"], h["victim"]
            if a in own and v in self.enemies and v not in own and h["dmg"] > 0:
                self.dmg_pending.append(dict(t=t, obs=a, pid=v, dmg=float(h["dmg"])))
        # calls arrive after the delay (records are in time order)
        lim = t - self.delay + 1e-6
        n = 0
        while n < len(self.pending) and self.pending[n]["t"] <= lim:
            r = self.pending[n]
            self.enemies[r["pid"]].update(x=r["x"], y=r["y"], z=r["z"], t=r["t"], source=r["source"])
            n += 1
        del self.pending[:n]
        n = 0
        while n < len(self.dmg_pending) and self.dmg_pending[n]["t"] <= lim:
            r = self.dmg_pending[n]
            self.enemies[r["pid"]]["dmg"] += r["dmg"]
            n += 1
        del self.dmg_pending[:n]
        self.enemies_alive = sum(1 for p in world["players"] if p["team"] != self.side and p["alive"])
        return self

    def view(self, pid: int) -> dict:
        """What player `pid` knows about each enemy: {enemy pid: {pid, x, y, z, t, source, dead, seen_now, via, hp}}."""
        d = self.direct.get(pid, {})
        out = {}
        for ep, e in self.enemies.items():
            q = d.get(ep)
            src = q if (q is not None and q["t"] >= e["t"]) else e
            out[ep] = dict(pid=ep, x=src["x"], y=src["y"], z=src["z"], t=src["t"], source=src["source"], dead=e["dead"],
                           seen_now=pid in e["seen_by"], via=("self" if src is q else "team"), hp=self.known_hp(ep, pid))
        return out

    def known_hp(self, enemy_pid: int, viewer: int | None = None) -> float:
        """100 minus the damage the team dealt to the enemy that this viewer knows of (min 1)."""
        e = self.enemies.get(enemy_pid)
        dmg = e["dmg"] if e else 0.0
        if viewer is not None:
            dmg += sum(r["dmg"] for r in self.dmg_pending if r["pid"] == enemy_pid and r["obs"] == viewer)
        return max(1.0, 100.0 - dmg)

    def snapshot(self) -> dict:
        direct = [dict(obs=o, pid=ep, **{k: q[k] for k in ("x", "y", "z", "t", "source")})
                  for o in sorted(self.direct) for ep, q in sorted(self.direct[o].items())]
        pend = {}
        for r in self.dmg_pending:
            pend[(r["obs"], r["pid"])] = pend.get((r["obs"], r["pid"]), 0.0) + r["dmg"]
        return dict(side=self.side, t=self.t, enemies_alive=self.enemies_alive, call_delay=self.delay,
                    enemies=[dict(e, seen_by=sorted(e["seen_by"])) for _, e in sorted(self.enemies.items())],
                    direct=direct, dmg_pending=[dict(obs=o, pid=ep, dmg=v) for (o, ep), v in sorted(pend.items())])

    @classmethod
    def from_snapshot(cls, snap: dict) -> "TeamMemory":
        """Rebuild from a snapshot (calls still in flight are not part of a snapshot, except own pending damage)."""
        m = cls(snap["side"], snap.get("call_delay"))
        m.t = snap.get("t")
        m.enemies_alive = snap["enemies_alive"]
        for e in snap["enemies"]:
            m.enemies[e["pid"]] = dict(e, seen_by=list(e["seen_by"]), dmg=float(e.get("dmg", 0.0)))
        for q in snap.get("direct", []):
            m.direct.setdefault(q["obs"], {})[q["pid"]] = {k: q[k] for k in ("x", "y", "z", "t", "source")}
        for r in snap.get("dmg_pending", []):
            m.dmg_pending.append(dict(t=m.t, obs=r["obs"], pid=r["pid"], dmg=float(r["dmg"])))
        return m


def snapshot_view(snap: dict, pid: int) -> dict:
    """TeamMemory.view() computed from a snapshot (features use this): enemy pid -> view entry."""
    d = {q["pid"]: q for q in snap.get("direct", []) if q["obs"] == pid}
    pend = {r["pid"]: r["dmg"] for r in snap.get("dmg_pending", []) if r["obs"] == pid}
    out = {}
    for e in snap["enemies"]:
        q = d.get(e["pid"])
        src = q if (q is not None and q["t"] >= e["t"]) else e
        dmg = float(e.get("dmg", 0.0)) + float(pend.get(e["pid"], 0.0))
        out[e["pid"]] = dict(pid=e["pid"], x=src["x"], y=src["y"], z=src["z"], t=src["t"], source=src["source"],
                             dead=e["dead"], seen_now=pid in e["seen_by"], via=("self" if src is q else "team"),
                             hp=max(1.0, 100.0 - dmg))
    return out


# ----------------------------------------------------------------------------- vectorised (dataset)


def round_knowledge(rd, step: int | None = None, threads: int = 2) -> dict:
    """Knowledge for every knowledge step of a round (tick index i = k * step, step = 64 / KNOWLEDGE_HZ).

    Returns dict with
      idx [K] tick indices; seen [K, 10, 10] (observer, target); los [K, 10, 10] (clear eye->body segment,
      smoke-aware, FOV ignored; used by the peek label); sounds: list per step of sound dicts (shots in
      tick order then footsteps) with player *indices* in 'j'; heard [K, 2(side T/CT), 10] whether the side
      heard player j at that step (sound rule), heard_pos [K, 2, 10, 3].
    """
    step = step or (C.TICK_RATE // C.KNOWLEDGE_HZ)
    a = rd.a
    idx = np.arange(0, rd.n, step)
    K = len(idx)
    P = np.stack([a["pos_x"], a["pos_y"], a["pos_z"]], -1)[idx]          # [K,10,3]
    alive = a["player_alive"][idx]
    duck = a["ducking"][idx]
    yaw, pit = a["yaw"][idx].astype(np.float64), a["pitch"][idx].astype(np.float64)
    team = rd.team
    enemy = team[:, None] != team[None, :]                                # [10,10] observer, target
    eye = P.copy()
    eye[..., 2] += eye_z(duck)
    offs = body_offsets(duck)                                            # [K,10,3]
    k_i, o_i, e_i = np.nonzero(alive[:, :, None] & alive[:, None, :] & enemy[None])
    seen = np.zeros((K, 10, 10), dtype=bool)
    los = np.zeros((K, 10, 10), dtype=bool)
    fov = np.zeros((K, 10, 10), dtype=bool)
    los_static = np.zeros((K, 10, 10), dtype=bool)
    if len(k_i):
        A = eye[k_i, o_i]                                                 # [M,3]
        B = P[k_i, e_i][:, None, :].repeat(3, 1)
        B[..., 2] += offs[k_i, e_i]                                      # [M,3,3]
        fr = in_frustum(A[:, None, :], yaw[k_i, o_i][:, None], pit[k_i, o_i][:, None], B)  # [M,3]
        clear = los_many(np.repeat(A, 3, axis=0), B.reshape(-1, 3), threads=threads).reshape(-1, 3)
        # smokes per step
        ticks = rd.start_tick + idx
        sm = np.zeros_like(clear)
        if rd.smokes:
            for s in rd.smokes:
                x, y, z, t0, t1 = s
                act = (ticks[k_i] >= t0) & (ticks[k_i] < t1)
                if act.any():
                    sm[act] |= smoke_blocked(A[act][:, None, :].repeat(3, 1), B[act], np.array([[x, y, z]]))
        smoked = sm.any(1)
        # a flash-blinded observer sees nobody (the simulator's rule; los and fov stay geometric)
        blind = is_blind(a["flash"][idx], a["flash_duration"][idx])[k_i, o_i]
        los[k_i, o_i, e_i] = clear.any(1) & ~smoked
        seen[k_i, o_i, e_i] = (clear & fr).any(1) & ~smoked & ~blind
        fov[k_i, o_i, e_i] = fr.any(1)
        los_static[k_i, o_i, e_i] = clear.any(1)
    # ---- sounds
    wid = a["active_weapon_id"]
    ms = np.vectorize(max_speed, otypes=[np.float64])(np.unique(wid))
    ms_map = dict(zip(np.unique(wid).tolist(), ms.tolist()))
    maxsp = np.vectorize(lambda w: ms_map[w], otypes=[np.float64])(wid[idx])
    spd = np.hypot(a["vel_x"][idx], a["vel_y"][idx])
    step_mask = alive & a["grounded"][idx] & (spd > C.WALK_FRAC * maxsp)
    ticks = rd.start_tick + idx
    shots = sorted(rd.shots)
    sounds = []
    si = 0
    Pall = np.stack([a["pos_x"], a["pos_y"], a["pos_z"]], -1)
    for k in range(K):
        lst = []
        while si < len(shots) and shots[si][0] <= ticks[k]:
            tk, j = shots[si]
            ti = tk - rd.start_tick
            if ti >= 0:
                p = Pall[ti, j]
                lst.append(dict(j=int(j), x=float(p[0]), y=float(p[1]), z=float(p[2]), kind="shot",
                                weapon_id=int(wid[ti, j])))
            si += 1
        for j in np.nonzero(step_mask[k])[0]:
            p = P[k, j]
            lst.append(dict(j=int(j), x=float(p[0]), y=float(p[1]), z=float(p[2]), kind="step"))
        sounds.append(lst)
    heard, heard_pos = side_hearing(rd, idx, alive, P, sounds)
    return dict(idx=idx, seen=seen, los=los, fov=fov, los_static=los_static, sounds=sounds, heard=heard, heard_pos=heard_pos,
                alive=alive, P=P, hurts=step_hurts(rd, idx))


def _sound_r(s, wid_k_j) -> float:
    if s["kind"] == "shot":
        return C.SHOT_RADIUS_SUPPRESSED if int(wid_k_j) in C.SUPPRESSED_IDS else C.SHOT_RADIUS
    return C.STEP_RADIUS


def side_hearing(rd, idx, alive, P, sounds):
    """heard [K, 2(side T/CT), 10]: the side heard player j at step k (some living listener of the side within the
    sound's radius); heard_pos [K, 2, 10, 3] the position of the last such sound in list order."""
    K_ = len(idx)
    team = rd.team
    wid = rd.a["active_weapon_id"]
    heard = np.zeros((K_, 2, 10), dtype=bool)
    heard_pos = np.zeros((K_, 2, 10, 3))
    for k in range(K_):
        for s in sounds[k]:
            j = s["j"]
            if not alive[k, j]:
                continue
            r = _sound_r(s, wid[idx[k], j])
            sp = np.array([s["x"], s["y"], s["z"]])
            for si_, side in enumerate(("T", "CT")):
                if team[j] == side:
                    continue
                lis = (team == side) & alive[k]
                if not lis.any():
                    continue
                d2 = ((P[k, lis] - sp) ** 2).sum(-1)
                if (d2 <= r * r).any():
                    heard[k, si_, j] = True
                    heard_pos[k, si_, j] = sp
    return heard, heard_pos


def listener_hearing(rd, kn: dict):
    """Per-listener hearing: heard_by [K, 10(listener), 10(source)] = living listener o is within the radius of a
    sound of living enemy j at step k; heard_by_pos [K, 10, 10, 3] = position of the last such sound (list order)."""
    idx, alive, P, sounds = kn["idx"], kn["alive"], kn["P"], kn["sounds"]
    K_ = len(idx)
    team = rd.team
    wid = rd.a["active_weapon_id"]
    hb = np.zeros((K_, 10, 10), dtype=bool)
    hp = np.zeros((K_, 10, 10, 3))
    for k in range(K_):
        for s in sounds[k]:
            j = s["j"]
            if not alive[k, j]:
                continue
            r = _sound_r(s, wid[idx[k], j])
            sp = np.array([s["x"], s["y"], s["z"]])
            lis = (team != team[j]) & alive[k]
            d2 = ((P[k] - sp) ** 2).sum(-1)
            ok = lis & (d2 <= r * r)
            if ok.any():
                hb[k, ok, j] = True
                hp[k, ok, j] = sp
    return hb, hp


def step_hurts(rd, idx) -> list:
    """Health damage between opposite teams per knowledge step: [[(attacker j, victim j, dmg)], ...]. A hurt is
    delivered at the first step whose tick is >= its tick (as shots are); dmg is capped at the victim's health."""
    ticks = rd.start_tick + np.asarray(idx)
    out = [[] for _ in range(len(idx))]
    for tk, a, v, dmg in sorted(getattr(rd, "hurts", None) or []):
        k = int(np.searchsorted(ticks, tk, side="left"))
        if 0 <= k < len(idx):
            out[k].append((int(a), int(v), float(dmg)))
    return out


def round_memory(rd, kn: dict, side: str, call_delay: float | None = None) -> dict:
    """Forward-filled knowledge of `side` at every knowledge step (same result as TeamMemory.update called with that
    step's seen pairs, sounds and hurts).

    Returns arrays over enemy slots (enemies of `side` sorted by pid) and own slots (sorted by pid):
      called layer: pos [K,5,3], t [K,5], source [K,5], dmg [K,5] (damage known to the team);
      dead [K,5], seen_by [K, 5(own), 5(enemy)], enemies_alive [K];
      direct layer: d_pos [K,5o,5e,3], d_t [K,5o,5e], d_src [K,5o,5e] (0 = never perceived by him),
      dmg_pend [K,5o,5e] (his own damage not yet called);
      own_j [5], enemy_j [5] (player indices), tnow [K], delay_steps.
    The delay must be a multiple of 1 / KNOWLEDGE_HZ (it is: constants.CALL_DELAY_S).
    """
    delay = C.CALL_DELAY_S if call_delay is None else float(call_delay)
    m = int(round(delay * C.KNOWLEDGE_HZ))
    assert abs(m / C.KNOWLEDGE_HZ - delay) < 1e-9, "call delay must be a multiple of the knowledge step"
    idx = kn["idx"]
    K = len(idx)
    own_j = np.nonzero(rd.team == side)[0]
    en_j = np.nonzero(rd.team != side)[0]
    alive = kn["alive"]
    si = 0 if side == "T" else 1
    t = idx / C.TICK_RATE
    seen_oe = kn["seen"][:, own_j][:, :, en_j] & alive[:, own_j][:, :, None]   # [K,5o,5e]
    seen_team = seen_oe.any(1)                                                 # [K,5e]
    heard = kn["heard"][:, si][:, en_j] & ~seen_team
    src = np.where(seen_team, C.SOURCE_SEEN, np.where(heard, C.SOURCE_HEARD, C.SOURCE_NONE))
    pos_info = np.where(seen_team[..., None], kn["P"][:, en_j], kn["heard_pos"][:, si][:, en_j])
    has = src > 0
    last = np.where(has, np.arange(K)[:, None], -1)
    last = np.maximum.accumulate(last, axis=0)                                  # [K,5e] union, instant
    lastc = np.full_like(last, -1)                                              # called = union m steps ago
    if m < K:
        lastc[m:] = last[:K - m]
    e_team = rd.team[en_j[0]]
    spawn = np.array(C.SPAWN_CENTROID[e_team])
    li = np.clip(lastc, 0, None)
    cols = np.arange(len(en_j))[None, :]
    pos = np.where((lastc >= 0)[..., None], pos_info[li, cols], spawn)
    tt = np.where(lastc >= 0, t[li], t[0])
    source = np.where(lastc >= 0, src[li, cols], C.SOURCE_NONE)
    dead = ~alive[:, en_j]
    # ---- direct layer (per own player)
    if "heard_by" not in kn:
        kn["heard_by"], kn["heard_by_pos"] = listener_hearing(rd, kn)
    hb = kn["heard_by"][:, own_j][:, :, en_j] & ~seen_oe
    d_src_now = np.where(seen_oe, C.SOURCE_SEEN, np.where(hb, C.SOURCE_HEARD, C.SOURCE_NONE))   # [K,5o,5e]
    d_pos_now = np.where(seen_oe[..., None], kn["P"][:, en_j][:, None, :, :],
                         kn["heard_by_pos"][:, own_j][:, :, en_j])
    dl = np.where(d_src_now > 0, np.arange(K)[:, None, None], -1)
    dl = np.maximum.accumulate(dl, axis=0)
    dli = np.clip(dl, 0, None)
    oo = np.arange(len(own_j))[None, :, None]
    ee = np.arange(len(en_j))[None, None, :]
    d_pos = np.where((dl >= 0)[..., None], d_pos_now[dli, oo, ee], 0.0)
    d_t = np.where(dl >= 0, t[dli], -1.0)
    d_src = np.where(dl >= 0, d_src_now[dli, oo, ee], C.SOURCE_NONE)
    # ---- damage
    if "hurts" not in kn:
        kn["hurts"] = step_hurts(rd, idx)
    jo = {j: s for s, j in enumerate(own_j)}
    je = {j: s for s, j in enumerate(en_j)}
    dstep = np.zeros((K, len(own_j), len(en_j)))
    for k, lst in enumerate(kn["hurts"]):
        for a_, v_, dmg in lst:
            if a_ in jo and v_ in je and dmg > 0:
                dstep[k, jo[a_], je[v_]] += dmg
    cum = np.cumsum(dstep, axis=0)                                              # [K,5o,5e]
    cumc = np.zeros_like(cum)
    if m < K:
        cumc[m:] = cum[:K - m]
    dmg = cumc.sum(1)                                                           # called
    dmg_pend = cum - cumc
    return dict(pos=pos, t=tt, source=source, dead=dead, seen_by=seen_oe, enemies_alive=alive[:, en_j].sum(1),
                dmg=dmg, d_pos=d_pos, d_t=d_t, d_src=d_src, dmg_pend=dmg_pend,
                own_j=own_j, enemy_j=en_j, tnow=t, delay_steps=m, delay=delay)


def memory_view_arrays(mem: dict):
    """Per own player view (direct if newer than the called layer, else called): pos [K,5o,5e,3], t [K,5o,5e],
    source [K,5o,5e], hp [K,5o,5e] (known HP: 100 - called damage - his pending damage, min 1)."""
    use_d = (mem["d_src"] > 0) & (mem["d_t"] >= mem["t"][:, None, :])
    pos = np.where(use_d[..., None], mem["d_pos"], mem["pos"][:, None, :, :])
    t = np.where(use_d, mem["d_t"], mem["t"][:, None, :])
    src = np.where(use_d, mem["d_src"], mem["source"][:, None, :])
    hp = np.maximum(1.0, 100.0 - (mem["dmg"][:, None, :] + mem["dmg_pend"]))
    return pos, t, src, hp


def memory_snapshot(rd, mem: dict, k: int, side: str) -> dict:
    """JSON snapshot (TeamMemory.snapshot format) of the forward-filled memory at knowledge step k."""
    enemies = []
    for s, j in enumerate(mem["enemy_j"]):
        enemies.append(dict(pid=int(rd.pids[j]), x=float(mem["pos"][k, s, 0]), y=float(mem["pos"][k, s, 1]),
                            z=float(mem["pos"][k, s, 2]), t=float(mem["t"][k, s]),
                            source=C.SOURCES[int(mem["source"][k, s])], dead=bool(mem["dead"][k, s]),
                            seen_by=sorted(int(rd.pids[mem["own_j"][o]]) for o in np.nonzero(mem["seen_by"][k, :, s])[0]),
                            dmg=float(mem["dmg"][k, s])))
    direct, pend = [], []
    for o, jo in enumerate(mem["own_j"]):
        for s, je in enumerate(mem["enemy_j"]):
            if mem["d_src"][k, o, s] > 0:
                direct.append(dict(obs=int(rd.pids[jo]), pid=int(rd.pids[je]), x=float(mem["d_pos"][k, o, s, 0]),
                                   y=float(mem["d_pos"][k, o, s, 1]), z=float(mem["d_pos"][k, o, s, 2]),
                                   t=float(mem["d_t"][k, o, s]), source=C.SOURCES[int(mem["d_src"][k, o, s])]))
            if mem["dmg_pend"][k, o, s] > 0:
                pend.append(dict(obs=int(rd.pids[jo]), pid=int(rd.pids[je]), dmg=float(mem["dmg_pend"][k, o, s])))
    return dict(side=side, t=float(mem["tnow"][k]), enemies_alive=int(mem["enemies_alive"][k]), call_delay=mem["delay"],
                enemies=enemies, direct=direct, dmg_pending=pend)


def step_inputs(rd, kn: dict, k: int) -> tuple[list, list, list]:
    """seenPairs, sounds and hurts (CONTRACTS format, pids) of knowledge step k, for replaying TeamMemory."""
    pairs = [[int(rd.pids[o]), int(rd.pids[e])] for o, e in zip(*np.nonzero(kn["seen"][k]))]
    sounds = [dict(pid=int(rd.pids[s["j"]]), x=s["x"], y=s["y"], z=s["z"], kind=s["kind"]) for s in kn["sounds"][k]]
    if "hurts" not in kn:
        kn["hurts"] = step_hurts(rd, kn["idx"])
    hurts = [dict(attacker=int(rd.pids[a_]), victim=int(rd.pids[v_]), dmg=dmg) for a_, v_, dmg in kn["hurts"][k]]
    return pairs, sounds, hurts
