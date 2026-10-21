// ompDesktop 图标生成器 v2（零依赖）——对齐 MyShell「Aurora Prompt」工艺
// 工艺规范（提取自 myshell 项目 src-tauri/icons/source-a.svg）：
//   - 底：#15151b→#070708 对角线性渐变；左上/右下两个径向辉光；圆角 228/1024
//   - 顶部白色 sheen 高光（0.26→0.03→0）+ 3px 白 12% 内描边（inset 2, rx226）
//   - 字形整组高斯 glow（σ≈16px）；chevron 74px 圆头描边；光标 168x34 rx17 细条
// omp 血统：mark 渐变换官方 π 三色 #E457D5→#9C62F1→#63B0F0，辉光同步用品红/蓝
// 运行：node design/icons/generate.mjs
import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const N = 1024;

// ---------- 调色 ----------
const hex = (s) => [parseInt(s.slice(1, 3), 16), parseInt(s.slice(3, 5), 16), parseInt(s.slice(5, 7), 16)];
const MARK_STOPS = [ // omp 官方 π 渐变（源图实测三停）
  [0.0, hex('#E457D5')],
  [0.5, hex('#9C62F1')],
  [1.0, hex('#63B0F0')],
];
const CURSOR = hex('#63B0F0');          // 光标 = 渐变末端色（对应 MyShell 光标=渐变末端 #22d3ee）
const BASE_TL = hex('#15151b'), BASE_BR = hex('#070708');
const GLOWS = [                          // 底部径向辉光（omp 化配色，位置/强度照搬 MyShell）
  { cx: 0.22 * N, cy: 0.16 * N, r: 0.62 * N, c: hex('#E457D5'), op: 0.44 },
  { cx: 0.84 * N, cy: 0.88 * N, r: 0.56 * N, c: hex('#3E8EF5'), op: 0.36 },
];
const BG_R = 228, GLOW_SIGMA = 14, GLOW_STRENGTH = 0.22;

// ---------- 几何 ----------
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
function sdRoundRect(px, py, x0, y0, x1, y1, r) {
  const cx = (x0 + x1) / 2, cy = (y0 + y1) / 2;
  const hw = (x1 - x0) / 2 - r, hh = (y1 - y0) / 2 - r;
  const qx = Math.abs(px - cx) - hw, qy = Math.abs(py - cy) - hh;
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;
}
function sdSegment(px, py, ax, ay, bx, by, r) {
  const vx = bx - ax, vy = by - ay;
  const t = clamp(((px - ax) * vx + (py - ay) * vy) / (vx * vx + vy * vy), 0, 1);
  return Math.hypot(px - (ax + vx * t), py - (ay + vy * t)) - r;
}
// π 字形（官方几何：横杠全宽、左短腿、右长腿、笔画 0.21W）
function piGlyph(x0, y0, W) {
  const barH = 0.18 * W, legW = 0.21 * W, r = 0.2 * legW;
  const parts = [
    (x, y) => sdRoundRect(x, y, x0, y0, x0 + W, y0 + barH, r),
    (x, y) => sdRoundRect(x, y, x0 + 0.13 * W, y0, x0 + 0.13 * W + legW, y0 + 0.65 * W, r),
    (x, y) => sdRoundRect(x, y, x0 + 0.52 * W, y0, x0 + 0.52 * W + legW, y0 + 0.91 * W, r),
  ];
  return (x, y) => { let d = Infinity; for (const p of parts) d = Math.min(d, p(x, y)); return d; };
}
const union = (...sdfs) => (x, y) => { let d = Infinity; for (const f of sdfs) d = Math.min(d, f(x, y)); return d; };

// ---------- 方案 ----------
// D「π Aurora」：官方 π（纯字形，无光标条）+ Aurora 工艺，居中、占比同官方（0.586W）
function variantD() {
  const W = 600, x0 = (N - W) / 2, y0 = (N - 0.91 * W) / 2;
  return {
    name: 'D-pi-aurora',
    bbox: [x0, y0, x0 + W, y0 + 0.91 * W],
    markSdf: piGlyph(x0, y0, W),
  };
}
// E「❯_ Aurora」：与 MyShell source-a.svg 完全同构（同 path/笔画/光标几何），只换 omp 色盘
function variantE() {
  const mark = (x, y) => Math.min(
    sdSegment(x, y, 648, 336, 380, 512, 37),
    sdSegment(x, y, 380, 512, 648, 688, 37),
  );
  return {
    name: 'E-prompt-aurora',
    bbox: [380, 336, 858, 702],
    markSdf: mark,
    cursorSdf: (x, y) => sdRoundRect(x, y, 690, 668, 858, 702, 17),
  };
}
const VARIANTS = [variantD(), variantE()];

