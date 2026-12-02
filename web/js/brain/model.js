// Pure-JS forward pass of BrainNet (cs2bot/brain/model.py), op for op: standardise, 2-layer token
// embeddings + type vectors, pre-LN transformer blocks (masked softmax attention, tanh-GELU MLP), final
// LayerNorm, linear heads. Weights come from model.json (base64 little-endian float32 or float16).
// Activations are kept in Float64Array; results match PyTorch float32 to ~1e-5.

function decodeB64(s) {
  if (typeof atob === 'function') {
    const bin = atob(s);
    const u8 = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
    return u8;
  }
  // eslint-disable-next-line no-undef
  return new Uint8Array(Buffer.from(s, 'base64'));
}

function f16ToF32(h) {
  const s = (h & 0x8000) ? -1 : 1, e = (h >> 10) & 0x1f, m = h & 0x3ff;
  if (e === 0) return s * Math.pow(2, -14) * (m / 1024);
  if (e === 31) return m ? NaN : s * Infinity;
  return s * Math.pow(2, e - 15) * (1 + m / 1024);
}

export function decodeWeights(weights) {
  const le = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;
  if (!le) throw new Error('brain: big-endian platforms are not supported');
  const out = {};
  for (const [name, w] of Object.entries(weights)) {
    const u8 = decodeB64(w.data);
    let a;
    if (w.dtype === 'f16') {
      const h = new Uint16Array(u8.buffer, u8.byteOffset, u8.byteLength / 2);
      a = new Float32Array(h.length);
      for (let i = 0; i < h.length; i++) a[i] = f16ToF32(h[i]);
    } else {
      a = new Float32Array(u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength));
    }
    const n = w.shape.reduce((x, y) => x * y, 1);
    if (a.length !== n) throw new Error(`brain: weight ${name} has ${a.length} values, expected ${n}`);
    out[name] = a;
  }
  return out;
}

// y[o] = b[o] + sum_i W[o, i] x[i]   (torch Linear: W is [out, in] row-major)
function linear(x, xOff, nIn, W, b, nOut, y, yOff) {
  for (let o = 0; o < nOut; o++) {
    let s = b ? b[o] : 0;
    const r = o * nIn;
    for (let i = 0; i < nIn; i++) s += W[r + i] * x[xOff + i];
    y[yOff + o] = s;
  }
}

function layerNorm(x, off, n, g, b, eps, y, yOff) {
  let mean = 0;
  for (let i = 0; i < n; i++) mean += x[off + i];
  mean /= n;
  let v = 0;
  for (let i = 0; i < n; i++) { const d = x[off + i] - mean; v += d * d; }
  v /= n;
  const inv = 1 / Math.sqrt(v + eps);
  for (let i = 0; i < n; i++) y[yOff + i] = (x[off + i] - mean) * inv * g[i] + b[i];
}

const GELU_C = Math.sqrt(2 / Math.PI);
function gelu(v) { return 0.5 * v * (1 + Math.tanh(GELU_C * (v + 0.044715 * v * v * v))); }

export function softmax(arr, off = 0, n = arr.length - off) {
  let m = -Infinity;
  for (let i = 0; i < n; i++) if (arr[off + i] > m) m = arr[off + i];
  const out = new Float64Array(n);
  let s = 0;
  for (let i = 0; i < n; i++) { out[i] = Math.exp(arr[off + i] - m); s += out[i]; }
  for (let i = 0; i < n; i++) out[i] /= s;
  return out;
}

export class BrainModel {
  constructor(doc) {
    const c = doc.config;
    this.cfg = c;
    this.W = decodeWeights(doc.weights);
    this.eps = c.ln_eps ?? 1e-5;
    this.maskBias = c.mask_bias ?? -1e9;
    this.T = 11;
  }

  _embed(prefix, x, xOff, nIn, mean, std, typeRow, out, outOff) {
    const d = this.cfg.d, W = this.W;
    const z = new Float64Array(nIn);
    for (let i = 0; i < nIn; i++) z[i] = (x[xOff + i] - mean[i]) / std[i];
    const h = new Float64Array(d);
    linear(z, 0, nIn, W[`${prefix}.l1.weight`], W[`${prefix}.l1.bias`], d, h, 0);
    for (let i = 0; i < d; i++) h[i] = gelu(h[i]);
    linear(h, 0, d, W[`${prefix}.l2.weight`], W[`${prefix}.l2.bias`], d, out, outOff);
    const te = W.type_emb;
    for (let i = 0; i < d; i++) out[outOff + i] += te[typeRow * d + i];
  }

