// Pros vs bots tab: bots take one side of a real pro round, the other side replays the pros' recording
// (docs/PROS_VS_BOTS.md). The map is drawn by js/render.js; ghosts (where the real players went), bot markers and
// drop-outs are drawn on a transparent overlay canvas. The thoughts-panel styles of the Sandbox are reused.
import { createMapView, TEAM_COLORS } from './render.js';
import { createSim } from './sim/index.js';
import { prepareRecording, PvbRound, startTime, START_LABEL } from './sim/recorded.js';
import { makeShotModel } from './sim/shotmodel.js';
import { recordingFrames, liveBotInfo } from './sim/pvbmetrics.js';
import { esc, clock, HS_ICON, INTENT_COLOR, INTENT_LABEL, REASON_TEXT } from './sandbox/util.js';

const SPEEDS = [0.5, 1, 2, 4, 8];
const BUDGET_MS = 14;
const STORE_KEY = 'cs2bot.pvb.v1';
const BRAINS = [['rules', 'Pro-stats rules'], ['learned', 'Learned model (smoke test)'], ['still', 'Stand still (baseline)']];
const METHOD = 'Bots replace one side of a real pro round; the other side replays the pros’ recording (positions, view, shots traced from the recorded view, grenades). '
  + 'The recording is fixed, so the pros cannot react to the bots. A pro whose recording ends while he is alive in the sim (he was killed in reality, or the round ended) drops out; '
  + 'drop-outs never give the bots a kill or a win.';

const store = {
  get() { try { const s = localStorage.getItem(STORE_KEY); return s ? JSON.parse(s) : null; } catch { return null; } },
  set(v) { try { localStorage.setItem(STORE_KEY, JSON.stringify(v)); } catch { /* storage unavailable */ } },
};

function template() {
  return `
  <div class="layout sbx pvb">
    <div class="stage-col">
      <div class="sb-bar pv-bar">
        <label class="sel pv-rsel">Round <select class="pv-round" aria-label="Pro round"></select></label>
        <span class="sel">Bots play <span class="seg pv-side" role="group" aria-label="Side the bots play">
          <button type="button" data-side="T" aria-pressed="false">T</button><button type="button" data-side="CT" aria-pressed="true">CT</button></span></span>
        <label class="sel">Start <select class="pv-start" aria-label="Start moment"></select></label>
        <label class="sel">Brain <select class="pv-brain" aria-label="Bot brain">${BRAINS.map(([k, l]) => `<option value="${k}">${l}</option>`).join('')}</select></label>
      </div>
      <div class="pv-method muted">${esc(METHOD)}</div>
      <div class="stage"><canvas class="pv-map"></canvas><canvas class="pv-ov"></canvas>
        <div class="hud"><span class="hud-t">T 0</span><span class="hud-ct">CT 0</span></div>
        <div class="hud r"><span class="pv-clock mono">0:00.0</span><span class="pv-bomb mono" hidden></span></div>
        <div class="sb-banner pv-banner" hidden><div class="bn-main"><b class="bn-win"></b><span class="bn-why muted"></span></div>
          <div class="bn-btns"><button class="btn pv-again" type="button">Play again</button></div></div>
        <div class="empty pv-loading"><b>Loading...</b><span class="muted">simulator, pro round</span></div>
      </div>
      <div class="controls">
        <button class="btn play" title="Play / pause (space)" aria-label="Play or pause" type="button">&#9654;</button>
        <button class="btn pv-restart" type="button" title="Restart from the start moment (R)">Restart</button>
        <label class="sel">Speed <select class="speed" aria-label="Speed">${SPEEDS.map((s) => `<option value="${s}"${s === 2 ? ' selected' : ''}>${s}x</option>`).join('')}</select></label>
        <label class="chk" title="Where the real players the bots replaced went"><input type="checkbox" class="o-ghosts" checked> Real players</label>
        <label class="chk"><input type="checkbox" class="o-cones" checked> Cones</label>
        <label class="chk"><input type="checkbox" class="o-labels"> Labels</label>
        <button class="btn reset-view" type="button" title="Reset zoom">Reset view</button>
      </div>
      <div class="pv-legend muted">
        <span><i class="lg dot"></i>pro (recording)</span><span><i class="lg dot bot"></i>bot</span>
        <span><i class="lg ghost"></i>real player the bot replaced, with trail</span><span><i class="lg drop"></i>dropped out</span>
      </div>
    </div>
    <aside class="side">
      <div class="card pv-botcard">
        <h3>Bots vs the real players</h3>
        <div class="pv-sub muted">distance to the real player, callout, intent over the last 2 s (docs/BRAIN.md label rules)</div>
        <div class="pv-bots"></div>
      </div>
      <div class="card"><h3>Score</h3><div class="pv-score"></div></div>
      <div class="card"><h3>Drop-outs</h3><div class="pv-drops muted">none yet</div></div>
      <div class="card"><h3>Kill feed</h3><div class="feed pv-feed"></div></div>
      <div class="card pv-agg" hidden><h3>Over all real rounds</h3><div class="pv-aggb"></div></div>
    </aside>
  </div>`;
}

