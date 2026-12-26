import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Write a `gh` that sends `gh api` to `apiUrl` and has no token to hand out,
 * which keeps shiplog on its subprocess-per-request path. With `realGh` the
 * actual CLI does the request; otherwise curl does (single page only).
 */
export function writeGhShim(dir: string, apiUrl: string, realGh?: string): string {
  mkdirSync(dir, { recursive: true });
  const call = realGh
    ? `shift; path="\${1#/}"; shift\nexec '${realGh}' api "${apiUrl}/$path" "$@"`
    : `exec curl -sf "${apiUrl}/\${2#/}"`;
  const file = join(dir, "gh");
  writeFileSync(file, `#!/bin/sh\n[ "$1" = api ] || exit 1\n${call}\n`);
  chmodSync(file, 0o755);
  return dir;
}
