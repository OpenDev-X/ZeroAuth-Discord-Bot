const BANNER_WIDTH = 480;
const BANNER_HEIGHT = 84;
const LOGO_SIZE = 96;
const FRAME_COUNT = 18;
const FRAME_DELAY_CS = 7; // 70ms per frame (~1.26s smooth loop)
const GIF_MIN_CODE_SIZE = 7; // 128-color Global Color Table

type RgbTuple = readonly [number, number, number];

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp01((x - edge0) / (edge1 - edge0));
  return t * t * (3 - 2 * t);
}

function sdSegment(
  px: number,
  py: number,
  ax: number,
  ay: number,
  bx: number,
  by: number,
): number {
  const pax = px - ax;
  const pay = py - ay;
  const bax = bx - ax;
  const bay = by - ay;
  const denom = bax * bax + bay * bay;
  const h = denom > 0 ? clamp01((pax * bax + pay * bay) / denom) : 0;
  return Math.hypot(pax - bax * h, pay - bay * h);
}

// Gradient stops matching the ZeroAuth `>_` terminal logo (magenta-pink -> electric violet -> deep indigo)
const LOGO_GRADIENT_STOPS: ReadonlyArray<RgbTuple> = [
  [244, 110, 255],
  [214, 82, 255],
  [178, 66, 255],
  [144, 60, 254],
  [116, 60, 250],
  [92, 62, 244],
];

function sampleLogoGradient(t: number): [number, number, number] {
  const clamped = clamp01(t);
  const scaled = clamped * (LOGO_GRADIENT_STOPS.length - 1);
  const i0 = Math.floor(scaled);
  const i1 = Math.min(LOGO_GRADIENT_STOPS.length - 1, i0 + 1);
  const frac = scaled - i0;
  const c0 = LOGO_GRADIENT_STOPS[i0];
  const c1 = LOGO_GRADIENT_STOPS[i1];
  return [
    lerp(c0[0], c1[0], frac),
    lerp(c0[1], c1[1], frac),
    lerp(c0[2], c1[2], frac),
  ];
}

// Build a rich 128-color palette covering pure black, dark violet glow, the full `>_` gradient AA ramp, and highlights
const PALETTE_RGB: RgbTuple[] = (() => {
  const pal: RgbTuple[] = [];

  // 0: Pure obsidian black background
  pal.push([0, 0, 0]);

  // 1..15: Dark obsidian & deep violet ambient glow ramp
  for (let i = 1; i <= 15; i++) {
    const f = i / 15;
    pal.push([
      Math.round(lerp(4, 58, f)),
      Math.round(lerp(2, 18, f)),
      Math.round(lerp(10, 108, f)),
    ]);
  }

  // 16..95 (80 colors): 8 gradient hues x 10 brightness/anti-aliasing coverage stops
  const brightnessStops = [0.14, 0.25, 0.37, 0.49, 0.61, 0.72, 0.82, 0.91, 1.0, 1.18];
  for (let h = 0; h < 8; h++) {
    const [baseR, baseG, baseB] = sampleLogoGradient(h / 7);
    for (const b of brightnessStops) {
      if (b <= 1) {
        pal.push([
          Math.round(baseR * b),
          Math.round(baseG * b),
          Math.round(baseB * b),
        ]);
      } else {
        const boost = b - 1;
        pal.push([
          Math.min(255, Math.round(lerp(baseR, 255, boost * 1.4))),
          Math.min(255, Math.round(lerp(baseG, 240, boost * 1.4))),
          Math.min(255, Math.round(lerp(baseB, 255, boost * 1.4))),
        ]);
      }
    }
  }

  // 96..111 (16 colors): Specular sheen & crisp white-lavender text ramp
  for (let i = 0; i < 16; i++) {
    const f = i / 15;
    pal.push([
      Math.round(lerp(216, 255, f)),
      Math.round(lerp(148, 255, f)),
      Math.round(lerp(255, 255, f)),
    ]);
  }

  // 112..127 (16 colors): Banner cyber-grid & neon wave accents
  const accents: RgbTuple[] = [
    [8, 8, 12],
    [14, 10, 24],
    [22, 13, 42],
    [34, 16, 66],
    [48, 20, 94],
    [68, 26, 134],
    [88, 34, 174],
    [110, 44, 212],
    [130, 56, 236],
    [154, 72, 248],
    [176, 94, 252],
    [196, 122, 254],
    [214, 154, 255],
    [232, 186, 255],
    [244, 218, 255],
    [252, 242, 255],
  ];
  pal.push(...accents);

  return pal;
})();