  // feats: { own: Float32Array(5*f_own), enemy: Float32Array(5*f_en), glob: Float32Array(f_g), ownMask, enemyMask }
  // -> { intent: [5][n_intent], move: [5][n_move], look: [5][n_look], survive: [5], win, grid: Float64Array(grid) } (logits)
  forward(feats) {
    const c = this.cfg, W = this.W, d = c.d, T = this.T, H = c.heads, dh = d / H;
    const x = new Float64Array(T * d);
    for (let s = 0; s < 5; s++) this._embed('emb_own', feats.own, s * c.f_own, c.f_own, W.mean_own, W.std_own, 0, x, s * d);
    for (let s = 0; s < 5; s++) this._embed('emb_en', feats.enemy, s * c.f_en, c.f_en, W.mean_en, W.std_en, 1, x, (5 + s) * d);
    this._embed('emb_g', feats.glob, 0, c.f_g, W.mean_g, W.std_g, 2, x, 10 * d);
    const keyBias = new Float64Array(T);
    for (let s = 0; s < 5; s++) {
      keyBias[s] = feats.ownMask[s] ? 0 : this.maskBias;
      keyBias[5 + s] = feats.enemyMask[s] ? 0 : this.maskBias;
    }
    const ln = new Float64Array(T * d);
    const qkv = new Float64Array(T * 3 * d);
    const att = new Float64Array(T * d);
    const tmp = new Float64Array(T * d);
    const hid = new Float64Array(c.mlp_ratio * d);
    const sc = new Float64Array(T);
    const scale = 1 / Math.sqrt(dh);
    for (let l = 0; l < c.layers; l++) {
      const p = `blocks.${l}.`;
      for (let t = 0; t < T; t++) layerNorm(x, t * d, d, W[p + 'ln1.weight'], W[p + 'ln1.bias'], this.eps, ln, t * d);
      for (let t = 0; t < T; t++) linear(ln, t * d, d, W[p + 'qkv.weight'], W[p + 'qkv.bias'], 3 * d, qkv, t * 3 * d);
      for (let h = 0; h < H; h++) {
        for (let i = 0; i < T; i++) {
          const qo = i * 3 * d + h * dh;
          let m = -Infinity;
          for (let j = 0; j < T; j++) {
            const ko = j * 3 * d + d + h * dh;
            let s = 0;
            for (let k = 0; k < dh; k++) s += qkv[qo + k] * qkv[ko + k];
            s = s * scale + keyBias[j];
            sc[j] = s;
            if (s > m) m = s;
          }
          let z = 0;
          for (let j = 0; j < T; j++) { sc[j] = Math.exp(sc[j] - m); z += sc[j]; }
          const oo = i * d + h * dh;
          for (let k = 0; k < dh; k++) att[oo + k] = 0;
          for (let j = 0; j < T; j++) {
            const a = sc[j] / z, vo = j * 3 * d + 2 * d + h * dh;
            for (let k = 0; k < dh; k++) att[oo + k] += a * qkv[vo + k];
          }
        }
      }
      for (let t = 0; t < T; t++) linear(att, t * d, d, W[p + 'proj.weight'], W[p + 'proj.bias'], d, tmp, t * d);
      for (let i = 0; i < T * d; i++) x[i] += tmp[i];
      for (let t = 0; t < T; t++) {
        layerNorm(x, t * d, d, W[p + 'ln2.weight'], W[p + 'ln2.bias'], this.eps, ln, t * d);
        linear(ln, t * d, d, W[p + 'fc1.weight'], W[p + 'fc1.bias'], c.mlp_ratio * d, hid, 0);
        for (let i = 0; i < hid.length; i++) hid[i] = gelu(hid[i]);
        linear(hid, 0, c.mlp_ratio * d, W[p + 'fc2.weight'], W[p + 'fc2.bias'], d, tmp, t * d);
      }
      for (let i = 0; i < T * d; i++) x[i] += tmp[i];
    }
    for (let t = 0; t < T; t++) layerNorm(x, t * d, d, W['ln_f.weight'], W['ln_f.bias'], this.eps, ln, t * d);
    const nP = c.n_intent + c.n_move + c.n_look + 1;
    const hp = new Float64Array(nP);
    const out = { intent: [], move: [], look: [], survive: [] };
    for (let s = 0; s < 5; s++) {
      linear(ln, s * d, d, W['head_player.weight'], W['head_player.bias'], nP, hp, 0);
      let k = 0;
      out.intent.push(Array.from(hp.subarray(k, k += c.n_intent)));
      out.move.push(Array.from(hp.subarray(k, k += c.n_move)));
      out.look.push(Array.from(hp.subarray(k, k += c.n_look)));
      out.survive.push(hp[k]);
    }
    const ht = new Float64Array(1 + c.grid);
    linear(ln, 10 * d, d, W['head_team.weight'], W['head_team.bias'], 1 + c.grid, ht, 0);
    out.win = ht[0];
    out.grid = ht.subarray(1);
    return out;
  }
}
