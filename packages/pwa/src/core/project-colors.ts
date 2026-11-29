// A project's color on the dark list, from its label and what its `.tarfa.json` declared. It
// depends on that project alone, never on which others are listed, so a color never shifts as
// workspaces come and go. The hue is the identity and is never moved: only lightness and chroma
// are brought into a band that reads on the dark surface.
export interface ProjectColorInput {
  label: string;
  color?: string;
  source?: 'project' | 'company';
}

export interface Oklch {
  L: number;
  C: number;
  H: number;
}

// A declared color this grey is a background (#000, a cream), not a brand.
const MIN_BRAND_CHROMA = 0.03;
const SHADES = [-0.08, -0.02, 0.04, 0.1];
const FALLBACK_CHROMA = [0.1, 0.15];

export function projectColor({ label, color, source }: ProjectColorInput): string {
  const declared = color ? toOklch(color) : null;
  const brand = declared && declared.C >= MIN_BRAND_CHROMA ? declared : null;
  const h = fnv1a(label);
  if (brand && source !== 'company') return legible(brand.H, brand.C, 0);
  const shade = SHADES[(h >>> 8) & 3]!;
  if (brand) return legible(brand.H, brand.C, shade);
  const top = label.split('/')[0] || label;
  return legible(15 + 30 * (fnv1a(top) % 12), FALLBACK_CHROMA[(h >>> 4) & 1]!, shade);
}

function legible(H: number, C: number, offset: number): string {
  return fromOklch({ L: clamp(0.76 + offset, 0.66, 0.86), C: clamp(C, 0.09, 0.16), H });
}

const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

function fnv1a(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

const toLinear = (c: number) => (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
const toGamma = (c: number) => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);

export function toOklch(hex: string): Oklch {
  const n = parseInt(hex.slice(1), 16);
  const [r, g, b] = [(n >> 16) & 255, (n >> 8) & 255, n & 255].map((c) => toLinear(c / 255)) as [number, number, number];
  const l = Math.cbrt(0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b);
  const m = Math.cbrt(0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b);
  const s = Math.cbrt(0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b);
  const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
  return { L, C: Math.hypot(A, B), H: ((Math.atan2(B, A) * 180) / Math.PI + 360) % 360 };
}

// Lowers chroma until the color fits sRGB, so the hue survives the trip.
export function fromOklch({ L, C, H }: Oklch): string {
  const rad = (H * Math.PI) / 180;
  for (let c = C; ; c = Math.max(0, c - 0.005)) {
    const a = c * Math.cos(rad);
    const b = c * Math.sin(rad);
    const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3;
    const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3;
    const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3;
    const rgb = [
      4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
      -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
      -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s,
    ];
    if (c === 0 || rgb.every((v) => v >= -0.0005 && v <= 1.0005)) {
      return `#${rgb.map((v) => Math.round(clamp(toGamma(clamp(v, 0, 1)), 0, 1) * 255).toString(16).padStart(2, '0')).join('')}`;
    }
  }
}
