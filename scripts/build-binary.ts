// Compile shiplog, its web UI and its prompt templates into one executable at
// dist/shiplog. `bun run build:binary` builds dist/web first and runs this
// under the pinned Bun, whose runtime is what the binary ships.

import { existsSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "..");
const entry = join(root, "dist/binary-entry.ts");
const outfile = join(root, "dist/shiplog");

const assets = [
  "dist/web/main.js",
  "dist/web/styles.css",
  "dist/web/index.html",
  ...[...new Bun.Glob("prompts/*.txt").scanSync(root)].sort(),
];
const missing = assets.filter((asset) => !existsSync(join(root, asset)));
if (missing.length > 0) {
  console.error(`build-binary: missing ${missing.join(", ")}. Run \`bun run build:all\` first.`);
  process.exit(1);
}

await Bun.write(
  entry,
  [
    ...assets.map((asset, i) => `import a${i} from "../${asset}" with { type: "file" };`),
    `import { registerEmbeddedAssets } from "../src/core/assets.ts";`,
    `registerEmbeddedAssets({ ${assets.map((asset, i) => `"${asset}": a${i}`).join(", ")} });`,
    `await import("../src/cli/index.ts");`,
    "",
  ].join("\n"),
);

// A standalone tool must not pick up `.env` or `bunfig.toml` from whatever
// directory it happens to run in.
const build = Bun.spawn(
  [
    process.execPath,
    "build",
    "--compile",
    "--no-compile-autoload-dotenv",
    "--no-compile-autoload-bunfig",
    entry,
    "--outfile",
    outfile,
  ],
  { cwd: root, stdout: "inherit", stderr: "inherit" },
);
if ((await build.exited) !== 0) process.exit(1);

const megabytes = (Bun.file(outfile).size / 1e6).toFixed(1);
console.log(`dist/shiplog: ${megabytes} MB (Bun ${Bun.version})`);
