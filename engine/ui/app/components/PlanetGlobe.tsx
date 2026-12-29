import { useLayoutEffect, useRef } from "preact/hooks";

// Decorative terrain is a function of display order only. It never samples match state.
const palettes = [
  { land: [216, 135, 76], sea: [77, 87, 106], air: [255, 188, 128], water: 0.38 },
  { land: [98, 180, 183], sea: [27, 96, 168], air: [110, 208, 255], water: 0.59 },
  { land: [107, 158, 94], sea: [24, 100, 112], air: [112, 231, 198], water: 0.48 },
] as const;

function sample(x: number, y: number) {
  let n = Math.imul(x, 1597334677) ^ Math.imul(y, 3812015801);
  n = Math.imul(n ^ (n >>> 16), 2246822519);
  return ((n ^ (n >>> 13)) >>> 0) / 4294967296;
}

function smooth(t: number) {
  return t * t * (3 - 2 * t);
}

function terrain(x: number, y: number) {
  let h = 0;
  for (let weight = 0.46; weight > 0.01; weight *= 0.55) {
    const i = Math.floor(x);
    const j = Math.floor(y);
    const u = smooth(x - i);
    const v = smooth(y - j);
    const top = sample(i, j) * (1 - u) + sample(i + 1, j) * u;
    const bottom = sample(i, j + 1) * (1 - u) + sample(i + 1, j + 1) * u;
    h += weight * (top * (1 - v) + bottom * v);
    x *= 2.07;
    y *= 2.07;
  }
  return h;
}

const size = 288;
const globeCache = new Map<number, ImageData>();

function paintGlobe(ctx: CanvasRenderingContext2D, index: number) {
  const cached = globeCache.get(index);
  if (cached) {
    ctx.putImageData(cached, 0, 0);
    return;
  }
  const palette = palettes[index % palettes.length]!;
  const pixels = ctx.createImageData(size, size);
  for (let row = 0; row < size; row++) {
    const y = (2 * row + 1) / size - 1;
    for (let col = 0; col < size; col++) {
      const x = (2 * col + 1) / size - 1;
      const r2 = x * x + y * y;
      if (r2 >= 1) continue;
      const z = Math.sqrt(1 - r2);
      const u = Math.atan2(x, z) + 9 * index;
      const v = Math.asin(y) + x * 0.26;
      const elevation = terrain(4 * u, 4 * v);
      const surface = elevation < palette.water ? palette.sea : palette.land;
      const storm = terrain(3 * u + 20, 8 * v + elevation * 3);
      const cloud = Math.min(1, Math.max(0, (storm - 0.5) * 3.7, (Math.abs(y) - 0.9) * 7));
      const light = Math.max(0, 0.42 * z - 0.72 * x - 0.58 * y);
      const atmosphere = (1 - z) ** 3 * (0.3 + 1.8 * light);
      const grain = sample(col, row);
      const cities = surface === palette.land && grain > 0.973 && storm < 0.45 && light < 0.1;
      const offset = 4 * (row * size + col);
      for (let c = 0; c < 3; c++) {
        const base = surface[c]! * (0.36 + elevation + grain * 0.24);
        const lit = base * (1 - cloud) + 251 * cloud;
        pixels.data[offset + c] = 5 + c * 5 + lit * (0.045 + light ** 0.7)
          + palette.air[c]! * atmosphere + (cities ? 183 - c * 67 : 0);
      }
      pixels.data[offset + 3] = 255;
    }
  }
  globeCache.set(index, pixels);
  ctx.putImageData(pixels, 0, 0);
}

export function PlanetGlobe({ index }: { readonly index: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useLayoutEffect(() => {
    const ctx = ref.current?.getContext("2d");
    if (ctx) paintGlobe(ctx, index);
  }, [index]);
  return <canvas class="sp-globe" width={size} height={size} ref={ref} aria-hidden="true" />;
}
