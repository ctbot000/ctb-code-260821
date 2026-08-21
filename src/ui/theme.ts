/** ANSI styling. Disabled automatically when stdout is not a TTY or NO_COLOR is set. */

/** The ESC control character, built at runtime to keep this source free of raw control bytes. */
const E = String.fromCharCode(27);

const enabled =
  process.stdout.isTTY === true &&
  !process.env["NO_COLOR"] &&
  process.env["TERM"] !== "dumb";

const wrap = (open: number, close: number) => (s: string) =>
  enabled ? `${E}[${open}m${s}${E}[${close}m` : s;

export const colorEnabled = enabled;

export const style = {
  bold: wrap(1, 22),
  dim: wrap(2, 22),
  italic: wrap(3, 23),
  underline: wrap(4, 24),
  inverse: wrap(7, 27),

  red: wrap(31, 39),
  green: wrap(32, 39),
  yellow: wrap(33, 39),
  blue: wrap(34, 39),
  magenta: wrap(35, 39),
  cyan: wrap(36, 39),
  gray: wrap(90, 39),

  brightRed: wrap(91, 39),
  brightGreen: wrap(92, 39),
  brightYellow: wrap(93, 39),
  brightCyan: wrap(96, 39),
};

/** Semantic aliases so the palette can change in one place. */
export const c = {
  accent: style.cyan,
  agent: style.brightCyan,
  user: style.green,
  tool: style.magenta,
  ok: style.green,
  warn: style.yellow,
  err: style.red,
  muted: style.gray,
  thinking: style.gray,
  added: style.green,
  removed: style.red,
};

export const ESC = {
  clearLine: `${E}[2K`,
  cursorStart: "\r",
  hideCursor: `${E}[?25l`,
  showCursor: `${E}[?25h`,
};

const ANSI_PATTERN = new RegExp(`${E}\\[[0-9;]*m`, "g");

/** Visible width of a string, ignoring ANSI escape sequences. */
export function displayWidth(s: string): number {
  return s.replace(ANSI_PATTERN, "").length;
}

/** Strip ANSI escapes - used when writing transcripts to disk. */
export function stripAnsi(s: string): string {
  return s.replace(ANSI_PATTERN, "");
}
