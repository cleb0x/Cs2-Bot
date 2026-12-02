// Shooting, hits and damage. Every number comes from weapons.json (game files) or combat.json (measured
// from pro shots); see docs/SIM.md "Combat" for the derivation of each rule.
//
//   const cb = makeCombat(weapons, combat)
//   cb.weapon(id), cb.category(id)
//   cb.hitChance({ cat, moving, dist, aimErrDeg, shotIndex })   per-shot P(hit)
//   cb.sampleHitgroup(rng, cat)                                 'head' | 'chest' | 'stomach' | 'arm' | 'leg'
//   cb.damage(weaponId, dist, hitgroup, armor, helmet)          -> { health, armor } (CS formula)
//   cb.samplePull(rng, cat, dist)                               -> { kind: 'tap'|'burst'|'spray', shots }
//   cb.reloadTime(id), cb.recoveryTime(id)

export const GUN_CATEGORIES = ['pistol', 'smg', 'rifle', 'sniper', 'shotgun', 'mg'];

// Hitgroup damage multipliers (CS2: head = weapon HeadshotMultiplier, stomach 1.25, chest/arms 1.0, legs 0.75).
export const HITGROUP_MULT = { chest: 1.0, arm: 1.0, stomach: 1.25, leg: 0.75 };
// Split of non-head hits over body parts. Assumption (no measured split in combat.json; CS2 hitbox areas
// weighted toward the torso because crosshairs sit at chest/head height): chest 45%, stomach 20%, arms 15%, legs 20%.
export const BODY_SPLIT = [['chest', 0.45], ['stomach', 0.20], ['arm', 0.15], ['leg', 0.20]];

// Reload durations in seconds. weapons.json and constants.json have no reload time, so these are community
// values for CS2 (unverified proxies, see docs/SIM.md). Fallback by category.
export const RELOAD_S = {
  ak47: 2.43, m4a1: 3.07, m4a1_silencer: 3.07, awp: 3.67, galilar: 2.98, famas: 3.3, aug: 3.77, sg556: 2.77,
  ssg08: 3.7, glock: 2.27, usp_silencer: 2.17, hkp2000: 2.17, p250: 2.17, deagle: 2.2, fiveseven: 2.2, tec9: 2.5,
  elite: 3.77, cz75a: 2.7, mac10: 2.57, mp9: 2.13, mp7: 3.13, ump45: 3.5, p90: 3.37, bizon: 2.43,
};
const RELOAD_CAT = { pistol: 2.2, smg: 2.7, rifle: 2.8, sniper: 3.7, shotgun: 4.0, mg: 5.7 };

// Spray accuracy: relative accuracy of the k-th shot of a trigger pull (k = 1 first shot). Pros control the
// first shots well; deep into a spray the pattern and recoil reset dominate. The table average is preserved
// (see normalisation in hitChance), so this only redistributes hits toward the first bullets.
export function sprayFactor(k) {
  if (k <= 3) return 1;
  return Math.max(0.4, 1 - 0.07 * (k - 3));
}

