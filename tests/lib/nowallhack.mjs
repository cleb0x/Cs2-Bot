// No-wallhack probe for tests/sim_engine.mjs (docs/SIM.md "Perception and knowledge").
//
//   const probe = instrumentWorld(world)   // after the round is built (sim.loadScenario), before it runs
//   probe.rebuildBrains((team, kind) => new RuleBrain(world, team))   // the brains, rebuilt inside their own turn
//   ...run the round...
//   probe.violations                       // [string]; probe.stats: counts of the checked reads
//
// Every world accessor a brain or a body can reach during its turn is instrumented at the source, so the channel does not
// matter (world.players, world.byPid, world.bodies[].p, references kept from earlier ticks, onKill arguments, ...):
//  - the players themselves: reads of an enemy's position, motion, view, HP, armor, weapon, ammo, inventory, stance,
//    blindness or bomb / kit are allowed to a brain only while its team sees that enemy (team memory seen_by), and to a
//    body only while its own player sees him (the perception's seen pairs);
//  - enemy bodies and gun states (any field), the enemy team's memory and seen weapons, other players' sight (sees,
//    lastSeen, seenPairs) and hearing (heard), the raw sound lists, the world's fires / grenades in flight / detonation
//    lists outside the grenade API (Grenades methods), render effects and event positions of enemies (an event about an
//    enemy is readable only if an own player shot him), the bomb's position / carrier before a CT team may know it,
//    the scenario's enemy set-up, and the recorders' hooks and the event listeners (what they collected).
// A turn is: RuleBrain / LearnedBrain tick and onKill (reader = the team), Body update and its event callbacks
// (onAppear, onHurt, onFlash, onNadePerceived, shotIndexInPull; reader = that player). World code outside a turn is not
// checked; the grenade API runs as world code (its outputs are checked by the perception tests in sim_engine.mjs).

export const SENSITIVE = ['x', 'y', 'z', 'vx', 'vy', 'vz', 'yaw', 'pitch', 'hp', 'armor', 'helmet', 'weapon_id', 'primary_id',
  'secondary_id', 'ammo', 'utility', 'ai', 'has_bomb', 'has_defuser', 'flash', 'flashTotal', 'ducking', 'walking', 'scoped',
  'reloading', 'planting', 'defusing', 'throwing', 'burn', 'firing', 'next_fire', 'grounded', 'plant_start', 'defuse_start'];
const BOMB_PRIVATE = ['x', 'y', 'z', 'carrier', 'site'];
const BOMB_PUBLIC_STATES = new Set(['planted', 'defused', 'exploded']);

