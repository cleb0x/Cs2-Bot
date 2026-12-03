// Reusable top-down map renderer (viewer + simulator).
//
//   import { createMapView, COLORMAPS } from './render.js';
//   const view = createMapView(canvas, mapMeta, radarImage, { onClick, onHover });
//   view.draw(state, opts);
//
// See docs/VIEWER.md for the full state / options reference.

export const TEAM_COLORS = { T: '#e8a33d', CT: '#5aa0e6' };
export const FOV_DEG = 106;          // horizontal FOV at 16:9
export const CONE_LEN = 350;         // world units
export const SMOKE_RADIUS = 144;     // world units

const D2R = Math.PI / 180;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// ---- colormaps (control points, linearly interpolated) --------------------
export const COLORMAPS = {
  inferno: [[0, 0, 4], [31, 12, 72], [85, 15, 109], [136, 34, 106], [186, 54, 85],
            [227, 89, 51], [249, 140, 10], [249, 201, 50], [252, 255, 164]],
  viridis: [[68, 1, 84], [72, 40, 120], [62, 74, 137], [49, 104, 142], [38, 130, 142],
            [31, 158, 137], [53, 183, 121], [109, 205, 89], [180, 222, 44], [253, 231, 37]],
};
/** Colour for v in [0,1] -> [r,g,b]. */
export function colormapRGB(name, v) {
  const st = COLORMAPS[name] || COLORMAPS.inferno;
  const x = clamp(v, 0, 1) * (st.length - 1);
  const i = Math.min(st.length - 2, Math.floor(x)), f = x - i;
  const a = st[i], b = st[i + 1];
  return [a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f];
}

/** Decode the replay `flags` bitmask. */
export function decodeFlags(f) {
  const names = ['alive', 'firing', 'scoped', 'ducking', 'has_bomb', 'has_defuser', 'flashed', 'walking', 'reloading'];
  const o = {};
  names.forEach((n, i) => { o[n] = !!(f & (1 << i)); });
  return o;
}

