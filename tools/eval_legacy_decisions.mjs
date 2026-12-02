// Score the rule brain's former hand-set intent weights (web/js/sim/decide_legacy.js) on the pro val/test
// decisions, so cs2bot/brain/decisions.py can compare them with the measured model on the same samples.
//   python -m cs2bot.brain.decisions dump        # writes X_val.f32 / X_test.f32 (+ names) in the run dir
//   node tools/eval_legacy_decisions.mjs [--run $CS2_DECISIONS_DIR/run]   (default ~/cs2-data/processed/decisions/run)
// Writes legacy_val.f32 / legacy_test.f32 ([N, 7] probabilities in INTENTS order).
// The situation the old rules needed is rebuilt from the decision features; what the features do not hold is
// proxied and listed in docs/SIM.md: the plan's intent (running > 130 u/s -> rotate, else hold; a T carrier within
// 500 u of a site centre -> plant; a CT within 400 u of the planted bomb -> defuse), the enemy's weapon (rifle) and
// motion (moving, the old default for unseen enemies), the T 'default' phase (a T more than 1200 u from both sites
// before the plant), the CT retake timing (own travel at 225 u/s x 1.25 + defuse time) and no peek cooldown.
import fs from 'node:fs';
import os from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeDuel } from '../web/js/sim/tactics.js';
import { legacyProbs, INTENTS } from '../web/js/sim/decide_legacy.js';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (k, d) => { const i = argv.indexOf('--' + k); return i >= 0 ? argv[i + 1] : d; };
const env = process.env;
const decDir = env.CS2_DECISIONS_DIR || resolve(env.CS2_PROCESSED || resolve(env.CS2BOT_DATA || resolve(os.homedir(), 'cs2-data'), 'processed'), 'decisions');
const run = arg('run', resolve(decDir, 'run'));
const combat = JSON.parse(fs.readFileSync(resolve(root, 'web/data/stats/combat.json'), 'utf8'));
const duel = makeDuel(combat);
const names = JSON.parse(fs.readFileSync(resolve(run, 'X_names.json'), 'utf8'));
const NF = names.length, n = Object.fromEntries(names.map((k, i) => [k, i]));
const L60 = Math.log1p(60);

for (const split of ['val', 'test']) {
  const buf = fs.readFileSync(resolve(run, `X_${split}.f32`));
  const X = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
  const N = X.length / NF;
  const out = new Float32Array(N * INTENTS.length);
  for (let i = 0; i < N; i++) {
    const v = (k) => X[i * NF + n[k]];
    const team = v('side_T') > 0.5 ? 'T' : 'CT';
    const planted = v('planted') > 0.5;
    const left = planted ? v('left') * 40 : v('left') * 115;
    const cats = ['pistol', 'smg', 'rifle', 'sniper'];
    let myCat = 'rifle';
    for (const c of cats) if (v('w_' + c) > 0.5) myCat = c;
    const known = v('e1_seen') + v('e1_heard') > 0;
    const threat = known ? { visible: v('e1_seen_now') > 0.5, age: Math.expm1(v('e1_age') * L60), d: v('e1_dist') * 3000, moving: null } : null;
    const nMates = Math.round(v('mates_alive') * 4) + 1, nEnemies = Math.round(v('enemies_alive') * 5);
    const defaultPhase = team === 'T' && !planted && v('dist_A') * 3000 > 1200 && v('dist_B') * 3000 > 1200;
    const speed = v('speed') * 250;
    let plan = speed > 130 ? 'rotate' : 'hold';
    if (team === 'T' && v('has_bomb') > 0.5 && !planted && (v('dist_A') * 3000 < 500 || v('dist_B') * 3000 < 500)) plan = 'plant';
    if (team === 'CT' && planted && v('bomb_dist') * 3000 < 400) plan = 'defuse';
    let retake = null;
    if (team === 'CT' && planted) {
      const need = v('bomb_dist') * 3000 * 1.25 / 225 + (v('has_defuser') > 0.5 ? 5 : 10);
      retake = { impossible: left < need + 0.5, myShort: left < need + 4 };
    }
    const sit = {
      team, hp: v('hp') * 100, enHp: v('e1_hp') * 100, myCat, enCat: 'rifle', threat,
      trade: v('md_age') * 10 <= 2.5 && v('md_dist') < 1 && known, blind: v('blind') > 0, adv: nMates - nEnemies, nMates, nEnemies,
      visN: Math.round(v('see_n') * 5), defending: v('defending') > 0.5, defaultPhase,
      defaultLong: defaultPhase && !!threat && threat.visible && threat.d > 900, planted, left, retake,
      onBomb: v('e_near_bomb') > 0, plan, peekCooldown: false,
    };
    const P = legacyProbs(sit, duel);
    for (let k = 0; k < INTENTS.length; k++) out[i * INTENTS.length + k] = P[INTENTS[k]];
  }
  fs.writeFileSync(resolve(run, `legacy_${split}.f32`), Buffer.from(out.buffer));
  console.log(`${split}: ${N} decisions scored with the former hand-set weights`);
}
