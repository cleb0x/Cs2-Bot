// Seeded random numbers for the simulator (deterministic, no Math.random anywhere in the core).
//
//   const r = makeRng(seed)      // sfc32 seeded through splitmix32
//   r()                           // uniform [0, 1)
//   r.int(n), r.range(a, b), r.normal(mu, sd), r.pick(arr), r.weighted(weights), r.chance(p)
//   r.fork(label)                 // independent child stream (stable for a given seed and label)

function splitmix32(a) {
  return function () {
    a |= 0; a = (a + 0x9e3779b9) | 0;
    let t = a ^ (a >>> 16); t = Math.imul(t, 0x21f0aaad);
    t ^= t >>> 15; t = Math.imul(t, 0x735a2d97);
    return ((t ^= t >>> 15) >>> 0);
  };
}

function hashString(s) {
  let h = 2166136261 >>> 0;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
  return h;
}

export function makeRng(seed = 1) {
  const sm = splitmix32((typeof seed === 'string' ? hashString(seed) : seed >>> 0) ^ 0x5bd1e995);
  let a = sm(), b = sm(), c = sm(), d = sm();
  const next = () => {
    a >>>= 0; b >>>= 0; c >>>= 0; d >>>= 0;
    let t = (a + b) | 0;
    a = b ^ (b >>> 9);
    b = (c + (c << 3)) | 0;
    c = (c << 21) | (c >>> 11);
    d = (d + 1) | 0;
    t = (t + d) | 0;
    c = (c + t) | 0;
    return (t >>> 0) / 4294967296;
  };
  for (let i = 0; i < 12; i++) next();
  const r = () => next();
  r.int = (n) => Math.floor(next() * n);
  r.range = (lo, hi) => lo + (hi - lo) * next();
  r.chance = (p) => next() < p;
  r.normal = (mu = 0, sd = 1) => {
    let u = next(); if (u < 1e-12) u = 1e-12;
    return mu + sd * Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * next());
  };
  r.pick = (arr) => arr[Math.floor(next() * arr.length)];
  r.weighted = (w) => {
    let s = 0; for (const x of w) s += x > 0 ? x : 0;
    if (s <= 0) return Math.floor(next() * w.length);
    let u = next() * s;
    for (let i = 0; i < w.length; i++) { const x = w[i] > 0 ? w[i] : 0; if (u < x) return i; u -= x; }
    return w.length - 1;
  };
  r.shuffle = (arr) => { for (let i = arr.length - 1; i > 0; i--) { const j = Math.floor(next() * (i + 1)); [arr[i], arr[j]] = [arr[j], arr[i]]; } return arr; };
  r.fork = (label) => makeRng((Math.floor(next() * 4294967296) ^ hashString(String(label))) >>> 0);
  return r;
}

// Piecewise-linear quantile function through (q, value) knots; q in [0, 1] ascending.
export function quantileFn(knots) {
  const ks = knots.slice().sort((a, b) => a[0] - b[0]);
  return (u) => {
    if (u <= ks[0][0]) return ks[0][1];
    for (let i = 1; i < ks.length; i++) {
      if (u <= ks[i][0]) {
        const [q0, v0] = ks[i - 1], [q1, v1] = ks[i];
        return v0 + (v1 - v0) * (u - q0) / Math.max(1e-12, q1 - q0);
      }
    }
    return ks[ks.length - 1][1];
  };
}