export function instrumentWorld(w, opts = {}) {
  const violations = [], stats = { enemyReads: 0, brainReads: 0, bodyReads: 0, turns: 0 };
  const seenMsgs = new Set();
  const maxMsgs = opts.maxMsgs ?? 50;
  let cur = null;                                   // the reader: { kind: 'brain' | 'body', team, pid?, label }
  const teamOf = new Map(w.players.map((p) => [p.pid, p.team]));
  const raw = {};                                   // the real containers (never instrumented)
  const flag = (what) => {
    const msg = `t ${w.t.toFixed(2)}: ${cur.label} ${what}`;
    const key = `${cur.label}|${what.replace(/\d+(\.\d+)?/g, '#')}`;
    if (!seenMsgs.has(key) && violations.length < maxMsgs) violations.push(opts.stacks ? msg + '\n' + new Error().stack.split('\n').slice(3, 9).join('\n') : msg);
    seenMsgs.add(key); stats.violations = (stats.violations || 0) + 1;
  };
  const asWorld = (fn) => function (...a) { const prev = cur; cur = null; try { return fn.apply(this, a); } finally { cur = prev; } };
  const asReader = (r, fn) => function (...a) { const prev = cur; cur = r; stats.turns++; try { return fn.apply(this, a); } finally { cur = prev; } };

  // ---------------------------------------------------------------- who may read an enemy now
  const pairKey = (o, e) => o * 1024 + e;
  let pairsArr = null, pairsSet = new Set();
  const pairSeen = (o, e) => {
    if (raw.seenPairs !== pairsArr) { pairsArr = raw.seenPairs; pairsSet = new Set((pairsArr || []).map(([a, b]) => pairKey(a, b))); }
    return pairsSet.has(pairKey(o, e)) || !!(raw.sees && raw.sees.get(o) && raw.sees.get(o).has(e));
  };
  const allowed = (q) => {
    if (cur.kind === 'body') return pairSeen(cur.pid, q.pid);
    const e = raw.memory[cur.team].enemies.get(q.pid);
    return !!e && e.seen_by.length > 0;
  };

  // ---------------------------------------------------------------- players: accessors on the objects themselves
  for (const q of w.players) {
    for (const k of SENSITIVE) {
      if (!(k in q)) continue;
      let v = q[k];
      Object.defineProperty(q, k, {
        enumerable: true, configurable: true,
        get() {
          if (cur && cur.team !== q.team) {
            stats.enemyReads++; if (cur.kind === 'brain') stats.brainReads++; else stats.bodyReads++;
            if (!allowed(q)) flag(`read ${k} of unseen enemy ${q.pid}`);
          }
          return v;
        },
        set(n) { v = n; },
      });
    }
  }

  // ---------------------------------------------------------------- per-pid maps: enemy entries are off limits
  const pidMap = (m, what, keyPid = (k) => k) => new Proxy(m, {
    get(t, k) {
      const v = Reflect.get(t, k, t);
      if (!cur) return typeof v === 'function' ? v.bind(t) : v;
      if (k === 'get' || k === 'has') return (key) => { const pid = keyPid(key); if (teamOf.has(pid) && teamOf.get(pid) !== cur.team) flag(`read ${what} of enemy ${pid}`); return t[k](key); };
      if (k === 'set' || k === 'delete') return (...a) => { flag(`wrote ${what}`); return t[k](...a); };
      if (['values', 'entries', 'keys', 'forEach', Symbol.iterator].includes(k)) {
        if ([...t.keys()].some((key) => teamOf.has(keyPid(key)) && teamOf.get(keyPid(key)) !== cur.team)) flag(`iterated ${what} (enemy entries included)`);
      }
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
  // world fields that are reassigned by the world (sees, seenPairs, sound lists): an accessor keeps the raw value
  const field = (name, wrap) => {
    raw[name] = w[name];
    Object.defineProperty(w, name, { configurable: true, enumerable: true, get() { return cur && raw[name] != null ? wrap(raw[name]) : raw[name]; }, set(v) { raw[name] = v; } });
  };
  field('sees', (m) => pidMap(m, "another player's sight"));
  field('heard', (m) => pidMap(m, "another player's hearing"));
  field('lastSeen', (m) => pidMap(m, 'the last-seen tick of an enemy observer', (k) => Math.floor(k / 1024)));
  const bodies = pidMap(w.bodies, 'body');
  const bodyProxy = new Map();
  // an enemy's body: any field is off limits (target, path, command, aim, trigger state)
  const enemyBody = (b) => {
    if (!bodyProxy.has(b)) bodyProxy.set(b, new Proxy(b, { get(t, k) { if (cur && cur.team !== t.p.team) flag(`read the body field ${String(k)} of enemy ${t.p.pid}`); return Reflect.get(t, k, t); } }));
    return bodyProxy.get(b);
  };
  raw.bodies = w.bodies;
  Object.defineProperty(w, 'bodies', { configurable: true, enumerable: true, get() {
    if (!cur) return raw.bodies;
    return new Proxy(raw.bodies, { get(t, k) {
      if (k === 'get') return (pid) => { const b = t.get(pid); return b && teamOf.get(pid) !== cur.team ? enemyBody(b) : b; };
      if (['values', 'entries', 'forEach', Symbol.iterator].includes(k)) {
        const mapB = ([pid, b]) => [pid, teamOf.get(pid) !== cur.team ? enemyBody(b) : b];
        if (k === 'values') return () => [...t.entries()].map(mapB).map(([, b]) => b)[Symbol.iterator]();
        if (k === 'entries' || k === Symbol.iterator) return () => [...t.entries()].map(mapB)[Symbol.iterator]();
        if (k === 'forEach') return (fn) => [...t.entries()].map(mapB).forEach(([pid, b]) => fn(b, pid, t));
      }
      const v = Reflect.get(t, k, t);
      return typeof v === 'function' ? v.bind(t) : v;
    } });
  }, set(v) { raw.bodies = v; } });
  void bodies;
  raw.guns = w.guns;
  Object.defineProperty(w, 'guns', { configurable: true, enumerable: true, get() { return cur ? pidMap(raw.guns, 'gun state') : raw.guns; }, set(v) { raw.guns = v; } });

  // ---------------------------------------------------------------- team-indexed knowledge: only the own team's
  const teamObj = (name, what) => {
    const o = w[name]; raw[name] = o;
    const view = {};
    for (const team of ['T', 'CT']) Object.defineProperty(view, team, { enumerable: true, get() { if (cur && cur.team !== team) flag(`read the ${team} team's ${what}`); return o[team]; } });
    Object.defineProperty(w, name, { configurable: true, enumerable: true, get() { return view; }, set(v) { raw[name] = v; } });
  };
  teamObj('memory', 'memory');
  teamObj('enemyWeapon', 'seen weapons');

  // ---------------------------------------------------------------- lists whose entries carry an enemy's position
  const listOf = (what, enemyOf) => (arr) => new Proxy(arr, { get(t, k) {
    const v = Reflect.get(t, k, t);
    if (typeof k === 'string' && /^\d+$/.test(k) && v != null && enemyOf(v)) flag(`read ${what} of enemy ${v.pid ?? ''}`.trim());
    return v;
  } });
  const isEnemyPid = (pid) => pid != null && teamOf.has(pid) && teamOf.get(pid) !== cur.team;
  field('seenPairs', listOf('a seen pair', (pr) => isEnemyPid(pr[0])));
  field('lastSounds', listOf('a raw sound', (s) => isEnemyPid(s.pid)));
  field('pendingSounds', listOf('a raw sound', (s) => isEnemyPid(s.pid)));
  field('fx', listOf('a render effect', (e) => e.team != null && e.team !== cur.team));
  // events: position fields of an event about an enemy, unless an own player shot him (he saw him); also the world.on
  // listeners (e.g. decide.js RecentEvents) read them through the same accessors
  const emit = w.emit.bind(w);
  w.emit = (ev) => {
    for (const k of ['x', 'y', 'z']) {
      if (!(k in ev)) continue;
      let v = ev[k];
      Object.defineProperty(ev, k, { enumerable: true, configurable: true, get() {
        if (cur && isEnemyPid(ev.pid) && !((ev.type === 'kill' || ev.type === 'hurt') && ev.attacker != null && !isEnemyPid(ev.attacker))) flag(`read ${k} of a '${ev.type}' event of enemy ${ev.pid}`);
        return v;
      }, set(n) { v = n; } });
    }
    return emit(ev);
  };

  // ---------------------------------------------------------------- the bomb: CTs know where it is once it is planted
  const b = w.bomb;
  for (const k of BOMB_PRIVATE) {
    let v = b[k];
    Object.defineProperty(b, k, { enumerable: true, configurable: true, get() {
      if (cur && cur.team === 'CT' && !BOMB_PUBLIC_STATES.has(b.state)) flag(`read bomb.${k} while the bomb is ${b.state}`);
      return v;
    }, set(n) { v = n; } });
  }

  // ---------------------------------------------------------------- grenades: only through their API
  // fires, grenades in flight and recent detonations: an entry's details are readable if it is the reader's own team's
  // or the team knows it (fires: known; in flight: seen by one of its players; detonations: perceived); flash pops not
  const G = w.nades;
  const knownTo = (e) => e.team === cur.team || !!(e.known && e.known[cur.team]) || !!(e.seen && [...e.seen.keys()].some((pid) => teamOf.get(pid) === cur.team));
  const entryProxy = new WeakMap();
  const entry = (key, e) => {
    if (!e || typeof e !== 'object') return e;
    if (!entryProxy.has(e)) entryProxy.set(e, new Proxy(e, { get(t, k) { if (cur && !['team', 'known', 'kind', 'seen'].includes(k) && !knownTo(t)) flag(`read ${String(k)} of an unknown entry of nades.${key}`); return Reflect.get(t, k, t); } }));
    return entryProxy.get(e);
  };
  for (const key of ['fires', 'pending', 'recent', 'pops']) {
    let arr = G[key];
    Object.defineProperty(G, key, { configurable: true, enumerable: true, get() {
      if (!cur) return arr;
      if (key === 'pops') { flag('read nades.pops'); return arr; }
      return new Proxy(arr, { get(t, k) { const v = Reflect.get(t, k, t); return typeof k === 'string' && /^\d+$/.test(k) ? entry(key, v) : v; } });
    }, set(v) { arr = v; } });
  }
  for (const m of Object.getOwnPropertyNames(Object.getPrototypeOf(G))) {
    if (m === 'constructor' || typeof G[m] !== 'function') continue;
    G[m] = asWorld(G[m].bind(G));
  }

  // ---------------------------------------------------------------- the scenario's enemy set-up
  const sc = w.scenario;
  raw.scenario = sc;
  const scView = new Proxy(sc, { get(t, k) {
    const v = Reflect.get(t, k, t);
    if (k === 'players' && Array.isArray(v)) return v.map((s) => (s.team !== cur.team ? new Proxy(s, { get(t2, k2) { if (SENSITIVE.includes(k2)) flag(`read the scenario's ${String(k2)} of enemy ${t2.pid}`); return Reflect.get(t2, k2, t2); } }) : s));
    if (k === 'knowledge' && v) return new Proxy(v, { get(t2, k2) { if (k2 !== cur.team && (k2 === 'T' || k2 === 'CT')) flag(`read the ${k2} team's scenario knowledge`); return Reflect.get(t2, k2, t2); } });
    return v;
  } });
  Object.defineProperty(w, 'scenario', { configurable: true, enumerable: true, get() { return cur ? scView : raw.scenario; }, set(v) { raw.scenario = v; } });

  // ---------------------------------------------------------------- turns
  // a world listener registered during a turn (e.g. decide.js RecentEvents in the rule brain's constructor) runs as part
  // of that turn whenever an event is emitted
  const on = asWorld(w.on.bind(w));
  w.on = (fn) => on(cur ? asReader(cur, fn) : fn);
  // the recorders' per-tick hooks and the event listeners hold what they collected (all players): off limits in a turn
  for (const name of ['hooks', 'listeners']) {
    raw[name] = w[name];
    Object.defineProperty(w, name, { configurable: true, enumerable: true, get() { if (cur) flag(`read world.${name}`); return raw[name]; }, set(v) { raw[name] = v; } });
  }
  const brainReader = (team, kind) => ({ kind: 'brain', team, label: `${team} ${kind} brain` });
  const wrapBrain = (br) => {
    const r = brainReader(br.team, br.kind);
    br.tick = asReader(r, br.tick.bind(br));
    if (br.onKill) br.onKill = asReader(r, br.onKill.bind(br));
  };
  // Replace the round's brains by new ones built inside their own turn (constructors are checked and their world
  // listeners are attributed to them): make(team, kind) -> a new brain of that kind for that team.
  const rebuildBrains = (make) => {
    w.brainList = w.brainList.map((old) => {
      const br = asReader(brainReader(old.team, old.kind), () => make(old.team, old.kind))();
      br.control(old.pids);
      wrapBrain(br);
      return br;
    });
  };
  for (const p of w.players) {
    const bd = raw.bodies.get(p.pid);
    if (!bd) continue;
    const r = { kind: 'body', team: p.team, pid: p.pid, label: `body of ${p.team} ${p.pid}` };
    for (const m of ['update', 'onAppear', 'onHurt', 'onFlash', 'onNadePerceived', 'shotIndexInPull']) if (typeof bd[m] === 'function') bd[m] = asReader(r, bd[m].bind(bd));
  }
  return { violations, stats, rebuildBrains, reader: () => cur };
}
