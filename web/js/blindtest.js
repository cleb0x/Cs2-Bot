// "Pro or bot?" tab: a 25-40 s clip of a real pro round or a simulated round, drawn identically; the viewer guesses, then sees the source.
// Both sources are served from one folder under opaque ids (web/data/blindtest/, made by tools/export_blindtest.py), so the request
// URL and the index say nothing about the source; the answer is fetched from answers.json only after a guess.
// Test hook: window.cs2Blind exists only with ?test=1 in the page URL.
import { createMapView, SMOKE_RADIUS } from './render.js';
import { replayFlights, projectilesAt } from './nadearcs.js';

const SMOKE_LIFE = 18, MOLO_LIFE = 7, KILL_TTL = 1.6, SHOT_TTL = 0.22, FLASH_TTL = 0.5, HE_TTL = 0.5;
const DIR = 'data/blindtest/';
const LS_KEY = 'cs2bot.blindtest.v1';
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const fmt = (s) => { s = Math.max(0, s); return `${Math.floor(s / 60)}:${(s % 60).toFixed(0).padStart(2, '0')}`; };

/** Clip window rule, identical for both sources: 25-40 s, starts after the first 5 s, inside the live round, with some action. */
export function pickWindow(rep, liveDur, rnd = Math.random) {
  const hz = rep.hz, usable = liveDur - 5;
  if (usable < 25) return null;
  const act = rep.events.filter((e) => e.type === 'fire' || e.type === 'hurt' || e.type === 'kill').map((e) => e.f / hz);
  let best = null;
  for (let k = 0; k < 40; k++) {
    const len = Math.min(25 + rnd() * 15, usable), start = 5 + rnd() * (usable - len);
    const n = act.filter((t) => t >= start && t < start + len).length;
    if (!best || n > best.n) best = { start, len, n };
    if (n >= 6) return { start, len, n };
  }
  return best && best.n >= 1 ? best : null;
}

function prepare(r) {
  r.tracks.sort((a, b) => a.pid - b.pid);
  r.byPid = new Map(r.tracks.map((tr) => [tr.pid, tr]));
  r.events.sort((a, b) => a.f - b.f);
  const pair = (kind, endKind, life) => {
    const ends = r.events.filter((e) => e.type === endKind), used = new Set();
    return r.events.filter((e) => e.type === kind).map((s) => {
      let best = -1, bd = 1e9;
      ends.forEach((e, i) => { if (used.has(i) || e.f < s.f) return; const d = Math.hypot(e.x - s.x, e.y - s.y); if (d < 80 && e.f - s.f < bd) { bd = e.f - s.f; best = i; } });
      if (best >= 0) used.add(best);
      return { x: s.x, y: s.y, z: s.z, f0: s.f, f1: best >= 0 ? ends[best].f : s.f + life * r.hz };
    });
  };
  r.smokes = pair('smoke', 'smoke_end', SMOKE_LIFE);
  r.molos = pair('molotov', 'molotov_end', MOLO_LIFE);
  r.bombEvents = r.events.filter((e) => ['bomb_drop', 'bomb_pickup', 'plant', 'defuse', 'explode'].includes(e.type));
}
function sample(tr, f) {
  const n = tr.x.length, i = Math.max(0, Math.min(n - 1, Math.floor(f))), j = Math.min(n - 1, i + 1), a = Math.max(0, Math.min(1, f - i));
  const L = (arr) => arr[i] + (arr[j] - arr[i]) * a;
  const dy = ((tr.yaw[j] - tr.yaw[i] + 540) % 360) - 180;
  return { x: L(tr.x), y: L(tr.y), z: L(tr.z), yaw: (tr.yaw[i] + dy * a + 360) % 360, hp: tr.hp[i], armor: tr.armor[i], weapon: tr.weapon[i], flags: tr.flags[i], alive: !!(tr.flags[i] & 1) && tr.hp[i] > 0 };
}

