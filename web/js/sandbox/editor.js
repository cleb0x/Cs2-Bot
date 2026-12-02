// Scenario editing: pure functions over a scenario JSON (docs/SIM.md "Scenario schema"). No DOM, so Node can test them.
// Positions are always snapped onto the nav mesh; a point that is not near walkable space is refused.
import { clamp, clone } from './util.js';

export const MAX_PER_TEAM = 5;
export const SNAP_R = 70;            // world units: a click farther than this from walkable space is "off the map"
export const GROUPS = [['rifle', 'Rifles'], ['sniper', 'Snipers'], ['smg', 'SMGs'], ['pistol', 'Pistols']];

// weapons.json (keyed by item id) -> [{ label, items: [{ id, name }] }] for the dropdowns
export function weaponGroups(weapons, cats = GROUPS) {
  return cats.map(([cat, label]) => ({
    label, cat,
    items: Object.entries(weapons).filter(([, w]) => w.category === cat && !/^(Zeus|Medi)/.test(w.display))
      .map(([id, w]) => ({ id: +id, name: w.display })).sort((a, b) => a.name.localeCompare(b.name)),
  }));
}

export const cloneScenario = clone;

export function snap(nav, x, y, zHint = null, r = SNAP_R) {
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const q = nav.nearest(x, y, zHint, r);
  if (!q || q.d > r) return null;
  return { x: Math.round(q.x * 10) / 10, y: Math.round(q.y * 10) / 10, z: Math.round(q.z * 10) / 10 };
}

export const find = (scn, pid) => scn.players.find((p) => p.pid === pid) || null;
export const countTeam = (scn, team) => scn.players.filter((p) => p.team === team).length;
export function nextPid(scn) { const used = new Set(scn.players.map((p) => p.pid)); for (let i = 0; i < 64; i++) if (!used.has(i)) return i; return -1; }

// default loadout of a new player
function loadout(team) {
  return team === 'T'
    ? { weapon_id: 7, secondary_id: 4, armor: 100, helmet: true, has_defuser: false, knife_id: 59 }
    : { weapon_id: 60, secondary_id: 61, armor: 100, helmet: true, has_defuser: true, knife_id: 42 };
}

export function addPlayer(scn, nav, team, x, y) {
  if (countTeam(scn, team) >= MAX_PER_TEAM) return { error: `A team has at most ${MAX_PER_TEAM} players. Remove one first.` };
  const pos = snap(nav, x, y);
  if (!pos) return { error: 'That point is not on the map (no walkable space nearby).' };
  const pid = nextPid(scn);
  if (pid < 0) return { error: 'No free player slot.' };
  const yaw = Math.round((Math.atan2(-pos.y, -pos.x) * 180) / Math.PI);        // face the middle of the map
  const p = { pid, team, name: `${team}${scn.players.filter((q) => q.team === team).length + 1}`, x: pos.x, y: pos.y, z: pos.z, yaw, hp: 100, ...loadout(team) };
  scn.players.push(p);
  scn.players.sort((a, b) => a.pid - b.pid);
  return { pid };
}

export function removePlayer(scn, pid) {
  const i = scn.players.findIndex((p) => p.pid === pid);
  if (i < 0) return false;
  const p = scn.players[i];
  scn.players.splice(i, 1);
  if (scn.bomb && scn.bomb.carrier === pid) delete scn.bomb.carrier;
  if (scn.knowledge) for (const t of Object.keys(scn.knowledge)) scn.knowledge[t] = scn.knowledge[t].filter((k) => k.pid !== pid);
  return p;
}

export function movePlayer(scn, nav, pid, x, y) {
  const p = find(scn, pid); if (!p) return false;
  const pos = snap(nav, x, y, p.z);
  if (!pos) return false;
  p.x = pos.x; p.y = pos.y; p.z = pos.z; delete p.spawn;
  return true;
}

export function setYaw(scn, pid, deg) {
  const p = find(scn, pid); if (!p) return;
  p.yaw = Math.round((((deg % 360) + 540) % 360) - 180);
}

