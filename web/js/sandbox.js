// Sandbox tab: run, inspect and edit simulated Dust2 rounds (docs/SANDBOX.md).
// The simulation core (js/sim/) is a pure module; this file is the UI around it: scenario picker, run controls,
// brain selector, editor, thoughts panel, "ask the bot" experiment. The map is drawn by js/render.js plus a
// transparent overlay canvas (js/sandbox/overlay.js).
import { createMapView, TEAM_COLORS } from './render.js';
import { createSim, validateScenario } from './sim/index.js';
import { drawOverlay, yawHandlePos } from './sandbox/overlay.js';
import { intentBars, knowledgeRows, teamPlan } from './sandbox/thoughts.js';
import * as ed from './sandbox/editor.js';
import { esc, clock, clamp, clone, HS_ICON, INTENT_COLOR, INTENT_LABEL, REASON_TEXT } from './sandbox/util.js';
import { createMatchPanel } from './sandbox/match.js';   // [match mode hook]

const SPEEDS = [0.25, 0.5, 1, 2, 4, 8];
const STORE_KEY = 'cs2bot.sandbox.custom.v1';
const BUDGET_MS = 14;                    // wall-clock budget of sim.advance() per frame (the UI never blocks longer)
const SMOKE_NOTE = 'The learned model is an untrained smoke test: its bots walk real corridors but rarely execute (most rounds time out). The real model will be dropped in after training.';
const BRAIN_LABEL = { rules: 'Pro-stats rules', learned: 'Learned model (smoke test)' };
const MATCH = '__match';                 // [match mode hook] the 'Full match' entry of the scenario picker

const store = {
  get() { try { const s = localStorage.getItem(STORE_KEY); return s ? JSON.parse(s) : null; } catch { return null; } },
  set(v) { try { localStorage.setItem(STORE_KEY, JSON.stringify(v)); return true; } catch { return false; } },
};

function template() {
  return `
  <div class="layout sbx">
    <div class="stage-col">
      <div class="sb-bar">
        <label class="sel">Scenario <select class="sb-scn" aria-label="Scenario"></select></label>
        <label class="sel">Seed <input type="number" class="sb-seed" min="0" max="999999" step="1" value="1" aria-label="Seed"></label>
        <button class="btn sb-dice" title="Random seed" type="button">Random</button>
        <button class="btn sb-reset" title="Restart the scenario (R)" type="button">Reset</button>
        <span class="seg sb-mode" role="group" aria-label="Mode">
          <button type="button" data-mode="run" aria-pressed="true">Run</button><button type="button" data-mode="edit" aria-pressed="false" title="Edit the scenario (E)">Edit</button>
        </span>
      </div>
      <div class="sb-desc muted"></div>
      <div class="stage"><canvas class="sb-map"></canvas><canvas class="sb-ov"></canvas>
        <div class="hud"><span class="hud-t">T 0</span><span class="hud-ct">CT 0</span></div>
        <div class="hud r"><span class="sb-clock mono">0:00.0</span><span class="sb-bomb mono" hidden></span></div>
        <div class="sb-banner" hidden><div class="bn-main"><b class="bn-win"></b><span class="bn-why muted"></span></div>
          <div class="bn-btns"><button class="btn bn-replay" type="button">Replay round</button><button class="btn bn-next" type="button">Next round (new seed)</button></div></div>
        <div class="sb-toast" hidden role="status"></div>
        <div class="empty sb-loading"><b>Loading the simulator...</b><span class="muted">nav mesh, line of sight, pro statistics</span></div>
      </div>
      <div class="controls sb-run">
        <button class="btn play" title="Play / pause (space)" aria-label="Play or pause" type="button">&#9654;</button>
        <button class="btn sb-step" title="One tick, 1/64 s (.)" type="button">Step tick</button>
        <button class="btn sb-dec" title="Until the next brain decision, 1/8 s (N)" type="button">Step decision</button>
        <label class="sel">Speed <select class="speed" aria-label="Speed">${SPEEDS.map((s) => `<option value="${s}"${s === 1 ? ' selected' : ''}>${s}x</option>`).join('')}</select></label>
        <span class="sb-eff muted mono" hidden></span>
        <button class="btn reset-view" title="Reset zoom" type="button">Reset view</button>
      </div>
      <div class="controls sb-ovl" aria-label="Overlays">
        <span class="muted ovl-h">Overlays</span>
        <label class="chk" title="Green lines between every pair of players that see each other"><input type="checkbox" class="o-los"> Sight lines</label>
        <label class="chk" title="Field of view cones"><input type="checkbox" class="o-cones" checked> Cones</label>
        <label class="chk" title="Place names"><input type="checkbox" class="o-labels" checked> Labels</label>
        <label class="chk" title="Planned nav path of every bot (dashed)"><input type="checkbox" class="o-paths"> All paths</label>
        <span class="ovl-sep muted">Selected bot</span>
        <label class="chk" title="Path, goal and aim target of the selected bot"><input type="checkbox" class="o-path" checked> Path + target</label>
        <label class="chk" title="Where the brain wants to look"><input type="checkbox" class="o-look" checked> Look</label>
        <label class="chk" title="Lines to the enemies the bot sees now"><input type="checkbox" class="o-sees" checked> Sees</label>
        <label class="chk" title="Rings on the enemies the bot heard in the last second"><input type="checkbox" class="o-sounds" checked> Hears</label>
        <label class="chk" title="Last-known enemy positions of the bot's team, with age"><input type="checkbox" class="o-ghosts" checked> Last known</label>
        <label class="chk" title="Where the bot's team believes the enemies are (heatmap)"><input type="checkbox" class="o-belief"> Enemy belief</label>
      </div>
      <div class="hint sb-hint">Space play/pause &middot; . step tick &middot; N step decision &middot; R reset &middot; E edit &middot; &uarr;/&darr; speed &middot; click a dot for its thoughts &middot; wheel zoom, drag pan</div>
    </div>
    <aside class="side">
      <div class="card sb-match" hidden></div>
      <div class="card sb-editor" hidden>
        <h3>Editor <span class="muted sb-ed-sub">paused: every change restarts the round from this setup</span></h3>
        <div class="ed-row"><span class="muted">Click on empty map adds</span>
          <span class="seg ed-add" role="group"><button type="button" data-add="T" aria-pressed="true">T</button><button type="button" data-add="CT" aria-pressed="false">CT</button><button type="button" data-add="" aria-pressed="false">nothing</button></span></div>
        <div class="ed-insp" hidden>
          <div class="ed-title"><b class="ed-name"></b> <button type="button" class="btn small ed-del" title="Remove (Delete key / right-click)">Remove</button></div>
          <div class="ed-grid">
            <label>Team <span class="seg ed-team" role="group"><button type="button" data-team="T">T</button><button type="button" data-team="CT">CT</button></span></label>
            <label class="inl"><input type="checkbox" class="ed-alive"> Alive</label>
            <label>HP <span class="ed-pair"><input type="range" class="ed-hp" min="1" max="100"><input type="number" class="ed-hpn" min="1" max="100"></span></label>
            <label>Armor <span class="ed-pair"><input type="number" class="ed-armor" min="0" max="100"> <label class="inl"><input type="checkbox" class="ed-helmet"> helmet</label></span></label>
            <label>Weapon <select class="ed-weapon"></select></label>
            <label>Secondary <select class="ed-sec"></select></label>
            <label class="inl ed-bombl"><input type="checkbox" class="ed-bomb"> Carries the bomb</label>
            <label class="inl ed-kitl"><input type="checkbox" class="ed-kit"> Defuse kit</label>
            <label>Yaw <span class="ed-pair"><input type="number" class="ed-yaw" min="-180" max="180"><span class="muted">&deg; (drag the white handle on the map)</span></span></label>
          </div>
        </div>
        <div class="ed-none muted">Drag a dot to move it, click empty map to add, right-click or Delete to remove. Select a player for the inspector.</div>
        <h4>Bomb and clock</h4>
        <div class="ed-grid">
          <label>Bomb <select class="ed-bstate"><option value="carried">carried by a T</option><option value="planted">planted</option><option value="dropped">dropped</option><option value="none">none</option></select></label>
          <label class="ed-place-row"><button type="button" class="btn small ed-place">Place on map</button> <span class="muted ed-bsite"></span></label>
          <label class="ed-ago-row">Planted <span class="ed-pair"><input type="number" class="ed-ago" min="0" max="40" step="1"> <span class="muted">s ago (C4 timer 40 s)</span></span></label>
          <label>Round clock <span class="ed-pair"><input type="number" class="ed-t" min="0" step="1"> <span class="muted">s elapsed</span></span></label>
          <label>Round length <span class="ed-pair"><input type="number" class="ed-rt" min="10" max="300" step="5"> <span class="muted">s</span></span></label>
        </div>
        <div class="ed-files">
          <button type="button" class="btn small ed-export">Export JSON</button>
          <label class="btn small ed-import-l">Import JSON<input type="file" class="ed-import" accept=".json,application/json" hidden></label>
          <button type="button" class="btn small ed-revert" title="Throw the edits away and reload the preset">Revert to preset</button>
          <span class="muted ed-save"></span>
        </div>
      </div>
      <div class="card sb-brains">
        <h3>Brains</h3>
        <div class="br-row"><label class="sel"><span class="T nm">T</span> <select class="br-T" aria-label="T brain"></select></label>
          <label class="sel"><span class="CT nm">CT</span> <select class="br-CT" aria-label="CT brain"></select></label></div>
        <div class="br-warn" hidden><span class="badge warn">SMOKE TEST</span> <span class="muted">${SMOKE_NOTE}</span></div>
      </div>
      <div class="card sb-thoughts">
        <h3>Thoughts</h3>
        <div class="th-empty muted">Click a bot on the map (or in the team list) to see what it thinks.</div>
        <div class="th-body" hidden>
          <div class="th-head"></div>
          <div class="th-bars"></div>
          <div class="th-ask">
            <div class="ask-h"><b>Ask the bot</b> <span class="muted ask-sub">re-queries the brain at once, without running</span></div>
            <label class="ask-row">HP <input type="range" class="ask-hp" min="1" max="100" step="1" aria-label="HP"> <output class="ask-hpv mono"></output></label>
            <label class="ask-row"><span class="ask-tl">Time left</span> <input type="range" class="ask-left" min="1" max="115" step="0.5" aria-label="Time left"> <output class="ask-leftv mono"></output></label>
            <div class="ask-foot muted"><span class="ask-note"></span> <button type="button" class="btn small ask-clear">Clear</button></div>
          </div>
          <div class="th-info"></div>
          <h4>What he knows about the enemy (own perception + calls)</h4>
          <div class="th-know"></div>
        </div>
      </div>
      <div class="card teams sb-teams"><div class="team T"><h3>T</h3><div class="plist"></div></div><div class="team CT"><h3>CT</h3><div class="plist"></div></div></div>
      <div class="card"><h3>Kill feed</h3><div class="feed"></div></div>
    </aside>
  </div>`;
}