export function init(app, root) {
  const { map, radar, weapons } = app;
  root.innerHTML = `
  <div class="layout bt">
    <div class="stage-col">
      <div class="stage"><canvas></canvas><div class="hud"><span class="hud-t"></span><span class="hud-ct"></span></div><div class="empty" hidden></div></div>
      <div class="timeline"><div class="bt-prog" role="progressbar" aria-label="Clip progress"><i></i></div></div>
      <div class="controls">
        <button class="btn play" aria-label="Play or pause">&#10074;&#10074;</button>
        <button class="btn small restart">Restart clip</button>
        <span class="time mono">0:00 / 0:00</span>
      </div>
    </div>
    <aside class="side">
      <div class="card bt-ask"><h3>Pro or bot?</h3>
        <p class="bt-q">Is this clip a real pro round, or a bot playing?</p>
        <div class="bt-btns"><button class="btn guess" data-g="pro">Pro</button><button class="btn guess" data-g="sim">Bot</button></div>
        <div class="bt-result" hidden></div>
        <div class="bt-err" role="alert" hidden></div>
        <button class="btn next" hidden>Next clip</button>
      </div>
      <div class="card"><h3>Score</h3><div class="bt-score"></div><button class="btn small reset-score">Reset score</button></div>
      <div class="card"><h3>Kill feed</h3><div class="feed"></div></div>
    </aside>
  </div>`;
  const $ = (q) => root.querySelector(q);
  const canvas = $('canvas'), playBtn = $('.play'), timeEl = $('.time'), feedEl = $('.feed'), progEl = $('.bt-prog i'), resultEl = $('.bt-result'), errEl = $('.bt-err');
  const view = createMapView(canvas, map, radar, {});
  const TEST = new URLSearchParams(location.search).has('test');
  let index = null, answers = null, rafId = 0, reqId = 0;
  let rep = null, cur = null, t = 0, playing = false, last = 0, answered = false, lastFeed = '';
  let score = { n: 0, ok: 0, streak: 0, best: 0, pro: [0, 0], sim: [0, 0] };
  try { const s = JSON.parse(localStorage.getItem(LS_KEY) || 'null'); if (s && s.n >= 0 && s.pro && s.sim) score = s; } catch { /* storage unavailable: score lives in memory */ }
  const save = () => { try { localStorage.setItem(LS_KEY, JSON.stringify(score)); } catch { /* ignore */ } };

  const wDisp = (id) => (weapons[id] ? weapons[id].display : id ? `#${id}` : '-');
  const wShort = (id) => (weapons[id] ? weapons[id].name : '');

  function renderScore() {
    const pct = (a) => (a[1] ? `${a[0]}/${a[1]}` : '-');
    $('.bt-score').innerHTML = `<div class="bt-big mono">${score.ok}<small> / ${score.n}</small></div>
      <dl><dt>Accuracy</dt><dd>${score.n ? Math.round((score.ok / score.n) * 100) + '%' : '-'}</dd><dt>Streak</dt><dd>${score.streak} <span class="muted">(best ${score.best})</span></dd>
      <dt>Pro clips right</dt><dd>${pct(score.pro)}</dd><dt>Bot clips right</dt><dd>${pct(score.sim)}</dd></dl>`;
  }

  function buildState(tt) {
    const f = (cur.start + tt) * rep.hz, hz = rep.hz, snap = new Map();
    const players = rep.tracks.map((tr) => {
      const s = sample(tr, f); snap.set(tr.pid, s);
      return { pid: tr.pid, team: tr.team, x: s.x, y: s.y, z: s.z, yaw: s.yaw, hp: s.hp, armor: s.armor, alive: s.alive, weapon: wShort(s.weapon), flags: s.flags, label: ' ' };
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
        if (at && vt) { const a = sample(at, e.f); events.push({ kind: 'kill', ax: a.x, ay: a.y, vx: e.x, vy: e.y, age, ttl: KILL_TTL, team: at.team, hs: e.hs }); }
      } else if (e.type === 'fire' && age < SHOT_TTL) {
        const p = snap.get(e.pid); if (p && p.alive) events.push({ kind: 'shot', x: p.x, y: p.y, yaw: p.yaw, len: 500, age, ttl: SHOT_TTL, team: rep.byPid.get(e.pid).team });
      }
    }
    let bomb = { state: 'carried' };
    for (const e of rep.bombEvents) {
      if (e.f > f) break;
      if (e.type === 'bomb_drop') bomb = { state: 'dropped', x: e.x, y: e.y };
      else if (e.type === 'bomb_pickup') bomb = { state: 'carried' };
      else if (e.type === 'plant') bomb = { state: 'planted', x: e.x, y: e.y };
      else if (e.type === 'defuse') bomb = { state: 'defused', x: bomb.x ?? e.x, y: bomb.y ?? e.y };
      else if (e.type === 'explode') bomb = { state: 'exploded', x: bomb.x ?? e.x, y: bomb.y ?? e.y };
    }
    // grenades in flight: the same reconstruction for both sources (nadearcs.js)
    const projectiles = rep.flights ? projectilesAt(rep.flights, f, hz) : [];
    return { players, smokes, molotovs, flashes, projectiles, events, bomb, overlays: { cones: true } };
  }

  function updateFeed(tt) {
    const f = (cur.start + tt) * rep.hz;
    const ks = rep.events.filter((e) => e.type === 'kill' && e.f <= f && e.f >= cur.start * rep.hz);
    const key = String(ks.length); if (key === lastFeed) return; lastFeed = key;
    feedEl.innerHTML = ks.slice(-6).reverse().map((k) => {
      const a = rep.byPid.get(k.attacker), v = rep.byPid.get(k.pid);
      return `<div class="kill"><span class="ts mono">${fmt(k.f / rep.hz - cur.start)}</span><span class="${a ? a.team : ''}">${a ? a.team : '?'}</span><span class="w">${esc(wDisp(k.weapon))}</span>${k.hs ? '<span class="hs" aria-label="headshot">HS</span>' : ''}<span class="${v ? v.team : ''}">${v ? v.team : '?'}</span></div>`;
    }).join('') || '<div class="muted">No kills yet</div>';
  }

  function render() {
    if (!rep) return;
    const state = buildState(t);
    view.draw(state, { labels: true, time: performance.now() });
    timeEl.textContent = `${fmt(t)} / ${fmt(cur.len)}`;
    progEl.style.width = (cur.len ? (t / cur.len) * 100 : 0) + '%';
    const cnt = (tm) => state.players.filter((p) => p.team === tm && p.alive).length;
    $('.hud-t').textContent = `T ${cnt('T')}`; $('.hud-ct').textContent = `CT ${cnt('CT')}`;
    updateFeed(t);
  }
  // one rAF chain at most: rafId is cancelled before every new request, and nothing runs while the tab is hidden
  function setPlaying(p) {
    if (p && (root.hidden || !rep)) p = false;
    playing = p; playBtn.innerHTML = p ? '&#10074;&#10074;' : '&#9654;'; last = performance.now();
    cancelAnimationFrame(rafId); rafId = 0;
    if (p) rafId = requestAnimationFrame(loop);
  }
  function loop(now) {
    rafId = 0;
    if (!playing) return;
    t += (now - last) / 1000; last = now;
    if (t >= cur.len) { t = cur.len; render(); setPlaying(false); return; }
    render(); if (playing) rafId = requestAnimationFrame(loop);
  }

  async function getJSON(url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`${url}: HTTP ${res.status}`);
    return res.json();
  }
  const loadIndex = async () => index || (index = await getJSON(DIR + 'index.json'));
  const loadAnswers = async () => answers || (answers = await getJSON(DIR + 'answers.json'));

  function showError(msg, retry) {
    errEl.hidden = false; errEl.innerHTML = '';
    const m = document.createElement('div'); m.textContent = msg;
    const b = document.createElement('button'); b.type = 'button'; b.className = 'btn small'; b.textContent = 'Retry';
    b.addEventListener('click', retry);
    errEl.append(m, b);
  }
  const clearError = () => { errEl.hidden = true; errEl.innerHTML = ''; };

  /** Load a new clip. The old clip, its answer state and the buttons stay untouched until the new one is installed.
   *  `source` ('pro' | 'sim') is a test hook (needs ?test=1); otherwise a uniform pick over the balanced index is a fair coin. */
  async function next(source) {
    const my = ++reqId, empty = $('.empty');
    clearError();
    let list;
    try {
      list = await loadIndex();
      if (TEST && source) { const a = await loadAnswers(); list = list.filter((m) => a[m.id].src === source); }
      if (!list.length) throw new Error(source ? `no ${source} clips` : 'the clip index is empty');
    } catch (e) {
      console.error(e);
      if (my === reqId) { showError('Could not load the clip list. Check the connection and try again.', () => next(source)); if (!cur) { empty.hidden = false; empty.textContent = 'No clip loaded'; } }
      return;
    }
    let failed = 0;
    for (let attempt = 0; attempt < 20; attempt++) {
      const meta = list[Math.floor(Math.random() * list.length)];
      let r;
      try { r = await getJSON(DIR + meta.file); prepare(r); r.flights = await replayFlights(r, sample); } catch (e) {
        console.error(e); failed++;
        if (my !== reqId) return;
        if (failed >= 3) { showError('Could not load a clip. Check the connection and try again.', () => next(source)); if (!cur) { empty.hidden = false; empty.textContent = 'No clip loaded'; } return; }
        continue;
      }
      if (my !== reqId) return;                                    // a newer request took over
      const w = pickWindow(r, meta.duration);
      if (!w) continue;
      setPlaying(false); answered = false; lastFeed = '';
      resultEl.hidden = true; resultEl.innerHTML = ''; $('.next').hidden = true;
      root.querySelectorAll('.guess').forEach((b) => { b.disabled = false; b.classList.remove('good', 'bad'); });
      rep = r; cur = { id: meta.id, meta, start: w.start, len: w.len, events: w.n };
      empty.hidden = true; t = 0;
      view.reset(); render(); setPlaying(true);
      return;
    }
    if (my === reqId) showError('No suitable clip found.', () => next(source));
  }

  async function guess(g) {
    if (answered || !cur) return;
    answered = true;
    const mine = cur;
    root.querySelectorAll('.guess').forEach((b) => { b.disabled = true; });
    let m;
    try { m = (await loadAnswers())[mine.id]; if (!m) throw new Error('no answer for this clip'); } catch (e) {
      console.error(e);
      if (cur === mine) { answered = false; root.querySelectorAll('.guess').forEach((b) => { b.disabled = false; }); showError('Could not check the answer, so this guess is not counted. Try again.', clearError); }
      return;
    }
    if (cur !== mine) return;
    clearError();
    const ok = g === m.src;
    score.n++; if (ok) { score.ok++; score.streak++; score.best = Math.max(score.best, score.streak); } else score.streak = 0;
    score[m.src][1]++; if (ok) score[m.src][0]++;
    save(); renderScore();
    const what = m.src === 'pro' ? `a real pro round: match ${esc(m.match_id)}, round ${m.round_idx + 1}` : `the simulator: seed ${esc(m.seed)}, rule brains`;
    resultEl.hidden = false;
    resultEl.innerHTML = `<div class="bt-verdict ${ok ? 'good' : 'bad'}">${ok ? 'Correct' : 'Wrong'}</div><div>This was ${what}.</div>
      <div class="muted">Clip ${fmt(cur.start)}-${fmt(cur.start + cur.len)} of a ${fmt(m.duration)} round, ${esc(m.winner)} win (${esc(m.reason)}).</div>`;
    root.querySelectorAll('.guess').forEach((b) => { b.disabled = true; b.classList.toggle('good', b.dataset.g === m.src); b.classList.toggle('bad', b.dataset.g === g && !ok); });
    $('.next').hidden = false;
  }

  root.querySelectorAll('.guess').forEach((b) => b.addEventListener('click', () => guess(b.dataset.g)));
  $('.next').addEventListener('click', () => next().catch((e) => console.error(e)));
  playBtn.addEventListener('click', () => { if (!cur) return; if (!playing && t >= cur.len - 1e-3) t = 0; setPlaying(!playing); });
  $('.restart').addEventListener('click', () => { if (!cur) return; t = 0; render(); setPlaying(true); });
  $('.reset-score').addEventListener('click', () => { score = { n: 0, ok: 0, streak: 0, best: 0, pro: [0, 0], sim: [0, 0] }; save(); renderScore(); });
  renderScore();
  if (TEST) {
    loadAnswers().catch((e) => console.error(e));
    // test hook, only with ?test=1: it exposes the answer on purpose
    window.cs2Blind = {
      get cur() { return cur && { ...cur, src: answers && answers[cur.id] ? answers[cur.id].src : undefined }; }, get answered() { return answered; },
      next, guess, setPlaying, seek: (s) => { t = Math.max(0, Math.min(cur.len, s)); render(); }, get score() { return score; },
      get playing() { return playing; }, get rafId() { return rafId; }, loadAnswers,
    };
  }

  let started = false;
  return {
    onShow() { view.resize(); if (!started) { started = true; next().catch((e) => console.error(e)); } else { render(); } },
    onHide() { setPlaying(false); },
    view,
  };
}

function mount(app) {
  const root = document.getElementById('blindtest');
  if (!root) return;
  const tab = init(app, root);
  app.registerTab('blindtest', tab);
  if (!root.hidden) tab.onShow();
}
if (window.cs2App) mount(window.cs2App); else window.addEventListener('cs2:ready', (e) => mount(e.detail), { once: true });