// ---------- 取色 ----------
function markColor(t) {
  t = clamp(t, 0, 1);
  for (let i = 1; i < MARK_STOPS.length; i++) {
    const [t1, c1] = MARK_STOPS[i], [t0, c0] = MARK_STOPS[i - 1];
    if (t <= t1) {
      const k = (t - t0) / (t1 - t0);
      return [0, 1, 2].map((j) => c0[j] + (c1[j] - c0[j]) * k);
    }
  }
  return MARK_STOPS[MARK_STOPS.length - 1][1];
}
function sheenAlpha(y) {
  const k = clamp(y / N, 0, 1);
  return k < 0.5 ? 0.26 + (0.03 - 0.26) * (k / 0.5) : 0.03 * (1 - (k - 0.5) / 0.5);
}

// ---------- 渲染 ----------
const cov = (d) => clamp(0.5 - d, 0, 1);
function render(v, size, ss = 3) {
  const buf = Buffer.alloc(size * size * 4);
  const scale = N / size, step = 1 / ss;
  const [gx0, gy0, gx1, gy1] = v.bbox;
  const gw = gx1 - gx0, gh = gy1 - gy0;
  const tAt = (X, Y) => (clamp((X - gx0) / gw, 0, 1) + clamp((Y - gy0) / gh, 0, 1)) / 2;
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let ar = 0, ag = 0, ab = 0, aa = 0;
      for (let sy = 0; sy < ss; sy++) {
        for (let sx = 0; sx < ss; sx++) {
          const X = (px + (sx + 0.5) * step) * scale, Y = (py + (sy + 0.5) * step) * scale;
          const aBg = cov(sdRoundRect(X, Y, 0, 0, N, N, BG_R));
          if (aBg <= 0) continue;
          let r, g, b;
          // 1. 底：对角线性渐变 + 两个径向辉光
          const bt = (X + Y) / (2 * N);
          r = BASE_TL[0] + (BASE_BR[0] - BASE_TL[0]) * bt;
          g = BASE_TL[1] + (BASE_BR[1] - BASE_TL[1]) * bt;
          b = BASE_TL[2] + (BASE_BR[2] - BASE_TL[2]) * bt;
          for (const gl of GLOWS) {
            const k = clamp(1 - Math.hypot(X - gl.cx, Y - gl.cy) / gl.r, 0, 1) * gl.op;
            r += (gl.c[0] - r) * k; g += (gl.c[1] - g) * k; b += (gl.c[2] - b) * k;
          }
          // 2. sheen 高光
          const sw = sheenAlpha(Y);
          r += (255 - r) * sw; g += (255 - g) * sw; b += (255 - b) * sw;
          // 3. 白色内描边（inset 2, rx226, 3px）
          const rim = clamp(0.5 - (Math.abs(sdRoundRect(X, Y, 2, 2, N - 2, N - 2, 226)) - 1.5), 0, 1);
          r += (255 - r) * rim * 0.12; g += (255 - g) * rim * 0.12; b += (255 - b) * rim * 0.12;
          // 4. 字形 glow（高斯衰减）+ 本体
          const dM = v.markSdf(X, Y), dC = v.cursorSdf ? v.cursorSdf(X, Y) : Infinity;
          const dMin = Math.min(dM, dC);
          if (dMin < 3 * GLOW_SIGMA) {
            const gc = dC < dM ? CURSOR : markColor(tAt(X, Y));
            const ga = GLOW_STRENGTH * Math.exp(-(Math.max(dMin, 0) ** 2) / (2 * GLOW_SIGMA * GLOW_SIGMA));
            r += (gc[0] - r) * ga; g += (gc[1] - g) * ga; b += (gc[2] - b) * ga;
          }
          const aM = cov(dM);
          if (aM > 0) { const mc = markColor(tAt(X, Y)); r += (mc[0] - r) * aM; g += (mc[1] - g) * aM; b += (mc[2] - b) * aM; }
          const aC = cov(dC);
          if (aC > 0) { r += (CURSOR[0] - r) * aC; g += (CURSOR[1] - g) * aC; b += (CURSOR[2] - b) * aC; }
          ar += r * aBg; ag += g * aBg; ab += b * aBg; aa += aBg;
        }
      }
      const n = ss * ss, a = aa / n, o = (py * size + px) * 4;
      if (a > 0) {
        buf[o] = Math.round(ar / n / a); buf[o + 1] = Math.round(ag / n / a); buf[o + 2] = Math.round(ab / n / a);
      }
      buf[o + 3] = Math.round(a * 255);
    }
  }
  return buf;
}

