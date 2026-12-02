// Sandbox "Full match" mode (docs/SANDBOX.md): plays a whole MR12 match with the economy (js/sim/match.js) in the
// Sandbox stage. Shows the scoreboard (score, round, half, sides), the buy phase (team class with the model's
// probabilities, drops, each player's money and what he bought) and, after each round, the money breakdown.
// sandbox.js calls: start(seed), stop(), onRoundEnd(), next(), active, roundSeed().
import { Match } from '../sim/match.js';
import { esc, REASON_TEXT } from './util.js';

const CLS_LABEL = { pistol: 'pistol round', eco: 'eco', force: 'force / half buy', full: 'full buy' };
const ITEM = { kevlar: 'Kevlar', vesthelm: 'Kevlar + helmet', helmet: 'Helmet', kit: 'Kit' };

export function createMatchPanel(ui) {
  // ui: { S, root, card, weapons, loadRound(scenario, seed), setPlaying(bool), toast(msg), banner: { win, why, next, replay } }
  const M = { match: null, active: false, auto: false, autoT: 0, last: null, view: 'buy' };
  const card = ui.card;
  const wname = (id) => (typeof id === 'string' ? ITEM[id] || id : ui.weapons[id] ? ui.weapons[id].display : `#${id}`);
  const money = (v) => (v == null ? '-' : '$' + Math.round(v).toLocaleString('en-US'));

  function start(seed) {
    M.match = new Match(ui.S.sim, { seed });
    M.active = true; M.last = null; M.view = 'buy';
    card.hidden = false;
    nextRound();
  }
  function stop() {
    M.active = false; M.match = null; clearTimeout(M.autoT);
    card.hidden = true;
    ui.banner.next.textContent = 'Next round (new seed)';
    ui.banner.replay.hidden = false;
  }
  function nextRound() {
    clearTimeout(M.autoT);
    const m = M.match;
    if (!m || m.over) return;
    const cur = m.prepareRound();
    M.view = 'buy';
    ui.loadRound(cur.scenario, cur.seed);
    render();
  }
  function onRoundEnd() {
    const m = M.match;
    if (!m) return;
    M.last = m.finishRound();
    M.view = 'result';
    const r = M.last;
    const wt = m.teams[r.winner_team];
    ui.banner.win.innerHTML = `<span class="${r.winner_side}">${esc(wt.name)} (${r.winner_side})</span> wins round ${r.round}`;
    ui.banner.why.textContent = `${REASON_TEXT[r.reason] || r.reason} · ${r.score_after.A}-${r.score_after.B}` + (m.over ? ` · ${m.winner ? m.teams[m.winner].name + ' wins the match' : 'draw'}` : '');
    ui.banner.replay.hidden = true;
    ui.banner.next.textContent = m.over ? 'New match (next seed)' : 'Next round';
    render();
    if (M.auto && !m.over) M.autoT = setTimeout(() => { if (M.active && ui.S.over) { nextRound(); ui.setPlaying(true); } }, 2500);
  }
  function next() {
    const m = M.match;
    if (!m) return;
    if (m.over) { const s = m.seed + 1; ui.setSeed(s); start(s); ui.setPlaying(true); return; }
    nextRound(); ui.setPlaying(true);
  }

  // ------------------------------------------------------------ rendering
  function teamBlock(t, rec, showMoney) {
    const m = M.match;
    const cur = m.current;
    const T = m.teams[t];
    const side = rec ? rec.teams[t].side : m.side[t];
    const b = rec ? rec.teams[t] : cur && cur.buy[t];
    if (!b) return '';
    const cls = rec ? rec.teams[t].cls : b.cls, clsV = rec ? rec.teams[t].cls_value : b.cls_value;
    const probs = rec ? rec.teams[t].probs : b.probs;
    const pr = probs ? Object.entries(probs).map(([k, v]) => `${k} ${(v * 100).toFixed(0)}%`).join(' · ') : 'fixed: first round of the half';
    const drops = (rec ? rec.teams[t].drops : b.drops) || [];
    const players = rec ? rec.teams[t].players : T.pids.map((pid) => {
      const bp = b.players[pid];
      return { pid, name: m.players.get(pid).name, awper: m.players.get(pid).awper, money_start: bp.money_before, spent: bp.spent, bought: bp.bought,
        received_from: bp.received_from, dropped_to: bp.dropped_to, money_freeze_end: bp.money_after, primary: bp.inv.primary };
    });
    const rows = players.map((p) => {
      const kept = rec ? null : b.players[p.pid].kept;
      const keeps = kept && kept.primary && p.primary === kept.primary ? `keeps ${wname(kept.primary)}` : '';
      const bought = p.bought.length ? (keeps ? keeps + ' · ' : '') + p.bought.map(wname).join(', ') : keeps || 'nothing';
      const extra = (p.received_from != null ? ` <span class="mm-drop">got a drop from ${esc(m.players.get(p.received_from).name)}</span>` : '') +
        (p.dropped_to != null ? ` <span class="mm-drop">dropped for ${esc(m.players.get(p.dropped_to).name)}</span>` : '');
      let tail = '';
      if (rec && showMoney) {
        const r = p.reward;
        const parts = [`team ${money(r.team)}`];
        if (r.kills) parts.push(`kills ${money(r.kills)}`);
        if (r.bomb) parts.push(`bomb ${money(r.bomb)}`);
        if (r.ct_bonus) parts.push(`dead Ts ${money(r.ct_bonus)}`);
        tail = `<div class="mm-br muted">${p.alive ? 'alive, keeps his gear' : 'died'} · ${money(p.money_freeze_end)} + ${parts.join(' + ')} = <b>${money(p.money_end)}</b></div>`;
      }
      return `<div class="mm-p"><div class="mm-l"><span><b class="${side}">${esc(p.name)}</b>${p.awper ? ' <small class="muted">AWPer</small>' : ''}</span>` +
        `<span class="mono mm-m">${money(p.money_start)} → ${money(p.money_freeze_end)}</span></div>` +
        `<div class="mm-b">${esc(bought)}${extra}</div>${tail}</div>`;
    }).join('');
    const lossTxt = rec && showMoney ? (rec.teams[t].loss_level_paid != null ? `lost: loss bonus ${money(m.E.lossPay(rec.teams[t].loss_level_paid))}` : 'won the round') :
      rec ? '' : `a loss pays ${money(m.E.lossPay(m.E.nextLossLevel(T.loss)))}`;
    return `<div class="mm-team"><div class="mm-th"><b class="${side}">${esc(T.name)}</b> <span class="chip ${side}">${side}</span>` +
      ` <span class="mm-cls">${CLS_LABEL[clsV] || clsV}</span> <span class="muted mono">${money(rec ? rec.teams[t].value : b.value)}</span></div>` +
      `<div class="muted mm-sub">buy decision: ${esc(CLS_LABEL[cls] || cls)} (${esc(pr)})${drops.length ? ` · ${drops.length} drop${drops.length > 1 ? 's' : ''}` : ''}${lossTxt ? ' · ' + lossTxt : ''}</div>` +
      rows + '</div>';
  }

  function render() {
    const m = M.match;
    if (!m) return;
    const sb = m.scoreboard();
    const showMoney = M.view === 'result' && !!M.last;
    const rec = showMoney ? M.last : (m.current ? null : M.last);
    const round = rec ? rec.round : sb.round;
    const half = rec ? rec.half.label : (m.current ? m.current.half.label : sb.half);
    const sideOf = (t) => (rec ? rec.teams[t].side : sb.sides[t]);
    card.innerHTML =
      `<h3>Full match <span class="muted mm-seed">seed ${m.seed}</span></h3>` +
      `<div class="mm-score"><span class="${sideOf('A')}">${esc(sb.teams.A.name)} <small>${sideOf('A')}</small></span>` +
      `<b class="mono">${sb.score.A} : ${sb.score.B}</b><span class="${sideOf('B')}">${esc(sb.teams.B.name)} <small>${sideOf('B')}</small></span></div>` +
      `<div class="muted mm-round">Round ${round} · ${esc(half)}${m.over ? ` · match over: ${m.winner ? esc(m.teams[m.winner].name) + ' wins' : 'draw'}` : ''}</div>` +
      `<div class="mm-ctl"><label class="chk"><input type="checkbox" class="mm-auto"${M.auto ? ' checked' : ''}> Next round automatically</label>` +
      `<span class="seg mm-view" role="group"><button type="button" data-v="buy" aria-pressed="${M.view === 'buy'}">Buy phase</button>` +
      `<button type="button" data-v="result" aria-pressed="${M.view === 'result'}"${M.last ? '' : ' disabled'}>Round money</button></span></div>` +
      `<h4>${showMoney ? `After round ${rec.round}: money breakdown` : `Buy phase of round ${round}`}</h4>` +
      teamBlock('A', rec, showMoney) + teamBlock('B', rec, showMoney) +
      `<div class="muted mm-note">Team class from the equipment value at freeze end (pro borders); buys and drops are drawn from the measured pro choices (economy.json), saves from the measured team decisions (retake.json).</div>`;
    card.querySelector('.mm-auto').addEventListener('change', (e) => { M.auto = e.target.checked; if (M.auto && ui.S.over && M.match && !M.match.over) next(); });
    for (const b of card.querySelectorAll('.mm-view button')) b.addEventListener('click', () => { if (b.disabled) return; M.view = b.dataset.v; if (M.view === 'result' && !M.last) M.view = 'buy'; render(); });
  }

  return {
    start, stop, onRoundEnd, next, render,
    get active() { return M.active; }, get match() { return M.match; },
    set auto(v) { M.auto = !!v; }, get auto() { return M.auto; },
  };
}
