// Files shiplog reads at runtime. They come from the source tree, or from
// inside the compiled binary, whose entry point registers where each landed.

import { join } from "path";

const ROOT = join(import.meta.dir, "../..");
let embedded: Record<string, string> = {};

export function registerEmbeddedAssets(files: Record<string, string>): void {
  embedded = files;
}

/** Readable path of an asset named relative to the project root. */
export function assetPath(name: string): string {
  return embedded[name] ?? join(ROOT, name);
}
