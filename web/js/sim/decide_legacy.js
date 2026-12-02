// The rule brain's former HAND-SET intent scores (rulebrain.js before the measured decisions), kept only as the
// baseline of the evaluation (tools/eval_legacy_decisions.mjs, docs/SIM.md "Rule brain: measured decisions").
// The simulator no longer uses it. A pure function of a situation object:
//   sit = { team, hp, enHp, myCat, enCat, threat: { visible, age, d, moving } | null, trade, blind, adv, nMates,
//           nEnemies, visN, defending, defaultLong, planted, left, retake: { impossible, myShort } | null,
//           onBomb, plan: 'hold' | 'rotate' | 'push' | 'plant' | 'defuse' | 'fall_back', peekCooldown }
//   legacyProbs(sit, duel) -> { hold, peek, ... } (softmax of the summed scores, temperature 1)
import { logit } from './tactics.js';

export const INTENTS = ['hold', 'peek', 'push', 'fall_back', 'rotate', 'plant', 'defuse'];
const PLAN_BONUS = 3.0, PEEK_INFO = 2.0, TRADE_PEEK = 2.2;

export function legacyScores(sit, duel) {
  const S = {};
  for (const k of INTENTS) S[k] = 0;
  const th = sit.threat;
  const hasThreat = !!(th && (th.visible || (th.age < 6 && th.d < 1600)));
  S[sit.plan] += PLAN_BONUS;
  const avail = {
    hold: true,
    peek: !!((hasThreat && !th.visible) || sit.trade),
    push: hasThreat || sit.plan === 'push',
    fall_back: sit.blind || (hasThreat && !(th && th.visible)) || (sit.team === 'CT' && sit.planted) || sit.plan === 'fall_back' ||
      (!!(th && th.visible) && ((sit.hp <= 25 && sit.enHp > 50) || (sit.visN >= 2 && sit.nMates < sit.nEnemies) || sit.defaultLong)),
    rotate: sit.plan === 'rotate', plant: sit.plan === 'plant', defuse: sit.plan === 'defuse',
  };
  for (const k of INTENTS) if (!avail[k]) S[k] = -Infinity;
  const adv = sit.adv, low = sit.hp <= 30 ? 1 : 0, myAwp = sit.myCat === 'sniper';
  if (th && (th.visible || (th.age < 4 && th.d < 1600))) {
    const enMoving = th.moving ?? true;
    const pHold = duel(sit.hp, sit.enHp, sit.myCat, sit.enCat, false, enMoving);
    const pPeek = duel(sit.hp, sit.enHp, sit.myCat, sit.enCat, true, false);
    const defending = sit.defending;
    if (th.visible) {
      S.peek = -Infinity;
      S.hold += 1.2 + 1.5 * logit(pHold);
      S.push += 0.4 * adv + (sit.enHp < 50 ? 0.8 : 0) - (defending ? 0.8 : 0) + 1.5 * logit(pPeek);
      S.fall_back += 1.5 * logit(1 - pHold) + 1.2 * low - 0.3 * adv;
      S.rotate -= 2.5;
    } else {
      S.hold += (defending ? 1.2 : 0.4) + 1.2 * logit(pHold) + (myAwp ? 0.8 : 0);
      S.peek += 0.3 + 1.5 * logit(pPeek) - (sit.enCat === 'sniper' ? 0.8 : 0) - (myAwp ? 0.6 : 0) + (th.age < 1.5 ? 0.4 : 0);
      if (th.age >= 1 && th.age < 6 && th.d < 1200) S.peek += PEEK_INFO + (sit.team === 'T' && sit.defaultPhase ? 0.8 : 0);
      if (sit.peekCooldown) S.peek -= 2.5;
      S.push += 0.4 * adv + (sit.enHp < 50 ? 1.0 : 0) - (defending ? 1.0 : 0) - 1.5 * low + 0.8 * logit(pPeek);
      S.fall_back += 1.2 * low + Math.max(0, -adv) * 0.4 - 0.5;
      S.rotate -= th.d < 900 ? 1.5 : 0.3;
    }
  }
  if (sit.defaultLong && S.fall_back !== -Infinity) { S.fall_back += 2.0; S.hold -= 0.5; }
  if (sit.blind) { S.fall_back += 2.5; S.push -= 2; if (S.peek !== -Infinity) S.peek -= 3; }
  if (sit.trade && sit.hp >= 35) {
    if (S.peek !== -Infinity) S.peek += TRADE_PEEK;
    if (S.push !== -Infinity) S.push += 1.0;
    S.hold -= 0.5;
  }
  if (sit.team === 'CT' && sit.planted && sit.retake) {
    if (sit.retake.impossible) { S.fall_back += 4; S.push -= 2; S.peek -= 2; S.defuse = -Infinity; }
    else if (sit.retake.myShort) { S.push += 1.5; S.hold -= 1.0; S.fall_back -= 1.0; }
  }
  if (sit.team === 'T' && !sit.planted && sit.left < 20) { S.push += 1.0; S.hold -= 0.5; }
  if (sit.team === 'T' && sit.planted && sit.onBomb) { S.push += 2.0; if (S.peek !== -Infinity) S.peek += 2.5; S.hold -= 1.5; }
  return S;
}

export function legacyProbs(sit, duel) {
  const S = legacyScores(sit, duel);
  let mx = -Infinity;
  for (const k in S) if (S[k] > mx) mx = S[k];
  const out = {}; let s = 0;
  for (const k in S) { const v = S[k] === -Infinity ? 0 : Math.exp(S[k] - mx); out[k] = v; s += v; }
  for (const k in out) out[k] /= s;
  return out;
}
