import { SENSITIVE, type SensitivePattern } from "./sensitive-patterns";

export interface SensitiveRange {
  start: number;
  end: number;
  kind: string;
  /** Why the value is probably harmless (e.g. loopback IP address). */
  note?: string;
}

/** Describes reserved IP ranges that identify no particular machine. */
export function reservedAddress(ip: string): string | undefined {
  if (!ip.includes(":")) {
    const [a, b, c] = ip.split(".").map(Number) as [number, number, number];
    if (a === 127) return "loopback address";
    if (a === 0) return "unspecified address";
    if (
      a === 10 ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    )
      return "private network address";
    if (a === 169 && b === 254) return "link-local address";
    if (
      (a === 192 && b === 0 && c === 2) ||
      (a === 198 && b === 51 && c === 100) ||
      (a === 203 && b === 0 && c === 113)
    )
      return "documentation address";
    return undefined;
  }
  const host = new URL(`http://[${ip}]/`).hostname.slice(1, -1);
  if (host === "::1") return "loopback address";
  if (host === "::") return "unspecified address";
  if (/^fe[89ab]/.test(host)) return "link-local address";
  if (/^f[cd]/.test(host)) return "private network address";
  if (/^2001:db8(:|$)/.test(host)) return "documentation address";
  return undefined;
}

function validIpv6(text: string): boolean {
  if (!/\d/.test(text) || (text.match(/:/g) ?? []).length < 2) return false;
  if (!text.includes("::") && text.split(":").length !== 8) return false;
  try {
    new URL(`http://[${text}]/`);
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds passwords, tokens, keys, IP/MAC addresses, GUIDs and e-mail
 * addresses in a line, skipping allowed values. Returns sorted,
 * non-overlapping ranges.
 */
export function findSensitive(
  text: string,
  allowed: ReadonlySet<string> = new Set(),
  expressions: readonly SensitivePattern[] = [],
): SensitiveRange[] {
  if (text.length > 10000) return [];
  const found: SensitiveRange[] = [];
  for (const [kind, pattern, group] of [...SENSITIVE, ...expressions]) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      const value = group ? match[group] : match[0];
      if (!value || allowed.has(value)) continue;
      if (kind === "IP address" && value.includes(":") && !validIpv6(value))
        continue;
      const start = match.index! + (group ? match[0].lastIndexOf(value) : 0);
      const note = kind === "IP address" ? reservedAddress(value) : undefined;
      found.push({
        start,
        end: start + value.length,
        kind,
        ...(note ? { note } : {}),
      });
    }
  }
  found.sort((a, b) => a.start - b.start || b.end - a.end);
  const ranges: SensitiveRange[] = [];
  for (const range of found)
    if (!ranges.length || range.start >= ranges[ranges.length - 1]!.end)
      ranges.push(range);
  return ranges;
}
