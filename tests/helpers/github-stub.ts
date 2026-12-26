// Local stand-in for the GitHub REST and GraphQL APIs, serving one repository.

export const STUB_REPO = "acme/atlas";
export const STUB_USER = "octo";

interface StubCommit {
  sha: string;
  message: string;
  date: string;
  /** PR numbers this commit is associated with. */
  pulls: number[];
  /** Only on a PR branch, so the commit list omits it. */
  offBranch?: boolean;
}

interface StubPull {
  number: number;
  title: string;
  author: string;
  mergedAt: string;
  createdAt: string;
  commits: string[];
}

export interface StubFixture {
  commits: StubCommit[];
  pulls: StubPull[];
}

/**
 * `ownPulls` PRs of `perPull` commits each, plus direct commits. The first
 * `othersPulls` direct commits sit inside someone else's PR.
 */
export function buildFixture({
  commits = 100,
  ownPulls = 20,
  perPull = 4,
  othersPulls = 4,
} = {}): StubFixture {
  const at = (i: number) => new Date(Date.UTC(2026, 0, 2) + i * 3_600_000).toISOString();
  const all: StubCommit[] = Array.from({ length: commits }, (_, i) => ({
    sha: (i + 1).toString(16).padStart(40, "a"),
    message: `Change number ${i}\n\nDetails`,
    date: at(i),
    pulls: [],
  }));
  const pulls: StubPull[] = [];
  const addPull = (number: number, author: string, members: StubCommit[]) => {
    for (const commit of members) commit.pulls.push(number);
    pulls.push({
      number,
      title: `Pull ${number}`,
      author,
      createdAt: at(number),
      mergedAt: at(number + 1),
      commits: members.map((c) => c.sha),
    });
  };
  for (let p = 0; p < ownPulls; p++) {
    addPull(p + 1, STUB_USER, all.slice(p * perPull, (p + 1) * perPull));
  }
  const direct = all.slice(ownPulls * perPull);
  direct.slice(0, othersPulls).forEach((commit, i) => addPull(101 + i, "mira", [commit]));
  return { commits: all, pulls };
}

export interface StubRequest {
  method: string;
  path: string;
  headers: Headers;
  body: string;
  status: number;
}

export interface StubOptions {
  latencyMs?: number;
  /** Answer a request yourself; return undefined to let the stub handle it. */
  intercept?: (request: Request, url: URL, body: string) => Response | undefined;
}

const pullStats = (number: number) => ({
  additions: number * 10,
  deletions: number,
  changed_files: 2,
});

export function startGitHubStub(fixture: StubFixture, options: StubOptions = {}) {
  const requests: StubRequest[] = [];
  const commitBySha = new Map(fixture.commits.map((c) => [c.sha, c]));
  const pullByNumber = new Map(fixture.pulls.map((p) => [p.number, p]));
  const author = { name: "Octo Cat", email: "octo@example.test" };

  const commitSummary = (c: StubCommit) => ({
    sha: c.sha,
    commit: { message: c.message, author: { ...author, date: c.date } },
    author: { login: STUB_USER },
    parents: [{ sha: "parent" }],
  });
  const restPull = (p: StubPull) => ({
    number: p.number,
    title: p.title,
    state: "closed",
    merged_at: p.mergedAt,
    created_at: p.createdAt,
    user: { login: p.author },
  });

  function rest(url: URL): unknown {
    const path = url.pathname;
    if (path === "/user") return { login: STUB_USER };
    if (path === "/search/issues") {
      const items = fixture.pulls
        .filter((p) => p.author === STUB_USER)
        .map((p) => ({ ...restPull(p), pull_request: { merged_at: p.mergedAt } }));
      return { total_count: items.length, items };
    }
    const prefix = `/repos/${STUB_REPO}/`;
    if (!path.startsWith(prefix)) return undefined;
    const [kind, id, sub] = path.slice(prefix.length).split("/");

    if (kind === "commits" && !id) {
      return url.searchParams.get("author") === STUB_USER
        ? fixture.commits.filter((c) => !c.offBranch).map(commitSummary)
        : [];
    }
    if (kind === "commits") {
      const commit = commitBySha.get(id!);
      if (!commit) return undefined;
      if (sub === "pulls") return commit.pulls.map((n) => restPull(pullByNumber.get(n)!));
      const file = `src/file-${commit.sha.slice(-2)}.ts`;
      return {
        ...commitSummary(commit),
        files: [
          {
            filename: file,
            status: "modified",
            additions: 3,
            deletions: 1,
            changes: 4,
            patch: `@@ -1 +1,3 @@\n-old\n+${commit.sha}`,
          },
        ],
      };
    }
    const pull = kind === "pulls" ? pullByNumber.get(Number(id)) : undefined;
    if (!pull) return undefined;
    if (sub === "commits") return pull.commits.map((sha) => commitSummary(commitBySha.get(sha)!));
    return { ...restPull(pull), ...pullStats(pull.number) };
  }

  const graphqlSize = (number: number) => ({
    additions: pullStats(number).additions,
    deletions: pullStats(number).deletions,
    changedFiles: pullStats(number).changed_files,
  });

  function graphql(query: string): unknown {
    const repository: Record<string, unknown> = {};
    for (const [, alias, number] of query.matchAll(/(p\d+): pullRequest\(number: (\d+)\)/g)) {
      const pull = pullByNumber.get(Number(number));
      repository[alias!] = pull && {
        ...graphqlSize(pull.number),
        commits: {
          pageInfo: { hasNextPage: false },
          nodes: pull.commits.map((oid) => ({
            commit: { oid, author: { ...author, user: { login: STUB_USER } } },
          })),
        },
      };
    }
    for (const [, alias, sha] of query.matchAll(/(c\d+): object\(oid: "(\w+)"\)/g)) {
      const commit = commitBySha.get(sha!);
      repository[alias!] = commit
        ? {
            associatedPullRequests: {
              nodes: commit.pulls.map((n) => {
                const p = pullByNumber.get(n)!;
                return {
                  number: p.number,
                  title: p.title,
                  state: "MERGED",
                  mergedAt: p.mergedAt,
                  createdAt: p.createdAt,
                  author: { login: p.author },
                  repository: { nameWithOwner: STUB_REPO },
                  ...graphqlSize(p.number),
                };
              }),
            },
          }
        : null;
    }
    return { data: { repository } };
  }

  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(request) {
      const url = new URL(request.url);
      const body = await request.text();
      if (options.latencyMs) await Bun.sleep(options.latencyMs);

      let response = options.intercept?.(request, url, body);
      if (!response) {
        const data =
          url.pathname === "/graphql"
            ? graphql((JSON.parse(body) as { query: string }).query)
            : rest(url);
        if (data === undefined) {
          response = Response.json({ message: "Not Found" }, { status: 404 });
        } else {
          const text = JSON.stringify(data);
          const etag = `"${Bun.hash(text).toString(16)}"`;
          response =
            request.headers.get("if-none-match") === etag
              ? new Response(null, { status: 304, headers: { etag } })
              : new Response(text, { headers: { "content-type": "application/json", etag } });
        }
      }
      requests.push({
        method: request.method,
        path: url.pathname + url.search,
        headers: request.headers,
        body,
        status: response.status,
      });
      return response;
    },
  });

  return {
    url: `http://127.0.0.1:${server.port}`,
    requests,
    stop: () => server.stop(true),
  };
}
