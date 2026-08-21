/** Text formatting helpers shared by tools and the renderer. */

/** Truncate a tool result so a single result cannot flood the context window. */
export function truncate(
  text: string,
  maxChars: number,
  note = "output truncated",
): string {
  if (text.length <= maxChars) return text;
  const omitted = text.length - maxChars;
  return `${text.slice(0, maxChars)}\n\n... [${note}: ${omitted.toLocaleString()} more characters]`;
}

/** Truncate by line count, keeping the head. */
export function truncateLines(
  text: string,
  maxLines: number,
): { text: string; truncated: boolean } {
  const lines = text.split("\n");
  if (lines.length <= maxLines) return { text, truncated: false };
  return {
    text:
      lines.slice(0, maxLines).join("\n") +
      `\n... [${lines.length - maxLines} more lines]`,
    truncated: true,
  };
}

/** Collapse a value to a compact single-line form for tool-call headers. */
export function inline(value: unknown, maxChars = 80): string {
  const raw = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
  const s = raw.replace(/\s+/g, " ").trim();
  return s.length > maxChars ? s.slice(0, maxChars - 1) + "…" : s;
}

export function pluralize(n: number, one: string, many = one + "s"): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m ${s}s`;
}

export function formatTokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${(n / 1000).toFixed(1)}k`;
  return `${(n / 1_000_000).toFixed(2)}M`;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n}B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)}KB`;
  return `${(n / (1024 * 1024)).toFixed(1)}MB`;
}

/** Heuristic binary sniff so the agent never pastes a JPEG into its context. */
export function looksBinary(buf: Buffer): boolean {
  const sample = buf.subarray(0, 8000);
  if (sample.includes(0)) return true;
  let suspicious = 0;
  for (const byte of sample) {
    if (byte < 7 || (byte > 14 && byte < 32)) suspicious++;
  }
  return suspicious / Math.max(sample.length, 1) > 0.3;
}

/**
 * Split into lines, treating a trailing newline as a line terminator rather
 * than the start of an empty final line. "a\nb\n" is two lines, not three.
 */
export function toLines(text: string): string[] {
  const lines = text.split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}
