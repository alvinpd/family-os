/**
 * Lightweight, zero-dependency, pure-TypeScript QR Code (ISO/IEC 18004) SVG generator.
 *
 * Supports Byte-mode encoding with Error Correction Level L across Versions 1–10
 * (up to 271 UTF-8 bytes), producing crisp, locally generated scannable SVG QR codes
 * with zero external web requests or third-party packages.
 */

interface VersionSpec {
  version: number;
  size: number;
  ecPerBlock: number;
  blocks: Array<{ count: number; dataCodewords: number }>;
  alignmentCenters: number[];
  versionInfoBits?: number;
}

// ISO/IEC 18004 Table 9 (Error Correction Level L, Versions 1..10)
const VERSION_SPECS: VersionSpec[] = [
  { version: 1, size: 21, ecPerBlock: 7, blocks: [{ count: 1, dataCodewords: 19 }], alignmentCenters: [] },
  { version: 2, size: 25, ecPerBlock: 10, blocks: [{ count: 1, dataCodewords: 34 }], alignmentCenters: [6, 18] },
  { version: 3, size: 29, ecPerBlock: 15, blocks: [{ count: 1, dataCodewords: 55 }], alignmentCenters: [6, 22] },
  { version: 4, size: 33, ecPerBlock: 20, blocks: [{ count: 1, dataCodewords: 80 }], alignmentCenters: [6, 26] },
  { version: 5, size: 37, ecPerBlock: 26, blocks: [{ count: 1, dataCodewords: 108 }], alignmentCenters: [6, 30] },
  { version: 6, size: 41, ecPerBlock: 18, blocks: [{ count: 2, dataCodewords: 68 }], alignmentCenters: [6, 34] },
  {
    version: 7,
    size: 45,
    ecPerBlock: 20,
    blocks: [{ count: 2, dataCodewords: 78 }],
    alignmentCenters: [6, 22, 38],
    versionInfoBits: 0x07c94,
  },
  {
    version: 8,
    size: 49,
    ecPerBlock: 24,
    blocks: [{ count: 2, dataCodewords: 97 }],
    alignmentCenters: [6, 24, 42],
    versionInfoBits: 0x085bc,
  },
  {
    version: 9,
    size: 53,
    ecPerBlock: 30,
    blocks: [{ count: 2, dataCodewords: 116 }],
    alignmentCenters: [6, 26, 46],
    versionInfoBits: 0x09a99,
  },
  {
    version: 10,
    size: 57,
    ecPerBlock: 18,
    blocks: [
      { count: 2, dataCodewords: 68 },
      { count: 2, dataCodewords: 69 },
    ],
    alignmentCenters: [6, 28, 50],
    versionInfoBits: 0x0a4d3,
  },
];

// Precomputed 15-bit format info for ECC Level L (01) and masks 0..7
const FORMAT_BITS_L = [
  0x77c4, 0x72f3, 0x7daa, 0x789d, 0x662f, 0x6318, 0x6c41, 0x6976,
];

// GF(256) lookup tables with primitive polynomial 0x11D
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
(() => {
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) {
    GF_EXP[i] = GF_EXP[i - 255]!;
  }
})();

function gfMul(a: number, b: number): number {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a]! + GF_LOG[b]!]!;
}

function rsGeneratorPoly(degree: number): Uint8Array {
  let poly: Uint8Array = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const next = new Uint8Array(poly.length + 1);
    const factor = GF_EXP[i]!;
    for (let j = 0; j < poly.length; j++) {
      next[j] = next[j]! ^ poly[j]!;
      next[j + 1] = next[j + 1]! ^ gfMul(poly[j]!, factor);
    }
    poly = next;
  }
  return poly;
}

function rsComputeRemainder(data: Uint8Array, ecCount: number): Uint8Array {
  const gen = rsGeneratorPoly(ecCount);
  const rem = new Uint8Array(ecCount);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i]! ^ rem[0]!;
    rem.copyWithin(0, 1);
    rem[ecCount - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < ecCount; j++) {
        rem[j] = rem[j]! ^ gfMul(gen[j + 1]!, factor);
      }
    }
  }
  return rem;
}

function totalDataCodewords(spec: VersionSpec): number {
  return spec.blocks.reduce((sum, b) => sum + b.count * b.dataCodewords, 0);
}

function selectVersion(byteLength: number): VersionSpec {
  for (const spec of VERSION_SPECS) {
    const countBits = spec.version <= 9 ? 8 : 16;
    const capacityBytes = Math.floor((totalDataCodewords(spec) * 8 - 4 - countBits) / 8);
    if (byteLength <= capacityBytes) {
      return spec;
    }
  }
  throw new Error(`QR payload too long (${byteLength} bytes; max 271 bytes).`);
}

