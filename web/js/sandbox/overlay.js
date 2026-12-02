// Extra overlay drawn on a transparent canvas above the map: what the selected bot thinks, sees, hears and believes.
// (render.js draws the map, players, paths, smokes and the belief heatmap; this adds the Sandbox specific layers.)
import { TEAM_COLORS } from '../render.js';

const D2R = Math.PI / 180;
export const YAW_HANDLE_PX = 46;

export function yawHandlePos(view, p) {
  const [sx, sy] = view.worldToScreen(p.x, p.y);
  const a = -(p.yaw ?? 0) * D2R;
  return [sx + Math.cos(a) * YAW_HANDLE_PX, sy + Math.sin(a) * YAW_HANDLE_PX];
}

function halo(c, fn, w = 4) { c.save(); c.lineWidth = w + 2.5; c.strokeStyle = 'rgba(8,10,14,.75)'; fn(); c.restore(); }

export function drawOverlay(c, view, o) {
  const { st, selected, opt, edit, now } = o;
  const { w, h, dpr } = view.size;
  c.setTransform(dpr, 0, 0, dpr, 0, 0);
  c.clearRect(0, 0, w, h);
  if (!st) return;
  const P = (x, y) => view.worldToScreen(x, y);
  const byPid = new Map(st.players.map((p) => [p.pid, p]));
  const sel = selected != null ? byPid.get(selected) : null;
  const D = sel && st.debug.players[sel.pid];
  const zr = Math.max(5.5, Math.min(12, 7.3 * view.size.w / 1024 * view.zoom));   // about the same as render.js player radius
  c.lineCap = 'round'; c.lineJoin = 'round';

  // team knowledge: last-known enemy positions (ghosts) of the selected player's team
  if (sel && opt.ghosts) {
    const mem = st.debug.teams[sel.team] && st.debug.teams[sel.team].memory;
    if (mem) for (const e of mem.enemies) {
      if (e.dead || e.source === 'none' || e.seen_by.length) continue;
      const tr = byPid.get(e.pid);
      const age = Math.max(0, st.t - e.t);
      const [gx, gy] = P(e.x, e.y);
      const col = TEAM_COLORS[sel.team === 'T' ? 'CT' : 'T'];
      const fade = Math.max(0.35, 1 - age / 25);
      if (tr && tr.alive) {           // thin line from where the team thinks he is to where he really is (belief error)
        const [tx, ty] = P(tr.x, tr.y);
        c.save(); c.globalAlpha = 0.28; c.strokeStyle = col; c.setLineDash([2, 4]); c.lineWidth = 1.2;
        c.beginPath(); c.moveTo(gx, gy); c.lineTo(tx, ty); c.stroke(); c.restore();
      }
      c.save(); c.globalAlpha = fade;
      c.setLineDash([3, 3]); c.lineWidth = 2; c.strokeStyle = col; c.fillStyle = col + '33';
      c.beginPath(); c.arc(gx, gy, zr + 1, 0, 7); c.fill(); c.stroke(); c.setLineDash([]);
      c.fillStyle = col; c.font = `800 ${Math.max(8, zr * 1.05)}px system-ui, sans-serif`; c.textAlign = 'center'; c.textBaseline = 'middle';
      c.fillText('?', gx, gy + 0.5);
      const label = `P${e.pid} ${age.toFixed(1)}s${e.source === 'heard' ? ' heard' : ''}`;
      c.font = '700 10.5px system-ui, sans-serif';
      const tw = c.measureText(label).width + 8;
      c.fillStyle = 'rgba(10,12,16,.82)'; c.beginPath(); c.roundRect(gx - tw / 2, gy + zr + 3, tw, 14, 4); c.fill();
      c.fillStyle = col; c.fillText(label, gx, gy + zr + 10.5);
      c.restore();
    }
  }

  if (sel && sel.alive && D) {
    const [sx, sy] = P(sel.x, sel.y);
    const col = TEAM_COLORS[sel.team];
    // sound rings: the enemies this bot heard in the last second
    if (opt.sounds) for (const pid of D.heard || []) {
      const q = byPid.get(pid); if (!q) continue;
      const [qx, qy] = P(q.x, q.y);
      for (let k = 0; k < 3; k++) {
        const ph = ((now / 900) + k / 3) % 1;
        c.strokeStyle = `rgba(255,255,255,${0.7 * (1 - ph)})`; c.lineWidth = 2;
        c.beginPath(); c.arc(qx, qy, zr + 4 + ph * 26, 0, 7); c.stroke();
      }
      c.fillStyle = '#fff'; c.font = '700 10.5px system-ui, sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle';
      c.fillText('heard', qx, qy - zr - 14);
      c.save(); c.globalAlpha = 0.45; c.strokeStyle = '#fff'; c.setLineDash([2, 5]); c.lineWidth = 1.2;
      c.beginPath(); c.moveTo(sx, sy); c.lineTo(qx, qy); c.stroke(); c.restore();
    }
    // sees: sight lines from the selected bot to every enemy it sees right now
    if (opt.sees) for (const pid of D.sees || []) {
      const q = byPid.get(pid); if (!q) continue;
      const [qx, qy] = P(q.x, q.y);
      halo(c, () => { c.beginPath(); c.moveTo(sx, sy); c.lineTo(qx, qy); c.stroke(); }, 3);
      c.strokeStyle = '#3dff7a'; c.lineWidth = 2.4; c.beginPath(); c.moveTo(sx, sy); c.lineTo(qx, qy); c.stroke();
      c.strokeStyle = '#3dff7a'; c.lineWidth = 2; c.beginPath(); c.arc(qx, qy, zr + 5, 0, 7); c.stroke();
    }
    // current aim target (the body's engagement layer)
    const tgt = D.body && D.body.target != null ? byPid.get(D.body.target) : null;
    if (opt.path && tgt && tgt.alive) {
      const [tx, ty] = P(tgt.x, tgt.y);
      c.strokeStyle = '#ff5a4d'; c.lineWidth = 1.6; c.beginPath(); c.arc(tx, ty, zr + 9, 0, 7); c.stroke();
      c.beginPath(); c.moveTo(tx - zr - 14, ty); c.lineTo(tx - zr - 4, ty); c.moveTo(tx + zr + 4, ty); c.lineTo(tx + zr + 14, ty);
      c.moveTo(tx, ty - zr - 14); c.lineTo(tx, ty - zr - 4); c.moveTo(tx, ty + zr + 4); c.lineTo(tx, ty + zr + 14); c.stroke();
    }
    // path and goal
    if (opt.path) {
      const path = D.path && D.path.length > 1 ? D.path : null;
      if (path) {
        halo(c, () => { c.beginPath(); c.moveTo(sx, sy); path.slice(1).forEach((q) => { const [px, py] = P(q[0], q[1]); c.lineTo(px, py); }); c.stroke(); }, 3);
        c.strokeStyle = col; c.lineWidth = 2.6; c.setLineDash([7, 4]);
        c.beginPath(); c.moveTo(sx, sy); path.slice(1).forEach((q) => { const [px, py] = P(q[0], q[1]); c.lineTo(px, py); }); c.stroke(); c.setLineDash([]);
        c.fillStyle = col;
        for (const q of path.slice(1, -1)) { const [px, py] = P(q[0], q[1]); c.beginPath(); c.arc(px, py, 2.4, 0, 7); c.fill(); }
      }
      const g = D.move_target || (path ? { x: path[path.length - 1][0], y: path[path.length - 1][1] } : null);
      if (g) {
        const [gx, gy] = P(g.x, g.y);
        c.save(); c.translate(gx, gy); c.rotate(Math.PI / 4);
        c.fillStyle = col; c.strokeStyle = '#0b0e13'; c.lineWidth = 1.5; c.fillRect(-5, -5, 10, 10); c.strokeRect(-5, -5, 10, 10); c.restore();
        c.fillStyle = '#fff'; c.font = '700 10.5px system-ui, sans-serif'; c.textAlign = 'center'; c.textBaseline = 'middle';
        c.strokeStyle = 'rgba(8,10,14,.85)'; c.lineWidth = 3; c.strokeText('goal', gx, gy - 13); c.fillText('goal', gx, gy - 13);
      }
    }
    // the brain's look direction (where it wants the crosshair), drawn as an arrow
    if (opt.look && D.look_yaw != null) {
      const a = -D.look_yaw * D2R, L = Math.max(60, Math.min(120, view.size.w * 0.16));
      const ex = sx + Math.cos(a) * L, ey = sy + Math.sin(a) * L;
      c.save(); c.strokeStyle = '#ffffff'; c.fillStyle = '#ffffff'; c.lineWidth = 1.8; c.setLineDash([2, 4]);
      c.beginPath(); c.moveTo(sx + Math.cos(a) * (zr + 3), sy + Math.sin(a) * (zr + 3)); c.lineTo(ex, ey); c.stroke(); c.setLineDash([]);
      c.beginPath(); c.moveTo(ex, ey); c.lineTo(ex - Math.cos(a - 0.5) * 9, ey - Math.sin(a - 0.5) * 9); c.lineTo(ex - Math.cos(a + 0.5) * 9, ey - Math.sin(a + 0.5) * 9); c.closePath(); c.fill();
      c.restore();
    }
  }

  // editor: yaw handle of the selected player
  if (edit && sel) {
    const [sx, sy] = P(sel.x, sel.y), [hx, hy] = yawHandlePos(view, sel);
    c.strokeStyle = 'rgba(255,255,255,.85)'; c.lineWidth = 1.5; c.setLineDash([3, 3]);
    c.beginPath(); c.moveTo(sx, sy); c.lineTo(hx, hy); c.stroke(); c.setLineDash([]);
    c.fillStyle = '#fff'; c.strokeStyle = '#0b0e13'; c.lineWidth = 2;
    c.beginPath(); c.arc(hx, hy, 7, 0, 7); c.fill(); c.stroke();
    c.fillStyle = '#0b0e13'; c.beginPath(); c.moveTo(hx + Math.cos(-sel.yaw * D2R) * 4, hy + Math.sin(-sel.yaw * D2R) * 4);
    c.arc(hx, hy, 2, 0, 7); c.fill();
  }
  // editor: ring around every player to show they can be dragged
  if (edit) {
    c.save(); c.setLineDash([2, 3]); c.lineWidth = 1;
    for (const p of st.players) { const [px, py] = P(p.x, p.y); c.strokeStyle = 'rgba(255,255,255,.35)'; c.beginPath(); c.arc(px, py, zr + 9, 0, 7); c.stroke(); }
    c.restore();
  }
}
