// App shell: loads shared assets once, wires the tabs.
import * as replay from './replay.js';
import * as heatmaps from './heatmaps.js';

const loadImage = (src) => new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('image ' + src)); i.src = src; });
const getJSON = async (u) => { const r = await fetch(u); if (!r.ok) throw new Error(`${u}: HTTP ${r.status}`); return r.json(); };

const tabs = {};          // name -> { onShow?, onHide? }
const sections = {};
for (const el of document.querySelectorAll('main > section')) sections[el.id] = el;

function show(name) {
  if (!sections[name]) name = 'replay';
  for (const [n, el] of Object.entries(sections)) el.hidden = n !== name;
  document.querySelectorAll('.tabs button').forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === name)));
  for (const [n, t] of Object.entries(tabs)) if (n !== name && t.onHide) t.onHide();
  if (tabs[name] && tabs[name].onShow) tabs[name].onShow();
  if (location.hash !== '#' + name) history.replaceState(null, '', '#' + name);
}

document.querySelectorAll('.tabs button').forEach((b) => b.addEventListener('click', () => show(b.dataset.tab)));
window.addEventListener('hashchange', () => show(location.hash.slice(1)));

async function main() {
  const [map, weapons] = await Promise.all([getJSON('assets/de_dust2/map.json'), getJSON('assets/weapons.json')]);
  const radar = await loadImage('assets/de_dust2/' + map.radar);
  const app = { map, radar, weapons, registerTab: (name, t) => { tabs[name] = t; } };
  window.cs2App = app;
  tabs.replay = replay.init(app, sections.replay);
  tabs.heatmaps = heatmaps.init(app, sections.heatmaps);
  // Sandbox: another module can call cs2App.registerTab('sandbox', {...}) and mount into #sandbox.
  show(location.hash.slice(1) || 'replay');
  window.dispatchEvent(new CustomEvent('cs2:ready', { detail: app }));
}
main().catch((e) => { console.error(e); document.body.insertAdjacentHTML('beforeend', `<pre class="fatal">Failed to start: ${String(e.message).replace(/</g, '&lt;')}</pre>`); });