const rgbQuantCache = new Map<number, number>();

function quantizeRgb(r: number, g: number, b: number): number {
  const cr = Math.max(0, Math.min(255, Math.round(r)));
  const cg = Math.max(0, Math.min(255, Math.round(g)));
  const cb = Math.max(0, Math.min(255, Math.round(b)));

  if (cr <= 2 && cg <= 2 && cb <= 2) {
    return 0;
  }

  // 6-bit-per-channel cache key keeps quantization fast and visually lossless
  const key = ((cr >> 2) << 12) | ((cg >> 2) << 6) | (cb >> 2);
  const cached = rgbQuantCache.get(key);
  if (cached !== undefined) {
    return cached;
  }

  let bestIdx = 0;
  let bestDist = Infinity;
  for (let i = 0; i < PALETTE_RGB.length; i++) {
    const [pr, pg, pb] = PALETTE_RGB[i];
    const dr = cr - pr;
    const dg = cg - pg;
    const db = cb - pb;
    const dist = dr * dr + dg * dg + db * db;
    if (dist < bestDist) {
      bestDist = dist;
      bestIdx = i;
      if (dist === 0) break;
    }
  }

  rgbQuantCache.set(key, bestIdx);
  return bestIdx;
}

// Evaluates the ZeroAuth `>_` terminal mark inside a normalized [0..1] x [0..1] box
function sampleTerminalLogoRgb(
  nx: number,
  ny: number,
  phase: number,
  sheenCenter: number,
  pixelSizeNorm: number,
): [number, number, number] {
  // Chevron `>` segments (top-left -> apex -> bottom-left)
  const dUpper = sdSegment(nx, ny, 0.275, 0.300, 0.515, 0.480);
  const dLower = sdSegment(nx, ny, 0.515, 0.480, 0.275, 0.660);
  const dChevron = Math.min(dUpper, dLower);

  // Underscore `_` segment
  const dUnderscore = sdSegment(nx, ny, 0.535, 0.668, 0.810, 0.668);

  const chevronRadius = 0.043;
  const underscoreRadius = 0.036;

  const aaWidth = Math.max(0.008, pixelSizeNorm * 1.15);
  const covChevron = 1 - smoothstep(chevronRadius - aaWidth, chevronRadius + aaWidth, dChevron);
  const covUnderscore = 1 - smoothstep(underscoreRadius - aaWidth, underscoreRadius + aaWidth, dUnderscore);
  const strokeCov = Math.max(covChevron, covUnderscore);

  // Subtle ambient neon glow tightly hugging the `>_` strokes
  const glowDistChevron = Math.max(0, dChevron - chevronRadius);
  const glowDistUnder = Math.max(0, dUnderscore - underscoreRadius);
  const minGlowDist = Math.min(glowDistChevron, glowDistUnder);
  const pulse = 0.88 + 0.12 * Math.sin(phase);
  const cursorPulse = 0.82 + 0.18 * Math.sin(phase * 2 - 0.6);

  const glow = Math.exp(-minGlowDist * 26) * 0.24 * pulse;

  // Color gradient: `>` shifts magenta-pink (top) -> indigo (bottom); `_` shifts violet-pink (left) -> indigo (right)
  const tChevron = clamp01((ny - 0.28) / 0.40);
  const tUnder = clamp01(0.22 + ((nx - 0.52) / 0.30) * 0.75);
  const useUnderColor = covUnderscore > covChevron || glowDistUnder < glowDistChevron;
  const gradT = useUnderColor ? tUnder : tChevron;

  let [r, g, b] = sampleLogoGradient(gradT);

  // Subtle terminal cursor brightness modulation on `_`
  if (covUnderscore > covChevron) {
    const mult = 0.92 + 0.10 * cursorPulse;
    r *= mult;
    g *= mult;
    b *= mult;
  }

  // Smooth diagonal specular sheen gliding across the `>_` glyph
  const diag = nx * 0.82 + ny * 0.55;
  const sheenDist = Math.abs(diag - sheenCenter);
  const sheen = sheenDist < 0.13 ? (1 - sheenDist / 0.13) * 0.42 : 0;

  if (strokeCov > 0.001) {
    const sr = lerp(r, 255, sheen);
    const sg = lerp(g, 232, sheen);
    const sb = lerp(b, 255, sheen);
    return [
      lerp(r * glow, sr, strokeCov),
      lerp(g * glow, sg, strokeCov),
      lerp(b * glow, sb, strokeCov),
    ];
  }

  return [r * glow, g * glow, b * glow];
}

