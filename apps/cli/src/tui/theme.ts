/**
 * The terminal palette and color mode. The eight brand colors come from the
 * LV reference sheet; the neutrals are the same family, one step darker, so the
 * frame can breathe without introducing a second hue.
 *
 * Output is never a raw `#RRGGBB`: every color is converted to ANSI truecolor
 * when the terminal supports it, otherwise to the nearest xterm-256 index.
 * @module @zz-harmness/cli/tui/theme
 */

/** Brand palette, exactly as drawn in the style sheet. */
export const palette = {
  canvas: '#16120E',
  panel: '#221A13',
  brown: '#6B4F2A',
  gold: '#C6A664',
  goldLight: '#D4B483',
  ivory: '#F2EAD3',
  muted: '#8A7B66',
  red: '#C0392B',
  /** Hairlines and quiet rules. */
  line: '#3B2F20',
  /** Input bar. */
  input: '#1C1610',
  /** Status bar. */
  status: '#141009',
  /** Hints and placeholders. */
  faint: '#6E6151',
  /** Even quieter captions. */
  whisper: '#5C5142',
} as const

export const RESET = '\x1b[0m'

/**
 * Truecolor is advertised through COLORTERM (`truecolor` / `24bit`); some
 * terminals only set TERM to a direct-color profile. Anything else falls back
 * to xterm-256, which every modern terminal understands.
 */
export const TRUECOLOR =
  /^(truecolor|24bit)$/i.test(process.env.COLORTERM ?? '')
  || /direct/i.test(process.env.TERM ?? '')

interface RGB {
  r: number
  g: number
  b: number
}

function parse(hex: string): RGB {
  const value = Number.parseInt(hex.slice(1), 16)
  return {
    r: (value >> 16) & 0xff,
    g: (value >> 8) & 0xff,
    b: value & 0xff,
  }
}

function toHex({ r, g, b }: RGB): string {
  const clamp = (channel: number): string =>
    Math.max(0, Math.min(255, Math.round(channel))).toString(16).padStart(2, '0')
  return `#${clamp(r)}${clamp(g)}${clamp(b)}`
}

/** Blend two hex colors; `t=0` is `a`, `t=1` is `b`. */
export function mix(a: string, b: string, t: number): string {
  const left = parse(a)
  const right = parse(b)
  const ratio = Math.max(0, Math.min(1, t))
  return toHex({
    r: left.r + (right.r - left.r) * ratio,
    g: left.g + (right.g - left.g) * ratio,
    b: left.b + (right.b - left.b) * ratio,
  })
}

const cube = [0, 95, 135, 175, 215, 255]
const nearestCache = new Map<string, number>()

/** Nearest xterm-256 color, considering the 6×6×6 cube and the gray ramp. */
function nearest256(hex: string): number {
  const cached = nearestCache.get(hex)
  if (cached !== undefined) return cached
  const { r, g, b } = parse(hex)

  let index = 16
  let distance = Number.POSITIVE_INFINITY
  for (let i = 0; i < 216; i++) {
    const cr = cube[Math.floor(i / 36)]!
    const cg = cube[Math.floor(i / 6) % 6]!
    const cb = cube[i % 6]!
    const d = (r - cr) ** 2 + (g - cg) ** 2 + (b - cb) ** 2
    if (d < distance) {
      distance = d
      index = 16 + i
    }
  }
  for (let i = 0; i < 24; i++) {
    const v = 8 + i * 10
    const d = (r - v) ** 2 + (g - v) ** 2 + (b - v) ** 2
    if (d < distance) {
      distance = d
      index = 232 + i
    }
  }
  nearestCache.set(hex, index)
  return index
}

/** ANSI foreground sequence for a hex color. */
export function fg(hex: string): string {
  if (!TRUECOLOR) return `\x1b[38;5;${nearest256(hex)}m`
  const { r, g, b } = parse(hex)
  return `\x1b[38;2;${r};${g};${b}m`
}

/** ANSI background sequence for a hex color. */
export function bg(hex: string): string {
  if (!TRUECOLOR) return `\x1b[48;5;${nearest256(hex)}m`
  const { r, g, b } = parse(hex)
  return `\x1b[48;2;${r};${g};${b}m`
}

/**
 * Ink tokens. Every styled segment should end with `RESET` so a background
 * cannot leak into the next row.
 */
export const t = {
  gold: fg(palette.gold),
  goldLight: fg(palette.goldLight),
  brown: fg(palette.brown),
  ivory: fg(palette.ivory),
  muted: fg(palette.muted),
  red: fg(palette.red),
  line: fg(palette.line),
  faint: fg(palette.faint),
  whisper: fg(palette.whisper),
  canvasBg: bg(palette.canvas),
  panelBg: bg(palette.panel),
  inputBg: bg(palette.input),
  statusBg: bg(palette.status),
  goldBg: bg(palette.gold),
  inkOnGold: fg(palette.canvas),
} as const
