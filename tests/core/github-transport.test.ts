import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, getCacheDb, getDb, initDb } from "../../src/core/cache.ts";
import { Database } from "bun:sqlite";
import {
  __resetGitHubHttpForTests,
  __useGitHubStubForTests,
  createPooledFetch,
  getGitHubToken,
  githubGet,
  githubGetAll,
} from "../../src/core/github-http.ts";
import {
  fetchCommitDetail,
  fetchContributions,
  fetchPullRequests,
  getAuthenticatedUser,
} from "../../src/core/github.ts";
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
  "SHIPLOG_CONFIG_DIR",
  "SHIPLOG_DATA_DIR",
] as const;
const savedEnv = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));

const root = mkdtempSync(join(tmpdir(), "shiplog-transport-"));
let stub: ReturnType<typeof startGitHubStub> | undefined;

type TokenSource = Parameters<typeof __useGitHubStubForTests>[0]["token"];

/** Fresh cache and token state, pointed at a new stub with a made-up token. */
function useStub(
  options: StubOptions = {},
  fixture = buildFixture(),
  token: TokenSource = () => "test-token",
) {
  stub?.stop();
  stub = startGitHubStub(fixture, options);
  const dir = mkdtempSync(join(root, "case-"));
  closeDb();
  process.env.SHIPLOG_CONFIG_DIR = join(dir, "config");
  process.env.SHIPLOG_DATA_DIR = join(dir, "data");
  __useGitHubStubForTests({ origin: stub.url, token });
  return stub;
}

/** A token source the test can rotate, counting how often it is asked. */
function rotating(initial: string) {
  const state = { token: initial, calls: 0 };
  return Object.assign(state, {
    source: () => {
      state.calls++;
      return state.token;
    },
  });
}

const bearer = (request: Request) => request.headers.get("authorization")?.slice("Bearer ".length);

