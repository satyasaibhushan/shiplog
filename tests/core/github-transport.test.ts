import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, getCacheDb, getDb, initDb } from "../../src/core/cache.ts";
import {
  __resetGitHubHttpForTests,
  githubGet,
  githubGetAll,
} from "../../src/core/github-http.ts";
import { fetchCommitDetail, fetchContributions, fetchPullRequests } from "../../src/core/github.ts";
import { GitHubApiError } from "../../src/core/retry.ts";
import {
  buildFixture,
  startGitHubStub,
  STUB_REPO,
  type StubOptions,
} from "../helpers/github-stub.ts";
import { writeGhShim } from "../helpers/gh-shim.ts";

const ENV_KEYS = [
  "PATH",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_HOST",
  "SHIPLOG_GITHUB_API_URL",
  "SHIPLOG_CONFIG_DIR",
  "SHIPLOG_DATA_DIR",
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

const root = mkdtempSync(join(tmpdir(), "shiplog-transport-"));
let stub: ReturnType<typeof startGitHubStub> | undefined;

/** Fresh cache and token state, pointed at a new stub. */
function useStub(options: StubOptions = {}, fixture = buildFixture()) {
  stub?.stop();
  stub = startGitHubStub(fixture, options);
  const dir = mkdtempSync(join(root, "case-"));
  closeDb();
  process.env.SHIPLOG_CONFIG_DIR = join(dir, "config");
  process.env.SHIPLOG_DATA_DIR = join(dir, "data");
  process.env.SHIPLOG_GITHUB_API_URL = stub.url;
  return stub;
}

/** A `gh` whose only job is `auth token`, reading the token from a file. */
function useTokenFromGh(initial: string) {
  const dir = mkdtempSync(join(root, "gh-"));
  const tokenFile = join(dir, "token");
  const calls = join(dir, "calls");
  writeFileSync(tokenFile, initial);
  writeFileSync(calls, "");
  mkdirSync(join(dir, "bin"));
  const shim = join(dir, "bin", "gh");
  writeFileSync(
    shim,
    `#!/bin/sh\n[ "$1 $2" = "auth token" ] || exit 1\necho x >> '${calls}'\ncat '${tokenFile}'\n`,
  );
  chmodSync(shim, 0o755);
  process.env.PATH = `${join(dir, "bin")}:${savedEnv.PATH}`;
  delete process.env.GH_TOKEN;
  delete process.env.GITHUB_TOKEN;
  return {
    rotate: (token: string) => writeFileSync(tokenFile, token),
    calls: () => readFileSync(calls, "utf8").length / 2,
  };
}

async function failure(promise: Promise<unknown>): Promise<GitHubApiError> {
  const error = await promise.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(error).toBeInstanceOf(GitHubApiError);
  return error as GitHubApiError;
}

beforeEach(() => {
  __resetGitHubHttpForTests({ retryBaseDelayMs: 1 });
  process.env.GH_TOKEN = "test-token";
  delete process.env.GH_HOST;
});

afterEach(() => {
  process.env.PATH = savedEnv.PATH;
});

afterAll(() => {
  stub?.stop();
  closeDb();
  __resetGitHubHttpForTests();
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  rmSync(root, { recursive: true, force: true });
});

describe("REST requests", () => {
  test("send the token and API version", async () => {
    const { requests } = useStub();
    await githubGet("/user", "GET /user");

    const { headers } = requests[0]!;
    expect(headers.get("authorization")).toBe("Bearer test-token");
    expect(headers.get("accept")).toBe("application/vnd.github+json");
    expect(headers.get("x-github-api-version")).toBe("2022-11-28");
  });

  test("follow Link pagination to the last page", async () => {
    const server = useStub({
      intercept: (_request, url) => {
        if (url.pathname !== "/user/repos") return undefined;
        const page = Number(url.searchParams.get("page") ?? 1);
        const next = `<${url.origin}/user/repos?page=${page + 1}>; rel="next"`;
        return Response.json(
          [{ page }],
          page < 3 ? { headers: { link: next, etag: `"p${page}"` } } : {},
        );
      },
    });

    expect(await githubGetAll<{ page: number }>("/user/repos", "repos")).toEqual([
      { page: 1 },
      { page: 2 },
      { page: 3 },
    ]);
    expect(server.requests).toHaveLength(3);
  });

  test("never follow pagination to another origin", async () => {
    useStub({
      intercept: () =>
        Response.json([], { headers: { link: '<https://example.test/next>; rel="next"' } }),
    });
    const error = await failure(githubGetAll("/user/repos", "repos"));
    expect(error.message).toContain("Refusing to follow pagination");
  });

  test("revalidate with the stored ETag and reuse the body on 304", async () => {
    const { requests } = useStub();
    const first = await githubGet("/user", "GET /user");
    const second = await githubGet("/user", "GET /user");

    expect(second.text).toBe(first.text);
    expect(requests.map((r) => r.status)).toEqual([200, 304]);
    expect(requests[1]!.headers.get("if-none-match")).toBeTruthy();
  });

  test("see a page added behind an unchanged first page", async () => {
    let pages = 1;
    useStub({
      intercept: (request, url) => {
        if (url.pathname !== "/user/repos") return undefined;
        if (url.searchParams.get("page") === "2") return Response.json([2]);
        const headers: Record<string, string> = { etag: '"same"' };
        if (pages > 1) headers.link = `<${url.origin}/user/repos?page=2>; rel="next"`;
        return request.headers.get("if-none-match")
          ? new Response(null, { status: 304, headers })
          : Response.json([1], { headers });
      },
    });

    expect(await githubGetAll<number>("/user/repos", "repos")).toEqual([1]);
    pages = 2;
    expect(await githubGetAll<number>("/user/repos", "repos")).toEqual([1, 2]);
  });

  test("do not ETag-cache commit details, which SQLite already holds", async () => {
    const fixture = buildFixture();
    const { requests } = useStub({}, fixture);
    await fetchCommitDetail(STUB_REPO, fixture.commits[0]!.sha);
    await fetchCommitDetail(STUB_REPO, fixture.commits[0]!.sha);

    expect(requests.map((r) => r.status)).toEqual([200, 200]);
  });

  test("warn when a commit hits the 300-file cap", async () => {
    useStub({
      intercept: () =>
        Response.json({
          parents: [],
          files: Array.from({ length: 300 }, (_, i) => ({
            filename: `f${i}`,
            status: "added",
            additions: 1,
            deletions: 0,
          })),
        }),
    });
    const detail = await fetchCommitDetail(STUB_REPO, "abc1234");
    expect(detail.filesListTruncated).toBe(true);
    expect(detail.stats.truncated).toBe(true);
  });
});

describe("errors", () => {
  test("wait out Retry-After and then succeed", async () => {
    let limited = false;
    const { requests } = useStub({
      intercept: () => {
        if (limited) return undefined;
        limited = true;
        return Response.json(
          { message: "You have exceeded a secondary rate limit" },
          { status: 403, headers: { "retry-after": "1" } },
        );
      },
    });

    const started = performance.now();
    await githubGet("/user", "GET /user");
    expect(performance.now() - started).toBeGreaterThanOrEqual(950);
    expect(requests.map((r) => r.status)).toEqual([403, 200]);
  });

  test("retry a 429 without timing headers", async () => {
    let count = 0;
    useStub({
      intercept: () =>
        ++count < 3 ? Response.json({ message: "slow down" }, { status: 429 }) : undefined,
    });
    await githubGet("/user", "GET /user");
    expect(count).toBe(3);
  });

  test("fail at once, with the reset time, when the quota is gone for long", async () => {
    const reset = String(Math.floor(Date.now() / 1000) + 3600);
    const { requests } = useStub({
      intercept: () =>
        Response.json(
          { message: "API rate limit exceeded" },
          {
            status: 403,
            headers: {
              "x-ratelimit-remaining": "0",
              "x-ratelimit-limit": "5000",
              "x-ratelimit-reset": reset,
            },
          },
        ),
    });

    const error = await failure(githubGet("/user", "GET /user"));
    expect(error.kind).toBe("rate-limit");
    expect(error.retryable).toBe(false);
    expect(error.message).toContain("0/5000 remaining");
    expect(error.message).toContain("Resets at");
    expect(requests).toHaveLength(1);
  });

  test.each([
    [404, "not-found", false, 1],
    [403, "other", false, 1],
    [409, "other", false, 1],
    [502, "other", false, 4],
  ] as const)("classify HTTP %i as %s", async (status, kind, fatal, attempts) => {
    const { requests } = useStub({
      intercept: () => Response.json({ message: "nope" }, { status }),
    });
    const error = await failure(githubGet("/user", "GET /user"));
    expect(error.kind).toBe(kind);
    expect(error.isFatal).toBe(fatal);
    expect(requests).toHaveLength(attempts);
  });

  test("report an unreachable API as a network error", async () => {
    useStub().stop();
    const error = await failure(githubGet("/user", "GET /user"));
    expect(error.kind).toBe("network");
    expect(error.isFatal).toBe(true);
  });
});

describe("token", () => {
  const onlyAccept = (token: () => string): StubOptions => ({
    intercept: (request) =>
      request.headers.get("authorization") === `Bearer ${token()}`
        ? undefined
        : Response.json({ message: "Bad credentials" }, { status: 401 }),
  });

  test("is asked of gh once per process", async () => {
    const gh = useTokenFromGh("first");
    useStub(onlyAccept(() => "first"));
    await Promise.all(Array.from({ length: 10 }, () => githubGet("/user", "GET /user")));
    await githubGet("/user", "GET /user");
    expect(gh.calls()).toBe(1);
  });

  test("is resolved again once after a 401", async () => {
    let accepted = "first";
    const gh = useTokenFromGh("first");
    const { requests } = useStub(onlyAccept(() => accepted));
    await githubGet("/user", "GET /user");

    accepted = "second";
    gh.rotate("second");
    await Promise.all(Array.from({ length: 4 }, () => githubGet("/user", "GET /user")));

    expect(gh.calls()).toBe(2);
    expect(requests.at(-1)!.headers.get("authorization")).toBe("Bearer second");
  });

  test("that stays rejected is an auth error", async () => {
    useTokenFromGh("revoked");
    const { requests } = useStub(onlyAccept(() => "something-else"));
    const error = await failure(githubGet("/user", "GET /user"));
    expect(error.kind).toBe("auth");
    expect(error.retryable).toBe(false);
    expect(requests).toHaveLength(1);
  });
});

describe("GraphQL batching", () => {
  const prs = () => fetchPullRequests(STUB_REPO, "2026-01-01", "2026-01-31", ["merged-prs"]);
  const perPull = (path: string) => /\/pulls\/\d+/.test(path);

  test("answers 25 PRs with two queries and no per-PR requests", async () => {
    const { requests } = useStub({}, buildFixture({ ownPulls: 25 }));
    const result = await prs();

    expect(result).toHaveLength(25);
    expect(result[2]!.stats).toEqual({ additions: 30, deletions: 3, changedFiles: 2 });
    expect(result[2]!.commits).toHaveLength(4);
    expect(requests.filter((r) => r.path === "/graphql")).toHaveLength(2);
    expect(requests.filter((r) => perPull(r.path))).toHaveLength(0);
  });

  test.each([
    ["a query error", () => Response.json({ errors: [{ type: "RATE_LIMITED", message: "no" }] })],
    ["no GraphQL access", () => Response.json({ message: "forbidden" }, { status: 403 })],
  ])("falls back to REST on %s, with the same result", async (_name, reply) => {
    useStub();
    const batched = await prs();
    const { requests } = useStub({
      intercept: (_request, url) => (url.pathname === "/graphql" ? reply() : undefined),
    });

    expect(await prs()).toEqual(batched);
    expect(requests.filter((r) => perPull(r.path))).toHaveLength(40);
  });

  test("leaves the PR behind a direct commit to REST", async () => {
    const { requests } = useStub();
    await fetchContributions({
      repos: [STUB_REPO],
      from: "2026-01-01",
      to: "2026-01-31",
      scope: ["merged-prs", "direct-commits"],
    });

    const lookups = requests.filter((r) => /\/commits\/\w+\/pulls/.test(r.path));
    expect(lookups).toHaveLength(20);
    expect(requests.filter((r) => r.path === "/graphql")).toHaveLength(1);
  });

  test("a null field sends only that PR, and only that half, back to REST", async () => {
    const fixture = buildFixture({ ownPulls: 4 });
    useStub({}, fixture);
    const expected = await prs();

    const nodes = (number: number) =>
      fixture.pulls[number - 1]!.commits.map((oid) => ({
        commit: {
          oid,
          author: { name: "Octo Cat", email: "octo@example.test", user: { login: "octo" } },
        },
      }));
    const size = (number: number) => ({
      additions: number * 10,
      deletions: number,
      changedFiles: 2,
    });
    const page = (value: unknown) => ({ pageInfo: { hasNextPage: false }, nodes: value });
    const repository = {
      // No git author on one commit, no commit connection, a null node.
      p1: { ...size(1), commits: page([{ commit: { oid: "x", author: null } }]) },
      p2: { ...size(2), commits: null },
      p3: { ...size(3), commits: page([null]) },
      p4: { ...size(4), additions: null, commits: page(nodes(4)) },
    };
    const { requests } = useStub(
      {
        intercept: (_request, url) =>
          url.pathname === "/graphql" ? Response.json({ data: { repository } }) : undefined,
      },
      fixture,
    );

    expect(await prs()).toEqual(expected);
    const asked = requests.map((r) => r.path.split("?")[0]!).filter(perPull);
    expect(asked.sort()).toEqual(
      [
        `/repos/${STUB_REPO}/pulls/1/commits`,
        `/repos/${STUB_REPO}/pulls/2/commits`,
        `/repos/${STUB_REPO}/pulls/3/commits`,
        `/repos/${STUB_REPO}/pulls/4`,
      ].sort(),
    );
  });

  test("asks REST for a PR with more commits than one page", async () => {
    const node = {
      additions: 1,
      deletions: 1,
      changedFiles: 1,
      commits: { pageInfo: { hasNextPage: true }, nodes: [] },
    };
    const { requests } = useStub(
      {
        intercept: (_request, url) =>
          url.pathname === "/graphql"
            ? Response.json({ data: { repository: { p1: node } } })
            : undefined,
      },
      buildFixture({ ownPulls: 1 }),
    );

    expect((await prs())[0]!.commits).toHaveLength(4);
    expect(requests.map((r) => r.path)).toContain(
      `/repos/${STUB_REPO}/pulls/1/commits?per_page=100`,
    );
  });
});

describe("SQLite cache", () => {
  /** Hold the write lock from another process, then let go. */
  async function lockBriefly(file: string): Promise<void> {
    const proc = Bun.spawn(
      [
        process.execPath,
        "-e",
        `const { Database } = require("bun:sqlite");
         const db = new Database(${JSON.stringify(file)});
         db.run("BEGIN IMMEDIATE");
         console.log("locked");
         await Bun.sleep(400);
         db.run("COMMIT");`,
      ],
      { stdout: "pipe", stderr: "inherit" },
    );
    await proc.stdout.getReader().read();
  }

  test("both connections wait for another writer", async () => {
    useStub();
    initDb();
    const file = join(process.env.SHIPLOG_CONFIG_DIR!, "cache.sqlite");
    for (const db of [getDb(), getCacheDb()]) {
      await lockBriefly(file);
      db.$client.run("INSERT OR REPLACE INTO summaries VALUES ('h', 'pr', 's', 'p', 0)");
    }
  });

  test("a failed commit write keeps the fetched PR-branch commit", async () => {
    const fixture = buildFixture({ commits: 2, ownPulls: 1, perPull: 2, othersPulls: 0 });
    fixture.commits[1]!.offBranch = true;
    useStub({}, fixture);
    initDb();
    getDb().$client.run(
      "CREATE TRIGGER no_commits BEFORE INSERT ON commits BEGIN SELECT RAISE(ABORT, 'disk full'); END",
    );

    const result = await fetchContributions({
      repos: [STUB_REPO],
      from: "2026-01-01",
      to: "2026-01-31",
      scope: ["merged-prs", "direct-commits"],
    });

    expect(result.commits.map((c) => c.message)).toEqual(["Change number 0", "Change number 1"]);
    expect(result.commits.every((c) => c.diff?.includes(c.sha))).toBe(true);
  });
});

test("native transport matches gh-per-request output and is faster", async () => {
  const run = async () => {
    const started = performance.now();
    const result = await fetchContributions({
      repos: [STUB_REPO],
      from: "2026-01-01",
      to: "2026-01-31",
      scope: ["merged-prs", "direct-commits"],
    });
    const ms = performance.now() - started;
    const pulls = [...result.pullRequests].sort((a, b) => a.id.localeCompare(b.id));
    return { ms, commits: result.commits, pulls, stats: result.stats };
  };

  const native = useStub();
  const viaHttp = await run();
  const nativeRequests = native.requests.length;

  const viaGhStub = useStub();
  delete process.env.GH_TOKEN;
  delete process.env.GITHUB_TOKEN;
  __resetGitHubHttpForTests();
  process.env.PATH = `${writeGhShim(join(root, "shim"), viaGhStub.url)}:${savedEnv.PATH}`;
  const viaGh = await run();

  expect(viaHttp.commits).toEqual(viaGh.commits);
  expect(viaHttp.pulls).toEqual(viaGh.pulls);
  expect(viaHttp.stats).toEqual(viaGh.stats);
  expect(viaHttp.commits).toHaveLength(100);
  expect(viaHttp.pulls).toHaveLength(24);
  expect(viaGhStub.requests.length).toBe(167);
  expect(nativeRequests).toBe(128);
  console.info(
    `    100 commits + 20 PRs: gh per request ${viaGh.ms.toFixed(0)}ms, native HTTP ${viaHttp.ms.toFixed(0)}ms`,
  );
  expect(viaHttp.ms).toBeLessThan(viaGh.ms);
}, 60_000);