// ---------- PNG 编码 ----------
const crcTable = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; }
  return t;
})();
const crc32 = (buf) => { let c = 0xffffffff; for (const v of buf) c = crcTable[(c ^ v) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const t = Buffer.from(type, 'ascii'); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(Buffer.concat([t, data])));
  return Buffer.concat([len, t, data, c]);
}
function encodePNG(w, h, rgba) {
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
  const stride = w * 4 + 1, raw = Buffer.alloc(stride * h);
  for (let y = 0; y < h; y++) {
    raw[y * stride] = 0;
    rgba.copy(raw, y * stride + 1, y * w * 4, (y + 1) * w * 4);
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}

// ---------- SVG 源（与 myshell source-a.svg 同构，可直接作为 tauri 图标母版） ----------
const stopsSvg = (stops) => stops.map(([t, c]) => `<stop offset="${t}" stop-color="#${c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}"/>`).join('\n      ');
function auroraSvgDefs() {
  return `<linearGradient id="omp-base" x1="0" y1="0" x2="1" y2="1">
      ${stopsSvg([[0, BASE_TL], [1, BASE_BR]])}
    </linearGradient>
    <radialGradient id="omp-glow1" cx="22%" cy="16%" r="62%">
      <stop offset="0" stop-color="#e457d5" stop-opacity="0.5"/>
      <stop offset="1" stop-color="#e457d5" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="omp-glow2" cx="84%" cy="88%" r="56%">
      <stop offset="0" stop-color="#3e8ef5" stop-opacity="0.42"/>
      <stop offset="1" stop-color="#3e8ef5" stop-opacity="0"/>
    </radialGradient>
    <linearGradient id="omp-mark" x1="0" y1="0" x2="1" y2="1">
      ${stopsSvg(MARK_STOPS)}
    </linearGradient>
    <linearGradient id="omp-sheen" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.26"/>
      <stop offset="0.5" stop-color="#ffffff" stop-opacity="0.03"/>
      <stop offset="1" stop-color="#ffffff" stop-opacity="0"/>
    </linearGradient>
    <filter id="omp-glow" x="-50%" y="-50%" width="200%" height="200%">
      <feGaussianBlur stdDeviation="16" result="b"/>
      <feMerge>
        <feMergeNode in="b"/>
        <feMergeNode in="b"/>
        <feMergeNode in="SourceGraphic"/>
      </feMerge>
    </filter>
    <clipPath id="omp-clip"><rect width="1024" height="1024" rx="228"/></clipPath>`;
}
function auroraSvgShell(markInner) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024" width="1024" height="1024">
  <defs>
    ${auroraSvgDefs()}
  </defs>
  <g clip-path="url(#omp-clip)">
    <rect width="1024" height="1024" fill="url(#omp-base)"/>
    <rect width="1024" height="1024" fill="url(#omp-glow1)"/>
    <rect width="1024" height="1024" fill="url(#omp-glow2)"/>
  </g>
  <rect x="3" y="3" width="1018" height="1018" rx="225" fill="url(#omp-sheen)"/>
  <rect x="2" y="2" width="1020" height="1020" rx="226" fill="none" stroke="#ffffff" stroke-opacity="0.12" stroke-width="3"/>
  <g filter="url(#omp-glow)">
${markInner}
  </g>
</svg>
`;
}
function variantSvg(v) {
  if (v.name === 'D-pi-aurora') {
    const W = 600, x0 = (N - W) / 2, y0 = (N - 0.91 * W) / 2;
    const barH = 0.18 * W, legW = 0.21 * W, r = 0.2 * legW, rr = (v2) => Math.round(v2);
    const rects = [
      `<rect x="${rr(x0)}" y="${rr(y0)}" width="${rr(W)}" height="${rr(barH)}" rx="${rr(r)}" fill="url(#omp-mark)"/>`,
      `<rect x="${rr(x0 + 0.13 * W)}" y="${rr(y0)}" width="${rr(legW)}" height="${rr(0.65 * W)}" rx="${rr(r)}" fill="url(#omp-mark)"/>`,
      `<rect x="${rr(x0 + 0.52 * W)}" y="${rr(y0)}" width="${rr(legW)}" height="${rr(0.91 * W)}" rx="${rr(r)}" fill="url(#omp-mark)"/>`,
    ].join('\n    ');
    return auroraSvgShell(rects);
  }
  return auroraSvgShell(`    <path d="M648,336 L380,512 L648,688" fill="none" stroke="url(#omp-mark)" stroke-width="74" stroke-linecap="round" stroke-linejoin="round"/>
    <rect x="690" y="668" width="168" height="34" rx="17" fill="#63b0f0"/>`);
}

// ---------- 输出 ----------
const outDir = join(HERE, 'preview');
mkdirSync(outDir, { recursive: true });
mkdirSync(join(HERE, 'svg'), { recursive: true });
mkdirSync(join(HERE, 'source'), { recursive: true });
for (const v of VARIANTS) {
  writeFileSync(join(outDir, `${v.name}.png`), encodePNG(512, 512, render(v, 512)));
  writeFileSync(join(HERE, 'svg', `${v.name}.svg`), variantSvg(v));
  writeFileSync(join(HERE, 'source', `${v.name}-1024.png`), encodePNG(1024, 1024, render(v, 1024)));
}

// 小尺寸直接渲染（模拟任务栏观感）
function paste(dst, dw, src, size, dx, dy) {
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const s = (y * size + x) * 4, d = ((dy + y) * dw + dx + x) * 4;
      const a = src[s + 3] / 255;
      if (a >= 1) { dst[d] = src[s]; dst[d + 1] = src[s + 1]; dst[d + 2] = src[s + 2]; dst[d + 3] = 255; }
      else if (a > 0) {
        dst[d] = Math.round(src[s] * a + dst[d] * (1 - a));
        dst[d + 1] = Math.round(src[s + 1] * a + dst[d + 1] * (1 - a));
        dst[d + 2] = Math.round(src[s + 2] * a + dst[d + 2] * (1 - a));
        dst[d + 3] = Math.round(255 * a + dst[d + 3] * (1 - a));
      }
    }
  }
}
const COL = 448, PAD = 56, GAP = 64, SMALL = [96, 48, 24];
const sheetW = PAD * 2 + COL * VARIANTS.length + GAP * (VARIANTS.length - 1);
const sheetH = PAD + COL + 80 + 96 + PAD;
const sheet = Buffer.alloc(sheetW * sheetH * 4);
for (let i = 0; i < sheetW * sheetH; i++) { sheet[i * 4] = 0x20; sheet[i * 4 + 1] = 0x20; sheet[i * 4 + 2] = 0x24; sheet[i * 4 + 3] = 255; }
VARIANTS.forEach((v, col) => {
  const x = PAD + col * (COL + GAP);
  paste(sheet, sheetW, render(v, COL), COL, x, PAD);
  let sx = x + (COL - SMALL.reduce((a, b) => a + b, 0) - 24 * (SMALL.length - 1)) / 2;
  for (const s of SMALL) { paste(sheet, sheetW, render(v, s, 4), s, Math.round(sx), PAD + COL + 80); sx += s + 24; }
});
writeFileSync(join(outDir, 'contact-sheet.png'), encodePNG(sheetW, sheetH, sheet));
console.log('done:', VARIANTS.map((v) => v.name).join(', '), '+ contact-sheet');
