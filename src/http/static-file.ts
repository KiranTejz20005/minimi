import { existsSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

/**
 * The file `requestPath` names inside `dir`, or null. The path comes from the URL, so it may hold "..", an encoded
 * backslash (a separator on Windows), a drive letter or a NUL: the decision is made on the resolved path, not on the text.
 */
export function fileInside(dir: string, requestPath: string): string | null {
  let rel = requestPath;
  try {
    rel = decodeURIComponent(requestPath);
  } catch {
    return null;
  }
  if (rel.includes("\0") || rel.includes("\\") || rel.includes(":")) return null;
  const base = resolve(dir);
  const file = resolve(base, rel.replace(/^\/+/, ""));
  const inside = relative(base, file);
  if (!inside || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside)) return null;
  // Dotfiles (.env, .git) are never site assets.
  if (inside.split(sep).some((part) => part.startsWith("."))) return null;
  return existsSync(file) && statSync(file).isFile() ? file : null;
}
