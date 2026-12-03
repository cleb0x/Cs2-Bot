// HTML for the Thoughts card (intent bars, survive, sees/hears, team knowledge) and the team list.
import { INTENTS, INTENT_LABEL, INTENT_COLOR, esc } from './util.js';
import { snapshotView } from '../brain/knowledge.js';

export function intentBars(probs, pick) {
  if (!probs) return '<div class="muted">No decision yet. Press play or step once.</div>';
  return `<div class="ibars">${INTENTS.map((k) => {
    const v = probs[k] ?? 0;
    return `<div class="ib${k === pick ? ' pick' : ''}" title="${INTENT_LABEL[k]}: ${(v * 100).toFixed(1)}%">` +
      `<span class="il">${INTENT_LABEL[k]}</span><span class="itrack"><i style="width:${(v * 100).toFixed(1)}%;background:${INTENT_COLOR[k]}"></i></span>` +
      `<span class="iv mono">${v >= 0.995 ? '100' : (v * 100).toFixed(v < 0.1 ? 1 : 0)}%</span></div>`;
  }).join('')}</div>`;
}

// roundTime: the round's length (s); a predicted entry beyond it (tplan.js stops its search at 200 s) means none
export function teamPlan(team, dbg, roundTime = 115) {
  if (!dbg || !dbg.plan) return '';
  const p = dbg.plan;
  if (team === 'T') {
    const entry = p.entered != null ? `on the site at ${p.entered.toFixed(1)} s` : p.phase === 'planted' ? '' : p.arrive != null && p.arrive <= roundTime ? `entry predicted at ${p.arrive.toFixed(1)} s` : 'no entry predicted';
    return `${esc(p.name)} (${p.site || '?'}), phase ${esc(p.phase)}${entry ? `, ${entry}` : ''}${p.save ? ' (save)' : ''}${p.p_save != null ? `, pros save ${(p.p_save * 100).toFixed(0)}%` : ''}`;
  }
  const r = p.retake;
  return `phase ${esc(p.phase)}${p.rotated ? ', rotated' : ''}${r ? `, retake ${r.site}${r.save ? ' (save)' : ''}${r.p_save != null ? `, pros save ${(r.p_save * 100).toFixed(0)}%` : ''}` : ''}`;
}

export function knowledgeRows(mem, t, placeOf, ownTeam, viewer = null) {
  if (!mem) return '';
  // what this player knows: his own perception at once + his team's calls after the measured delay (knowledge.js view)
  const view = viewer != null && mem.direct ? snapshotView(mem, viewer) : null;
  const rows = mem.enemies.map((e0) => {
    const e = view ? { ...e0, ...view.get(e0.pid), seen_by: e0.seen_by } : e0;
    let what;
    if (e.dead) what = '<span class="muted">dead</span>';
    else if (e.seen_by.length) what = `<b class="ok">seen now</b> by ${e.seen_by.map((p) => 'P' + p).join(', ')}`;
    else if (e.source === 'none') what = '<span class="muted">no information (assumed at spawn)</span>';
    else what = `${e.source} ${(t - e.t).toFixed(1)} s ago, ${esc(placeOf(e.x, e.y, e.z))}`;
    if (view && !e.dead && e.source !== 'none') what += ` <span class="muted">(${e.via === 'self' ? 'own' : 'called'}${e.hp < 100 ? `, ~${Math.round(e.hp)} hp` : ''})</span>`;
    return `<div class="kn"><span class="${ownTeam === 'T' ? 'CT' : 'T'} nm">P${e.pid}</span><span>${what}</span></div>`;
  });
  return rows.join('') || '<div class="muted">-</div>';
}