export function init(app, root) {
  const { map, radar, weapons } = app;
  root.innerHTML = template();
  const $ = (q) => root.querySelector(q);
  const canvas = $('.pv-map'), ovc = $('.pv-ov'), octx = ovc.getContext('2d');
  const el = { round: $('.pv-round'), start: $('.pv-start'), brain: $('.pv-brain'), play: $('.play'), speed: $('.speed'), loading: $('.pv-loading'),
    banner: $('.pv-banner'), bots: $('.pv-bots'), score: $('.pv-score'), drops: $('.pv-drops'), feed: $('.pv-feed'), clock: $('.pv-clock'), bomb: $('.pv-bomb') };
  const S = { sim: null, sm: null, extras: null, index: [], rec: null, rf: null, pvb: null, gen: 0, playing: false, speed: 2, active: false,
    side: 'CT', startKey: 'start', brain: 'rules', selected: null, last: 0, lastUi: 0, dirty: true, over: false, perf: { frames: 0, maxFrame: 0 },
    cache: new Map(), busy: false };
  const view = createMapView(canvas, map, radar, { onClick: (p) => select(p ? p.pid : null) });
  const wName = (id) => (weapons[id] ? weapons[id].display : '');

  // ------------------------------------------------------------ data
  async function getJSON(u) { const r = await fetch(u); if (!r.ok) throw new Error(`${u}: HTTP ${r.status}`); return r.json(); }
  async function loadRound(id) {
    if (S.cache.has(id)) return S.cache.get(id);
    const e = S.index.find((x) => x.id === id);
    const doc = await getJSON(`data/replays/${e.file}`);
    const rec = prepareRecording(doc, { extras: S.extras ? S.extras[id] : null, duration: e.duration, id });
    const v = { rec, rf: recordingFrames(rec, S.sim.ctx.los) };
    if (S.cache.size > 3) S.cache.delete(S.cache.keys().next().value);
    S.cache.set(id, v);
    return v;
  }

  function fillStarts() {
    const rec = S.rec;
    const keys = ['start', 't20', 't45', 'plant'];
    el.start.innerHTML = keys.map((k) => {
      const t = rec ? startTime(rec, k) : null;
      const ok = rec && t != null && t < rec.roundEndT - 1;
      return `<option value="${k}"${ok ? '' : ' disabled'}>${START_LABEL[k]}${k === 'plant' && rec && rec.plantT == null ? ' (no plant)' : ''}</option>`;
    }).join('');
    const okKeys = keys.filter((k) => !el.start.querySelector(`option[value="${k}"]`).disabled);
    if (!okKeys.includes(S.startKey)) S.startKey = okKeys[0] || 'start';
    el.start.value = S.startKey;
  }

  // ------------------------------------------------------------ (re)start a round
  async function restart() {
    const gen = ++S.gen;
    setPlaying(false);
    el.banner.hidden = true; S.over = false; S.selected = null;
    el.loading.hidden = false;
    el.loading.innerHTML = '<b>Loading...</b><span class="muted">replaying the real round up to the start moment</span>';
    try {
      const { rec, rf } = await loadRound(el.round.value);
      if (gen !== S.gen) return;
      S.rec = rec; S.rf = rf;
      fillStarts();
      if (S.brain === 'learned') await S.sim.loadModel();
      const t = startTime(rec, S.startKey);
      // a fresh Sim per run (the context is shared), so a restart during the replay phase cannot touch the new round
      const sim = await createSim({ ctx: S.sim.ctx });
      const pvb = new PvbRound(sim, rec, { botSide: S.side, start: t, brain: S.brain, seed: 1, shotModel: S.sm, yieldMs: 30,
        stale: () => gen !== S.gen });
      await pvb.init();
      if (gen !== S.gen) return;
      S.pvb = pvb;
      S.feedN = -1;
      el.loading.hidden = true;
      store.set({ round: el.round.value, side: S.side, start: S.startKey, brain: S.brain });
      S.dirty = true;
      updateUi(true);
      setPlaying(true);
    } catch (e) {
      if (gen !== S.gen) return;
      console.error(e);
      el.loading.hidden = false;
      el.loading.innerHTML = `<b>Could not start this round</b><span class="muted">${esc(e.message)}</span>`;
    }
  }

  function setPlaying(v) {
    S.playing = !!v && !!S.pvb && !S.over;
    el.play.innerHTML = S.playing ? '&#10074;&#10074;' : '&#9654;';
    S.last = performance.now();
  }

  function select(pid) { S.selected = pid; S.dirty = true; updateUi(true); }

  // ------------------------------------------------------------ main loop
  function frame(now) {
    requestAnimationFrame(frame);
    if (!S.active) { S.last = now; return; }
    const f0 = performance.now();
    const dt = Math.min(0.1, (now - S.last) / 1000); S.last = now;
    const pvb = S.pvb;
    if (S.playing && pvb && !pvb.world.over) {
      pvb.sim.advance(dt * S.speed, { budgetMs: BUDGET_MS });
      S.dirty = true;
      if (pvb.world.over) onEnd();
    }
    if (S.dirty) { S.dirty = false; draw(now); }
    if (now - S.lastUi > 200) { S.lastUi = now; updateUi(); }
    const ft = performance.now() - f0;
    S.perf.frames++; if (ft > S.perf.maxFrame) S.perf.maxFrame = ft;
  }

  function onEnd() {
    S.over = true; setPlaying(false);
    const r = S.pvb.result();
    const real = r.real;
    const who = r.outcome === 'bots' ? `Bots (${r.botSide}) win` : r.outcome === 'pros' ? `Pros (${S.pvb.proSide}) win` : 'Undecided';
    const why = r.outcome === 'undecided'
      ? 'no pro left in play: the recording ended for the pros still alive in the sim'
      : (REASON_TEXT[r.reason] || r.reason);
    $('.bn-win').textContent = who;
    $('.bn-why').textContent = `${why} · kills: bots ${r.kills.bots}, pros ${r.kills.pros} · real round: ${real.winner} won (${REASON_TEXT[real.reason] || real.reason})`;
    el.banner.hidden = false;
    updateUi(true);
  }

  // ------------------------------------------------------------ drawing
  function opts() { return { ghosts: $('.o-ghosts').checked, cones: $('.o-cones').checked, labels: $('.o-labels').checked }; }

  function draw(now) {
    const pvb = S.pvb;
    if (!pvb) { view.draw({}, { labels: true }); return; }
    const st = pvb.state({ paths: false, trail: 6 });
    S.st = st;
    const o = opts();
    const dropped = st.players.filter((p) => p.dropped);
    st.players = st.players.filter((p) => !p.dropped);
    for (const p of st.players) p.highlight = p.pid === S.selected;
    st.overlays = { cones: o.cones, labels: o.labels };
    view.draw(st, { time: now });
    drawOverlay(st, dropped, o);
  }

  function drawOverlay(st, dropped, o) {
    const { w, h, dpr } = view.size;
    if (ovc.width !== Math.round(w * dpr) || ovc.height !== Math.round(h * dpr)) { ovc.width = Math.round(w * dpr); ovc.height = Math.round(h * dpr); }
    const c = octx;
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.clearRect(0, 0, w, h);
    const P = (x, y) => view.worldToScreen(x, y);
    const zr = Math.max(5.5, Math.min(12, 7.3 * w / 1024 * view.zoom));
    c.lineCap = 'round'; c.lineJoin = 'round';
    const byPid = new Map(st.players.map((p) => [p.pid, p]));
    // ghosts: the real players the bots replaced (faint, dashed ring, trail of the last 6 s)
    if (o.ghosts) {
      for (const g of st.pvb.ghosts) {
        const col = TEAM_COLORS[g.team];
        const sel = g.pid === S.selected;
        c.save();
        c.globalAlpha = sel ? 0.8 : 0.5;
        if (g.trail.length > 1) {
          c.strokeStyle = col; c.lineWidth = sel ? 2.2 : 1.6; c.setLineDash([]);
          c.beginPath(); g.trail.forEach((q, i) => { const [sx, sy] = P(q[0], q[1]); i ? c.lineTo(sx, sy) : c.moveTo(sx, sy); }); c.stroke();
        }
        const [gx, gy] = P(g.x, g.y);
        const b = byPid.get(g.pid);
        if (b && b.alive) {      // faint link ghost -> bot (how far the bot is from the real player)
          const [bx, by] = P(b.x, b.y);
          c.globalAlpha = sel ? 0.6 : 0.22; c.setLineDash([2, 4]); c.lineWidth = 1.2;
          c.beginPath(); c.moveTo(gx, gy); c.lineTo(bx, by); c.stroke();
        }
        c.globalAlpha = sel ? 0.9 : 0.65; c.setLineDash([3, 3]); c.lineWidth = 2;
        c.fillStyle = col + '30';
        c.beginPath(); c.arc(gx, gy, zr * 0.85, 0, 7); c.fill(); c.stroke();
        c.setLineDash([]);
        if (!g.alive) {     // the real player died here
          const k = zr * 0.55;
          c.beginPath(); c.moveTo(gx - k, gy - k); c.lineTo(gx + k, gy + k); c.moveTo(gx + k, gy - k); c.lineTo(gx - k, gy + k); c.stroke();
        } else {
          c.fillStyle = col; c.font = `800 ${Math.max(8, zr * 0.95)}px system-ui, sans-serif`; c.textAlign = 'center'; c.textBaseline = 'middle';
          c.fillText(String(g.pid), gx, gy + 0.5);
        }
        c.restore();
      }
    }
    // bot marker: a small white diamond on the dot
    for (const p of st.players) {
      if (!p.bot || !p.alive) continue;
      const [sx, sy] = P(p.x, p.y);
      const r = Math.max(3.6, zr * 0.55), cx = sx - zr * 0.9, cy = sy - zr * 0.9;
      c.fillStyle = '#ffffff'; c.strokeStyle = '#0b0e13'; c.lineWidth = 1.3;
      c.beginPath(); c.moveTo(cx, cy - r); c.lineTo(cx + r, cy); c.lineTo(cx, cy + r); c.lineTo(cx - r, cy); c.closePath(); c.fill(); c.stroke();
    }
    // drop-outs: hollow grey rings where the pro left play
    for (const p of dropped) {
      const [sx, sy] = P(p.x, p.y);
      c.save(); c.globalAlpha = 0.85; c.strokeStyle = '#9aa3b2'; c.lineWidth = 2;
      c.beginPath(); c.arc(sx, sy, zr, 0, 7); c.stroke();
      c.fillStyle = '#9aa3b2'; c.font = `700 ${Math.max(8, zr * 0.9)}px system-ui, sans-serif`; c.textAlign = 'center'; c.textBaseline = 'middle';
      c.fillText(String(p.pid), sx, sy + 0.5);
      c.restore();
    }
  }

  // ------------------------------------------------------------ side panel
  const lbl = (k) => (k ? `<span class="pv-int" style="--ic:${INTENT_COLOR[k]}">${INTENT_LABEL[k]}</span>` : '<span class="muted">-</span>');

  function updateUi(force = false) {
    const pvb = S.pvb;
    if (!pvb) return;
    void force;
    const w = pvb.world;
    el.clock.textContent = clock(w.t);
    const b = w.bomb;
    if (b.state === 'planted') { el.bomb.hidden = false; el.bomb.textContent = `C4 ${Math.max(0, b.planted_t + w.rules.c4Timer - w.t).toFixed(1)} s`; }
    else el.bomb.hidden = true;
    const aliveT = w.players.filter((p) => p.alive && p.team === 'T').length, aliveC = w.players.filter((p) => p.alive && p.team === 'CT').length;
    $('.hud-t').textContent = `T ${aliveT}${pvb.botSide === 'T' ? ' bots' : ''}`;
    $('.hud-ct').textContent = `CT ${aliveC}${pvb.botSide === 'CT' ? ' bots' : ''}`;
    // per bot
    const dbg = w.brainList;
    const rows = [];   // [pid, class, inner HTML]
    for (const p of w.players.filter((q) => q.team === pvb.botSide)) {
      const inBot = pvb.t0 != null && (S.rec.deathT.get(p.pid) > pvb.t0);
      if (!inBot) continue;
      const info = liveBotInfo({ rec: S.rec, rf: S.rf, pvb, pid: p.pid });
      const brain = dbg.find((x) => x.pids && x.pids.includes(p.pid));
      const d = brain && p.alive && brain.debug ? brain.debug(p.pid) : null;
      const sel = p.pid === S.selected ? ' on' : '';
      const dist = info.dist != null ? `${info.dist} u` : '-';
      const state = !p.alive ? '<span class="bad">dead</span>' : `${p.hp} HP · ${esc(wName(p.weapon_id))}`;
      const ghost = !info.ghost_alive ? '<span class="muted">dead</span>' : esc(info.ghost_place || '?');
      rows.push([p.pid, `pv-row ${p.team}${sel}${p.alive ? '' : ' dead'}`, `
        <span class="pv-r1"><b class="nm">P${p.pid}</b><span>${state}</span><span class="mono pv-dist" title="distance to the real player">${dist}</span></span>
        <span class="pv-r2"><span>bot <b>${esc(info.place || '?')}</b></span><span>real <b>${ghost}</b></span></span>
        <span class="pv-r2"><span>bot ${lbl(info.bot_label)}${d && d.intent ? ` <small class="muted">(brain: ${esc(INTENT_LABEL[d.intent] || d.intent)})</small>` : ''}</span><span>real ${lbl(info.ghost_label)}</span></span>
        <span class="pv-r2 muted"><span>kills ${p.stats.kills}, deaths ${p.alive ? 0 : 1}</span><span>damage ${p.stats.dmg}</span></span>`]);
    }
    // the row buttons stay in place (only their contents change), so a click is never lost to a re-render
    const btns = [...el.bots.querySelectorAll('.pv-row')];
    if (!rows.length) { if (btns.length || !el.bots.firstElementChild) el.bots.innerHTML = '<div class="muted">No bot alive at the start.</div>'; }
    else if (btns.length !== rows.length || btns.some((b, i) => +b.dataset.pid !== rows[i][0])) {
      el.bots.innerHTML = rows.map(([pid]) => `<button type="button" class="pv-row" data-pid="${pid}"></button>`).join('');
    }
    el.bots.querySelectorAll('.pv-row').forEach((b, i) => {
      if (b.className !== rows[i][1]) b.className = rows[i][1];
      if (b._html !== rows[i][2]) { b._html = rows[i][2]; b.innerHTML = rows[i][2]; }
    });
    // score
    const r = pvb.result();
    el.score.innerHTML = `<div class="pv-kd"><span>Bots (${pvb.botSide}) killed <b>${r.kills.bots}</b> pros</span><span>Pros (${pvb.proSide}) killed <b>${r.kills.pros}</b> bots</span>
      ${r.kills.other ? `<span class="muted">other deaths ${r.kills.other}</span>` : ''}</div>
      <div class="muted pv-real">Real round: ${esc(S.rec.winner)} won, ${esc(REASON_TEXT[S.rec.reason] || S.rec.reason)}, at ${clock(S.rec.roundEndT)}. Start ${esc(START_LABEL[S.startKey])} (${clock(pvb.t0)}).</div>`;
    // drop-outs
    el.drops.innerHTML = pvb.dropouts.length ? pvb.dropouts.map((d) => `<div class="pv-drop"><b class="${d.team} nm">P${d.pid}</b> at ${clock(d.t)}: ${d.why === 'killed_in_reality' ? 'killed in the real round (by a player who is now a bot)' : 'the real round was over'}, ${d.hp} HP left in the sim</div>`).join('')
      : '<span class="muted">none yet (a pro drops out when his recording ends while he is alive in the sim)</span>';
    // kill feed
    const kills = w.events.filter((e) => e.type === 'kill' && !e.rec && e.t >= pvb.t0 - 1e-6);
    if (kills.length !== S.feedN) {
      S.feedN = kills.length;
      el.feed.innerHTML = kills.slice(-8).reverse().map((k) => {
        const a = k.attacker != null ? w.byPid.get(k.attacker) : null, v = w.byPid.get(k.pid);
        const tag = (p) => (p ? `<span class="${p.team}">P${p.pid}${p.team === pvb.botSide ? ' bot' : ''}</span>` : '<span class="muted">world</span>');
        return `<div class="kill"><span class="ts mono">${clock(k.t)}</span>${tag(a)} <span class="w">${esc(wName(k.weapon))}</span>${k.hs ? HS_ICON : ''} ${tag(v)}</div>`;
      }).join('') || '<span class="muted">no kills yet</span>';
    }
  }

  // ------------------------------------------------------------ controls
  el.play.addEventListener('click', () => { if (S.over) return; setPlaying(!S.playing); });
  $('.pv-restart').addEventListener('click', () => restart());
  $('.pv-again').addEventListener('click', () => restart());
  el.speed.addEventListener('change', () => { S.speed = +el.speed.value; });
  el.round.addEventListener('change', () => restart());
  el.start.addEventListener('change', () => { S.startKey = el.start.value; restart(); });
  el.brain.addEventListener('change', () => { S.brain = el.brain.value; restart(); });
  root.querySelectorAll('.pv-side button').forEach((b) => b.addEventListener('click', () => {
    S.side = b.dataset.side;
    root.querySelectorAll('.pv-side button').forEach((x) => x.setAttribute('aria-pressed', String(x === b)));
    restart();
  }));
  for (const q of ['.o-ghosts', '.o-cones', '.o-labels']) $(q).addEventListener('change', () => { S.dirty = true; });
  $('.reset-view').addEventListener('click', () => { view.reset(); S.dirty = true; });
  el.bots.addEventListener('click', (e) => { const b = e.target.closest('.pv-row'); if (b) select(S.selected === +b.dataset.pid ? null : +b.dataset.pid); });
  window.addEventListener('keydown', (e) => {
    if (!S.active || e.target.closest('input, select, textarea')) return;
    if (e.key === ' ') { e.preventDefault(); if (!S.over) setPlaying(!S.playing); }
    else if (e.key === 'r' || e.key === 'R') restart();
  });

  // ------------------------------------------------------------ start
  async function start() {
    const [sim, idx, extras, smj] = await Promise.all([createSim({ base: '' }), getJSON('data/replays/index.json'), getJSON('data/pvb/extras.json').catch(() => null), getJSON('data/pvb/shot_model.json')]);
    S.sim = sim; S.index = idx; S.extras = extras ? extras.rounds : null; S.sm = makeShotModel(sim.ctx.weapons, smj);
    el.round.innerHTML = idx.map((e) => `<option value="${e.id}">${esc(e.id)} · ${e.winner} ${esc(REASON_TEXT[e.reason] || e.reason)} · ${clock(e.duration)}</option>`).join('');
    const saved = store.get();
    if (saved && idx.some((e) => e.id === saved.round)) {
      el.round.value = saved.round; S.side = saved.side === 'T' ? 'T' : 'CT'; S.startKey = saved.start || 'start';
      S.brain = BRAINS.some(([k]) => k === saved.brain) ? saved.brain : 'rules';
    } else {
      const pick = idx.find((e) => e.reason === 'bomb_defused') || idx[0];
      el.round.value = pick.id;
    }
    el.brain.value = S.brain;
    root.querySelectorAll('.pv-side button').forEach((x) => x.setAttribute('aria-pressed', String(x.dataset.side === S.side)));
    getJSON('data/pvb/summary.json').then(showAggregate).catch(() => {});
    await restart();
    requestAnimationFrame(frame);
  }

  function showAggregate(s) {
    const m = s && s.main && s.main.windows;
    if (!m || !m.rules) return;
    const ROWS = [['rules', 'bots'], ['still', 'stand still'], ['other_pro', 'another pro'], ['nearest_pro', 'nearest-spot pro']];
    const d = (k, part, h) => { const a = m[k] && m[k].by_start && m[k].by_start[part]; const x = a && a.dist_to_real[h]; return x && x.p50 != null ? Math.round(x.p50) : '-'; };
    const sec = (part, title) => `<tr><th colspan="4" class="pv-tsec">${title}</th></tr>` + ROWS.filter(([k]) => m[k]).map(([k, name]) =>
      `<tr><td>${name}</td><td>${d(k, part, 2)}</td><td>${d(k, part, 5)}</td><td>${d(k, part, 10)}</td></tr>`).join('');
    const fr = s.main.full_rounds && s.main.full_rounds.rules ? s.main.full_rounds.rules.all : null;
    $('.pv-aggb').innerHTML = `<div class="muted">${s.main.rounds} val+test rounds, both sides (data/pvb/summary.json). Median distance (u) to the real player after the hand-over:</div>
      <table class="pv-tab"><tr><th></th><th>+2 s</th><th>+5 s</th><th>+10 s</th></tr>${sec('start', 'round start')}${sec('mid', 'mid-round take-over')}</table>
      ${fr ? `<div class="muted">Full rounds: bots killed ${fr.kills.bots} pros, pros killed ${fr.kills.pros} bots (the pros cannot react).</div>` : ''}`;
    $('.pv-agg').hidden = false;
  }

  window.cs2Pvb = { get S() { return S; }, restart, setPlaying, select, view };
  let started = null;
  const startOnce = () => (started ||= start().catch((e) => {
    console.error(e); el.loading.hidden = false;
    el.loading.innerHTML = `<b>Pros vs bots could not start</b><span class="muted">${esc(e.message)}</span>`;
  }));
  return {
    onShow() { S.active = true; S.last = performance.now(); view.resize(); S.dirty = true; startOnce(); },
    onHide() { S.active = false; setPlaying(false); },
  };
}

function mount(app) {
  const root = document.getElementById('pvb');
  if (!root) return;
  const tab = init(app, root);
  app.registerTab('pvb', tab);
  if (!root.hidden) tab.onShow();
}
if (window.cs2App) mount(window.cs2App); else window.addEventListener('cs2:ready', (e) => mount(e.detail), { once: true });
