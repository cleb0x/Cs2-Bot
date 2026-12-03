// Scorecard tab: bot vs pro metrics from data/sim/scorecard.json (tools/scorecard.mjs, docs/SCORECARD.md).
import { createMapView } from './render.js';

const esc = (s) => String(s ?? '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const PRO = '#d5dbe6', BOT = '#b985ff';   // one colour per source, used by every chart
const STATUS = { close: ['close', '✓'], off: ['off', '▲'], far: ['far', '✖'], 'n/a': ['n/a', '–'] };
const WINDOWS = [['pos_0_20', 'Positions 0-20 s'], ['pos_20_45', 'Positions 20-45 s'], ['pos_45_75', 'Positions 45-75 s'], ['pos_75_plus', 'Positions after 75 s'], ['pos_post', 'Positions after the plant'], ['deaths', 'Deaths'], ['kills', 'Kills']];
const QS = ['p10', 'p25', 'p50', 'p75', 'p90'];

const num = (v, unit) => {
  if (v == null) return '-';
  const a = Math.abs(v);
  return (a >= 100 ? v.toFixed(0) : a >= 10 ? v.toFixed(1) : v.toFixed(2)) + (unit ? '' : '');
};
function valText(m, which) {
  const v = m[which];
  if (v == null) return '-';
  if (m.kind === 'share') return (v * 100).toFixed(1) + '%';
  if (m.kind === 'value') return num(v);
  if (m.kind === 'quantiles') return `${num(v.p50)} <span class="muted">(${num(v.p10)}-${num(v.p90)})</span>`;
  if (m.kind === 'vector') return `<span class="muted">${m.labels.length} bins</span>`;
  return '-';
}
function diffText(m) {
  if (m.kind === 'heatmap') return `r ${m.pearson.toFixed(2)}`;
  if (m.status === 'n/a') return '-';
  if (m.measure === 'pts') return m.diff.toFixed(1) + ' pts';
  if (m.measure === 'tv') return 'TV ' + m.diff.toFixed(2);
  if (m.measure === 'rel') return (m.diff * 100).toFixed(0) + '%';
  return m.diff.toFixed(1);
}

// ---- inline charts (viewBox units, scale to the cell width) ----
const bars2 = (b, p, max) => {
  const w = (v) => Math.max(0, Math.min(100, (v / max) * 100));
  return `<svg viewBox="0 0 100 18" preserveAspectRatio="none" class="ch" role="img" aria-label="pro ${p}, bot ${b}"><rect x="0" y="1" width="${w(p)}" height="7" rx="1.5" fill="${PRO}"/><rect x="0" y="10" width="${w(b)}" height="7" rx="1.5" fill="${BOT}"/></svg>`;
};
function chart(m) {
  if (m.kind === 'share') return bars2(m.bot, m.pro, Math.max(m.bot, m.pro, 0.02) * 1.15);
  if (m.kind === 'value') return bars2(m.bot, m.pro, Math.max(m.bot, m.pro, 1e-6) * 1.15);
  if (m.kind === 'quantiles') {
    const max = Math.max(m.bot.p90, m.pro.p90) * 1.05 || 1, x = (v) => (v / max) * 100;
    const lane = (q, y, c) => `<line x1="${x(q.p10)}" x2="${x(q.p90)}" y1="${y}" y2="${y}" stroke="${c}" stroke-width="1.2"/><rect x="${x(q.p25)}" y="${y - 3}" width="${Math.max(0.6, x(q.p75) - x(q.p25))}" height="6" rx="1.5" fill="${c}" fill-opacity=".45"/><rect x="${x(q.p50) - 0.7}" y="${y - 4.5}" width="1.4" height="9" fill="${c}" stroke="#151a23" stroke-width=".3"/>`;
    return `<svg viewBox="0 0 100 20" preserveAspectRatio="none" class="ch" role="img" aria-label="quantile dot plot, pro and bot">${lane(m.pro, 5, PRO)}${lane(m.bot, 15, BOT)}</svg>`;
  }
  if (m.kind === 'vector') {
    const n = m.labels.length, max = Math.max(...m.bot, ...m.pro, 1e-9) * 1.08, gw = 100 / n, bw = Math.min(gw * 0.4, 3.2);
    let s = '';
    for (let i = 0; i < n; i++) {
      const hb = (m.bot[i] / max) * 22, hp = (m.pro[i] / max) * 22, x0 = i * gw + gw / 2;
      s += `<g><title>${esc(m.labels[i])}: pro ${m.pro[i]}, bot ${m.bot[i]}</title><rect x="${x0 - bw}" y="${24 - hp}" width="${bw - 0.2}" height="${hp}" fill="${PRO}"/><rect x="${x0 + 0.2}" y="${24 - hb}" width="${bw - 0.2}" height="${hb}" fill="${BOT}"/><rect x="${i * gw}" y="0" width="${gw}" height="24" fill="transparent"/></g>`;
    }
    return `<svg viewBox="0 0 100 25" preserveAspectRatio="none" class="ch tall" role="img" aria-label="paired bars per bin, pro and bot">${s}<line x1="0" x2="100" y1="24.3" y2="24.3" stroke="#3a4558" stroke-width=".5"/></svg>`;
  }
  if (m.kind === 'heatmap') {
    const r = Math.max(0, m.pearson);
    return `<svg viewBox="0 0 100 12" preserveAspectRatio="none" class="ch" role="img" aria-label="Pearson r ${m.pearson}"><rect x="0" y="3" width="100" height="6" rx="1.5" fill="#222a38"/><rect x="0" y="3" width="${r * 100}" height="6" rx="1.5" fill="${BOT}"/><line x1="60" x2="60" y1="1" y2="11" stroke="#8b97a9" stroke-width=".6"/><line x1="80" x2="80" y1="1" y2="11" stroke="#8b97a9" stroke-width=".6"/></svg>`;
  }
  return '';
}
function vectorTable(m) {
  const f = (v) => (m.measure === 'rel' ? num(v) : (v * 100).toFixed(1) + '%');
  return `<details class="vt"><summary>Values per bin</summary><table class="vtab"><thead><tr><th></th><th>Pro</th><th>Bot</th></tr></thead><tbody>${m.labels.map((l, i) => `<tr><td>${esc(l)}</td><td class="mono">${f(m.pro[i])}</td><td class="mono">${f(m.bot[i])}</td></tr>`).join('')}</tbody></table></details>`;
}

function metricRow(m) {
  const [st, icon] = STATUS[m.status] || STATUS['n/a'];
  return `<div class="mrow">
    <div class="mname">${esc(m.name)}<div class="mnote muted">${esc(m.note || '')}</div></div>
    <div class="mval"><span class="sw bot"></span>${m.kind === 'heatmap' ? '' : valText(m, 'bot')}</div>
    <div class="mval"><span class="sw pro"></span>${m.kind === 'heatmap' ? '' : valText(m, 'pro')}</div>
    <div class="mdiff mono">${diffText(m)}</div>
    <div class="mst"><span class="st ${st.replace('/', '')}"><b aria-hidden="true">${icon}</b> ${st}</span>${m.evidence === 'calibrated' ? '<div class="mnote muted" title="' + esc(m.calibrated) + '">calibration check</div>' : m.evidence === 'other_group' ? `<div class="mnote muted">pro: ${m.pro_group === 'all' ? 'all rounds' : esc(m.pro_group)}</div>` : ''}</div>
    <div class="mch">${chart(m)}${m.kind === 'vector' ? vectorTable(m) : ''}</div>
  </div>`;
}

export function init(app, root) {
  root.innerHTML = `
  <div class="sc">
    <div class="card sc-head">
      <div class="sc-top">
        <label class="sel">Run <select class="run"></select></label>
        <div class="sc-legend"><span class="sw pro"></span>Pro <span class="sw bot"></span>Bot</div>
      </div>
      <div class="sc-meta muted"></div>
      <div class="sc-banner" hidden></div>
      <div class="sc-sum"></div>
      <div class="sc-thr muted"></div>
    </div>
    <div class="card sc-heat" hidden>
      <h3>Positions: pro vs bot</h3>
      <div class="sc-hctl">
        <span class="seg"><button class="btn small side on" data-s="T">T</button><button class="btn small side" data-s="CT">CT</button></span>
        <label class="sel">Window <select class="win"></select></label>
        <span class="sc-hinfo"></span>
      </div>
      <div class="sc-maps">
        <figure><figcaption><span class="sw pro"></span>Pro</figcaption><div class="stage sm"><canvas class="cv-pro"></canvas></div></figure>
        <figure><figcaption><span class="sw bot"></span>Bot</figcaption><div class="stage sm"><canvas class="cv-bot"></canvas></div></figure>
      </div>
    </div>
    <div class="sc-groups"></div>
    <div class="sc-gaps card" hidden><h3>Biggest gaps</h3><ol class="gaps"></ol></div>
    <p class="muted sc-foot">Method, thresholds and per-group tables: docs/SCORECARD.md. Regenerate with <code>node tools/scorecard.mjs</code>.</p>
  </div>`;
  const $ = (q) => root.querySelector(q);
  const sel = $('.run'), groupsEl = $('.sc-groups');
  let card = null, proHeat = null, run = null, side = 'T', win = 'pos_0_20';
  const simCache = new Map();
  let viewPro = null, viewBot = null;

  async function botMaps(r) {
    if (!simCache.has(r.file)) {
      const p = fetch(r.file).then((x) => { if (!x.ok) throw new Error(`${r.file}: HTTP ${x.status}`); return x.json(); }).then((s) => new Map(s.heatmaps.maps.map((m) => [m.key, m])));
      simCache.set(r.file, p);
    }
    return simCache.get(r.file);
  }

  async function drawHeat() {
    if (!run || !proHeat) return;
    const key = `${side}_${win}`;
    const row = run.metrics.find((m) => m.kind === 'heatmap' && m.key === key);
    let bm = null;
    try { bm = await botMaps(run); } catch (e) { console.error(e); }
    const grp = run.reference_group && proHeat.groups && proHeat.groups[run.reference_group];
    const pm = (grp && grp.maps.find((m) => m.key === key)) || proHeat.maps.find((m) => m.key === key), bmap = bm && bm.get(key);
    const g = proHeat.grid;
    const ov = (m) => ({ overlays: { labels: true, heatmap: m ? { values: m.values, nx: g.nx, ny: g.ny, cell_px: g.cell_px, alpha: 0.85, colormap: 'inferno', normalize: false } : null } });
    viewPro.draw(ov(pm), { labels: true, dim: 0.5 }); viewBot.draw(ov(bmap), { labels: true, dim: 0.5 });
    $('.sc-hinfo').innerHTML = row ? `<span class="st ${row.status}"><b aria-hidden="true">${STATUS[row.status][1]}</b> ${row.status}</span> <span class="mono">r ${row.pearson.toFixed(2)}, intersection ${row.intersection.toFixed(2)}</span>` : '<span class="muted">no such map in this run</span>';
    const nb = bmap ? bmap.n : null;
    $('.sc-hinfo').title = `pro samples ${pm ? pm.n : '-'}, bot samples ${nb ?? '-'}`;
  }

  function showRun(id) {
    run = card.runs.find((r) => r.id === id) || card.runs[0];
    const c = run.counts;
    $('.sc-meta').textContent = `${run.rounds} rounds of ${run.scenario}, brains T ${run.brains.T} / CT ${run.brains.CT}, seed ${run.seed}, pro group ${run.reference_group}`;
    const ban = $('.sc-banner');
    ban.hidden = !run.smoke_model;
    ban.textContent = run.smoke_model ? 'Smoke-test model: the learned brain was trained only to prove the pipeline, and this run has just a few rounds. Read these rows as a pipeline check, not as a result.' : '';
    const pct = (n) => (c.total ? (n / c.total) * 100 : 0);
    $('.sc-sum').innerHTML = `<div class="sbar" role="img" aria-label="${c.close} close, ${c.off} off, ${c.far} far"><i class="close" style="width:${pct(c.close)}%"></i><i class="off" style="width:${pct(c.off)}%"></i><i class="far" style="width:${pct(c.far)}%"></i></div>
      <div class="scnt"><span class="st close"><b aria-hidden="true">✓</b> ${c.close} close</span><span class="st off"><b aria-hidden="true">▲</b> ${c.off} off</span><span class="st far"><b aria-hidden="true">✖</b> ${c.far} far</span><span class="muted">of ${c.total} independent metrics${run.counts_calibrated ? `; not counted: ${run.counts_calibrated.total} calibration checks, ${run.counts_other_group.total} against another pro group` : ''}</span></div>`;
    const t = card.thresholds;
    $('.sc-thr').textContent = `close / off: shares <= ${t.pts.close} / ${t.pts.off} pts; scalars and quantiles <= ${t.rel.close * 100}% / ${t.rel.off * 100}%; distributions TV <= ${t.tv.close} / ${t.tv.off}; heatmaps r >= ${t.pearson.close} / ${t.pearson.off}. Anything worse is far.`;
    // heatmap block
    const maps = run.metrics.filter((m) => m.kind === 'heatmap');
    $('.sc-heat').hidden = !maps.length;
    const avail = WINDOWS.filter(([w]) => maps.some((m) => m.key === `T_${w}` || m.key === `CT_${w}`));
    $('.win').innerHTML = avail.map(([w, l]) => `<option value="${w}">${l}</option>`).join('');
    if (!avail.some(([w]) => w === win)) win = avail[0] ? avail[0][0] : win;
    $('.win').value = win;
    // groups
    groupsEl.innerHTML = run.groups.map((g) => {
      const ms = run.metrics.filter((m) => m.group === g);
      const cnt = { close: 0, off: 0, far: 0 }; ms.forEach((m) => { if (cnt[m.status] !== undefined && (m.evidence || 'independent') === 'independent') cnt[m.status]++; });   // as the headline: independent rows only
      return `<details class="card grp" open><summary><h3>${esc(g)}</h3><span class="gcnt"><span class="st close">${cnt.close}</span><span class="st off">${cnt.off}</span><span class="st far">${cnt.far}</span></span></summary>
        <div class="mhead"><div>Metric</div><div><span class="sw bot"></span>Bot</div><div><span class="sw pro"></span>Pro</div><div>Diff</div><div>Status</div><div>Chart</div></div>
        ${ms.map(metricRow).join('')}</details>`;
    }).join('');
    const gaps = run.metrics.filter((m) => (m.evidence || 'independent') === 'independent' && (m.status === 'off' || m.status === 'far')).sort((a, b) => b.sev - a.sev).slice(0, 8);
    $('.sc-gaps').hidden = !gaps.length;
    $('.gaps').innerHTML = gaps.map((m) => `<li><span class="st ${m.status}">${m.status}</span> ${esc(m.group)}: <b>${esc(m.name)}</b> <span class="muted">${diffText(m)}</span></li>`).join('');
    drawHeat();
  }

  sel.addEventListener('change', () => showRun(sel.value));
  root.querySelectorAll('.side').forEach((b) => b.addEventListener('click', () => { side = b.dataset.s; root.querySelectorAll('.side').forEach((x) => x.classList.toggle('on', x === b)); drawHeat(); }));
  $('.win').addEventListener('change', () => { win = $('.win').value; drawHeat(); });

  let started = false;
  async function start() {
    try {
      const [c, h] = await Promise.all([fetch('data/sim/scorecard.json').then((r) => { if (!r.ok) throw new Error('scorecard.json: HTTP ' + r.status); return r.json(); }),
        fetch('data/stats/heatmaps.json').then((r) => (r.ok ? r.json() : null)).catch(() => null)]);
      card = c; proHeat = h;
    } catch (e) {
      groupsEl.innerHTML = '<div class="coming"><h2>No scorecard yet</h2><p>Run <code>node tools/scorecard.mjs</code> to generate <code>data/sim/scorecard.json</code>.</p></div>';
      console.error(e); return;
    }
    viewPro = createMapView($('.cv-pro'), app.map, app.radar); viewBot = createMapView($('.cv-bot'), app.map, app.radar);
    sel.innerHTML = card.runs.map((r) => `<option value="${esc(r.id)}">${esc(r.label)} (${r.rounds} rounds)</option>`).join('');
    window.cs2Scorecard = { get run() { return run; }, showRun, card };
    showRun(card.runs[0].id);
  }
  return {
    onShow() { if (!started) { started = true; start().catch((e) => console.error(e)); } else if (viewPro) { viewPro.resize(); viewBot.resize(); drawHeat(); } },
  };
}

function mount(app) {
  const root = document.getElementById('scorecard');
  if (!root) return;
  const tab = init(app, root);
  app.registerTab('scorecard', tab);
  if (!root.hidden) tab.onShow();
}
if (window.cs2App) mount(window.cs2App); else window.addEventListener('cs2:ready', (e) => mount(e.detail), { once: true });
