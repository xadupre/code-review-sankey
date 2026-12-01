import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

const MAX_VALUE_LENGTH = 10_000;

/**
 * Resolves the allowlist file from the `codeReviewSankey.allowlistPath`
 * setting; empty means ~/.cache/code-review-sankey/allowlist.json.
 */
export function allowlistPath(setting = ""): string {
  const value = setting.trim();
  if (!value)
    return path.join(
      homedir(),
      ".cache",
      "code-review-sankey",
      "allowlist.json",
    );
  if (value === "~" || value.startsWith("~/") || value.startsWith("~\\"))
    return path.join(homedir(), value.slice(1));
  if (!path.isAbsolute(value))
    throw new Error("codeReviewSankey.allowlistPath must be an absolute path.");
  return value;
}

/** Values the user marked as not sensitive. A missing file means empty. */
export async function loadAllowlist(file: string): Promise<Set<string>> {
  let text: string;
  try {
    text = await readFile(file, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
    throw error;
  }
  const data: unknown = JSON.parse(text);
  const values =
    data && typeof data === "object" && "values" in data ? data.values : [];
  if (!Array.isArray(values))
    throw new Error(`Invalid allowlist file: ${file}`);
  return new Set(values.filter((value) => typeof value === "string"));
}

export async function addToAllowlist(
  value: string,
  file: string,
): Promise<void> {
  if (!value || value.length > MAX_VALUE_LENGTH)
    throw new Error("Invalid value for the allowlist.");
  const values = await loadAllowlist(file);
  if (values.has(value)) return;
  values.add(value);
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.tmp`;
  await writeFile(
    temporary,
    `${JSON.stringify({ values: [...values].sort() }, null, 2)}\n`,
    { mode: 0o600 },
  );
  await rename(temporary, file);
}
