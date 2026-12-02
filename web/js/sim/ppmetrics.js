// Post-plant metrics of simulated rounds with the definitions of the pro measurement (cs2bot/stats/build_postplant.py
// pro_block; docs/SIM.md "Post-plant, retake and defuse"): the retake start (the first CT within 600 u, 2-D, of the bomb
// after the plant), defuse attempts (a CT starts defusing; completed, a tap = released within 1 s while alive and the bomb
// still planted, or interrupted) and the time left at the start of the completed ones, deaths after the plant and the
// alive counts at it, the Ts' distance to the bomb at the explosion, grenades detonating after the plant by the thrower's
// side and kind. A passive recorder (no random numbers). Used by tools/simulate.mjs (summary.postplant) and
// tools/postplant_check.mjs.

const AT_BOMB = 600, TAP_S = 1.0;

export function attachPostplantMetrics(w) {
  const R = { plant: null, start: undefined, att: [], tdist: [], post: { T: 0, CT: 0 }, throws: {} };
  const open = new Map();
  const hook = (world) => {
    if (!R.plant && world.bomb.state === 'planted') {
      R.plant = { t: world.bomb.planted_t ?? world.t, x: world.bomb.x, y: world.bomb.y, site: world.bomb.site,
        T: world.alive('T').length, CT: world.alive('CT').length };
      if (!R.plant.CT) R.start = null;
    }
    if (!R.plant) return;
    const P = R.plant;
    if (R.start === undefined && world.alive('CT').some((p) => Math.hypot(p.x - P.x, p.y - P.y) < AT_BOMB)) R.start = world.t - P.t;
    for (const p of world.players) {
      if (p.team !== 'CT') continue;
      const o = open.get(p.pid);
      if (p.defusing && !o) open.set(p.pid, { t0: world.t, left: P.t + world.rules.c4Timer - world.t, kit: !!p.has_defuser });
      else if (!p.defusing && o) {
        open.delete(p.pid);
        const kind = world.bomb.state === 'defused' ? 'done' : !p.alive ? 'died' : world.bomb.state !== 'planted' || world.over ? 'end' : world.t - o.t0 < TAP_S ? 'tap' : 'released';
        R.att.push({ ...o, kind, dur: world.t - o.t0 });
      }
    }
  };
  w.hooks.push(hook);
  return {
    finish() {
      for (const [, o] of open) R.att.push({ ...o, kind: w.bomb.state === 'defused' ? 'done' : 'end', dur: w.t - o.t0 });
      open.clear();
      if (R.plant) {
        if (w.bomb.state === 'exploded') R.tdist = w.players.filter((p) => p.team === 'T' && p.alive).map((p) => Math.hypot(p.x - R.plant.x, p.y - R.plant.y));
        for (const e of w.events || []) {
          if (e.t < R.plant.t) continue;
          if (e.type === 'kill') { const v = w.byPid.get(e.pid); if (v) R.post[v.team]++; }
          if (['smoke', 'flash', 'he', 'molotov'].includes(e.type)) { const k = `${w.byPid.get(e.pid)?.team} ${e.type}`; R.throws[k] = (R.throws[k] || 0) + 1; }
        }
      }
      return { reason: w.reason, plant: R.plant ? { t: R.plant.t - (w.t0 || 0), site: R.plant.site, T: R.plant.T, CT: R.plant.CT } : null,
        start: R.start === undefined ? null : R.start, att: R.att, tdist: R.tdist, post: R.post, throws: R.throws };
    },
  };
}

const r3 = (v) => (v == null || !Number.isFinite(v) ? null : Math.round(v * 1000) / 1000);
export function quants(a, qs = [10, 25, 50, 75, 90]) {
  const v = a.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!v.length) return null;
  return qs.map((k) => { const pos = (v.length - 1) * k / 100, lo = Math.floor(pos), hi = Math.ceil(pos); return Math.round((v[lo] + (v[hi] - v[lo]) * (pos - lo)) * 10) / 10; });
}

// the summary over rounds (postplant.json pro block layout, per planted round)
export function postplantSummary(recs) {
  const P = recs.filter((r) => r.plant);
  const nP = Math.max(1, P.length);
  const withCT = P.filter((r) => r.plant.CT > 0);
  const nC = Math.max(1, withCT.length);
  const att = P.flatMap((r) => r.att);
  const th = {};
  for (const r of P) for (const [k, v] of Object.entries(r.throws)) th[k] = (th[k] || 0) + v;
  return {
    planted_rounds: P.length,
    defused_share: r3(P.filter((r) => r.reason === 'bomb_defused').length / nP),
    attempts_per_round: r3(att.length / nP), taps_per_round: r3(att.filter((a) => a.kind === 'tap').length / nP),
    attempt_kinds: Object.fromEntries([...new Set(att.map((a) => a.kind))].sort().map((k) => [k, att.filter((a) => a.kind === k).length])),
    alive_at_plant: { T: r3(P.reduce((s, r) => s + r.plant.T, 0) / nP), CT: r3(P.reduce((s, r) => s + r.plant.CT, 0) / nP) },
    deaths_after_plant: { T: r3(P.reduce((s, r) => s + r.post.T, 0) / nP), CT: r3(P.reduce((s, r) => s + r.post.CT, 0) / nP) },
    retake_start: { ct_in_at_plant: r3(withCT.filter((r) => r.start != null && r.start <= 0.25).length / nC),
      never: r3(withCT.filter((r) => r.start == null).length / nC),
      started_later: r3(withCT.filter((r) => r.start != null && r.start > 0.25).length / nC),
      s_after_plant: quants(withCT.filter((r) => r.start != null && r.start > 0.25).map((r) => r.start)) },
    left_at_defuse_start: quants(att.filter((a) => a.kind === 'done').map((a) => a.left)),
    t_dist_at_explosion: quants(P.flatMap((r) => r.tdist)),
    throws_per_planted_round: Object.fromEntries(Object.entries(th).sort().map(([k, v]) => [k, r3(v / nP)])),
  };
}