function encodeDataCodewords(bytes: Uint8Array, spec: VersionSpec): Uint8Array {
  const capacityCodewords = totalDataCodewords(spec);
  const bits: number[] = [];
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >>> i) & 1);
    }
  };

  // Mode indicator: Byte mode (0100)
  pushBits(0b0100, 4);
  // Character count indicator
  pushBits(bytes.length, spec.version <= 9 ? 8 : 16);
  // Payload bytes
  for (const b of bytes) {
    pushBits(b, 8);
  }
  // Terminator (up to 4 zero bits)
  const capacityBits = capacityCodewords * 8;
  const termLen = Math.min(4, capacityBits - bits.length);
  pushBits(0, termLen);
  // Align to byte boundary
  while (bits.length % 8 !== 0) {
    bits.push(0);
  }

  const out = new Uint8Array(capacityCodewords);
  let idx = 0;
  for (let i = 0; i < bits.length; i += 8) {
    let byte = 0;
    for (let j = 0; j < 8; j++) {
      byte = (byte << 1) | bits[i + j]!;
    }
    out[idx++] = byte;
  }

  // Pad codewords alternating 0xEC and 0x11
  const padBytes = [0xec, 0x11];
  let padIdx = 0;
  while (idx < capacityCodewords) {
    out[idx++] = padBytes[padIdx % 2]!;
    padIdx++;
  }

  return out;
}

function interleaveCodewords(data: Uint8Array, spec: VersionSpec): Uint8Array {
  const dataBlocks: Uint8Array[] = [];
  const ecBlocks: Uint8Array[] = [];
  let offset = 0;

  for (const group of spec.blocks) {
    for (let i = 0; i < group.count; i++) {
      const slice = data.subarray(offset, offset + group.dataCodewords);
      offset += group.dataCodewords;
      dataBlocks.push(slice);
      ecBlocks.push(rsComputeRemainder(slice, spec.ecPerBlock));
    }
  }

  const maxDataLen = Math.max(...dataBlocks.map((b) => b.length));
  const result: number[] = [];

  for (let i = 0; i < maxDataLen; i++) {
    for (const block of dataBlocks) {
      if (i < block.length) result.push(block[i]!);
    }
  }
  for (let i = 0; i < spec.ecPerBlock; i++) {
    for (const block of ecBlocks) {
      result.push(block[i]!);
    }
  }

  return Uint8Array.from(result);
}

function maskMatches(maskId: number, row: number, col: number): boolean {
  switch (maskId) {
    case 0:
      return (row + col) % 2 === 0;
    case 1:
      return row % 2 === 0;
    case 2:
      return col % 3 === 0;
    case 3:
      return (row + col) % 3 === 0;
    case 4:
      return (Math.floor(row / 2) + Math.floor(col / 3)) % 2 === 0;
    case 5:
      return ((row * col) % 2) + ((row * col) % 3) === 0;
    case 6:
      return (((row * col) % 2) + ((row * col) % 3)) % 2 === 0;
    case 7:
      return (((row + col) % 2) + ((row * col) % 3)) % 2 === 0;
    default:
      return false;
  }
}

function buildMatrix(spec: VersionSpec, codewords: Uint8Array): boolean[][] {
  const size = spec.size;
  const modules: boolean[][] = Array.from({ length: size }, () =>
    Array<boolean>(size).fill(false)
  );
  const isFunction: boolean[][] = Array.from({ length: size }, () =>
    Array<boolean>(size).fill(false)
  );

  const setFunction = (r: number, c: number, dark: boolean) => {
    if (r >= 0 && r < size && c >= 0 && c < size) {
      modules[r]![c] = dark;
      isFunction[r]![c] = true;
    }
  };

  // 1. Finder patterns + separators
  const drawFinder = (top: number, left: number) => {
    for (let dy = -1; dy <= 7; dy++) {
      for (let dx = -1; dx <= 7; dx++) {
        const r = top + dy;
        const c = left + dx;
        if (r < 0 || r >= size || c < 0 || c >= size) continue;
        const inOuter = dy >= 0 && dy <= 6 && dx >= 0 && dx <= 6;
        const onBorder = dy === 0 || dy === 6 || dx === 0 || dx === 6;
        const inInner = dy >= 2 && dy <= 4 && dx >= 2 && dx <= 4;
        setFunction(r, c, inOuter && (onBorder || inInner));
      }
    }
  };
  drawFinder(0, 0);
  drawFinder(0, size - 7);
  drawFinder(size - 7, 0);

  // 2. Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFunction(6, i, i % 2 === 0);
    setFunction(i, 6, i % 2 === 0);
  }

  // 3. Alignment patterns
  const centers = spec.alignmentCenters;
  for (const cy of centers) {
    for (const cx of centers) {
      const overlapsFinder =
        (cy <= 8 && cx <= 8) ||
        (cy <= 8 && cx >= size - 9) ||
        (cy >= size - 9 && cx <= 8);
      if (overlapsFinder) continue;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const dist = Math.max(Math.abs(dy), Math.abs(dx));
          setFunction(cy + dy, cx + dx, dist !== 1);
        }
      }
    }
  }

  // 4. Reserve format information areas & dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFunction(8, i, false);
      setFunction(i, 8, false);
    }
  }
  for (let i = size - 8; i < size; i++) {
    setFunction(8, i, false);
    setFunction(i, 8, false);
  }
  setFunction(size - 8, 8, true);

  // 5. Version info (versions 7..10)
  if (spec.versionInfoBits !== undefined) {
    const vBits = spec.versionInfoBits;
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >>> i) & 1) === 1;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunction(a, b, bit);
      setFunction(b, a, bit);
    }
  }

  // 6. Place data bits in zigzag
  let bitIndex = 0;
  const totalBits = codewords.length * 8;
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const c = right - dx;
        if (!isFunction[r]![c]) {
          let dark = false;
          if (bitIndex < totalBits) {
            const byte = codewords[bitIndex >>> 3]!;
            dark = ((byte >>> (7 - (bitIndex & 7))) & 1) === 1;
            bitIndex++;
          }
          modules[r]![c] = dark;
        }
      }
    }
    upward = !upward;
  }

  // 7. Pick best mask (0..7) by penalty score
  let bestMask = 0;
  let bestPenalty = Number.POSITIVE_INFINITY;
  let bestGrid: boolean[][] = modules;

  for (let mask = 0; mask < 8; mask++) {
    const candidate = modules.map((row, r) =>
      row.map((val, c) => (!isFunction[r]![c] && maskMatches(mask, r, c) ? !val : val))
    );
    applyFormatBits(candidate, FORMAT_BITS_L[mask]!);
    const penalty = evaluatePenalty(candidate);
    if (penalty < bestPenalty) {
      bestPenalty = penalty;
      bestMask = mask;
      bestGrid = candidate;
    }
  }

  void bestMask;
  return bestGrid;
}