export function makeCombat(weapons, combat) {
  const W = (id) => weapons[String(id)] || null;
  const cat = (id) => { const w = W(id); return w ? w.category : 'other'; };
  const hp = combat.hit_prob;
  const burst = combat.burst;

  // nearest non-null bin (moving falls back to standing x 0.6 when a category has no moving data at all)
  function tableValue(c, moving, dist) {
    const t = hp[c] || hp.rifle;
    const bins = t.bins;
    let bi = bins.length - 2;
    for (let i = 0; i + 1 < bins.length; i++) if (dist < bins[i + 1]) { bi = i; break; }
    const pick = (arr) => {
      if (!arr) return null;
      if (arr[bi] != null) return arr[bi];
      for (let d = 1; d < arr.length; d++) {
        if (bi - d >= 0 && arr[bi - d] != null) return arr[bi - d];
        if (bi + d < arr.length && arr[bi + d] != null) return arr[bi + d];
      }
      return null;
    };
    let v = moving ? pick(t.moving) : pick(t.standing);
    if (v == null && moving) { const s = pick(t.standing); v = s == null ? null : s * 0.6; }
    if (v == null) v = (hp.rifle.standing[1] || 0.25) * (moving ? 0.5 : 1);
    return v;
  }

  // pull length distribution per category: tap 1, burst 2-4 (uniform), spray 5 + geometric; the spray tail mean
  // is solved from the measured mean shots per pull: mean = tap + 3 burst + Ls spray.
  const sprayMean = {};
  for (const c of GUN_CATEGORIES) {
    const o = burst[c] && burst[c].overall;
    if (o && o.tap != null && o.mean_shots_per_run != null && o.spray > 0.001) {
      sprayMean[c] = Math.max(5.5, (o.mean_shots_per_run - o.tap - 3 * o.burst) / o.spray);
    } else sprayMean[c] = 7;
  }

  function pullShares(c, dist) {
    const b = burst[c];
    if (!b || !b.bins) return { tap: 0.34, burst: 0.3, spray: 0.36 };
    let bi = b.bins.length - 2;
    for (let i = 0; i + 1 < b.bins.length; i++) if (dist < b.bins[i + 1]) { bi = i; break; }
    let k = bi;
    if (b.tap[k] == null) { for (let d = 1; d < 5; d++) { if (k - d >= 0 && b.tap[k - d] != null) { k = k - d; break; } } }
    if (b.tap[k] == null) { const o = b.overall || {}; return { tap: o.tap ?? 0.34, burst: o.burst ?? 0.3, spray: o.spray ?? 0.36 }; }
    return { tap: b.tap[k], burst: b.burst[k], spray: b.spray[k] };
  }

  // Expected spray factor over all shots of the pull distribution at this distance (normaliser).
  const normCache = new Map();
  function sprayNorm(c, dist) {
    const key = c + ':' + Math.floor(dist / 250);
    let v = normCache.get(key);
    if (v !== undefined) return v;
    const s = pullShares(c, dist);
    let shots = 0, acc = 0;
    // tap
    shots += s.tap; acc += s.tap * sprayFactor(1);
    // burst 2..4 uniform
    for (let n = 2; n <= 4; n++) { const w = s.burst / 3; for (let k = 1; k <= n; k++) { shots += w; acc += w * sprayFactor(k); } }
    // spray 5 + geometric(mean Ls-5), truncated at 40
    const m = sprayMean[c] - 5, q = m / (m + 1);
    let pn = 1 - q;
    for (let extra = 0; extra < 36; extra++) {
      const n = 5 + extra, w = s.spray * pn;
      for (let k = 1; k <= n; k++) { shots += w; acc += w * sprayFactor(k); }
      pn *= q;
    }
    v = shots > 0 ? acc / shots : 1;
    normCache.set(key, v);
    return v;
  }

  // Aim error factor: full chance while the crosshair is on the body (target half-width + 1.5 deg slack for the
  // measured population, which had the target within a 10 deg cone), linear falloff to 0 at +6 deg beyond.
  function aimFactor(aimErrDeg, dist) {
    const half = Math.atan2(14, Math.max(dist, 1)) * 180 / Math.PI;
    const ok = half + 1.5;
    if (aimErrDeg <= ok) return 1;
    return Math.max(0, 1 - (aimErrDeg - ok) / 6);
  }

  function hitChance({ cat: c, moving, dist, aimErrDeg = 0, shotIndex = 1 }) {
    const base = tableValue(c, moving, dist);
    const spray = sprayFactor(shotIndex) / sprayNorm(c, dist);
    return Math.max(0, Math.min(0.95, base * spray * aimFactor(aimErrDeg, dist)));
  }

  function sampleHitgroup(rng, c) {
    const d = combat.hs_detail && combat.hs_detail[c];
    const head = d && d.hitgroup_head_share_of_hurts != null ? d.hitgroup_head_share_of_hurts : 0.2;
    if (rng() < head) return 'head';
    let u = rng();
    for (const [g, w] of BODY_SPLIT) { if (u < w) return g; u -= w; }
    return 'chest';
  }

  // CS damage: base x range_mod^(dist/500) x hitgroup; armor absorbs (armor_ratio / 2) with armor bonus 0.5
  // (CCSPlayer::OnTakeDamage). Head is armored only with a helmet, legs never.
  function damage(weaponId, dist, hitgroup, armor, helmet) {
    const w = W(weaponId);
    if (!w) return { health: 0, armor: 0 };
    let dmg = w.damage * Math.pow(w.range_mod, dist / 500);
    dmg *= hitgroup === 'head' ? w.hs_mult : (HITGROUP_MULT[hitgroup] ?? 1);
    let armorDmg = 0;
    const armored = armor > 0 && (hitgroup === 'head' ? helmet : hitgroup !== 'leg');
    if (armored) {
      const ratio = w.armor_ratio * 0.5, bonus = 0.5;
      let toHealth = dmg * ratio;
      let toArmor = (dmg - toHealth) * bonus;
      if (toArmor > armor) { toHealth = dmg - armor / bonus; toArmor = armor; }
      dmg = toHealth; armorDmg = toArmor;
    }
    return { health: Math.floor(dmg), armor: Math.floor(armorDmg) };
  }

  function samplePull(rng, c, dist) {
    const s = pullShares(c, dist);
    const u = rng() * (s.tap + s.burst + s.spray);
    if (u < s.tap) return { kind: 'tap', shots: 1 };
    if (u < s.tap + s.burst) return { kind: 'burst', shots: 2 + Math.floor(rng() * 3) };
    const m = sprayMean[c] - 5, q = m / (m + 1);
    let n = 5;
    while (rng() < q && n < 60) n++;
    return { kind: 'spray', shots: n };
  }

  function reloadTime(id) {
    const w = W(id);
    if (!w) return 2.5;
    return RELOAD_S[w.name] ?? RELOAD_CAT[w.category] ?? 2.5;
  }

  function recoveryTime(id) {
    const w = W(id);
    return w && w.recovery_time_stand ? w.recovery_time_stand : 0.35;
  }

  // Share of shots fired below 34% of max speed (counter-strafe discipline) by category.
  function counterStrafeShare(c) {
    const cs = combat.counter_strafe;
    const b = cs && cs.by_category && cs.by_category[c];
    return b ? b.share_under_34pct_max_speed : (cs ? cs.share_under_34pct_max_speed : 0.8);
  }

  return {
    weapon: W, category: cat, tableValue, hitChance, aimFactor, sprayNorm, sampleHitgroup, damage,
    samplePull, pullShares, sprayMean, reloadTime, recoveryTime, counterStrafeShare,
    isGun: (id) => GUN_CATEGORIES.includes(cat(id)),
  };
}
