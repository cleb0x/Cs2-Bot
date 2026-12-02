// Small helpers shared by the Sandbox modules.
export const INTENTS = ['hold', 'peek', 'push', 'fall_back', 'rotate', 'plant', 'defuse'];
export const INTENT_LABEL = { hold: 'hold', peek: 'peek', push: 'push', fall_back: 'fall back', rotate: 'rotate', plant: 'plant', defuse: 'defuse' };
export const INTENT_COLOR = { hold: '#6aa8ff', peek: '#f0c040', push: '#ee7a4a', fall_back: '#b38bff', rotate: '#4fc3b4', plant: '#e8a33d', defuse: '#5fd07c' };
export const REASON_TEXT = {
  ct_killed: 'all CTs eliminated', t_killed: 'all Ts eliminated before the plant', bomb_exploded: 'the bomb exploded',
  bomb_defused: 'the bomb was defused', time_ran_out: 'time ran out',
};
export const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
export const clock = (s) => { s = Math.max(0, s); const m = Math.floor(s / 60); return `${m}:${(s % 60).toFixed(1).padStart(4, '0')}`; };
export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
export const clone = (o) => JSON.parse(JSON.stringify(o));
export const HS_ICON = '<svg class="hs" viewBox="0 0 16 16" width="13" height="13" aria-label="headshot"><circle cx="8" cy="8" r="5.2" fill="none" stroke="currentColor" stroke-width="1.5"/><circle cx="8" cy="8" r="1.6" fill="currentColor"/><path d="M8 0v3M8 13v3M0 8h3M13 8h3" stroke="currentColor" stroke-width="1.5"/></svg>';