function applyFormatBits(grid: boolean[][], formatBits: number): void {
  const size = grid.length;
  // Bits 0..14 (MSB = bit 14)
  const bitAt = (i: number) => ((formatBits >>> i) & 1) === 1;

  // Around top-left finder
  for (let i = 0; i <= 5; i++) grid[8]![i] = bitAt(14 - i);
  grid[8]![7] = bitAt(8);
  grid[8]![8] = bitAt(7);
  grid[7]![8] = bitAt(6);
  for (let i = 9; i < 15; i++) grid[14 - i]![8] = bitAt(14 - i);

  // Split across top-right & bottom-left
  for (let i = 0; i < 8; i++) grid[8]![size - 1 - i] = bitAt(i);
  for (let i = 8; i < 15; i++) grid[size - 15 + i]![8] = bitAt(i);
}

function evaluatePenalty(grid: boolean[][]): number {
  const n = grid.length;
  let penalty = 0;

  // Adjacent same-color runs in rows & columns
  for (let r = 0; r < n; r++) {
    let runLen = 1;
    for (let c = 1; c < n; c++) {
      if (grid[r]![c] === grid[r]![c - 1]) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }
  for (let c = 0; c < n; c++) {
    let runLen = 1;
    for (let r = 1; r < n; r++) {
      if (grid[r]![c] === grid[r - 1]![c]) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runLen = 1;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // 2x2 blocks
  for (let r = 0; r < n - 1; r++) {
    for (let c = 0; c < n - 1; c++) {
      const v = grid[r]![c];
      if (v === grid[r]![c + 1] && v === grid[r + 1]![c] && v === grid[r + 1]![c + 1]) {
        penalty += 3;
      }
    }
  }

  // Dark ratio balance
  let darkCount = 0;
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) {
      if (grid[r]![c]) darkCount++;
    }
  }
  const percent = (darkCount * 100) / (n * n);
  penalty += Math.floor(Math.abs(percent - 50) / 5) * 10;

  return penalty;
}

export function encodeQrMatrix(text: string): boolean[][] {
  const bytes = new TextEncoder().encode(text);
  const spec = selectVersion(bytes.length);
  const data = encodeDataCodewords(bytes, spec);
  const finalCodewords = interleaveCodewords(data, spec);
  return buildMatrix(spec, finalCodewords);
}

export function generateQrSvg(
  text: string,
  options: { quietZone?: number; moduleSize?: number; darkColor?: string; lightColor?: string } = {}
): string {
  const matrix = encodeQrMatrix(text);
  const quietZone = options.quietZone ?? 4;
  const moduleSize = options.moduleSize ?? 6;
  const darkColor = options.darkColor ?? '#0f172a';
  const lightColor = options.lightColor ?? '#ffffff';

  const count = matrix.length;
  const dim = (count + quietZone * 2) * moduleSize;

  const paths: string[] = [];
  for (let r = 0; r < count; r++) {
    for (let c = 0; c < count; c++) {
      if (matrix[r]![c]) {
        const x = (c + quietZone) * moduleSize;
        const y = (r + quietZone) * moduleSize;
        paths.push(`M${x} ${y}h${moduleSize}v${moduleSize}h-${moduleSize}z`);
      }
    }
  }

  return [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dim} ${dim}" width="${dim}" height="${dim}" shape-rendering="crispEdges" role="img" aria-label="Device Pairing QR Code">`,
    `<rect width="100%" height="100%" fill="${lightColor}" rx="8"/>`,
    `<path d="${paths.join('')}" fill="${darkColor}"/>`,
    `</svg>`,
  ].join('');
}