// patch: { team, alive, hp, armor, helmet, weapon_id, secondary_id, has_bomb, has_defuser, yaw, name }
export function setPlayer(scn, pid, patch, weapons) {
  const p = find(scn, pid); if (!p) return null;
  if (patch.team && patch.team !== p.team && (patch.team === 'T' || patch.team === 'CT')) {
    if (countTeam(scn, patch.team) >= MAX_PER_TEAM) return { error: `${patch.team} already has ${MAX_PER_TEAM} players.` };
    p.team = patch.team; p.name = `${p.team}${pid}`;
    p.knife_id = loadout(p.team).knife_id;
    if (p.team === 'CT') p.has_bomb = false; else p.has_defuser = false;
  }
  if (patch.hp != null) { p.hp = clamp(Math.round(patch.hp), 1, 100); if (p.alive === false) delete p.alive; }
  if (patch.alive != null) {
    if (patch.alive) { delete p.alive; if (!(p.hp > 0)) p.hp = 100; } else { p.alive = false; p.hp = 0; p.has_bomb = false; }
  }
  if (patch.armor != null) p.armor = clamp(Math.round(patch.armor), 0, 100);
  if (patch.helmet != null) p.helmet = !!patch.helmet;
  if (patch.weapon_id != null) {
    p.weapon_id = +patch.weapon_id;
    if (weapons && weapons[p.weapon_id] && weapons[p.weapon_id].category === 'pistol') p.secondary_id = null;
    else if (p.secondary_id == null) p.secondary_id = loadout(p.team).secondary_id;
  }
  if (patch.secondary_id !== undefined) p.secondary_id = patch.secondary_id == null || patch.secondary_id === '' ? null : +patch.secondary_id;
  if (patch.has_defuser != null) p.has_defuser = p.team === 'CT' && !!patch.has_defuser;
  if (patch.has_bomb != null) {
    if (patch.has_bomb) {
      if (p.team !== 'T') return { error: 'Only a T can carry the bomb.' };
      if (scn.bomb && scn.bomb.state === 'planted') return { error: 'The bomb is already planted. Change the bomb state first.' };
      for (const q of scn.players) q.has_bomb = q.pid === pid;
      scn.bomb = { state: 'carried', carrier: pid };
    } else {
      p.has_bomb = false;
      if (scn.bomb && scn.bomb.state === 'carried' && scn.bomb.carrier === pid) scn.bomb = { state: 'carried' };
    }
  }
  if (patch.yaw != null) setYaw(scn, pid, +patch.yaw);
  return p;
}

export function setClock(scn, { t, round_time }) {
  if (round_time != null) scn.round_time = clamp(Math.round(round_time), 10, 300);
  if (t != null) scn.t = clamp(Math.round(t * 10) / 10, 0, (scn.round_time ?? 115) - 1);
  if (scn.bomb && scn.bomb.state === 'planted' && scn.bomb.planted_t > scn.t) scn.bomb.planted_t = scn.t;
}

// bomb: { state: 'none'|'carried'|'planted'|'dropped', x, y, ago }; spots = ctx.spots (plantSite).
export function setBomb(scn, nav, spots, b) {
  const state = b.state;
  if (state === 'none' || state === 'carried') {
    if (state === 'none') for (const q of scn.players) q.has_bomb = false;
    const carrier = scn.players.find((q) => q.has_bomb && q.team === 'T' && q.alive !== false);
    scn.bomb = state === 'none' ? { state: 'none' } : carrier ? { state: 'carried', carrier: carrier.pid } : { state: 'carried' };
    return {};
  }
  const pos = snap(nav, b.x, b.y, null, SNAP_R);
  if (!pos) return { error: 'That point is not on the map.' };
  for (const q of scn.players) q.has_bomb = false;
  if (state === 'dropped') { scn.bomb = { state: 'dropped', x: pos.x, y: pos.y, z: pos.z }; return {}; }
  const site = spots && spots.plantSite ? spots.plantSite(pos.x, pos.y, pos.z) : null;
  if (!site) return { error: 'The bomb can only be planted inside a bombsite plant zone (A or B).' };
  let ago = clamp(b.ago ?? 10, 0, 40);
  if ((scn.t ?? 0) < ago + 1) scn.t = Math.max(scn.t ?? 0, 30 + ago);
  scn.bomb = { state: 'planted', x: pos.x, y: pos.y, z: pos.z, site, planted_t: Math.round(((scn.t ?? 0) - ago) * 10) / 10 };
  return { site };
}

export function setPlantedAgo(scn, ago) {
  if (!scn.bomb || scn.bomb.state !== 'planted') return;
  ago = clamp(ago, 0, Math.min(40, scn.t ?? 0));
  scn.bomb.planted_t = Math.round(((scn.t ?? 0) - ago) * 10) / 10;
}
export const plantedAgo = (scn) => (scn.bomb && scn.bomb.state === 'planted' ? Math.max(0, (scn.t ?? 0) - scn.bomb.planted_t) : 0);

// Strip the helpers' extras and stamp a name/description, so the export is a clean scenario file.
export function exportScenario(scn, { name, brains } = {}) {
  const o = clone(scn);
  o.version = 1;
  o.name = name || o.name || 'custom';
  if (brains) o.brains = { T: brains.T, CT: brains.CT };
  return JSON.stringify(o, null, 1);
}
