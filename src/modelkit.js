// Shared modelling kit for the procedurally built keeper (gloves, sleeves, body): small maths
// helpers, tiling noise, a banded texture atlas painter, and a lofting geometry builder that
// writes skinned vertices.

export const DEG = Math.PI / 180;
export const clamp01 = x => Math.min(1, Math.max(0, x));
export const lerp = (a, b, t) => a + (b - a) * t;
export const smooth = (a, b, x) => { const t = clamp01((x - a) / (b - a)); return t * t * (3 - 2 * t); };

export function hash(ix, iy) {
  let h = Math.imul(ix, 374761393) + Math.imul(iy, 668265263) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

// Value noise that repeats every `period` cells in x, so bands tile around a limb.
export function noise(x, y, period) {
  const x0 = Math.floor(x), y0 = Math.floor(y), fx = x - x0, fy = y - y0;
  const sx = fx * fx * (3 - 2 * fx), sy = fy * fy * (3 - 2 * fy);
  const xa = ((x0 % period) + period) % period, xb = (xa + 1) % period;
  return lerp(lerp(hash(xa, y0), hash(xb, y0), sx), lerp(hash(xa, y0 + 1), hash(xb, y0 + 1), sx), sy);
}

export const circ = (u, c) => { const d = Math.abs(u - c) % 1; return Math.min(d, 1 - d); };
export const wave = x => 0.5 + 0.5 * Math.sin(x * Math.PI * 2);

export function put(o, c, k, rough, h) {
  o.r = c[0] * k; o.g = c[1] * k; o.b = c[2] * k; o.rough = rough; o.h = h;
}

// ---------------------------------------------------------------------------------------------
// Texture atlas: horizontal bands, each tiling in U. Colour in one texture; bump height (R) and
// roughness (G) in another. A band's paint function fills { r, g, b, rough, h } for (u, v).
// ---------------------------------------------------------------------------------------------

const BAND_PAD = 3;

// list: [[name, rows, paint], ...] stacked from the top of a texture texH rows tall.
export function layoutBands(list, texH) {
  const bands = {};
  list.reduce((y0, [name, rows, paint]) => {
    bands[name] = { y0, rows, paint, v0: (y0 + BAND_PAD) / texH, v1: (y0 + rows - BAND_PAD) / texH };
    return y0 + rows;
  }, 0);
  return bands;
}

function paintAtlas(bands, texW, texH) {
  const color = new Uint8Array(texW * texH * 4), data = new Uint8Array(texW * texH * 4);
  const o = { r: 0, g: 0, b: 0, rough: 0, h: 0 };
  const byte = x => Math.max(0, Math.min(255, Math.round(x * 255)));
  for (const band of Object.values(bands)) {
    for (let row = 0; row < band.rows; row++) {
      const v = (row + 0.5) / band.rows;
      for (let x = 0; x < texW; x++) {
        band.paint((x + 0.5) / texW, v, o);
        const i = ((band.y0 + row) * texW + x) * 4;
        color[i] = byte(o.r); color[i + 1] = byte(o.g); color[i + 2] = byte(o.b); color[i + 3] = 255;
        data[i] = byte(o.h); data[i + 1] = byte(o.rough); data[i + 3] = 255;
      }
    }
  }
  return { color, data };
}

export function makeAtlasMaterial(THREE, renderer, bands, texW, texH, params = {}) {
  const { color, data } = paintAtlas(bands, texW, texH);
  const aniso = renderer ? Math.min(8, renderer.capabilities.getMaxAnisotropy()) : 1;
  const texture = (pixels, colorSpace) => {
    const t = new THREE.DataTexture(pixels, texW, texH, THREE.RGBAFormat);
    t.colorSpace = colorSpace;
    t.wrapS = THREE.RepeatWrapping;
    t.generateMipmaps = true;
    t.minFilter = THREE.LinearMipmapLinearFilter;
    t.magFilter = THREE.LinearFilter;
    t.anisotropy = aniso;
    t.needsUpdate = true;
    return t;
  };
  const map = texture(color, THREE.SRGBColorSpace), detail = texture(data, THREE.NoColorSpace);
  return new THREE.MeshStandardMaterial({
    map, roughnessMap: detail, bumpMap: detail, bumpScale: 2.2, roughness: 1, metalness: 0,
    // a whisper of self-light keeps pale surfaces from going muddy when the floodlights are
    // all in front of the keeper and everything the camera sees of him is in shade
    emissive: 0xffffff, emissiveMap: map, emissiveIntensity: 0.035, ...params,
  });
}

// ---------------------------------------------------------------------------------------------
// Geometry kit: everything is a loft through superellipse rings, with rounded caps.
// ---------------------------------------------------------------------------------------------

export const AX = [1, 0, 0], AY = [0, 1, 0], AZ = [0, 0, 1];

// Catmull-Rom through rows of numbers keyed (and sorted) by their first column.
export function profile(keys, x) {
  let i = 0;
  while (i < keys.length - 2 && x > keys[i + 1][0]) i++;
  const k0 = keys[Math.max(i - 1, 0)], k1 = keys[i], k2 = keys[i + 1], k3 = keys[Math.min(i + 2, keys.length - 1)];
  const t = clamp01((x - k1[0]) / (k2[0] - k1[0])), t2 = t * t, t3 = t2 * t;
  return k1.map((_, c) => 0.5 * (2 * k1[c] + (k2[c] - k0[c]) * t + (2 * k0[c] - 5 * k1[c] + 4 * k2[c] - k3[c]) * t2
    + (3 * k1[c] - k0[c] - 3 * k2[c] + k3[c]) * t3));
}

// A ring perpendicular to Y. rzb / rzp are the depths toward the back (+Z) and the palm (-Z).
export function ring(y, rx, rzb, rzp, n, w, v, tilt = 0, z = 0) {
  const ax = tilt ? [Math.cos(tilt), Math.sin(tilt), 0] : AX;
  return { c: [0, y, z], ax, az: AZ, rx, rzb, rzp, n, w, v };
}

// Close the end of a loft with a quarter-ellipse dome running `len` along `dir`.
export function roundCap(rings, dir, len, steps = 5) {
  const last = rings[rings.length - 1];
  for (let k = 1; k <= steps; k++) {
    const a = k / steps * Math.PI / 2, s = k === steps ? 0 : Math.cos(a), h = Math.sin(a) * len;
    rings.push({ ...last, c: last.c.map((c, i) => c + dir[i] * h), rx: last.rx * s, rzb: last.rzb * s, rzp: last.rzp * s,
      v: lerp(last.v, 1, k / steps) });
  }
}

export function makeBuilder(THREE) {
  const out = { pos: [], nor: [], uv: [], si: [], sw: [], idx: [] };
  const p = new THREE.Vector3();

  // Smooth normals for a (rows x cols) grid whose first and last columns coincide.
  function gridNormals(P, rows, cols) {
    const N = new Float32Array(P.length);
    const face = (a, b, c) => {
      const ux = P[b * 3] - P[a * 3], uy = P[b * 3 + 1] - P[a * 3 + 1], uz = P[b * 3 + 2] - P[a * 3 + 2];
      const vx = P[c * 3] - P[a * 3], vy = P[c * 3 + 1] - P[a * 3 + 1], vz = P[c * 3 + 2] - P[a * 3 + 2];
      const n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
      for (const i of [a, b, c]) { N[i * 3] += n[0]; N[i * 3 + 1] += n[1]; N[i * 3 + 2] += n[2]; }
    };
    for (let i = 0; i < rows - 1; i++) {
      for (let j = 0; j < cols - 1; j++) {
        const a = i * cols + j, b = a + cols;
        face(a, b, b + 1); face(a, b + 1, a + 1);
      }
    }
    const weld = ids => {
      const s = [0, 0, 0];
      for (const i of ids) for (let k = 0; k < 3; k++) s[k] += N[i * 3 + k];
      for (const i of ids) for (let k = 0; k < 3; k++) N[i * 3 + k] = s[k];
    };
    for (let i = 0; i < rows; i++) weld([i * cols, i * cols + cols - 1]);
    return N;
  }

  // Signed volume about the centroid: negative means the grid winds inside out.
  function insideOut(P, rows, cols) {
    const c = [0, 0, 0], count = P.length / 3;
    for (let i = 0; i < P.length; i++) c[i % 3] += P[i] / count;
    let vol = 0;
    const tri = (a, b, d) => {
      const ax = P[a * 3] - c[0], ay = P[a * 3 + 1] - c[1], az = P[a * 3 + 2] - c[2];
      const bx = P[b * 3] - c[0], by = P[b * 3 + 1] - c[1], bz = P[b * 3 + 2] - c[2];
      const dx = P[d * 3] - c[0], dy = P[d * 3 + 1] - c[1], dz = P[d * 3 + 2] - c[2];
      vol += ax * (by * dz - bz * dy) + ay * (bz * dx - bx * dz) + az * (bx * dy - by * dx);
    };
    for (let i = 0; i < rows - 1; i++) {
      for (let j = 0; j < cols - 1; j++) {
        const a = i * cols + j, b = a + cols;
        tri(a, b, b + 1); tri(a, b + 1, a + 1);
      }
    }
    return vol < 0;
  }

  // rings: [{ c, ax, az, rx, rzb, rzp, n, w: [[bone, weight], ...], v }]
  // opt: segs, band, uRepeat, matrix (bakes the rings into hand space), planar [halfW, halfH]
  function loft(rings, { segs, band, uRepeat = 1, matrix = null, planar = null }) {
    const cols = segs + 1, rows = rings.length, base = out.pos.length / 3;
    const P = new Float32Array(rows * cols * 3);
    rings.forEach((r, i) => {
      const e = 2 / r.n;
      for (let j = 0; j < cols; j++) {
        const a = (j % segs) / segs * Math.PI * 2, cs = Math.cos(a), sn = Math.sin(a);
        const lx = r.rx * Math.sign(cs) * Math.abs(cs) ** e;
        const lz = (sn >= 0 ? r.rzb : r.rzp) * Math.sign(sn) * Math.abs(sn) ** e;
        p.set(r.c[0] + r.ax[0] * lx + r.az[0] * lz, r.c[1] + r.ax[1] * lx + r.az[1] * lz, r.c[2] + r.ax[2] * lx + r.az[2] * lz);
        if (matrix) p.applyMatrix4(matrix);
        P.set([p.x, p.y, p.z], (i * cols + j) * 3);
        const u = planar ? 0.5 + 0.5 * lx / planar[0] : j / segs * uRepeat;
        const v = planar ? 0.5 + 0.5 * lz / planar[1] : r.v;
        out.uv.push(u, lerp(band.v0, band.v1, clamp01(v)));
        for (let k = 0; k < 4; k++) {
          out.si.push(r.w[k] ? r.w[k][0] : 0);
          out.sw.push(r.w[k] ? r.w[k][1] : 0);
        }
      }
    });
    const N = gridNormals(P, rows, cols), flip = insideOut(P, rows, cols);
    for (let i = 0; i < rows * cols; i++) {
      const l = Math.hypot(N[i * 3], N[i * 3 + 1], N[i * 3 + 2]) * (flip ? -1 : 1) || 1;
      out.pos.push(P[i * 3], P[i * 3 + 1], P[i * 3 + 2]);
      out.nor.push(N[i * 3] / l, N[i * 3 + 1] / l, N[i * 3 + 2] / l);
    }
    for (let i = 0; i < rows - 1; i++) {
      for (let j = 0; j < segs; j++) {
        const a = base + i * cols + j, b = a + cols;
        if (flip) out.idx.push(a, b + 1, b, a, a + 1, b + 1);
        else out.idx.push(a, b, b + 1, a, b + 1, a + 1);
      }
    }
  }

  // A moulded pad: a flat-topped rounded rectangle standing `t` proud of the XY plane at z.
  function pad({ x, y, z, w, h, t, n = 4, edge = 0.002, sink = 0.004, bone, band, matrix = null }) {
    const rx = w / 2, ry = h / 2, wts = typeof bone === 'number' ? [[bone, 1]] : bone;
    const at = (dz, shrink) => ({ c: [x, y, z + dz], ax: AX, az: AY, rx: rx - shrink, rzb: ry - shrink, rzp: ry - shrink, n, w: wts, v: 0 });
    const rings = [at(-sink, 0), at(t - edge, 0)];
    for (let k = 1; k <= 3; k++) {
      const a = k / 3 * Math.PI / 2;
      rings.push(at(t - edge + edge * Math.sin(a), edge * (1 - Math.cos(a)) * 1.6));
    }
    rings.push({ ...at(t + 0.0005, 0), rx: 0, rzb: 0, rzp: 0 });
    loft(rings, { segs: 24, band, planar: [rx, ry], matrix });
  }

  function geometry() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(out.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(out.nor, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(out.uv, 2));
    g.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(out.si, 4));
    g.setAttribute('skinWeight', new THREE.Float32BufferAttribute(out.sw, 4));
    g.setIndex(out.idx);
    return g;
  }

  return { loft, pad, geometry };
}