// Crisp 5x7 bitmap glyphs for "ZEROAUTH • CONTROL PANEL"
const GLYPHS: Record<string, readonly string[]> = {
  Z: ['11111', '00001', '00010', '00100', '01000', '10000', '11111'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  O: ['01110', '10001', '10001', '10001', '10001', '10001', '01110'],
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  U: ['10001', '10001', '10001', '10001', '10001', '10001', '01110'],
  T: ['11111', '00100', '00100', '00100', '00100', '00100', '00100'],
  H: ['10001', '10001', '10001', '11111', '10001', '10001', '10001'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  C: ['01111', '10000', '10000', '10000', '10000', '10000', '01111'],
  S: ['01111', '10000', '10000', '01110', '00001', '00001', '11110'],
  '/': ['00001', '00010', '00010', '00100', '01000', '01000', '10000'],
  '•': ['00000', '00000', '00100', '01110', '00100', '00000', '00000'],
  ' ': ['00000', '00000', '00000', '00000', '00000', '00000', '00000'],
};

function encodeLzwFrame(pixels: Uint8Array, minCodeSize = GIF_MIN_CODE_SIZE): Buffer {
  const mask = (1 << minCodeSize) - 1;
  const clearCode = 1 << minCodeSize;
  const endCode = clearCode + 1;
  let codeSize = minCodeSize + 1;
  let nextCode = endCode + 1;
  let maxCodeForSize = (1 << codeSize) - 1;
  const table = new Map<number, number>();

  const outBytes: number[] = [];
  let bitBuffer = 0;
  let bitCount = 0;

  const writeBits = (code: number, width: number) => {
    bitBuffer |= code << bitCount;
    bitCount += width;
    while (bitCount >= 8) {
      outBytes.push(bitBuffer & 0xff);
      bitBuffer >>>= 8;
      bitCount -= 8;
    }
  };

  const resetTable = () => {
    table.clear();
    codeSize = minCodeSize + 1;
    nextCode = endCode + 1;
    maxCodeForSize = (1 << codeSize) - 1;
  };

  writeBits(clearCode, codeSize);

  let prefix = pixels[0] & mask;
  for (let i = 1; i < pixels.length; i++) {
    const suffix = pixels[i] & mask;
    const key = (prefix << minCodeSize) | suffix;
    const found = table.get(key);
    if (found !== undefined) {
      prefix = found;
    } else {
      writeBits(prefix, codeSize);
      if (nextCode < 4096) {
        table.set(key, nextCode);
        if (nextCode > maxCodeForSize && codeSize < 12) {
          codeSize += 1;
          maxCodeForSize = (1 << codeSize) - 1;
        }
        nextCode += 1;
      } else {
        writeBits(clearCode, codeSize);
        resetTable();
      }
      prefix = suffix;
    }
  }

  writeBits(prefix, codeSize);
  writeBits(endCode, codeSize);
  if (bitCount > 0) {
    outBytes.push(bitBuffer & 0xff);
  }

  // Split into GIF LZW data sub-blocks (max 255 bytes each) + terminator
  const blocks: number[] = [minCodeSize];
  for (let i = 0; i < outBytes.length; i += 255) {
    const slice = outBytes.slice(i, i + 255);
    blocks.push(slice.length, ...slice);
  }
  blocks.push(0);
  return Buffer.from(blocks);
}

function drawBannerFrame(frameIndex: number): Uint8Array {
  const pixels = new Uint8Array(BANNER_WIDTH * BANNER_HEIGHT);
  const phase = (frameIndex / FRAME_COUNT) * Math.PI * 2;
  const beamX = (frameIndex / FRAME_COUNT) * (BANNER_WIDTH + 180) - 90;
  const sheenCenter = -0.15 + (frameIndex / FRAME_COUNT) * 1.55;

  // Emblem placement inside left section of banner
  const emblemBoxSize = 68;
  const emblemX0 = 26;
  const emblemY0 = Math.floor((BANNER_HEIGHT - emblemBoxSize) / 2);

  for (let y = 0; y < BANNER_HEIGHT; y++) {
    const rowOffset = y * BANNER_WIDTH;
    const isTopOrBottomBorder = y === 0 || y === BANNER_HEIGHT - 1;
    const isInnerTrim = y === 2 || y === BANNER_HEIGHT - 3;

    for (let x = 0; x < BANNER_WIDTH; x++) {
      let r = 0;
      let g = 0;
      let b = 0;

      // Subtle dark obsidian grid
      if ((x % 24 === 0 || y % 21 === 0) && y > 3 && y < BANNER_HEIGHT - 4) {
        r = 14;
        g = 10;
        b = 26;
      }

      // Soft ambient glow behind text & emblem
      const dxCenter = (x - BANNER_WIDTH * 0.56) / 190;
      const dyCenter = (y - BANNER_HEIGHT / 2) / 36;
      const centerDist = dxCenter * dxCenter + dyCenter * dyCenter;
      if (centerDist < 1.1) {
        const glowAmt = (1 - centerDist / 1.1) * 0.9;
        r = Math.max(r, 34 * glowAmt);
        g = Math.max(g, 14 * glowAmt);
        b = Math.max(b, 66 * glowAmt);
      }

      // Flowing neon sine wave 1 (magenta-violet)
      const waveY1 =
        BANNER_HEIGHT * 0.56 +
        Math.sin(x * 0.024 + phase) * 12 +
        Math.cos(x * 0.012 - phase * 2) * 4;
      const dist1 = Math.abs(y - waveY1);
      if (dist1 < 4.5) {
        const w = 1 - dist1 / 4.5;
        const [wr, wg, wb] = sampleLogoGradient(clamp01(x / BANNER_WIDTH));
        r = Math.max(r, wr * w * 0.48);
        g = Math.max(g, wg * w * 0.48);
        b = Math.max(b, wb * w * 0.48);
      }

      // Flowing neon sine wave 2 (deep electric indigo)
      const waveY2 =
        BANNER_HEIGHT * 0.44 + Math.sin(x * 0.02 - phase + 1.4) * 10;
      const dist2 = Math.abs(y - waveY2);
      if (dist2 < 3.5) {
        const w = 1 - dist2 / 3.5;
        r = Math.max(r, 86 * w * 0.5);
        g = Math.max(g, 48 * w * 0.5);
        b = Math.max(b, 210 * w * 0.5);
      }

      // Diagonal shimmer sweep
      const diagPos = x - y * 1.4;
      const beamDist = Math.abs(diagPos - beamX);
      if (beamDist < 34) {
        const boost = (1 - beamDist / 34) * 26;
        r += boost;
        g += boost * 0.5;
        b += boost * 1.2;
      }

      // Render crisp `>_` logo mark on left side of banner
      if (
        x >= emblemX0 &&
        x < emblemX0 + emblemBoxSize &&
        y >= emblemY0 &&
        y < emblemY0 + emblemBoxSize
      ) {
        const nx = (x - emblemX0 + 0.5) / emblemBoxSize;
        const ny = (y - emblemY0 + 0.5) / emblemBoxSize;
        const [lr, lg, lb] = sampleTerminalLogoRgb(
          nx,
          ny,
          phase,
          sheenCenter,
          1 / emblemBoxSize,
        );
        r = Math.max(r, lr);
        g = Math.max(g, lg);
        b = Math.max(b, lb);
      }

      // Top & bottom animated neon trim matching the logo gradient
      if (isTopOrBottomBorder) {
        const [tr, tg, tb] = sampleLogoGradient(clamp01(x / BANNER_WIDTH));
        const edgeDist = Math.abs(x - ((beamX + BANNER_WIDTH) % BANNER_WIDTH));
        const edgeBoost = edgeDist < 65 ? 1.0 : 0.48;
        r = tr * edgeBoost;
        g = tg * edgeBoost;
        b = tb * edgeBoost;
      } else if (isInnerTrim) {
        r = Math.max(r, 20);
        g = Math.max(g, 10);
        b = Math.max(b, 42);
      }

      pixels[rowOffset + x] = quantizeRgb(r, g, b);
    }
  }

  // Crisp "ZEROAUTH • CONTROL PANEL" aligned smoothly beside the `>_` emblem
  const title = 'ZEROAUTH • CONTROL PANEL';
  const scale = 2;
  const charAdvance = 6 * scale;
  const textWidth = title.length * charAdvance - scale;
  const textAreaLeft = emblemX0 + emblemBoxSize + 18;
  const startX = Math.floor(
    textAreaLeft + Math.max(0, (BANNER_WIDTH - textAreaLeft - 18 - textWidth) / 2),
  );
  const startY = Math.floor((BANNER_HEIGHT - 7 * scale) / 2);

  for (let i = 0; i < title.length; i++) {
    const glyph = GLYPHS[title[i]] ?? GLYPHS[' '];
    const gx = startX + i * charAdvance;

    for (let gyRow = 0; gyRow < 7; gyRow++) {
      const rowBits = glyph[gyRow];
      for (let gxCol = 0; gxCol < 5; gxCol++) {
        if (rowBits[gxCol] !== '1') continue;

        for (let sy = 0; sy < scale; sy++) {
          const py = startY + gyRow * scale + sy;
          for (let sx = 0; sx < scale; sx++) {
            const px = gx + gxCol * scale + sx;
            if (px < 0 || px >= BANNER_WIDTH || py < 0 || py >= BANNER_HEIGHT) continue;

            // Clean drop shadow
            if (px + 2 < BANNER_WIDTH && py + 2 < BANNER_HEIGHT) {
              const shadowIdx = (py + 2) * BANNER_WIDTH + (px + 2);
              pixels[shadowIdx] = 0;
            }

            // Shimmer highlight as beam crosses text
            const shimmerDist = Math.abs(px - beamX);
            if (shimmerDist < 24) {
              pixels[py * BANNER_WIDTH + px] = quantizeRgb(255, 255, 255);
            } else if (shimmerDist < 52) {
              pixels[py * BANNER_WIDTH + px] = quantizeRgb(245, 224, 255);
            } else {
              pixels[py * BANNER_WIDTH + px] = quantizeRgb(232, 204, 255);
            }
          }
        }
      }
    }
  }

  return pixels;
}

function writeU16LE(value: number): Buffer {
  const buf = Buffer.allocUnsafe(2);
  buf.writeUInt16LE(value, 0);
  return buf;
}

function drawTerminalLogoFrame(frameIndex: number): Uint8Array {
  const size = LOGO_SIZE;
  const pixels = new Uint8Array(size * size);
  const phase = (frameIndex / FRAME_COUNT) * Math.PI * 2;
  const sheenCenter = -0.15 + (frameIndex / FRAME_COUNT) * 1.55;
  const pixelSizeNorm = 1 / size;

  for (let y = 0; y < size; y++) {
    const ny = (y + 0.5) * pixelSizeNorm;
    const rowOffset = y * size;
    for (let x = 0; x < size; x++) {
      const nx = (x + 0.5) * pixelSizeNorm;
      const [r, g, b] = sampleTerminalLogoRgb(
        nx,
        ny,
        phase,
        sheenCenter,
        pixelSizeNorm,
      );
      pixels[rowOffset + x] = quantizeRgb(r, g, b);
    }
  }

  return pixels;
}

function buildGif89a(
  width: number,
  height: number,
  drawFrame: (frameIndex: number) => Uint8Array,
): Buffer {
  const chunks: Buffer[] = [];
  const paletteSizeBits = GIF_MIN_CODE_SIZE - 1; // 6 -> 2^(6+1) = 128 colors
  const paletteCapacity = 1 << GIF_MIN_CODE_SIZE;

  // Header + Logical Screen Descriptor
  chunks.push(Buffer.from('GIF89a', 'ascii'));
  chunks.push(writeU16LE(width));
  chunks.push(writeU16LE(height));
  chunks.push(Buffer.from([0x80 | paletteSizeBits, 0x00, 0x00]));

  // Global Color Table (128 * 3 bytes)
  const gct = Buffer.alloc(paletteCapacity * 3);
  for (let i = 0; i < PALETTE_RGB.length && i < paletteCapacity; i++) {
    const [r, g, b] = PALETTE_RGB[i];
    gct[i * 3] = r;
    gct[i * 3 + 1] = g;
    gct[i * 3 + 2] = b;
  }
  chunks.push(gct);

  // Netscape 2.0 Application Extension (infinite loop)
  chunks.push(
    Buffer.from([
      0x21,
      0xff,
      0x0b,
      ...Buffer.from('NETSCAPE2.0', 'ascii'),
      0x03,
      0x01,
      0x00,
      0x00,
      0x00,
    ]),
  );

  for (let frame = 0; frame < FRAME_COUNT; frame++) {
    // Graphic Control Extension
    chunks.push(
      Buffer.from([
        0x21,
        0xf9,
        0x04,
        0x04, // dispose=1 (do not dispose)
        FRAME_DELAY_CS & 0xff,
        (FRAME_DELAY_CS >> 8) & 0xff,
        0x00,
        0x00,
      ]),
    );

    // Image Descriptor
    chunks.push(
      Buffer.concat([
        Buffer.from([0x2c]),
        writeU16LE(0),
        writeU16LE(0),
        writeU16LE(width),
        writeU16LE(height),
        Buffer.from([0x00]),
      ]),
    );

    // LZW Image Data
    chunks.push(encodeLzwFrame(drawFrame(frame), GIF_MIN_CODE_SIZE));
  }

  // GIF Trailer
  chunks.push(Buffer.from([0x3b]));
  return Buffer.concat(chunks);
}

let cachedGifBuffer: Buffer | null = null;
let cachedLogoBuffer: Buffer | null = null;

export const ANIMATED_BANNER_FILENAME = 'zeroauth-panel-banner.gif';
export const ANIMATED_BANNER_ATTACHMENT_URL = `attachment://${ANIMATED_BANNER_FILENAME}`;

export const ANIMATED_ORB_FILENAME = 'zeroauth-logo.gif';
export const ANIMATED_ORB_ATTACHMENT_URL = `attachment://${ANIMATED_ORB_FILENAME}`;

export function getAnimatedPurpleBannerBuffer(): Buffer {
  if (!cachedGifBuffer) {
    cachedGifBuffer = buildGif89a(BANNER_WIDTH, BANNER_HEIGHT, drawBannerFrame);
  }
  return cachedGifBuffer;
}

export function getAnimatedPurpleOrbBuffer(): Buffer {
  if (!cachedLogoBuffer) {
    cachedLogoBuffer = buildGif89a(LOGO_SIZE, LOGO_SIZE, drawTerminalLogoFrame);
  }
  return cachedLogoBuffer;
}
