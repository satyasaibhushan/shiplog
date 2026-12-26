// Times one repo sync (100 commits, 20 PRs) against a local stub, comparing a
// `gh` subprocess per request with native HTTP, and checks both return the same
// data. Never talks to GitHub: the native runs carry a dummy token to the stub
// and the `gh` runs go through a shim that rewrites every URL to it.
//
//   bun scripts/bench-github-sync.ts [--latency ms] [--runs n] [--curl]
//     [--baseline /path/to/older/src/core/github.ts]

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { existsSync } from "node:fs";
import { parseArgs } from "node:util";
import { buildFixture, startGitHubStub, STUB_REPO } from "../tests/helpers/github-stub.ts";
import { writeGhShim } from "../tests/helpers/gh-shim.ts";

const { values } = parseArgs({
  args: Bun.argv.slice(2),
  options: {
    latency: { type: "string", default: "0" },
    runs: { type: "string", default: "3" },
    curl: { type: "boolean", default: false },
    baseline: { type: "string" },
    child: { type: "string" },
    // Internal, set for the child: where its requests go and with what.
    stub: { type: "string" },
    "dummy-token": { type: "string" },
  },
});

if (values.child) {
  // Older baselines have no transport of their own and only ever run `gh`.
  const transport = join(dirname(values.child), "github-http.ts");
  if (existsSync(transport)) {
    const { __useGitHubStubForTests } = (await import(
      transport
    )) as typeof import("../src/core/github-http.ts");
    const token = values["dummy-token"] || null;
    __useGitHubStubForTests?.({ origin: values.stub!, token: () => token });
  }
  const { fetchContributions } = (await import(
    values.child
  )) as typeof import("../src/core/github.ts");
  console.log = () => {};
  const started = performance.now();
  const result = await fetchContributions({
    repos: [STUB_REPO],
    from: "2026-01-01",
    to: "2026-01-31",
    scope: ["merged-prs", "direct-commits"],
  });
  const ms = performance.now() - started;
  // Cache hit counts depend on the run, not on the transport.
  const stats = { ...result.stats, cachedCommits: 0, fetchedCommits: 0 };
  // PRs found through commits arrive in request-completion order.
  const pulls = [...result.pullRequests].sort((a, b) => a.id.localeCompare(b.id));
  const digest = Bun.hash(JSON.stringify([result.commits, pulls, stats])).toString(16);
  process.stdout.write(
    JSON.stringify({ ms, commits: result.commits.length, prs: result.pullRequests.length, digest }),
  );
  process.exit(0);
}

interface Run {
  ms: number;
  commits: number;
  prs: number;
  digest: string;
}

const latencyMs = Number(values.latency);
const runs = Number(values.runs);
const current = resolve(import.meta.dir, "../src/core/github.ts");
const stub = startGitHubStub(buildFixture(), { latencyMs });
const root = mkdtempSync(join(tmpdir(), "shiplog-bench-"));
const realGh = values.curl ? undefined : (Bun.which("gh") ?? undefined);
const shimDir = writeGhShim(join(root, "bin"), stub.url, realGh);

async function sync(dir: string, module: string, token: string) {
  const env: Record<string, string | undefined> = {
    ...process.env,
    PATH: `${shimDir}:${process.env.PATH}`,
    HOME: dir,
    GIT_CONFIG_NOSYSTEM: "1",
    GH_CONFIG_DIR: join(dir, "gh"),
    GH_NO_UPDATE_NOTIFIER: "1",
    // Real `gh` insists on some token even for a custom URL. Nothing here is
    // ever a real one.
    GH_TOKEN: "",
    GITHUB_TOKEN: "",
    GH_ENTERPRISE_TOKEN: "bench",
    GH_HOST: "",
    SHIPLOG_CONFIG_DIR: join(dir, "config"),
    SHIPLOG_DATA_DIR: join(dir, "data"),
  };
  const before = stub.requests.length;
  const proc = Bun.spawn(
    [
      process.execPath,
      import.meta.path,
      "--child",
      module,
      "--stub",
      stub.url,
      "--dummy-token",
      token,
    ],
    { cwd: root, env, stdout: "pipe", stderr: "pipe" },
  );
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  if ((await proc.exited) !== 0) throw new Error(`sync failed: ${err}`);
  const requests = stub.requests.slice(before);
  return {
    ...(JSON.parse(out) as Run),
    requests: requests.length,
    notModified: requests.filter((r) => r.status === 304).length,
  };
}

const median = (values: number[]) =>
  [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]!;

const modes = [
  ...(values.baseline
    ? [{ name: "baseline (gh per request)", module: resolve(values.baseline), token: "" }]
    : []),
  { name: "gh per request", module: current, token: "" },
  { name: "native HTTP", module: current, token: "bench-token" },
];

console.log(
  `latency ${latencyMs}ms · ${runs} run(s) · gh shim: ${realGh ? "real gh" : "curl"}`,
);
// Cached commits come back with a different key order, so cold runs and warm
// runs are each compared among themselves.
const coldDigests = new Set<string>();
const warmDigests = new Set<string>();
const medians = new Map<string, number>();
try {
  for (const mode of modes) {
    const cold = [];
    let dir = "";
    for (let i = 0; i < runs; i++) {
      dir = mkdtempSync(join(root, "run-"));
      cold.push(await sync(dir, mode.module, mode.token));
    }
    const warm = await sync(dir, mode.module, mode.token);
    for (const run of cold) coldDigests.add(run.digest);
    warmDigests.add(warm.digest);
    const ms = median(cold.map((r) => r.ms));
    medians.set(mode.name, ms);
    console.log(
      `${mode.name.padEnd(26)} cold ${ms.toFixed(0)}ms (${cold[0]!.requests} requests, ${cold[0]!.commits} commits, ${cold[0]!.prs} PRs)` +
        ` · warm ${warm.ms.toFixed(0)}ms (${warm.requests} requests, ${warm.notModified} not modified)`,
    );
  }
  const reference = medians.get(modes[0]!.name)!;
  console.log(`speedup (cold): ${(reference / medians.get("native HTTP")!).toFixed(1)}x`);
  const identical = coldDigests.size === 1 && warmDigests.size === 1;
  console.log(`identical results: ${identical ? "yes" : "NO"}`);
  if (!identical) process.exitCode = 1;
} finally {
  stub.stop();
  rmSync(root, { recursive: true, force: true });
}