export function createMapView(canvas, mapMeta, radarImage, handlers = {}) {
  const ctx = canvas.getContext('2d');
  const SIZE = mapMeta.size || 1024;
  const { pos_x, pos_y, scale } = mapMeta;
  const places = Object.entries(mapMeta.places || {});
  const cam = { zoom: 1, cx: SIZE / 2, cy: SIZE / 2 };
  let W = 1, H = 1, dpr = 1;
  let lastState = null, lastOpts = {};
  let hoverPid = null;
  const heatCache = { key: null, canvas: null };
  const MAXZ = 14;

  // ---- transforms ----
  const fit = () => Math.min(W, H) / SIZE;
  const sc = () => fit() * cam.zoom;
  const worldToPx = (x, y) => [(x - pos_x) / scale, (pos_y - y) / scale];
  const pxToWorld = (px, py) => [px * scale + pos_x, pos_y - py * scale];
  const pxToScreen = (px, py) => { const s = sc(); return [(px - cam.cx) * s + W / 2, (py - cam.cy) * s + H / 2]; };
  const screenToPx = (sx, sy) => { const s = sc(); return [(sx - W / 2) / s + cam.cx, (sy - H / 2) / s + cam.cy]; };
  const worldToScreen = (x, y) => { const [px, py] = worldToPx(x, y); return pxToScreen(px, py); };
  const screenToWorld = (sx, sy) => { const [px, py] = screenToPx(sx, sy); return pxToWorld(px, py); };
  const worldLenToScreen = (u) => (u / scale) * sc();

  function clampCam() {
    cam.zoom = clamp(cam.zoom, 1, MAXZ);
    cam.cx = clamp(cam.cx, 0, SIZE); cam.cy = clamp(cam.cy, 0, SIZE);
    if (cam.zoom === 1) { cam.cx = SIZE / 2; cam.cy = SIZE / 2; }
  }

  function resize() {
    const r = canvas.getBoundingClientRect();
    const nd = window.devicePixelRatio || 1;
    const nw = Math.max(1, Math.round(r.width)), nh = Math.max(1, Math.round(r.height));
    if (nw !== W || nh !== H || nd !== dpr || canvas.width !== Math.round(nw * nd)) {
      W = nw; H = nh; dpr = nd;
      canvas.width = Math.round(W * dpr); canvas.height = Math.round(H * dpr);
      redraw();
    }
  }

  function redraw() { if (lastState) draw(lastState, lastOpts); else draw({}, lastOpts); }

  // ---- drawing ----
  function drawHeatmap(h) {
    if (!h || !h.values) return;
    const { values, nx, ny } = h;
    const cellPx = h.cell_px || SIZE / nx;
    const alpha = h.alpha ?? 0.7, cmap = h.colormap || 'inferno';
    let max = 1;
    if (h.normalize) { max = 0; for (let i = 0; i < values.length; i++) if (values[i] > max) max = values[i]; max = max || 1; }
    const key = [cmap, max, nx, ny].join('|');
    if (heatCache.values !== values || heatCache.key !== key) {
      const c = document.createElement('canvas'); c.width = nx; c.height = ny;
      const cc = c.getContext('2d'); const img = cc.createImageData(nx, ny);
      for (let i = 0; i < nx * ny; i++) {
        const v = clamp((values[i] || 0) / max, 0, 1);
        const [r, g, b] = colormapRGB(cmap, v);
        const t = clamp(v / 0.12, 0, 1);
        img.data[i * 4] = r; img.data[i * 4 + 1] = g; img.data[i * 4 + 2] = b;
        img.data[i * 4 + 3] = 255 * t * t * (3 - 2 * t);
      }
      cc.putImageData(img, 0, 0);
      heatCache.values = values; heatCache.key = key; heatCache.canvas = c;
    }
    const s = sc(); const [x0, y0] = pxToScreen(0, 0);
    ctx.save(); ctx.globalAlpha = alpha; ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(heatCache.canvas, x0, y0, nx * cellPx * s, ny * cellPx * s);
    ctx.restore();
  }

  function drawLabels() {
    const fs = clamp((W < 500 ? 7 : 9) + cam.zoom * 0.9, 7, 14);
    ctx.font = `600 ${fs}px system-ui, sans-serif`; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.lineWidth = 3; ctx.lineJoin = 'round';
    for (const [name, p] of places) {
      const [sx, sy] = worldToScreen(p[0], p[1]);
      if (sx < -50 || sy < -20 || sx > W + 50 || sy > H + 20) continue;
      ctx.strokeStyle = 'rgba(10,12,16,.75)'; ctx.strokeText(name, sx, sy);
      ctx.fillStyle = 'rgba(235,240,250,.72)'; ctx.fillText(name, sx, sy);
    }
  }

  function drawSmoke(s) {
    const [sx, sy] = worldToScreen(s.x, s.y);
    const r = worldLenToScreen(s.r || SMOKE_RADIUS);
    const fade = s.t_left == null ? 1 : clamp(s.t_left / 1.5, 0, 1);
    const g = ctx.createRadialGradient(sx, sy, r * 0.2, sx, sy, r);
    g.addColorStop(0, `rgba(190,194,202,${0.78 * fade})`); g.addColorStop(1, `rgba(150,155,165,${0.6 * fade})`);
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(sx, sy, r, 0, 7); ctx.fill();
    ctx.strokeStyle = `rgba(230,234,240,${0.55 * fade})`; ctx.lineWidth = 1.5; ctx.stroke();
  }

  function drawMolotov(m, time) {
    const [sx, sy] = worldToScreen(m.x, m.y);
    const r = worldLenToScreen(m.r || 120);
    const fl = 0.85 + 0.15 * Math.sin(time * 0.012 + m.x);
    const g = ctx.createRadialGradient(sx, sy, 0, sx, sy, r);
    g.addColorStop(0, `rgba(255,190,60,${0.75 * fl})`); g.addColorStop(0.7, `rgba(240,90,20,${0.55 * fl})`);
    g.addColorStop(1, 'rgba(200,40,10,0.15)');
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(sx, sy, r, 0, 7); ctx.fill();
    ctx.strokeStyle = 'rgba(255,120,30,.8)'; ctx.lineWidth = 1.5; ctx.stroke();
  }

  function drawFlash(f) {
    const [sx, sy] = worldToScreen(f.x, f.y);
    const a = clamp(f.t_left == null ? 1 : f.t_left / (f.dur || 0.5), 0, 1);
    const r = worldLenToScreen(f.r || 90) * (1.6 - 0.6 * a);
    const g = ctx.createRadialGradient(sx, sy, 0, sx, sy, r);
    g.addColorStop(0, `rgba(255,255,255,${0.95 * a})`); g.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = g; ctx.beginPath(); ctx.arc(sx, sy, r, 0, 7); ctx.fill();
  }

  // a grenade in flight: the arc flown so far (dashed) and the grenade, filled by kind, ringed in the thrower's team colour
  const NADE_FILL = { flash: '#ffffff', he: '#ff5a4a', molotov: '#ff9a2e', smoke: '#c3c8d0' };
  function drawProjectile(g) {
    const [sx, sy] = worldToScreen(g.x, g.y);
    if (g.arc && g.arc.length > 1) {
      ctx.strokeStyle = 'rgba(255,255,255,.75)'; ctx.lineWidth = 1.4; ctx.setLineDash([3, 3]); ctx.beginPath();
      g.arc.forEach(([x, y], i) => { const [ax, ay] = worldToScreen(x, y); if (i) ctx.lineTo(ax, ay); else ctx.moveTo(ax, ay); });
      ctx.lineTo(sx, sy); ctx.stroke(); ctx.setLineDash([]);
    }
    ctx.fillStyle = NADE_FILL[g.kind] || '#ffffff'; ctx.beginPath(); ctx.arc(sx, sy, 4.5, 0, 7); ctx.fill();
    ctx.strokeStyle = TEAM_COLORS[g.team] || 'rgba(0,0,0,.6)'; ctx.lineWidth = 1.5; ctx.stroke();
  }

  function drawBomb(b, time) {
    if (!b || b.x == null || !(b.state === 'planted' || b.state === 'dropped' || b.state === 'defused' || b.state === 'exploded')) return;
    const [sx, sy] = worldToScreen(b.x, b.y);
    if (b.state === 'planted') {
      const p = (time % 1000) / 1000;
      ctx.strokeStyle = `rgba(255,70,60,${1 - p})`; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.arc(sx, sy, 6 + p * 22, 0, 7); ctx.stroke();
    }
    const col = b.state === 'defused' ? '#4fc36f' : '#ff4a3d';
    ctx.fillStyle = col; ctx.strokeStyle = '#0b0e13'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.rect(sx - 5, sy - 4, 10, 8); ctx.fill(); ctx.stroke();
    ctx.fillStyle = '#fff'; ctx.font = '700 7px system-ui'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
    ctx.fillText('C4', sx, sy + 0.5);
  }

  function drawEvents(evs) {
    for (const e of evs) {
      const a = clamp(1 - e.age / (e.ttl || 1), 0, 1);
      const col = TEAM_COLORS[e.team] || '#ffffff';
      if (e.kind === 'kill') {
        const [ax, ay] = worldToScreen(e.ax, e.ay), [vx, vy] = worldToScreen(e.vx, e.vy);
        ctx.strokeStyle = col; ctx.globalAlpha = a * 0.9; ctx.lineWidth = e.hs ? 2.5 : 1.8;
        ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(vx, vy); ctx.stroke();
        ctx.strokeStyle = '#ff5a4d'; ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(vx, vy, 5 + 10 * (1 - a), 0, 7); ctx.stroke();
        ctx.globalAlpha = 1;
      } else if (e.kind === 'shot') {
        const [sx, sy] = worldToScreen(e.x, e.y);
        const L = worldLenToScreen(e.len || 600), an = -e.yaw * D2R;
        ctx.strokeStyle = '#ffe9a8'; ctx.globalAlpha = a * 0.85; ctx.lineWidth = 1.4;
        ctx.beginPath(); ctx.moveTo(sx + Math.cos(an) * 8, sy + Math.sin(an) * 8);
        ctx.lineTo(sx + Math.cos(an) * L, sy + Math.sin(an) * L); ctx.stroke(); ctx.globalAlpha = 1;
      } else if (e.kind === 'burst') { // he explosion etc.
        const [sx, sy] = worldToScreen(e.x, e.y);
        ctx.strokeStyle = `rgba(255,170,60,${a})`; ctx.lineWidth = 3;
        ctx.beginPath(); ctx.arc(sx, sy, worldLenToScreen(e.r || 180) * (1 - a * 0.7), 0, 7); ctx.stroke();
      }
    }
  }

  function playerRadius() { return clamp(7.3 * sc(), 5.5, 12); }

  function drawPlayer(p, o, r) {
    const [sx, sy] = worldToScreen(p.x, p.y);
    if (sx < -40 || sy < -40 || sx > W + 40 || sy > H + 40) return;
    const col = TEAM_COLORS[p.team] || '#ccc';
    if (!p.alive) {
      ctx.globalAlpha = 0.5; ctx.strokeStyle = col; ctx.lineWidth = 2.2; const k = r * 0.65;
      ctx.beginPath(); ctx.moveTo(sx - k, sy - k); ctx.lineTo(sx + k, sy + k); ctx.moveTo(sx + k, sy - k); ctx.lineTo(sx - k, sy + k); ctx.stroke();
      ctx.globalAlpha = 1; return;
    }
    if (o.cones !== false && p.yaw != null) {
      const L = worldLenToScreen(CONE_LEN), an = -p.yaw * D2R, half = FOV_DEG / 2 * D2R;
      const g = ctx.createRadialGradient(sx, sy, r, sx, sy, L);
      g.addColorStop(0, hexA(col, 0.42)); g.addColorStop(1, hexA(col, 0));
      ctx.fillStyle = g; ctx.beginPath(); ctx.moveTo(sx, sy); ctx.arc(sx, sy, L, an - half, an + half); ctx.closePath(); ctx.fill();
      // facing tick
      ctx.strokeStyle = hexA(col, 0.9); ctx.lineWidth = 1.6; ctx.beginPath();
      ctx.moveTo(sx + Math.cos(an) * r, sy + Math.sin(an) * r); ctx.lineTo(sx + Math.cos(an) * (r + 5), sy + Math.sin(an) * (r + 5)); ctx.stroke();
    }
    const flags = p.flags | 0;
    if (flags & 64) { ctx.strokeStyle = 'rgba(255,255,255,.9)'; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(sx, sy, r + 5.5, 0, 7); ctx.stroke(); }
    // hp ring
    const hpf = clamp((p.hp ?? 100) / 100, 0, 1);
    ctx.lineWidth = 2.2; ctx.strokeStyle = 'rgba(0,0,0,.55)'; ctx.beginPath(); ctx.arc(sx, sy, r + 2.4, 0, 7); ctx.stroke();
    ctx.strokeStyle = hpf > 0.5 ? '#5fd07c' : hpf > 0.25 ? '#f0c040' : '#ee5a4a';
    ctx.beginPath(); ctx.arc(sx, sy, r + 2.4, -Math.PI / 2, -Math.PI / 2 + hpf * Math.PI * 2); ctx.stroke();
    // body
    ctx.fillStyle = col; ctx.strokeStyle = '#0b0e13'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.arc(sx, sy, r, 0, 7); ctx.fill(); ctx.stroke();
    if (p.highlight) { ctx.strokeStyle = '#fff'; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(sx, sy, r + 6, 0, 7); ctx.stroke(); }
    // number
    const num = p.label != null ? String(p.label).replace(/^P/, '') : String(p.pid);
    ctx.fillStyle = '#10131a'; ctx.font = `800 ${Math.max(8, r * 1.15)}px system-ui, sans-serif`;
    ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(num, sx, sy + 0.5);
    // bomb carrier
    if (flags & 16) {
      ctx.fillStyle = '#ff4a3d'; ctx.strokeStyle = '#0b0e13'; ctx.lineWidth = 1;
      ctx.beginPath(); ctx.rect(sx + r - 1, sy - r - 5, 7, 6); ctx.fill(); ctx.stroke();
    }
    // weapon label on hover / selection
    if (p.highlight || p.pid === hoverPid || o.showWeapons) {
      const txt = (p.weapon || '') + (p.hp != null ? `  ${p.hp}hp` : '');
      if (txt.trim()) {
        ctx.font = '600 11px system-ui, sans-serif'; const w = ctx.measureText(txt).width + 8;
        const bx = sx - w / 2, by = sy + r + 7;
        ctx.fillStyle = 'rgba(10,12,16,.82)'; roundRect(bx, by, w, 15, 4); ctx.fill();
        ctx.fillStyle = '#eef2fa'; ctx.fillText(txt, sx, by + 8);
      }
    }
  }

  function roundRect(x, y, w, h, r) {
    ctx.beginPath(); ctx.moveTo(x + r, y); ctx.arcTo(x + w, y, x + w, y + h, r); ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r); ctx.arcTo(x, y, x + w, y, r); ctx.closePath();
  }

  function drawPaths(paths) {
    for (const p of paths) {
      if (!p.pts || p.pts.length < 2) continue;
      ctx.strokeStyle = p.color || TEAM_COLORS[p.team] || '#fff'; ctx.lineWidth = p.width || 2;
      ctx.globalAlpha = p.alpha ?? 0.8; ctx.setLineDash(p.dash || []); ctx.lineJoin = 'round';
      ctx.beginPath();
      p.pts.forEach((q, i) => { const [sx, sy] = worldToScreen(q[0], q[1]); i ? ctx.lineTo(sx, sy) : ctx.moveTo(sx, sy); });
      ctx.stroke(); ctx.setLineDash([]); ctx.globalAlpha = 1;
    }
  }

  function drawLos(lines) {
    ctx.lineWidth = 2; ctx.lineCap = 'round';
    for (const l of lines) {
      const a = l[0], b = l[1];
      const [ax, ay] = worldToScreen(a[0], a[1]), [bx, by] = worldToScreen(b[0], b[1]);
      ctx.beginPath(); ctx.moveTo(ax, ay); ctx.lineTo(bx, by);
      ctx.lineWidth = 5; ctx.strokeStyle = 'rgba(0,0,0,.6)'; ctx.stroke();
      ctx.lineWidth = 2.5; ctx.strokeStyle = l[2] || '#3dff7a'; ctx.stroke();
    }
  }

  function hexA(hex, a) {
    const n = parseInt(hex.slice(1), 16);
    return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`;
  }

  function draw(state = {}, opts = {}) {
    lastState = state; lastOpts = opts;
    if (W <= 1) { const r = canvas.getBoundingClientRect(); if (r.width > 1) { resize(); return; } }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#0b0e13'; ctx.fillRect(0, 0, W, H);
    const s = sc(); const [x0, y0] = pxToScreen(0, 0);
    ctx.imageSmoothingEnabled = true; ctx.imageSmoothingQuality = 'high';
    if (radarImage) ctx.drawImage(radarImage, x0, y0, SIZE * s, SIZE * s);
    ctx.fillStyle = `rgba(8,10,14,${opts.dim ?? 0.28})`; ctx.fillRect(x0, y0, SIZE * s, SIZE * s);
    const ov = state.overlays || {};
    if (ov.heatmap) drawHeatmap(ov.heatmap);
    if (ov.labels !== false && opts.labels !== false) drawLabels();
    const time = opts.time ?? performance.now();
    if (ov.paths) drawPaths(ov.paths);
    for (const m of state.molotovs || []) drawMolotov(m, time);
    for (const sm of state.smokes || []) drawSmoke(sm);
    for (const f of state.flashes || []) drawFlash(f);
    for (const g of state.projectiles || []) drawProjectile(g);
    drawBomb(state.bomb, time);
    if (ov.losLines) drawLos(ov.losLines);
    drawEvents(state.events || []);
    const r = playerRadius();
    const ps = (state.players || []).slice().sort((a, b) => (a.alive - b.alive) || ((a.highlight ? 1 : 0) - (b.highlight ? 1 : 0)));
    const o2 = { cones: ov.cones, showWeapons: opts.showWeapons };
    for (const p of ps) drawPlayer(p, o2, r);
  }

  // ---- hit testing ----
  function playerAt(sx, sy) {
    if (!lastState || !lastState.players) return null;
    const r = playerRadius() + 5; let best = null, bd = r * r;
    for (const p of lastState.players) {
      const [x, y] = worldToScreen(p.x, p.y); const d = (x - sx) ** 2 + (y - sy) ** 2;
      if (d <= bd && (p.alive || d < bd)) { bd = d; best = p; }
    }
    return best;
  }

  // ---- camera control ----
  function zoomAt(sx, sy, factor) {
    const [px, py] = screenToPx(sx, sy);
    cam.zoom = clamp(cam.zoom * factor, 1, MAXZ);
    const s = sc(); cam.cx = px - (sx - W / 2) / s; cam.cy = py - (sy - H / 2) / s;
    clampCam(); redraw();
  }
  function panBy(dx, dy) { const s = sc(); cam.cx -= dx / s; cam.cy -= dy / s; clampCam(); redraw(); }
  function centerOn(x, y, zoom) {
    if (zoom != null) cam.zoom = clamp(zoom, 1, MAXZ);
    const [px, py] = worldToPx(x, y); cam.cx = px; cam.cy = py; clampCam(); redraw();
  }
  function reset() { cam.zoom = 1; cam.cx = cam.cy = SIZE / 2; redraw(); }

  const pts = new Map(); let downAt = null, moved = 0, pinch0 = null;
  const rel = (e) => { const r = canvas.getBoundingClientRect(); return [e.clientX - r.left, e.clientY - r.top]; };
  canvas.style.touchAction = 'none';
  canvas.addEventListener('wheel', (e) => { e.preventDefault(); const [x, y] = rel(e); zoomAt(x, y, Math.exp(-e.deltaY * 0.0015)); }, { passive: false });
  canvas.addEventListener('pointerdown', (e) => {
    canvas.setPointerCapture(e.pointerId); pts.set(e.pointerId, rel(e)); moved = 0;
    if (pts.size === 1) downAt = rel(e);
    if (pts.size === 2) { const [a, b] = [...pts.values()]; pinch0 = Math.hypot(a[0] - b[0], a[1] - b[1]); }
  });
  canvas.addEventListener('pointermove', (e) => {
    const [x, y] = rel(e);
    if (pts.has(e.pointerId)) {
      const prev = pts.get(e.pointerId); pts.set(e.pointerId, [x, y]);
      if (pts.size === 1) { moved += Math.abs(x - prev[0]) + Math.abs(y - prev[1]); if (moved > 4) { panBy(x - prev[0], y - prev[1]); canvas.style.cursor = 'grabbing'; } }
      else if (pts.size === 2 && pinch0) {
        const [a, b] = [...pts.values()]; const d = Math.hypot(a[0] - b[0], a[1] - b[1]);
        zoomAt((a[0] + b[0]) / 2, (a[1] + b[1]) / 2, d / pinch0); pinch0 = d; moved = 99;
      }
    } else {
      const p = playerAt(x, y); const pid = p ? p.pid : null;
      canvas.style.cursor = p ? 'pointer' : 'grab';
      if (pid !== hoverPid) { hoverPid = pid; redraw(); handlers.onHover && handlers.onHover(p, x, y); }
    }
  });
  const up = (e) => {
    const was = pts.size === 1 && pts.has(e.pointerId);
    pts.delete(e.pointerId); if (pts.size < 2) pinch0 = null; canvas.style.cursor = 'grab';
    if (was && moved <= 4 && downAt) { const [x, y] = rel(e); handlers.onClick && handlers.onClick(playerAt(x, y), x, y); }
  };
  canvas.addEventListener('pointerup', up); canvas.addEventListener('pointercancel', (e) => { pts.delete(e.pointerId); pinch0 = null; });
  canvas.addEventListener('pointerleave', () => { if (hoverPid != null) { hoverPid = null; redraw(); } });
  canvas.addEventListener('dblclick', (e) => { const [x, y] = rel(e); zoomAt(x, y, 2); });
  canvas.style.cursor = 'grab';

  const ro = new ResizeObserver(resize); ro.observe(canvas);
  resize();

  return {
    canvas, cam, draw, redraw, resize, worldToPx, pxToWorld, worldToScreen, screenToWorld, pxToScreen, screenToPx,
    playerAt, zoomAt, panBy, centerOn, reset, destroy() { ro.disconnect(); },
    get size() { return { w: W, h: H, dpr }; },
    get zoom() { return cam.zoom; },
  };
}
