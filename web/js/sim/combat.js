// Weapons and damage. Every number comes from weapons.json (game files) or the CS damage rules; see docs/SIM.md
// "Combat" for the derivation of each rule. Whether a shot hits, and where, is not decided here: bullets are traced
// through ballistics.js against the hitboxes (world.fire). How long a trigger pull lasts is not drawn here either: the
// body keeps the trigger down bullet by bullet with the measured continuation (aim.json pulls, body.js _trigger).
//
//   const cb = makeCombat(weapons, combat)
//   cb.weapon(id), cb.category(id)
//   cb.damage(weaponId, dist, hitgroup, armor, helmet)          -> { health, armor } (CS formula; hitgroups of ballistics.js)
//   cb.reloadTime(id), cb.recoveryTime(id)

export const GUN_CATEGORIES = ['pistol', 'smg', 'rifle', 'sniper', 'shotgun', 'mg'];

// Hitgroup damage multipliers (CS2: head = weapon HeadshotMultiplier, stomach 1.25, chest/neck/arms 1.0, legs 0.75;
// the neck multiplier is checked on pro hurts: an M4A4 neck hit at 520 u does 22 health + 4 armor, as a chest hit).
export const HITGROUP_MULT = { chest: 1.0, neck: 1.0, arm: 1.0, stomach: 1.25, leg: 0.75 };

// Reload durations in seconds. weapons.json and constants.json have no reload time, so these are community
// values for CS2 (unverified proxies, see docs/SIM.md). Fallback by category.
export const RELOAD_S = {
  ak47: 2.43, m4a1: 3.07, m4a1_silencer: 3.07, awp: 3.67, galilar: 2.98, famas: 3.3, aug: 3.77, sg556: 2.77,
  ssg08: 3.7, glock: 2.27, usp_silencer: 2.17, hkp2000: 2.17, p250: 2.17, deagle: 2.2, fiveseven: 2.2, tec9: 2.5,
  elite: 3.77, cz75a: 2.7, mac10: 2.57, mp9: 2.13, mp7: 3.13, ump45: 3.5, p90: 3.37, bizon: 2.43,
};
const RELOAD_CAT = { pistol: 2.2, smg: 2.7, rifle: 2.8, sniper: 3.7, shotgun: 4.0, mg: 5.7 };

export function makeCombat(weapons, combat) {
  const W = (id) => weapons[String(id)] || null;
  const cat = (id) => { const w = W(id); return w ? w.category : 'other'; };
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

  function reloadTime(id) {
    const w = W(id);
    if (!w) return 2.5;
    return RELOAD_S[w.name] ?? RELOAD_CAT[w.category] ?? 2.5;
  }

  function recoveryTime(id) {
    const w = W(id);
    return w && w.recovery_time_stand ? w.recovery_time_stand : 0.35;
  }

  return {
    weapon: W, category: cat, damage,
    reloadTime, recoveryTime,
    isGun: (id) => GUN_CATEGORIES.includes(cat(id)),
  };
}