/** Answer 401 to every token but the currently accepted one. */
const onlyAccept = (accepted: () => string): StubOptions => ({
  intercept: (request) =>
    bearer(request) === accepted()
      ? undefined
      : Response.json({ message: "Bad credentials" }, { status: 401 }),
});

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
  return { calls: () => readFileSync(calls, "utf8").length / 2 };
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
  delete process.env.GH_TOKEN;
  delete process.env.GITHUB_TOKEN;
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
    const link = getDb()
      .$client.query("SELECT link FROM http_cache WHERE url LIKE '%/user/repos'")
      .get() as { link: string };
    expect(link.link).toContain('page=2>; rel="next"');
  });

  test.each([
    ["a full page", "?per_page=2", [200, 304, 200]],
    ["a short page", "?per_page=3", [200, 304]],
  ])("refetch after a 304 without Link only for %s", async (_name, query, statuses) => {
    const { requests } = useStub({
      intercept: (request) =>
        request.headers.get("if-none-match")
          ? new Response(null, { status: 304 })
          : Response.json([1, 2], { headers: { etag: '"same"' } }),
    });

    await githubGetAll("/user/repos" + query, "repos");
    expect(await githubGetAll<number>("/user/repos" + query, "repos")).toEqual([1, 2]);
    expect(requests.map((r) => r.status)).toEqual(statuses);
  });

  test("reject a next link that loops back", async () => {
    const { requests } = useStub({
      intercept: (_request, url) => {
        const page = url.searchParams.get("page") === "2" ? 1 : 2;
        const link = `<${url.origin}/user/repos?page=${page}>; rel="next"`;
        return Response.json([], { headers: { link } });
      },
    });
    const error = await failure(githubGetAll("/user/repos?page=1", "repos"));
    expect(error.message).toContain("Pagination loops back");
    expect(requests).toHaveLength(2);
  });

  test("give up after the page cap", async () => {
    let page = 0;
    const { requests } = useStub({
      intercept: (_request, url) => {
        const link = `<${url.origin}/user/repos?page=${++page + 1}>; rel="next"`;
        return Response.json([page], { headers: { link } });
      },
    });
    const error = await failure(githubGetAll("/user/repos", "repos"));
    expect(error.message).toContain("More than 500 pages");
    expect(requests).toHaveLength(500);
  }, 30_000);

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
    __resetGitHubHttpForTests({ retryBaseDelayMs: 1, untimedLimitPauseMs: 5 });
    let count = 0;
    useStub({
      intercept: () =>
        ++count < 3 ? Response.json({ message: "slow down" }, { status: 429 }) : undefined,
    });
    await githubGet("/user", "GET /user");
    expect(count).toBe(3);
  });

  const untimed = () =>
    Response.json({ message: "You have exceeded a secondary rate limit" }, { status: 403 });

  test("hold back for a minute when a limit comes without timing", async () => {
    const { requests } = useStub({ intercept: untimed });
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 1200);

    const started = performance.now();
    await expect(githubGet("/user", "GET /user", { signal: abort.signal })).rejects.toThrow(
      "aborted",
    );
    // Ordinary backoff would have retried well within this; aborting also ends the wait.
    expect(performance.now() - started).toBeLessThan(5000);
    expect(requests).toHaveLength(1);
  });

  test("send again once the untimed pause is over", async () => {
    __resetGitHubHttpForTests({ retryBaseDelayMs: 1, untimedLimitPauseMs: 700 });
    let limited = false;
    const { requests } = useStub({
      intercept: () => (limited ? undefined : ((limited = true), untimed())),
    });

    await githubGet("/user", "GET /user");
    expect(requests[1]!.at - requests[0]!.at).toBeGreaterThanOrEqual(650);
  });

  test("respect a shared pause that was extended during the wait", async () => {
    const limit = (seconds: string) =>
      Response.json(
        { message: "secondary rate limit" },
        { status: 403, headers: { "retry-after": seconds } },
      );
    const seen = new Set<string>();
    const { requests } = useStub({
      intercept: async (_request, url) => {
        if (seen.has(url.pathname)) return Response.json({});
        seen.add(url.pathname);
        if (url.pathname === "/a") return limit("1");
        await Bun.sleep(600);
        return limit("2");
      },
    });

    await Promise.all([githubGet("/a", "GET /a"), githubGet("/b", "GET /b")]);
    const [first, retried] = requests.filter((r) => r.path === "/a");
    // Due after 1s, but /b pushed the shared deadline to about 2.6s.
    expect(retried!.at - first!.at).toBeGreaterThanOrEqual(2400);
  }, 15_000);

  test("abort a request still queued for a slot without sending it", async () => {
    const { requests } = useStub({
      intercept: async () => {
        await Bun.sleep(300);
        return Response.json({});
      },
    });
    const inFlight = Array.from({ length: 8 }, (_, i) => githubGet(`/busy/${i}`, "busy"));
    const abort = new AbortController();
    const queued = githubGet("/queued", "queued", { signal: abort.signal });
    abort.abort();

    await expect(queued).rejects.toThrow("aborted");
    await Promise.all(inFlight);
    await githubGet("/after", "after");
    expect(requests.map((r) => r.path)).not.toContain("/queued");
    expect(requests).toHaveLength(9);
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

// These resolve real token sources and send nothing anywhere.
describe("token resolution", () => {
  test("is asked of gh once per process", async () => {
    const gh = useTokenFromGh("from-gh");
    const tokens = await Promise.all(Array.from({ length: 10 }, () => getGitHubToken()));
    expect(await getGitHubToken()).toBe("from-gh");
    expect(new Set(tokens)).toEqual(new Set(["from-gh"]));
    expect(gh.calls()).toBe(1);
  });

  test("prefers GH_TOKEN, then GITHUB_TOKEN", async () => {
    process.env.GITHUB_TOKEN = "actions";
    expect(await getGitHubToken()).toBe("actions");
    __resetGitHubHttpForTests();
    process.env.GH_TOKEN = "cli";
    expect(await getGitHubToken()).toBe("cli");
  });

  test("leaves Enterprise hosts to gh", async () => {
    process.env.GH_TOKEN = "cli";
    process.env.GH_HOST = "github.example.test";
    expect(await getGitHubToken()).toBeNull();
  });
});

describe("401", () => {
  test("resolves the token again, once", async () => {
    let accepted = "first";
    const token = rotating("first");
    const { requests } = useStub(onlyAccept(() => accepted), buildFixture(), token.source);
    await githubGet("/user", "GET /user");

    accepted = token.token = "second";
    await Promise.all(Array.from({ length: 4 }, () => githubGet("/user", "GET /user")));

    expect(token.calls).toBe(2);
    expect(requests.at(-1)!.headers.get("authorization")).toBe("Bearer second");
  });

  test("that persists is an auth error", async () => {
    const { requests } = useStub(onlyAccept(() => "something-else"));
    const error = await failure(githubGet("/user", "GET /user"));
    expect(error.kind).toBe("auth");
    expect(error.retryable).toBe(false);
    expect(requests).toHaveLength(1);
  });
});

describe("credentials stay with their origin", () => {
  test("only a loopback stub can stand in for the API", () => {
    for (const origin of ["https://api.github.com", "http://127.0.0.1.example.test:80"]) {
      expect(() => __useGitHubStubForTests({ origin, token: () => "x" })).toThrow("127.0.0.1");
    }
  });

  test("a redirect within the API is followed", async () => {
    const { requests } = useStub({
      intercept: (_request, url) =>
        url.pathname === "/old"
          ? new Response(null, { status: 301, headers: { location: "/user" } })
          : undefined,
    });
    expect((await githubGet("/old", "GET /old")).text).toContain("octo");
    expect(requests.map((r) => r.status)).toEqual([301, 200]);
    expect(requests[1]!.headers.get("authorization")).toBe("Bearer test-token");
  });

  test("relative Link headers after a redirect resolve against the final URL", async () => {
    useStub({
      intercept: (_request, url) => {
        if (url.pathname === "/old") {
          return new Response(null, { status: 301, headers: { location: "/canonical" } });
        }
        if (url.pathname === "/canonical" && !url.search) {
          return Response.json([1], { headers: { link: '<?page=2>; rel="next"' } });
        }
        if (url.pathname === "/canonical" && url.search === "?page=2") {
          return Response.json([2]);
        }
        return Response.json({ message: "Not Found" }, { status: 404 });
      },
    });
    expect(await githubGetAll<number>("/old", "GET /old")).toEqual([1, 2]);
  });

  test("redirect hops wait out a shared rate-limit pause", async () => {
    let pauseSetAt = 0;
    let hopAt = 0;
    let limitHits = 0;
    let releaseRedirect!: () => void;
    const atRedirect = new Promise<void>((resolve) => {
      releaseRedirect = resolve;
    });
    let hitPause!: () => void;
    const paused = new Promise<void>((resolve) => {
      hitPause = resolve;
    });

    useStub({
      intercept: async (_request, url) => {
        if (url.pathname === "/hop") {
          releaseRedirect();
          await paused;
          return new Response(null, { status: 302, headers: { location: "/landed" } });
        }
        if (url.pathname === "/limit") {
          limitHits++;
          if (limitHits === 1) {
            pauseSetAt = Date.now();
            return Response.json(
              { message: "secondary limit" },
              { status: 403, headers: { "retry-after": "0.2" } },
            );
          }
          return Response.json({ ok: true });
        }
        if (url.pathname === "/landed") {
          hopAt = Date.now();
          return Response.json({ ok: true });
        }
        return undefined;
      },
    });

    const redirectReq = githubGet("/hop", "GET /hop");
    await atRedirect;
    const limitReq = githubGet("/limit", "GET /limit");
    // Let /limit return 403 and set pausedUntil before /hop receives its 302.
    await Bun.sleep(40);
    hitPause();
    await Promise.all([redirectReq, limitReq]);
    expect(hopAt - pauseSetAt).toBeGreaterThanOrEqual(160);
  });

  test("transient ConnectionRefused falls back once without permanently pinning HTTP/1.1", async () => {
    const seen: string[] = [];
    let attempt = 0;
    const pooled = createPooledFetch(async (_url, init) => {
      const proto = (init as { protocol?: string }).protocol ?? "default";
      seen.push(proto);
      attempt++;
      if (attempt === 1) {
        const err = Object.assign(new Error("refused"), { code: "ConnectionRefused" });
        throw err;
      }
      return new Response("ok");
    });
    await pooled("https://api.example.test/a", {});
    await pooled("https://api.example.test/b", {});
    expect(seen).toEqual(["http2", "http1.1", "http2"]);
  });

  test.each([
    ["redirect", 301, (to: string) => ({ location: `${to}/stolen` })],
    ["pagination link", 200, (to: string) => ({ link: `<${to}/stolen>; rel="next"` })],
  ])("a %s to another origin is never requested", async (_name, status, headers) => {
    const other = startGitHubStub(buildFixture());
    useStub({ intercept: () => new Response("[]", { status, headers: headers(other.url) }) });

    const error = await failure(githubGetAll("/user/repos", "repos"));
    expect(error.message).toContain("Refusing to send credentials");
    expect(other.requests).toHaveLength(0);
    other.stop();
  });

  test("a redirect loop is bounded", async () => {
    const { requests } = useStub({
      intercept: () => new Response(null, { status: 302, headers: { location: "/loop" } }),
    });
    const error = await failure(githubGet("/loop", "GET /loop"));
    expect(error.message).toContain("Too many redirects");
    expect(requests).toHaveLength(4);
  });
});

describe("cached responses belong to a credential", () => {
  // The worst case for a shared cache: every account's /user has the same ETag.
  const sameEtag = (accepted?: () => string): StubOptions => ({
    intercept: (request) => {
      const token = bearer(request)!;
      if (accepted && token !== accepted()) {
        return Response.json({ message: "Bad credentials" }, { status: 401 });
      }
      const headers = { etag: '"same"' };
      return request.headers.get("if-none-match")
        ? new Response(null, { status: 304, headers })
        : Response.json({ login: `user-of-${token}` }, { headers });
    },
  });
  const login = async () =>
    (JSON.parse((await githubGet("/user", "GET /user")).text) as { login: string }).login;

  test("another account never revalidates them", async () => {
    const { url, requests } = useStub(sameEtag(), buildFixture(), () => "alice-token");
    await login();
    __useGitHubStubForTests({ origin: url, token: () => "bob-token" });

    expect(await login()).toBe("user-of-bob-token");
    expect(requests[1]!.headers.get("if-none-match")).toBeNull();
    expect(await login()).toBe("user-of-bob-token");
    expect(requests[2]!.status).toBe(304);
  });

  test("a token refreshed by a 401 does not reuse the old body", async () => {
    let accepted = "old-token";
    const token = rotating("old-token");
    const { requests } = useStub(sameEtag(() => accepted), buildFixture(), token.source);
    expect(await login()).toBe("user-of-old-token");

    accepted = token.token = "new-token";
    expect(await login()).toBe("user-of-new-token");
    expect(requests.at(-1)!.headers.get("if-none-match")).toBeNull();
  });

  test("so does the authenticated username", async () => {
    let accepted = "carol-token";
    const token = rotating("carol-token");
    useStub(sameEtag(() => accepted), buildFixture(), token.source);
    expect(await getAuthenticatedUser()).toBe("user-of-carol-token");

    accepted = token.token = "dan-token";
    await githubGet("/user/orgs", "orgs");
    expect(await getAuthenticatedUser()).toBe("user-of-dan-token");
  });

  test("a table keyed by URL alone is rebuilt", () => {
    useStub();
    const dir = process.env.SHIPLOG_CONFIG_DIR!;
    mkdirSync(dir, { recursive: true });
    const old = new Database(join(dir, "cache.sqlite"));
    old.run(
      "CREATE TABLE http_cache (url TEXT PRIMARY KEY, etag TEXT, link TEXT, body TEXT, updated_at INTEGER)",
    );
    old.run("INSERT INTO http_cache VALUES ('u', 'e', NULL, 'b', unixepoch())");
    old.close();

    const rows = initDb().$client.query("SELECT credential FROM http_cache").all();
    expect(rows).toEqual([]);
  });
});

describe("HTTP/2 fallback", () => {
  const coded = (code: string) => Object.assign(new Error(code), { code });

  function fakeFetch(fail: (url: string, protocol: string) => Error | undefined) {
    const calls: string[] = [];
    const pooled = createPooledFetch(async (url, init) => {
      const { protocol } = init as { protocol: string };
      calls.push(`${new URL(url).host} ${protocol}`);
      const error = fail(url, protocol);
      if (error) throw error;
      return new Response("ok");
    });
    return { calls, get: (url: string) => pooled(url, {}) };
  }

  test.each([
    "HTTP2Unsupported",
    "UNKNOWN_CERTIFICATE_VERIFICATION_ERROR",
    "EPROTO",
  ])("speaks HTTP/1.1 only to the origin that failed with %s", async (code) => {
    const { calls, get } = fakeFetch((url, protocol) =>
      url.includes("old.test") && protocol === "http2" ? coded(code) : undefined,
    );
    await get("https://old.test/a");
    await get("https://old.test/b");
    await get("https://new.test/a");

    expect(calls).toEqual([
      "old.test http2",
      "old.test http1.1",
      "old.test http1.1",
      "new.test http2",
    ]);
  });

  test("keeps offering HTTP/2 after an outage that HTTP/1.1 also hit", async () => {
    let down = true;
    const { calls, get } = fakeFetch(() => (down ? coded("ConnectionRefused") : undefined));
    await expect(get("https://a.test/")).rejects.toThrow("ConnectionRefused");
    down = false;
    await get("https://a.test/");

    expect(calls).toEqual(["a.test http2", "a.test http1.1", "a.test http2"]);
  });

  test("passes unrelated failures through without trying HTTP/1.1", async () => {
    const { calls, get } = fakeFetch(() => coded("ECONNRESET"));
    await expect(get("https://a.test/")).rejects.toThrow("ECONNRESET");
    await expect(get("https://a.test/")).rejects.toThrow("ECONNRESET");

    expect(calls).toEqual(["a.test http2", "a.test http2"]);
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

  // No token keeps shiplog on `gh`, which the shim points at the stub.
  const viaGhStub = useStub({}, buildFixture(), () => null);
  process.env.PATH = `${writeGhShim(join(root, "shim"), viaGhStub.url)}:${savedEnv.PATH}`;
  const viaGh = await run();

  expect(viaHttp.commits).toEqual(viaGh.commits);
  expect(viaHttp.pulls).toEqual(viaGh.pulls);
  expect(viaHttp.stats).toEqual(viaGh.stats);
  expect(viaHttp.commits).toHaveLength(100);
  expect(viaHttp.pulls).toHaveLength(24);
  // Leaving out the user and commit-list calls, which depend on what is already
  // cached and on whether this checkout has a `git config user.email`.
  const commitList = `/repos/${STUB_REPO}/commits?`;
  const perItem = (server: typeof native) =>
    server.requests.filter((r) => r.path !== "/user" && !r.path.startsWith(commitList)).length;
  expect(perItem(viaGhStub)).toBe(165);
  expect(perItem(native)).toBe(126);
  console.info(
    `    100 commits + 20 PRs: gh per request ${viaGh.ms.toFixed(0)}ms, native HTTP ${viaHttp.ms.toFixed(0)}ms`,
  );
  expect(viaHttp.ms).toBeLessThan(viaGh.ms);
}, 60_000);
