// Replay tab: pro rounds from web/data/replays.
import { createMapView, decodeFlags, TEAM_COLORS, FOV_DEG, SMOKE_RADIUS } from './render.js';
import { replayFlights, projectilesAt } from './nadearcs.js';

const SMOKE_LIFE = 18, MOLO_LIFE = 7, KILL_TTL = 1.6, SHOT_TTL = 0.22, FLASH_TTL = 0.5, HE_TTL = 0.5;
const SPEEDS = [0.25, 0.5, 1, 2, 4, 8];
const fmt = (s) => { s = Math.max(0, s); const m = Math.floor(s / 60); return `${m}:${(s % 60).toFixed(1).padStart(4, '0')}`; };
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const HS_ICON = '<svg class="hs" viewBox="0 0 16 16" width="13" height="13" aria-label="headshot"><circle cx="8" cy="8" r="5.2" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="8" cy="8" r="1.6" fill="currentColor"/><path d="M8 0v3M8 13v3M0 8h3M13 8h3" stroke="currentColor" stroke-width="1.5"/></svg>';

export function init(app, root) {
  const { map, radar, weapons } = app;
  root.innerHTML = `
  <div class="layout">
    <div class="stage-col">
      <div class="stage"><canvas></canvas><div class="hud"><span class="hud-t"></span><span class="hud-ct"></span></div>
        <div class="empty" hidden></div></div>
      <div class="controls">
        <button class="btn play" title="Play / pause (space)" aria-label="Play or pause">&#9654;</button>
        <span class="time mono">0:00.0 / 0:00.0</span>
        <label class="sel">Speed <select class="speed">${SPEEDS.map((s) => `<option value="${s}"${s === 1 ? ' selected' : ''}>${s}x</option>`).join('')}</select></label>
        <label class="chk"><input type="checkbox" class="t-los"> Sight lines</label>
        <label class="chk"><input type="checkbox" class="t-cones" checked> Cones</label>
        <label class="chk"><input type="checkbox" class="t-labels" checked> Labels</label>
        <label class="chk"><input type="checkbox" class="t-follow"> Follow</label>
        <button class="btn reset" title="Reset zoom">Reset view</button>
      </div>
      <div class="timeline"><input type="range" class="scrub" min="0" max="100" step="0.01" value="0" aria-label="Timeline">
        <div class="markers"></div></div>
      <div class="hint">Space play/pause &middot; &larr;/&rarr; &plusmn;5 s (Shift 1 s) &middot; &uarr;/&darr; speed &middot; , . frame &middot; S sight lines &middot; 0-9 select player &middot; wheel zoom, drag pan</div>
    </div>
    <aside class="side">
      <div class="card"><label class="sel full">Round <select class="picker"></select></label><div class="roundinfo"></div><div class="err" role="alert" hidden></div></div>
      <div class="card"><h3>Kill feed</h3><div class="feed"></div></div>
      <div class="card teams"><div class="team T"><h3>T</h3><div class="plist"></div></div><div class="team CT"><h3>CT</h3><div class="plist"></div></div></div>
      <div class="card details"><h3>Player</h3><div class="detail">Click a player on the map or in the list.</div></div>
    </aside>
  </div>`;
  const $ = (q) => root.querySelector(q);
  const canvas = $('canvas'), playBtn = $('.play'), timeEl = $('.time'), speedSel = $('.speed'), scrub = $('.scrub');
  const picker = $('.picker'), info = $('.roundinfo'), feedEl = $('.feed'), markersEl = $('.markers'), detailEl = $('.detail');
  const plist = { T: $('.team.T .plist'), CT: $('.team.CT .plist') };
  const opt = { los: $('.t-los'), cones: $('.t-cones'), labels: $('.t-labels'), follow: $('.t-follow') };

  let rep = null, rafId = 0, resumeOnShow = false, curId = null, t = 0, dur = 0, playing = false, speed = 1, selected = null, last = 0, index = [];
  let los = null, losLoading = false, losCache = { at: -1, lines: [] };
  const cards = new Map();

  const view = createMapView(canvas, map, radar, {
    onClick: (p) => { select(p ? p.pid : null); },
  });

  // ---------- data ----------
  const wDisp = (id) => (weapons[id] ? weapons[id].display : id ? `#${id}` : '-');
  const wShort = (id) => (weapons[id] ? weapons[id].name.replace(/^weapon_/, '') : `#${id}`);

  function prepare(r) {
    r.tracks.sort((a, b) => a.pid - b.pid);
    r.byPid = new Map(r.tracks.map((tr) => [tr.pid, tr]));
    r.events.sort((a, b) => a.f - b.f);
    const ends = (kind, endKind, life) => {
      const starts = r.events.filter((e) => e.type === kind), ends = r.events.filter((e) => e.type === endKind);
      const used = new Set();
      return starts.map((s) => {
        let best = -1, bd = 1e9;
        ends.forEach((e, i) => { if (used.has(i) || e.f < s.f) return; const d = Math.hypot(e.x - s.x, e.y - s.y); if (d < 80 && e.f - s.f < bd) { bd = e.f - s.f; best = i; } });
        if (best >= 0) used.add(best);
        return { x: s.x, y: s.y, z: s.z, f0: s.f, f1: best >= 0 ? ends[best].f : s.f + life * r.hz };
      });
    };
    r.smokes = ends('smoke', 'smoke_end', SMOKE_LIFE);
    r.molos = ends('molotov', 'molotov_end', MOLO_LIFE);
    r.kills = r.events.filter((e) => e.type === 'kill');
    r.fires = r.events.filter((e) => e.type === 'fire');
    r.bombEvents = r.events.filter((e) => ['bomb_drop', 'bomb_pickup', 'plant', 'defuse', 'explode'].includes(e.type));
    r.duration = r.n / r.hz;
  }

  function sample(tr, f) {
    const n = tr.x.length, i = Math.max(0, Math.min(n - 1, Math.floor(f))), j = Math.min(n - 1, i + 1), a = Math.max(0, Math.min(1, f - i));
    const L = (arr) => arr[i] + (arr[j] - arr[i]) * a;
    let dy = ((tr.yaw[j] - tr.yaw[i] + 540) % 360) - 180;
    const alive = (tr.flags[i] & 1) && tr.hp[i] > 0;
    return { x: L(tr.x), y: L(tr.y), z: L(tr.z), yaw: (tr.yaw[i] + dy * a + 360) % 360, pitch: tr.pitch[i], hp: tr.hp[i], armor: tr.armor[i],
      weapon: tr.weapon[i], place: tr.place[i], flags: tr.flags[i], alive: !!alive, i };
  }

  function speedOf(tr, f) {
    const n = tr.x.length, i = Math.max(0, Math.min(n - 1, Math.round(f))), a = Math.max(0, i - 2), b = Math.min(n - 1, i + 2);
    if (b === a) return 0;
    return Math.hypot(tr.x[b] - tr.x[a], tr.y[b] - tr.y[a]) / ((b - a) / rep.hz);
  }

  function bombAt(f) {
    let b = { state: 'carried' };
    for (const e of rep.bombEvents) {
      if (e.f > f) break;
      if (e.type === 'bomb_drop') b = { state: 'dropped', x: e.x, y: e.y };
      else if (e.type === 'bomb_pickup') b = { state: 'carried' };
      else if (e.type === 'plant') b = { state: 'planted', x: e.x, y: e.y, site: e.site };
      else if (e.type === 'defuse') b = { state: 'defused', x: b.x ?? e.x, y: b.y ?? e.y };
      else if (e.type === 'explode') b = { state: 'exploded', x: b.x ?? e.x, y: b.y ?? e.y };
    }
    return b;
  }

  function buildState() {
    const hz = rep.hz, f = t * hz;
    const snap = new Map();
    const players = rep.tracks.map((tr) => {
      const s = sample(tr, f); snap.set(tr.pid, s);
      return { pid: tr.pid, team: tr.team, x: s.x, y: s.y, z: s.z, yaw: s.yaw, hp: s.hp, armor: s.armor, alive: s.alive, weapon: wShort(s.weapon),
        flags: s.flags, label: 'P' + tr.pid, highlight: tr.pid === selected };
    });
    const smokes = [], molotovs = [], flashes = [], events = [];
    for (const s of rep.smokes) if (f >= s.f0 && f < s.f1) smokes.push({ x: s.x, y: s.y, z: s.z, r: SMOKE_RADIUS, t_left: (s.f1 - f) / hz });
    for (const m of rep.molos) if (f >= m.f0 && f < m.f1) molotovs.push({ x: m.x, y: m.y, r: 120 });
    for (const e of rep.events) {
      if (e.f > f) break;
      const age = (f - e.f) / hz;
      if (e.type === 'flash' && age < FLASH_TTL) flashes.push({ x: e.x, y: e.y, t_left: FLASH_TTL - age, dur: FLASH_TTL, r: 110 });
      else if (e.type === 'he' && age < HE_TTL) events.push({ kind: 'burst', x: e.x, y: e.y, age, ttl: HE_TTL, r: 160 });
      else if (e.type === 'kill' && age < KILL_TTL) {
        const at = rep.byPid.get(e.attacker), vt = rep.byPid.get(e.pid);
        if (at && vt) { const a = sample(at, e.f); events.push({ kind: 'kill', ax: a.x, ay: a.y, vx: e.x ?? sample(vt, e.f).x, vy: e.y ?? sample(vt, e.f).y, age, ttl: KILL_TTL, team: at.team, hs: e.hs }); }
      } else if (e.type === 'fire' && age < SHOT_TTL) {
        const p = snap.get(e.pid); if (p && p.alive) events.push({ kind: 'shot', x: p.x, y: p.y, yaw: p.yaw, len: 500, age, ttl: SHOT_TTL, team: rep.byPid.get(e.pid).team });
      }
    }
    const projectiles = rep.flights ? projectilesAt(rep.flights, f, hz) : [];
    const state = { players, smokes, molotovs, flashes, projectiles, events, bomb: bombAt(f), overlays: { cones: opt.cones.checked, labels: opt.labels.checked } };
    state.smokesRaw = smokes; state.snap = snap;
    return state;
  }

  // ---------- sight lines ----------
  function sightLines(state) {
    const now = performance.now();
    if (now - losCache.at < 60) return losCache.lines;
    losCache.at = now;
    const lines = [];
    if (!los) { losCache.lines = lines; return lines; }
    const half = (FOV_DEG / 2) * Math.PI / 180;
    const inFov = (a, b) => {
      const ang = Math.atan2(b.y - a.y, b.x - a.x), yaw = a.yaw * Math.PI / 180;
      return Math.abs(Math.atan2(Math.sin(ang - yaw), Math.cos(ang - yaw))) <= half;
    };
    const segPt = (a, b, c) => { // 2D distance from point c to segment a-b
      const dx = b.x - a.x, dy = b.y - a.y, l2 = dx * dx + dy * dy || 1;
      const u = Math.max(0, Math.min(1, ((c.x - a.x) * dx + (c.y - a.y) * dy) / l2));
      return Math.hypot(a.x + u * dx - c.x, a.y + u * dy - c.y);
    };
    const T = state.players.filter((p) => p.alive && p.team === 'T'), CT = state.players.filter((p) => p.alive && p.team === 'CT');
    let checks = 0;
    for (const a of T) for (const b of CT) {
      if (checks >= 25) break;
      if (!inFov(a, b) || !inFov(b, a)) continue;
      if (state.smokes.some((s) => segPt(a, b, s) < SMOKE_RADIUS)) continue;
      checks++;
      if (los.visible(a.x, a.y, a.z + 64, b.x, b.y, b.z + 64)) lines.push([[a.x, a.y], [b.x, b.y]]);
    }
    losCache.lines = lines; return lines;
  }

  opt.los.addEventListener('change', async () => {
    if (opt.los.checked && !los && !losLoading) {
      losLoading = true;
      try { const m = await import('./los.js'); los = await m.loadLOS('assets/de_dust2/geometry.bin'); }
      catch (e) { console.error('LOS load failed', e); opt.los.checked = false; }
      losLoading = false;
    }
    losCache.at = -1; render();
  });

  // ---------- UI ----------
  let lastFeed = -1;
  function updateFeed() {
    const f = t * rep.hz; const ks = rep.kills.filter((k) => k.f <= f);
    if (ks.length === lastFeed) return; lastFeed = ks.length;
    feedEl.innerHTML = ks.slice(-8).reverse().map((k) => {
      const a = rep.byPid.get(k.attacker), v = rep.byPid.get(k.pid);
      const at = a ? `<span class="${a.team}">P${a.pid}</span>` : '?';
      return `<div class="kill" data-t="${(k.f / rep.hz).toFixed(2)}" title="Seek to this kill"><span class="ts mono">${fmt(k.f / rep.hz)}</span>${at}<span class="w">${esc(wDisp(k.weapon))}</span>${k.hs ? HS_ICON : ''}<span class="${v ? v.team : ''}">P${k.pid}</span></div>`;
    }).join('') || '<div class="muted">No kills yet</div>';
  }

  function buildCards() {
    cards.clear(); plist.T.innerHTML = plist.CT.innerHTML = '';
    for (const tr of rep.tracks) {
      const el = document.createElement('button'); el.className = `pc ${tr.team}`; el.type = 'button';
      el.addEventListener('click', () => select(selected === tr.pid ? null : tr.pid));
      plist[tr.team].appendChild(el); cards.set(tr.pid, { el, key: '' });
    }
  }

  function updateCards(state) {
    for (const p of state.players) {
      const c = cards.get(p.pid); if (!c) continue;
      const key = `${p.alive}|${p.hp}|${p.armor}|${state.snap.get(p.pid).weapon}|${p.pid === selected}|${p.flags & 16}`;
      if (key === c.key) continue; c.key = key;
      c.el.className = `pc ${p.team}${p.alive ? '' : ' dead'}${p.pid === selected ? ' sel' : ''}`;
      const hp = p.alive ? p.hp : 0;
      c.el.innerHTML = `<span class="nm">P${p.pid}</span><span class="bar"><i style="width:${hp}%" class="${hp > 50 ? 'g' : hp > 25 ? 'y' : 'r'}"></i><b>${p.alive ? hp : 'dead'}</b></span>` +
        `<span class="ar" title="armor">${p.alive && p.armor ? '&#9951;' + p.armor : ''}</span><span class="wp">${esc(wDisp(state.snap.get(p.pid).weapon))}${p.flags & 16 ? ' <em>C4</em>' : ''}</span>`;
    }
    const cnt = (tm) => state.players.filter((p) => p.team === tm && p.alive).length;
    $('.hud-t').textContent = `T ${cnt('T')}`; $('.hud-ct').textContent = `CT ${cnt('CT')}`;
  }

  function updateDetail(state) {
    if (selected == null || !rep.byPid.has(selected)) { detailEl.innerHTML = '<span class="muted">Click a player on the map or in the list.</span>'; return; }
    const tr = rep.byPid.get(selected), s = state.snap.get(selected), fl = decodeFlags(s.flags);
    const names = Object.entries(fl).filter(([, v]) => v).map(([k]) => k.replace('_', ' '));
    detailEl.innerHTML = `<div class="dh ${tr.team}">P${tr.pid} <small>${tr.team}</small></div>
      <dl><dt>Place</dt><dd>${esc(rep.places[s.place] || '-')}</dd><dt>Weapon</dt><dd>${esc(wDisp(s.weapon))}</dd>
      <dt>HP / armor</dt><dd>${s.hp} / ${s.armor}</dd><dt>Speed</dt><dd>${speedOf(tr, t * rep.hz).toFixed(0)} u/s</dd>
      <dt>Position</dt><dd class="mono">${s.x.toFixed(0)}, ${s.y.toFixed(0)}, ${s.z.toFixed(0)}</dd><dt>Yaw / pitch</dt><dd class="mono">${s.yaw.toFixed(0)}&deg; / ${s.pitch}&deg;</dd>
      <dt>Flags</dt><dd>${names.map((n) => `<span class="flag">${n}</span>`).join('') || '-'}</dd></dl>`;
  }

  function select(pid) {
    selected = pid; for (const c of cards.values()) c.key = '';
    if (pid == null) view.reset();
    render();
  }

  function render() {
    if (!rep) return;
    const state = buildState();
    if (opt.los.checked) state.overlays.losLines = sightLines(state);
    if (opt.follow.checked && selected != null) { const s = state.snap.get(selected); if (s && s.alive) view.centerOn(s.x, s.y, Math.max(view.zoom, 2.5)); }
    view.draw(state, { time: performance.now() });
    timeEl.textContent = `${fmt(t)} / ${fmt(dur)}`;
    scrub.value = t;
    updateFeed(); updateCards(state); updateDetail(state);
  }

  // one rAF chain at most; nothing is scheduled while the tab is hidden (onHide pauses, onShow resumes)
  function setPlaying(p) {
    if (p && (root.hidden || !rep)) p = false;
    playing = p; playBtn.innerHTML = p ? '&#10074;&#10074;' : '&#9654;'; last = performance.now();
    cancelAnimationFrame(rafId); rafId = 0;
    if (p) rafId = requestAnimationFrame(loop);
  }
  /** Play/pause toggle; starting at the end of the round restarts it. */
  function togglePlay() {
    if (!rep) return;
    if (!playing && t >= dur - 1e-3) seek(0);
    setPlaying(!playing);
  }
  function seek(s) { t = Math.max(0, Math.min(dur, s)); render(); }
  function loop(now) {
    rafId = 0;
    if (!playing) return;
    t += ((now - last) / 1000) * speed; last = now;
    if (t >= dur) { t = dur; render(); setPlaying(false); return; }
    render(); rafId = requestAnimationFrame(loop);
  }
  const setSpeed = (v) => { speed = v; speedSel.value = String(v); };

  playBtn.addEventListener('click', togglePlay);
  speedSel.addEventListener('change', () => { speed = +speedSel.value; });
  scrub.addEventListener('input', () => seek(+scrub.value));
  $('.reset').addEventListener('click', () => { view.reset(); render(); });
  for (const k of ['cones', 'labels', 'follow']) opt[k].addEventListener('change', () => { if (k === 'follow' && !opt.follow.checked) view.reset(); render(); });
  picker.addEventListener('change', () => load(picker.value));

  document.addEventListener('keydown', (e) => {
    if (root.hidden || e.ctrlKey || e.metaKey || e.altKey) return;
    const tag = e.target.tagName; if (tag === 'SELECT' || tag === 'TEXTAREA' || (tag === 'INPUT' && e.target.type !== 'range' && e.target.type !== 'checkbox')) return;
    // Space (and Enter) belong to a focused control: a checkbox toggles, a button or link activates, a summary opens
    if ((e.key === ' ' || e.key === 'Enter') && e.target.closest && e.target.closest('button, a, summary, input[type="checkbox"], [role="button"]')) return;
    let h = true;
    switch (e.key) {
      case ' ': togglePlay(); break;
      case 'ArrowLeft': seek(t - (e.shiftKey ? 1 : 5)); break;
      case 'ArrowRight': seek(t + (e.shiftKey ? 1 : 5)); break;
      case 'ArrowUp': { const i = Math.min(SPEEDS.length - 1, SPEEDS.indexOf(speed) + 1); setSpeed(SPEEDS[i]); break; }
      case 'ArrowDown': { const i = Math.max(0, SPEEDS.indexOf(speed) - 1); setSpeed(SPEEDS[i]); break; }
      case ',': seek(t - 1 / rep.hz); break;
      case '.': seek(t + 1 / rep.hz); break;
      case 's': case 'S': opt.los.checked = !opt.los.checked; opt.los.dispatchEvent(new Event('change')); break;
      case 'Escape': select(null); break;
      default:
        if (/^[0-9]$/.test(e.key) && rep && rep.byPid.has(+e.key)) select(selected === +e.key ? null : +e.key); else h = false;
    }
    if (h) e.preventDefault();
  });

  function markers() {
    const items = [];
    for (const e of rep.events) {
      if (e.type === 'kill') items.push([e, 'kill', `Kill: ${rep.byPid.get(e.attacker) ? 'P' + e.attacker : '?'} > P${e.pid}`]);
      else if (['plant', 'defuse', 'explode'].includes(e.type)) items.push([e, e.type, `${e.type[0].toUpperCase() + e.type.slice(1)}${e.site ? ' ' + e.site : ''}`]);
    }
    markersEl.innerHTML = items.map(([e, cls, title]) => `<button type="button" class="mk ${cls}" style="left:${(e.f / rep.n) * 100}%" data-t="${(e.f / rep.hz).toFixed(2)}" title="${esc(title)} @ ${fmt(e.f / rep.hz)}"></button>`).join('');
  }
  feedEl.addEventListener('click', (e) => { const k = e.target.closest('.kill[data-t]'); if (k) seek(+k.dataset.t - 1); });
  markersEl.addEventListener('click', (e) => { const b = e.target.closest('.mk'); if (b) seek(+b.dataset.t - 1); });

  const errEl = $('.err');
  async function load(id) {
    const meta = index.find((r) => r.id === id) || index[0];
    let r;
    try {
      const res = await fetch(`data/replays/${meta.file}`);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      r = await res.json(); prepare(r);
      r.flights = await replayFlights(r, sample);            // grenades in flight, reconstructed (nadearcs.js)
    } catch (e) {
      console.error(e);
      errEl.hidden = false; errEl.textContent = `Could not load data/replays/${meta.file} (${e.message}).`;
      if (curId) picker.value = curId;                          // keep showing the round that is loaded
      else { const empty = $('.empty'); empty.hidden = false; empty.innerHTML = `<b>Could not load this round</b><br>${esc(meta.file)}: ${esc(e.message)}`; }
      return;
    }
    errEl.hidden = true; $('.empty').hidden = true;
    setPlaying(false);
    rep = r; curId = meta.id;
    dur = rep.duration; t = 0; selected = null; lastFeed = -1; scrub.max = dur;
    picker.value = meta.id;
    info.innerHTML = `<span class="chip ${meta.winner}">${meta.winner} win</span> <span class="muted">${esc(meta.reason)} &middot; ${fmt(meta.duration)} &middot; match ${esc(meta.match_id)} &middot; round ${meta.round_idx + 1}</span>`;
    buildCards(); markers(); view.reset();
    window.cs2Replay = { get rep() { return rep; }, get t() { return t; }, get lines() { return losCache.lines; }, get playing() { return playing; }, get rafId() { return rafId; }, seek, select, setPlaying, togglePlay };
    render(); setPlaying(true);
  }

  async function start() {
    const empty = $('.empty');
    try {
      const res = await fetch('data/replays/index.json');
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      index = await res.json();
      if (!index.length) throw new Error('empty index');
    } catch (e) {
      empty.hidden = false; empty.innerHTML = '<b>No replays found</b><br>Expected <code>data/replays/index.json</code>. Export pro rounds first (see docs/CONTRACTS.md).';
      view.draw({}, {}); return;
    }
    const groups = new Map();
    for (const r of index) { if (!groups.has(r.match_id)) groups.set(r.match_id, []); groups.get(r.match_id).push(r); }
    picker.innerHTML = [...groups].map(([m, rs]) => `<optgroup label="Match ${m}">${rs.sort((a, b) => a.round_idx - b.round_idx).map((r) =>
      `<option value="${r.id}">R${r.round_idx + 1} &middot; ${r.winner} (${r.reason}) &middot; ${fmt(r.duration)}</option>`).join('')}</optgroup>`).join('');
    await load(index.find((r) => r.id === picker.options[0].value).id);
  }

  start().catch((e) => console.error(e));
  return {
    onShow() { view.resize(); render(); if (resumeOnShow) setPlaying(true); resumeOnShow = false; },
    onHide() { resumeOnShow = playing; setPlaying(false); },
    view,
  };
}