export function init(app, root) {
  const { map, radar, weapons } = app;
  root.innerHTML = template();
  const $ = (q) => root.querySelector(q);
  const $$ = (q) => [...root.querySelectorAll(q)];
  const canvas = $('.sb-map'), ovc = $('.sb-ov'), stage = $('.stage'), octx = ovc.getContext('2d');
  const el = {
    scn: $('.sb-scn'), seed: $('.sb-seed'), desc: $('.sb-desc'), play: $('.play'), speed: $('.speed'), eff: $('.sb-eff'),
    clock: $('.sb-clock'), bomb: $('.sb-bomb'), banner: $('.sb-banner'), toast: $('.sb-toast'), loading: $('.sb-loading'),
    hudT: $('.hud-t'), hudCT: $('.hud-ct'), feed: $('.feed'), plist: { T: $('.team.T .plist'), CT: $('.team.CT .plist') },
    brain: { T: $('.br-T'), CT: $('.br-CT') }, brWarn: $('.br-warn'),
    thEmpty: $('.th-empty'), thBody: $('.th-body'), thHead: $('.th-head'), thBars: $('.th-bars'), thInfo: $('.th-info'), thKnow: $('.th-know'),
    ask: $('.th-ask'), askHp: $('.ask-hp'), askHpV: $('.ask-hpv'), askLeft: $('.ask-left'), askLeftV: $('.ask-leftv'), askTl: $('.ask-tl'), askNote: $('.ask-note'),
    editor: $('.sb-editor'),
  };
  const opt = {
    los: $('.o-los'), cones: $('.o-cones'), labels: $('.o-labels'), paths: $('.o-paths'), path: $('.o-path'), look: $('.o-look'),
    sees: $('.o-sees'), sounds: $('.o-sounds'), ghosts: $('.o-ghosts'), belief: $('.o-belief'),
  };
  const optVal = () => Object.fromEntries(Object.entries(opt).map(([k, v]) => [k, v.checked]));

  // ------------------------------------------------------------ state
  const S = {
    sim: null, ready: false, index: [], presets: new Map(),     // name -> pristine scenario JSON
    scnName: null, base: null, scn: null, custom: false,        // working scenario (edited copy of base)
    seed: 1, playing: false, speed: 1, mode: 'run', selected: null,
    brains: { T: 'rules', CT: 'rules' }, ask: null, addTeam: 'T', placing: false,
    over: false, result: null, dirty: true, needRebuild: false, lastCam: '', lastDraw: 0, active: false,
    st: null, beliefCache: { T: null, CT: null }, beliefAt: -1, feedN: -1, htmlCache: new Map(), toastT: 0, saveT: 0,
    eff: { sim: 0, wall: 0, shown: 0 }, drag: null, btn: 0, raf: 0, last: 0, thAt: 0, perf: { maxFrame: 0, frames: 0 },
  };
  const wDisp = (id) => (weapons[id] ? weapons[id].display : id ? `#${id}` : '-');
  const setHTML = (key, node, html) => { if (S.htmlCache.get(key) !== html) { S.htmlCache.set(key, html); node.innerHTML = html; } };
  const setText = (key, node, txt) => { if (S.htmlCache.get(key) !== txt) { S.htmlCache.set(key, txt); node.textContent = txt; } };

  const view = createMapView(canvas, map, radar, {
    onClick: (p, sx, sy) => {
      if (S.btn !== 0) return;                  // render.js reports every button release as a click; only the primary button counts
      if (S.mode === 'edit') {
        if (p) return select(p.pid);
        if (S.placing) return placeBomb(sx, sy);
        if (S.addTeam) return addAt(sx, sy);
        return select(null);
      }
      select(p ? p.pid : null);
    },
  });

  // [match mode hook] 'Full match': js/sandbox/match.js drives the rounds of a whole match with the economy
  const MP = createMatchPanel({
    S, root, card: $('.sb-match'), weapons, setPlaying: (p) => setPlaying(p), toast: (m) => toast(m),
    setSeed: (v) => { S.seed = v; el.seed.value = String(v); },
    loadRound: (sc, seed) => { S.matchSeed = seed; S.base = clone(sc); S.scn = clone(sc); S.hiddenDead = []; S.ask = null; S.selected = null; rebuild({ probe: true }); S.dirty = true; },
    banner: { win: $('.bn-win'), why: $('.bn-why'), next: $('.bn-next'), replay: $('.bn-replay') },
  });

  function toast(msg, ms = 3200) {
    el.toast.textContent = msg; el.toast.hidden = false; clearTimeout(S.toastT);
    S.toastT = setTimeout(() => { el.toast.hidden = true; }, ms);
  }

  // ------------------------------------------------------------ scenario / sim plumbing
  // The scenario actually simulated: the working copy plus the "ask the bot" overrides (never saved).
  function effectiveScenario() {
    const sc = clone(S.scn);
    const a = S.ask;
    if (a && S.mode === 'run') {
      const p = sc.players.find((q) => q.pid === a.pid);
      if (p && a.hp != null) { p.hp = a.hp; delete p.alive; }
      if (a.left != null) {
        const c4 = S.sim.world ? S.sim.world.rules.c4Timer : 40;
        if (sc.bomb && sc.bomb.state === 'planted') sc.t = sc.bomb.planted_t + c4 - a.left;
        else sc.t = (sc.round_time ?? 115) - a.left;
      }
    }
    return sc;
  }

  // Rebuild the world from the working scenario. probe: step one tick so the brains have decided (thoughts show).
  function rebuild({ probe = false } = {}) {
    const sim = S.sim;
    try { sim.loadScenario(effectiveScenario(), { seed: MP.active ? S.matchSeed : S.seed }); }
    catch (e) { toast('Cannot load this scenario: ' + e.message, 6000); console.warn(e); return false; }
    sim._acc = 0;
    S.over = false; S.result = null; S.feedN = -1; S.beliefAt = -1; S.eff = { sim: 0, wall: 0, shown: S.eff.shown };
    el.banner.hidden = true;
    if (probe) sim.step(1);
    S.dirty = true;
    return true;
  }

  async function ensureBrains() {
    for (const team of ['T', 'CT']) {
      if (S.brains[team] === 'learned' && !S.sim.ctx.brainModel) { toast('Loading the learned model (5 MB)...', 8000); await S.sim.loadModel(); el.toast.hidden = true; }
      S.sim.teamBrain[team] = S.brains[team];
    }
  }

  async function loadScenarioByName(name, { play = true } = {}) {
    if (name === MATCH) {                                         // [match mode hook]
      if (S.mode === 'edit') setMode('run');
      S.scnName = MATCH; S.custom = false; el.scn.value = MATCH;
      el.desc.textContent = 'A whole MR12 match (first to 13, MR3 overtimes) with the CS2 economy: money rules from the game files, buys, drops, pickups and saves drawn from the measured pro choices. The seed picks the match.';
      await ensureBrains();
      MP.start(S.seed); setPlaying(play); fillEditor(); S.dirty = true;
      return;
    }
    if (MP.active) MP.stop();
    let sc = S.presets.get(name);
    if (!sc && name === 'custom') { const saved = store.get(); sc = saved && saved.scn; }
    if (!sc) return;
    S.scnName = name; S.custom = name === 'custom';
    S.base = clone(sc); S.scn = clone(sc);
    S.hiddenDead = S.mode === 'run' ? S.scn.players.filter((p) => p.alive === false || (p.hp ?? 100) <= 0).map((p) => p.pid) : [];
    S.ask = null; S.selected = null; S.placing = false;
    if (sc.brains) for (const t of ['T', 'CT']) if (sc.brains[t]) S.brains[t] = sc.brains[t];
    syncBrainSelects();
    await ensureBrains();
    const ok = rebuild({ probe: true });
    el.scn.value = name;
    el.desc.textContent = sc.description || (name === 'custom' ? 'Your custom scenario.' : '');
    if (ok) setPlaying(play && S.mode === 'run'); else setPlaying(false);
    fillEditor(); updateAsk(true); S.dirty = true;
  }

  function markCustom() {
    if (!S.custom) {
      S.custom = true; S.scn.name = 'custom';
      S.scn.description = `Custom scenario, edited from "${S.scnName}".`;
      if (![...el.scn.options].some((o) => o.value === 'custom')) el.scn.insertAdjacentHTML('beforeend', '<option value="custom">Custom scenario (edited)</option>');
      el.scn.value = 'custom'; S.scnName = 'custom';
      el.desc.textContent = S.scn.description;
    }
    clearTimeout(S.saveT);
    S.saveT = setTimeout(save, 350);
  }

  function save() {
    const ok = store.set({ scn: S.scn, seed: S.seed, brains: S.brains, savedAt: Date.now() });
    setText('save', $('.ed-save'), ok ? 'autosaved in this browser' : 'not saved (storage unavailable)');
  }

  // edit -> rebuild at the start of the round (paused) with one probe tick so the thoughts update live
  function changed() { markCustom(); S.needRebuild = true; S.dirty = true; }

  // ------------------------------------------------------------ run control
  function setPlaying(p) {
    S.playing = !!p && !S.over && S.mode === 'run';
    el.play.innerHTML = S.playing ? '&#10074;&#10074;' : '&#9654;';
    S.last = performance.now();
  }
  function setSpeed(v) { S.speed = v; el.speed.value = String(v); }
  function resetRound({ seed, play } = {}) {
    if (seed != null) { S.seed = seed; el.seed.value = String(seed); }
    if (MP.active) { MP.start(S.seed); setPlaying(play ?? S.playing); return; }   // [match mode hook] restart the match
    S.ask = S.mode === 'run' ? null : S.ask;
    rebuild({ probe: true });
    setPlaying(play ?? S.playing); updateAsk(true);
  }
  function step(n) {
    if (!S.sim.world || S.over) return;
    setPlaying(false);
    S.sim.step(n); S.dirty = true;
  }
  const stepDecision = () => step(8 - (S.sim.world.tick % 8) || 8);

  function onRoundEnd(ev) {
    S.over = true; S.result = ev; setPlaying(false); S.dirty = true;
    const sm = S.sim.summary();
    $('.bn-win').innerHTML = `<span class="${ev.winner}">${ev.winner === 'T' ? 'Terrorists' : 'Counter-Terrorists'}</span> win`;
    $('.bn-why').textContent = `${REASON_TEXT[ev.reason] || ev.reason} · ${clock(sm.duration)} · ${sm.kills} kills`;
    el.banner.hidden = false;
    if (MP.active) MP.onRoundEnd(ev);                             // [match mode hook] pay the round, show the money
  }

  // one animation loop, running only while the tab is shown (onHide stops it, onShow / start restart it)
  function ensureLoop() { if (!S.raf && S.active && S.ready) { S.last = performance.now(); S.raf = requestAnimationFrame(frame); } }
  function frame(now) {
    S.raf = 0;
    if (!S.active) return;
    S.raf = requestAnimationFrame(frame);
    const f0 = performance.now();
    // the frame time can precede S.last (set by performance.now() in setPlaying), so the step is clamped at 0
    const dtWall = Math.max(0, Math.min(0.1, (now - S.last) / 1000)); S.last = now;
    if (S.needRebuild) { S.needRebuild = false; rebuild({ probe: true }); }
    if (S.playing && S.sim.world && !S.over) {
      const ticks = S.sim.advance(dtWall * S.speed, { budgetMs: BUDGET_MS });
      S.eff.sim += ticks / 64; S.eff.wall += dtWall; S.dirty = true;
      if (S.eff.wall >= 1) {
        const e = S.eff.sim / S.eff.wall, capped = e < S.speed * 0.85;
        S.eff.shown = capped ? e : 0; S.eff.sim = 0; S.eff.wall = 0;
        el.eff.hidden = !capped; if (capped) el.eff.textContent = `effective ${e.toFixed(1)}x (CPU cap)`;
      }
    } else if (el.eff.hidden === false && !S.playing) el.eff.hidden = true;
    const cam = `${view.cam.zoom}|${view.cam.cx}|${view.cam.cy}|${view.size.w}|${view.size.h}`;
    const idle = now - S.lastDraw > 120;
    if (S.dirty || cam !== S.lastCam || (idle && S.st && S.st.bomb && S.st.bomb.state === 'planted') || (idle && S.selected != null)) {
      S.lastCam = cam; S.lastDraw = now; S.dirty = false;
      draw(now);
    }
    const ft = performance.now() - f0;
    S.perf.frames++; if (ft > S.perf.maxFrame) S.perf.maxFrame = ft;
  }

  // ------------------------------------------------------------ drawing
  function draw(now) {
    const sim = S.sim; if (!sim.world) return;
    const o = optVal();
    const sel = S.selected;
    const needBelief = o.belief && sel != null;
    const wantFresh = needBelief && (S.beliefAt < 0 || (S.playing ? now - S.beliefAt > 250 : S.beliefAt !== sim.world.tick));
    const st = sim.state({ belief: wantFresh, sightLines: o.los, paths: o.paths });
    if (wantFresh) { S.beliefAt = S.playing ? now : sim.world.tick; for (const t of ['T', 'CT']) S.beliefCache[t] = st.debug.teams[t].enemy_belief; }
    S.st = st;
    for (const p of st.players) p.highlight = p.pid === sel;
    st.overlays.cones = o.cones; st.overlays.labels = o.labels;
    if (!o.paths) st.overlays.paths = [];
    if (needBelief) {
      const sp = st.players.find((p) => p.pid === sel);
      const vals = sp && (st.debug.teams[sp.team].enemy_belief || S.beliefCache[sp.team]);
      if (vals) st.overlays.heatmap = { values: vals, nx: 64, ny: 64, cell_px: 16, alpha: 0.7, colormap: 'viridis', normalize: true };
    }
    const hide = S.mode === 'run' ? new Set(S.hiddenDead || []) : null;
    if (hide && hide.size) st.players = st.players.filter((p) => !hide.has(p.pid));
    view.draw(st, { time: now });
    const { w, h, dpr } = view.size;
    if (ovc.width !== Math.round(w * dpr) || ovc.height !== Math.round(h * dpr)) { ovc.width = Math.round(w * dpr); ovc.height = Math.round(h * dpr); }
    drawOverlay(octx, view, { st, selected: sel, opt: o, edit: S.mode === 'edit', now });
    updateHud(st); updatePanels(st, now);
  }

  function updateHud(st) {
    const cnt = (t) => st.players.filter((p) => p.team === t && p.alive).length;
    setText('hudT', el.hudT, `T ${cnt('T')}`); setText('hudCT', el.hudCT, `CT ${cnt('CT')}`);
    setText('clock', el.clock, `${clock(st.t)} / ${clock(st.round_time)}`);
    const b = st.bomb;
    let bt = '';
    if (b.state === 'planted') bt = `C4 ${b.time_left.toFixed(1)}s${b.defuse_progress != null ? ` · defusing ${Math.round(b.defuse_progress * 100)}%` : ''}`;
    else if (b.plant_progress != null) bt = `planting ${Math.round(b.plant_progress * 100)}%`;
    else if (b.state === 'exploded') bt = 'C4 exploded'; else if (b.state === 'defused') bt = 'C4 defused';
    el.bomb.hidden = !bt; setText('bomb', el.bomb, bt);
  }

  // ------------------------------------------------------------ panels (team list, kill feed, thoughts)
  const prim = (p) => { const w = S.sim.world.byPid.get(p.pid); return w ? w.primary_id : p.weapon_id; };   // the gun (the knife is often out while running)
  const placeOf = (x, y, z) => { const nav = S.sim.ctx.nav; const q = nav.nearest(x, y, z ?? null, 250); return q && nav.areas[q.ai] ? (nav.areas[q.ai].place || 'unnamed') : '-'; };

  function updatePanels(st, now) {
    // team list
    for (const team of ['T', 'CT']) {
      const rows = st.players.filter((p) => p.team === team && (S.mode === 'edit' || !(S.hiddenDead || []).includes(p.pid))).map((p) => {
        const d = st.debug.players[p.pid];
        const hp = p.alive ? p.hp : 0;
        const intent = p.alive && d && d.intent ? d.intent : '';
        return `<button type="button" class="pc ${p.team}${p.alive ? '' : ' dead'}${p.pid === S.selected ? ' sel' : ''}" data-pid="${p.pid}">` +
          `<span class="nm">P${p.pid}</span><span class="bar"><i style="width:${hp}%" class="${hp > 50 ? 'g' : hp > 25 ? 'y' : 'r'}"></i><b>${p.alive ? hp : 'dead'}</b></span>` +
          `<span class="ar" title="armor">${p.alive && p.armor ? '&#9951;' + p.armor : ''}</span>` +
          `<span class="wp">${esc(wDisp(prim(p)))}${p.weapon_id !== prim(p) ? ' <small>knife out</small>' : ''}${p.has_bomb ? ' <em>C4</em>' : ''}${p.has_defuser ? ' <small>kit</small>' : ''}</span>` +
          `<span class="in" style="${intent ? `color:${INTENT_COLOR[intent]}` : ''}">${intent ? INTENT_LABEL[intent] : ''}</span></button>`;
      }).join('');
      setHTML('pl' + team, el.plist[team], rows || '<div class="muted">-</div>');
    }
    // kill feed
    const kills = S.sim.events().filter((e) => e.type === 'kill');
    if (kills.length !== S.feedN) {
      S.feedN = kills.length;
      const by = new Map(st.players.map((p) => [p.pid, p]));
      el.feed.innerHTML = kills.slice(-8).reverse().map((k) => {
        const a = by.get(k.attacker), v = by.get(k.pid);
        return `<div class="kill"><span class="ts mono">${clock(k.t)}</span><span class="${a ? a.team : ''}">${a ? 'P' + a.pid : '?'}</span><span class="w">${esc(wDisp(k.weapon))}</span>${k.hs ? HS_ICON : ''}<span class="${v ? v.team : ''}">P${k.pid}</span></div>`;
      }).join('') || '<div class="muted">No kills yet</div>';
    }
    // thoughts: throttled while running
    if (!S.playing || now - S.thAt > 120) { S.thAt = now; updateThoughts(st); }
  }

  function updateThoughts(st) {
    const sel = S.selected != null ? st.players.find((p) => p.pid === S.selected) : null;
    el.thEmpty.hidden = !!sel; el.thBody.hidden = !sel;
    if (!sel) return;
    const d = st.debug.players[sel.pid];
    const tdbg = st.debug.teams[sel.team] || {};
    const smoke = tdbg.smoke;
    const askOK = S.mode === 'run' && sel.alive && !MP.active;
    el.ask.hidden = !askOK;
    setHTML('head', el.thHead,
      `<span class="dh ${sel.team}">P${sel.pid} <small>${sel.team}</small></span> <span class="muted">${esc(wDisp(sel.weapon_id))} · ${sel.alive ? `${sel.hp} hp · armor ${sel.armor}${sel.helmet ? '+helmet' : ''}` : 'dead'} · ${esc(placeOf(sel.x, sel.y, sel.z))}</span>` +
      (sel.brain === 'learned' ? ` <span class="badge warn" title="${esc(SMOKE_NOTE)}">smoke test</span>` : ''));
    if (!sel.alive || !d) { setHTML('bars', el.thBars, '<div class="muted">This player is dead.</div>'); setHTML('info', el.thInfo, ''); setHTML('know', el.thKnow, ''); return; }
    const pick = d.intent_pick || d.intent;
    setHTML('bars', el.thBars,
      `<div class="pickline">Picked intent <span class="chip pick" style="color:${INTENT_COLOR[pick] || 'inherit'}">${pick ? INTENT_LABEL[pick] : '-'}</span>` +
      (d.role ? ` <span class="muted">role ${esc(d.role)}</span>` : '') + `</div>` + intentBars(d.intent_probs, pick) +
      `<div class="meters"><span>Survive <b class="mono">${d.survive != null ? (d.survive * 100).toFixed(0) + '%' : '-'}</b></span><span>Team win estimate <b class="mono">${tdbg.win_prob != null ? (tdbg.win_prob * 100).toFixed(0) + '%' : '-'}</b></span></div>`);
    const gl = d.move_target ? `${d.move_target.x}, ${d.move_target.y} (${esc(placeOf(d.move_target.x, d.move_target.y, d.move_target.z))})` : (d.move && d.move.dir_deg != null ? `direct heading ${Math.round(d.move.dir_deg)}° (${esc(d.move.mode)})` : 'none (holding)');
    const tgt = d.body && d.body.target != null ? 'P' + d.body.target : 'none';
    const list = (a) => (a && a.length ? a.map((p) => 'P' + p).join(', ') : 'nobody');
    setHTML('info', el.thInfo,
      `<dl><dt>Goal</dt><dd>${gl}</dd><dt>Look yaw</dt><dd class="mono">${d.look_yaw != null ? Math.round(d.look_yaw) + '°' : '-'} <span class="muted">(body ${Math.round(sel.yaw)}°)</span></dd>` +
      `<dt>Aim target</dt><dd>${tgt}${d.body && d.body.aim ? ` <span class="muted">${esc(d.body.aim)}</span>` : ''}</dd>` +
      `<dt>Sees now</dt><dd>${list(d.sees)}</dd><dt>Hears</dt><dd>${list(d.heard)}</dd>` +
      `<dt>Team plan</dt><dd>${esc(teamPlan(sel.team, tdbg, st.round_time)) || '-'}</dd>` +
      `<dt>Brain</dt><dd>${esc(BRAIN_LABEL[sel.brain] || sel.brain)}${smoke ? ' <span class="badge warn">smoke test</span>' : ''}</dd></dl>`);
    setHTML('know', el.thKnow, knowledgeRows(tdbg.memory, st.t, placeOf, sel.team, sel.pid));
  }

  // ------------------------------------------------------------ selection
  function select(pid) {
    if (pid === S.selected) return;
    S.selected = pid; S.ask = null; S.htmlCache.delete('head'); S.beliefAt = -1; S.dirty = true; S.thAt = 0;
    fillEditor(); updateAsk(true);
  }
  el.plist.T.addEventListener('click', (e) => { const b = e.target.closest('.pc'); if (b) select(S.selected === +b.dataset.pid ? null : +b.dataset.pid); });
  el.plist.CT.addEventListener('click', (e) => { const b = e.target.closest('.pc'); if (b) select(S.selected === +b.dataset.pid ? null : +b.dataset.pid); });

  // ------------------------------------------------------------ "Ask the bot": HP and time sliders
  function askBase() {
    const sc = S.scn, p = sc.players.find((q) => q.pid === S.selected);
    const planted = !!(sc.bomb && sc.bomb.state === 'planted');
    const c4 = S.sim.world ? S.sim.world.rules.c4Timer : 40;
    const rt = sc.round_time ?? 115;
    return { planted, hp: p ? (p.alive === false ? 100 : p.hp ?? 100) : 100, max: planted ? c4 : rt, left: planted ? sc.bomb.planted_t + c4 - (sc.t ?? 0) : rt - (sc.t ?? 0) };
  }
  function updateAsk(reset) {
    if (S.selected == null || !S.scn) return;
    const b = askBase(), a = S.ask;
    if (reset) {
      el.askHp.value = a && a.hp != null ? a.hp : b.hp;
      el.askLeft.max = String(b.max); el.askLeft.value = a && a.left != null ? a.left : clamp(b.left, 1, b.max);
      el.askTl.textContent = b.planted ? 'Bomb timer left' : 'Round time left';
    }
    el.askHpV.textContent = `${el.askHp.value} hp`; el.askLeftV.textContent = `${(+el.askLeft.value).toFixed(1)} s`;
    el.askNote.textContent = S.ask ? 'asking from the scenario start (round restarted, paused)' : 'move a slider to ask';
  }
  let askRaf = 0;
  function askChanged() {
    if (S.selected == null || S.mode !== 'run') return;
    S.ask = { pid: S.selected, hp: +el.askHp.value, left: +el.askLeft.value };
    updateAsk(false);
    if (askRaf) return;
    askRaf = requestAnimationFrame(() => {                       // at most one re-query per frame
      askRaf = 0; setPlaying(false);
      if (rebuild({ probe: true })) S.dirty = true;
    });
  }
  el.askHp.addEventListener('input', askChanged);
  el.askLeft.addEventListener('input', askChanged);
  $('.ask-clear').addEventListener('click', () => { S.ask = null; rebuild({ probe: true }); updateAsk(true); });

  // ------------------------------------------------------------ brains
  function syncBrainSelects() {
    for (const t of ['T', 'CT']) el.brain[t].value = S.brains[t];
    el.brWarn.hidden = !(S.brains.T === 'learned' || S.brains.CT === 'learned');
  }
  for (const t of ['T', 'CT']) {
    el.brain[t].innerHTML = Object.entries(BRAIN_LABEL).map(([k, v]) => `<option value="${k}">${v}${k === 'rules' ? ' (default)' : ''}</option>`).join('');
    el.brain[t].addEventListener('change', async () => {
      const kind = el.brain[t].value;
      S.brains[t] = kind; syncBrainSelects();
      try { await ensureBrains(); } catch (e) { toast('Could not load the learned model: ' + e.message, 6000); S.brains[t] = 'rules'; syncBrainSelects(); await ensureBrains(); }
      if (S.custom) markCustom();
      const mid = S.sim.world.tick > 0 && !S.over;
      if (mid) { await S.sim.setBrain(t, S.brains[t], { keepRound: true }); S.dirty = true; }       // swap live, keep the round
      else { rebuild({ probe: true }); updateAsk(true); }
    });
  }

  // ------------------------------------------------------------ editor
  const ei = {
    insp: $('.ed-insp'), none: $('.ed-none'), name: $('.ed-name'), alive: $('.ed-alive'), hp: $('.ed-hp'), hpn: $('.ed-hpn'), armor: $('.ed-armor'), helmet: $('.ed-helmet'),
    weapon: $('.ed-weapon'), sec: $('.ed-sec'), bomb: $('.ed-bomb'), kit: $('.ed-kit'), yaw: $('.ed-yaw'), bombL: $('.ed-bombl'), kitL: $('.ed-kitl'),
    bstate: $('.ed-bstate'), bsite: $('.ed-bsite'), ago: $('.ed-ago'), agoRow: $('.ed-ago-row'), placeRow: $('.ed-place-row'), place: $('.ed-place'), t: $('.ed-t'), rt: $('.ed-rt'),
  };
  const groups = ed.weaponGroups(weapons);
  const optGroups = (gs) => gs.map((g) => `<optgroup label="${g.label}">${g.items.map((i) => `<option value="${i.id}">${esc(i.name)}</option>`).join('')}</optgroup>`).join('');
  ei.weapon.innerHTML = optGroups(groups);
  ei.sec.innerHTML = '<option value="">none</option>' + optGroups(groups.filter((g) => g.cat === 'pistol'));

  function selPlayer() { return S.scn && S.selected != null ? S.scn.players.find((p) => p.pid === S.selected) : null; }

  function fillEditor() {
    if (!S.scn) return;
    const p = selPlayer();
    ei.insp.hidden = !p || S.mode !== 'edit'; ei.none.hidden = !!p;
    if (p) {
      ei.name.innerHTML = `<span class="${p.team}">P${p.pid} ${p.team}</span>`;
      for (const b of $$('.ed-team button')) b.setAttribute('aria-pressed', String(b.dataset.team === p.team));
      const alive = p.alive !== false && (p.hp ?? 100) > 0;
      ei.alive.checked = alive; ei.hp.value = ei.hpn.value = alive ? (p.hp ?? 100) : 100; ei.hp.disabled = ei.hpn.disabled = !alive;
      ei.armor.value = p.armor ?? 0; ei.helmet.checked = !!p.helmet;
      ei.weapon.value = String(p.weapon_id); if (ei.weapon.value !== String(p.weapon_id)) ei.weapon.value = '';
      ei.sec.value = p.secondary_id == null ? '' : String(p.secondary_id);
      ei.bomb.checked = !!p.has_bomb; ei.bombL.hidden = p.team !== 'T';
      ei.kit.checked = !!p.has_defuser; ei.kitL.hidden = p.team !== 'CT';
      ei.yaw.value = Math.round(p.yaw ?? 0);
    }
    const b = S.scn.bomb || { state: 'carried' };
    ei.bstate.value = b.state; ei.agoRow.hidden = b.state !== 'planted'; ei.placeRow.hidden = b.state !== 'planted' && b.state !== 'dropped';
    ei.bsite.textContent = b.state === 'planted' ? `site ${b.site}` : '';
    ei.ago.value = String(Math.round(ed.plantedAgo(S.scn)));
    ei.t.value = String(S.scn.t ?? 0); ei.rt.value = String(S.scn.round_time ?? 115);
    ei.place.classList.toggle('on', S.placing);
    $$('.ed-add button').forEach((b2) => b2.setAttribute('aria-pressed', String(b2.dataset.add === S.addTeam)));
  }

  // random spawns become fixed positions once the scenario is edited (so every player has x, y to drag and export)
  function materializePositions() {
    if (!S.scn.players.some((p) => p.spawn === 'random' || p.x == null)) return;
    try {
      S.sim.loadScenario(clone(S.scn), { seed: S.seed });
      for (const p of S.scn.players) {
        const w = S.sim.world.byPid.get(p.pid);
        if (w && (p.spawn === 'random' || p.x == null)) { p.x = Math.round(w.x * 10) / 10; p.y = Math.round(w.y * 10) / 10; p.z = Math.round(w.z * 10) / 10; p.yaw = p.yaw ?? w.yaw; delete p.spawn; }
      }
    } catch (e) { console.warn(e); }
  }

  function setMode(m) {
    if (m === S.mode) return;
    if (m === 'edit' && MP.active) { toast('The editor works on single scenarios; pick one to edit it.'); return; }   // [match mode hook]
    if (m === 'edit') materializePositions();
    S.mode = m;
    for (const b of $$('.sb-mode button')) b.setAttribute('aria-pressed', String(b.dataset.mode === m));
    el.editor.hidden = m !== 'edit'; root.classList.toggle('editing', m === 'edit');
    $('.sb-run').classList.toggle('disabled', m === 'edit');
    S.placing = false; S.ask = null;
    setPlaying(false);
    rebuild({ probe: true });
    // hide placeholders (players dead at the start) in run mode so the lists stay short
    S.hiddenDead = m === 'run' ? S.scn.players.filter((p) => p.alive === false || (p.hp ?? 100) <= 0).map((p) => p.pid) : [];
    fillEditor(); updateAsk(true); S.dirty = true; view.resize();
  }
  $$('.sb-mode button').forEach((b) => b.addEventListener('click', () => setMode(b.dataset.mode)));
  $$('.ed-add button').forEach((b) => b.addEventListener('click', () => { S.addTeam = b.dataset.add; S.placing = false; fillEditor(); }));

  function addAt(sx, sy) {
    const [x, y] = view.screenToWorld(sx, sy);
    const r = ed.addPlayer(S.scn, S.sim.ctx.nav, S.addTeam, x, y);
    if (r.error) return toast(r.error);
    S.selected = r.pid; changed(); fillEditor();
  }
  function removeSel(pid = S.selected) {
    if (pid == null || !ed.removePlayer(S.scn, pid)) return;
    if (S.selected === pid) S.selected = null;
    changed(); fillEditor();
  }
  function placeBomb(sx, sy) {
    const [x, y] = view.screenToWorld(sx, sy);
    const st = ei.bstate.value === 'dropped' ? 'dropped' : 'planted';
    const r = ed.setBomb(S.scn, S.sim.ctx.nav, S.sim.ctx.spots, { state: st, x, y, ago: +ei.ago.value || 10 });
    if (r.error) return toast(r.error);
    S.placing = false; changed(); fillEditor();
    toast(st === 'planted' ? `Bomb planted at site ${r.site}.` : 'Bomb dropped.');
  }
  $('.ed-place').addEventListener('click', () => { S.placing = !S.placing; fillEditor(); if (S.placing) toast('Click the map where the bomb goes.', 3000); });
  $('.ed-del').addEventListener('click', () => removeSel());
  for (const b of $$('.ed-team button')) b.addEventListener('click', () => { const r = ed.setPlayer(S.scn, S.selected, { team: b.dataset.team }, weapons); if (r && r.error) toast(r.error); else changed(); fillEditor(); });

  function patch(pt) { const r = ed.setPlayer(S.scn, S.selected, pt, weapons); if (r && r.error) { toast(r.error); fillEditor(); return; } changed(); }
  ei.alive.addEventListener('change', () => { patch({ alive: ei.alive.checked }); fillEditor(); });
  ei.hp.addEventListener('input', () => { ei.hpn.value = ei.hp.value; patch({ hp: +ei.hp.value }); });
  ei.hpn.addEventListener('input', () => { if (ei.hpn.value === '') return; ei.hp.value = ei.hpn.value; patch({ hp: +ei.hpn.value }); });
  ei.armor.addEventListener('input', () => { if (ei.armor.value !== '') patch({ armor: +ei.armor.value }); });
  ei.helmet.addEventListener('change', () => patch({ helmet: ei.helmet.checked }));
  ei.weapon.addEventListener('change', () => { patch({ weapon_id: +ei.weapon.value }); fillEditor(); });
  ei.sec.addEventListener('change', () => patch({ secondary_id: ei.sec.value === '' ? null : +ei.sec.value }));
  ei.bomb.addEventListener('change', () => { patch({ has_bomb: ei.bomb.checked }); fillEditor(); });
  ei.kit.addEventListener('change', () => patch({ has_defuser: ei.kit.checked }));
  ei.yaw.addEventListener('input', () => { if (ei.yaw.value !== '') patch({ yaw: +ei.yaw.value }); });
  ei.bstate.addEventListener('change', () => {
    const v = ei.bstate.value;
    if (v === 'planted' || v === 'dropped') {     // needs a position: use the current one if any, else wait for "Place on map"
      const b = S.scn.bomb;
      if (b && b.x != null) { const r = ed.setBomb(S.scn, S.sim.ctx.nav, S.sim.ctx.spots, { state: v, x: b.x, y: b.y, ago: +ei.ago.value || 10 }); if (r.error) toast(r.error); else changed(); }
      else { S.placing = true; toast(`Click the map where the bomb ${v === 'planted' ? 'is planted (inside A or B)' : 'lies'}.`, 4000); S.scn.bomb = { state: 'carried' }; ei.bstate.value = v; }
    } else { ed.setBomb(S.scn, S.sim.ctx.nav, S.sim.ctx.spots, { state: v }); changed(); }
    fillEditor();
    if (S.placing) { ei.placeRow.hidden = false; ei.place.classList.add('on'); }
  });
  ei.ago.addEventListener('input', () => { ed.setPlantedAgo(S.scn, +ei.ago.value || 0); changed(); });
  ei.t.addEventListener('input', () => { if (ei.t.value === '') return; const ago = ed.plantedAgo(S.scn); ed.setClock(S.scn, { t: +ei.t.value }); if (S.scn.bomb.state === 'planted') ed.setPlantedAgo(S.scn, ago); changed(); });
  ei.rt.addEventListener('input', () => { if (ei.rt.value !== '') { ed.setClock(S.scn, { round_time: +ei.rt.value }); changed(); } });

  $('.ed-export').addEventListener('click', () => {
    const name = S.custom ? 'custom' : S.scnName;
    const json = ed.exportScenario(S.scn, { name: S.scn.name || name, brains: S.brains });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([json], { type: 'application/json' }));
    a.download = `cs2bot_scenario_${(S.scn.name || name).replace(/[^\w-]+/g, '_')}.json`;
    document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    toast('Scenario exported.');
  });
  $('.ed-import').addEventListener('change', async (e) => {
    const f = e.target.files[0]; e.target.value = ''; if (!f) return;
    try { await importScenario(JSON.parse(await f.text()), f.name); } catch (err) { toast('Import failed: ' + err.message, 6000); }
  });
  async function importScenario(sc, fname = '') {
    validateScenario(sc);                                          // throws a readable error
    for (const p of sc.players) if (p.spawn !== 'random' && !ed.snap(S.sim.ctx.nav, p.x, p.y, p.z ?? null, 300)) throw new Error(`player ${p.pid} is not on the map`);
    sc = clone(sc); sc.name = 'custom'; sc.description = sc.description || `Imported from ${fname}.`;
    S.presets.set('custom', sc);
    if (![...el.scn.options].some((o) => o.value === 'custom')) el.scn.insertAdjacentHTML('beforeend', '<option value="custom">Custom scenario (edited)</option>');
    await loadScenarioByName('custom', { play: false });
    S.custom = true; save();
    toast(`Imported ${sc.players.length} players.`);
  }
  $('.ed-revert').addEventListener('click', async () => {
    const base = S.custom && S.base && S.base.name !== 'custom' ? S.base.name : S.index.find((s) => s.name === (S.base && S.base.name))?.name || S.index[0].name;
    await loadScenarioByName(base, { play: false }); el.scn.value = base;
  });

  // pointer editing: drag a dot / the yaw handle; right-click removes
  const rel = (e) => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  stage.addEventListener('pointerdown', (e) => {
    S.btn = e.button;
    if (S.mode !== 'edit' || e.button !== 0) return;
    const [sx, sy] = rel(e);
    const cur = S.st && S.selected != null ? S.st.players.find((p) => p.pid === S.selected) : null;
    let drag = null;
    if (cur) { const [hx, hy] = yawHandlePos(view, cur); if (Math.hypot(hx - sx, hy - sy) <= 14) drag = { type: 'yaw', pid: cur.pid }; }
    if (!drag) {
      const p = view.playerAt(sx, sy);
      if (p) {
        const [wx, wy] = view.screenToWorld(sx, sy);
        drag = { type: 'move', pid: p.pid, ox: p.x - wx, oy: p.y - wy, bad: false };
        if (S.selected !== p.pid) select(p.pid);
      }
    }
    if (!drag) return;
    e.stopPropagation(); e.preventDefault();
    S.drag = drag;
    const mv = (ev) => {
      const [x, y] = rel(ev);
      if (drag.type === 'yaw') {
        const p = S.st.players.find((q) => q.pid === drag.pid); const [px, py] = view.worldToScreen(p.x, p.y);
        const yaw = (-Math.atan2(y - py, x - px) * 180) / Math.PI;
        ed.setYaw(S.scn, drag.pid, yaw); ei.yaw.value = String(Math.round(S.scn.players.find((q) => q.pid === drag.pid).yaw));
        changed();
      } else {
        const [wx, wy] = view.screenToWorld(x, y);
        const ok = ed.movePlayer(S.scn, S.sim.ctx.nav, drag.pid, wx + drag.ox, wy + drag.oy);
        drag.bad = !ok; stage.style.cursor = ok ? 'grabbing' : 'not-allowed';
        if (ok) changed();
      }
    };
    const up = () => {
      window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up);
      if (drag.bad) toast('Not on the map: the player stays on the last valid spot.');
      stage.style.cursor = ''; S.drag = null;
    };
    window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up); window.addEventListener('pointercancel', up);
  }, true);
  stage.addEventListener('contextmenu', (e) => {
    if (S.mode !== 'edit') return;
    e.preventDefault();
    const [sx, sy] = rel(e); const p = view.playerAt(sx, sy);
    if (p) removeSel(p.pid);
  });

  // ------------------------------------------------------------ wiring of the rest of the controls
  el.play.addEventListener('click', () => { if (S.over) return; setPlaying(!S.playing); });
  $('.sb-step').addEventListener('click', () => step(1));
  $('.sb-dec').addEventListener('click', stepDecision);
  el.speed.addEventListener('change', () => { S.speed = +el.speed.value; });
  $('.reset-view').addEventListener('click', () => { view.reset(); S.dirty = true; });
  $('.sb-reset').addEventListener('click', () => resetRound({ play: S.mode === 'run' }));
  $('.sb-dice').addEventListener('click', () => resetRound({ seed: Math.floor(Math.random() * 100000), play: S.mode === 'run' }));
  el.seed.addEventListener('change', () => { const v = Math.max(0, Math.floor(+el.seed.value || 0)); resetRound({ seed: v, play: S.mode === 'run' }); });
  $('.bn-replay').addEventListener('click', () => resetRound({ play: true }));
  $('.bn-next').addEventListener('click', () => (MP.active ? MP.next() : resetRound({ seed: S.seed + 1, play: true })));
  el.scn.addEventListener('change', () => loadScenarioByName(el.scn.value, { play: S.mode === 'run' }));
  for (const k of Object.keys(opt)) opt[k].addEventListener('change', () => { S.beliefAt = -1; S.dirty = true; });

  document.addEventListener('keydown', (e) => {
    if (root.hidden || e.ctrlKey || e.metaKey || e.altKey || !S.ready || e.isComposing) return;
    const tag = e.target.tagName;
    // typing goes to the field: text inputs, selects, text areas and editable content get every key
    if (tag === 'SELECT' || tag === 'TEXTAREA' || e.target.isContentEditable || (tag === 'INPUT' && !['range', 'checkbox'].includes(e.target.type))) return;
    // Space and Enter belong to a focused control (a checkbox toggles, a button or link activates), as in the Replay tab
    if ((e.key === ' ' || e.key === 'Enter') && e.target.closest && e.target.closest('button, a, summary, input[type="checkbox"], [role="button"]')) return;
    let h = true;
    switch (e.key) {
      case ' ': if (!e.repeat && !S.over && S.mode === 'run') setPlaying(!S.playing); break;   // a held Space toggles once
      case '.': step(1); break;
      case 'n': case 'N': stepDecision(); break;
      case 'r': case 'R': resetRound({ play: S.mode === 'run' }); break;
      case 'e': case 'E': setMode(S.mode === 'edit' ? 'run' : 'edit'); break;
      case 'ArrowUp': if (tag === 'INPUT') return; setSpeed(SPEEDS[Math.min(SPEEDS.length - 1, SPEEDS.indexOf(S.speed) + 1)]); break;
      case 'ArrowDown': if (tag === 'INPUT') return; setSpeed(SPEEDS[Math.max(0, SPEEDS.indexOf(S.speed) - 1)]); break;
      case 'Delete': case 'Backspace': if (S.mode === 'edit') removeSel(); else h = false; break;
      case 'Escape': S.placing = false; select(null); break;
      default: h = false;
    }
    if (h) e.preventDefault();
  });

  // ------------------------------------------------------------ start
  async function start() {
    const sim = await createSim({ base: '' });
    S.sim = sim;
    S.index = (await sim.listScenarios()).scenarios;
    for (const e of S.index) {
      const r = await fetch(`data/scenarios/${e.file}`); if (!r.ok) throw new Error(`scenario ${e.file}: HTTP ${r.status}`);
      S.presets.set(e.name, await r.json());
    }
    const saved = store.get();
    el.scn.innerHTML = S.index.map((e) => `<option value="${e.name}">${esc(e.label)}</option>`).join('') + (sim.ctx.economy ? `<option value="${MATCH}">Full match (economy)</option>` : '') +
      (saved && saved.scn ? '<option value="custom">Custom scenario (autosaved)</option>' : '');
    sim.on('round_end', onRoundEnd);
    // warm up the JIT with a throw-away round so the first real run does not hitch
    sim.loadScenario(clone(S.presets.get(S.index[0].name)), { seed: 1 }); sim.step(40);
    el.loading.hidden = true;
    S.ready = true;
    await loadScenarioByName(S.index[0].name, { play: true });
    setText('save', $('.ed-save'), saved ? 'a custom scenario is autosaved in this browser' : '');
    view.resize(); S.dirty = true;
    ensureLoop();
    setTimeout(() => window.scrollTo(0, 0), 150);       // a #sandbox deep link would otherwise scroll the header away
  }

  const api = {
    get S() { return S; }, get sim() { return S.sim; }, get match() { return MP; }, view, select, setPlaying, setSpeed, setMode, resetRound, rebuild, loadScenarioByName, importScenario, askChanged,
    get perf() { return S.perf; },
  };
  window.cs2Sandbox = api;
  let started = null;
  const startOnce = () => (started ||= start().catch((e) => {
    console.error(e); el.loading.hidden = false;
    el.loading.innerHTML = `<b>The simulator could not start</b><span class="muted">${esc(e.message)}</span>`;
  }));
  return {
    onShow() { if (!started) window.scrollTo(0, 0); S.active = true; S.last = performance.now(); view.resize(); S.dirty = true; startOnce(); ensureLoop(); },
    onHide() { S.active = false; setPlaying(false); if (S.raf) { cancelAnimationFrame(S.raf); S.raf = 0; } },
    view, api,
  };
}

// self-mount: app.js exposes window.cs2App and fires `cs2:ready`; the Sandbox section is not hidden by default only when
// the URL hash is #sandbox, in which case the first onShow is delivered right after registration.
function mount(app) {
  const root = document.getElementById('sandbox');
  if (!root) return;
  const tab = init(app, root);
  app.registerTab('sandbox', tab);
  if (!root.hidden) tab.onShow();
}
if (window.cs2App) mount(window.cs2App); else window.addEventListener('cs2:ready', (e) => mount(e.detail), { once: true });
