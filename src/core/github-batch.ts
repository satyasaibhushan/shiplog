// GraphQL batching for the per-PR lookups that REST answers one request at a
// time. An item is only returned when the answer is equivalent to REST; anything
// missing from the result is the caller's cue to ask REST. Which PR a commit
// belongs to stays with REST: GraphQL answers that differently off the default
// branch.

import { getGitHubToken, githubGraphql, type GraphqlError } from "./github-http.ts";
import { asGitHubApiError, warnOnError } from "./retry.ts";

export const PR_BATCH_SIZE = 20;

interface PrSize {
  additions: number;
  deletions: number;
  changedFiles: number;
}

/** Shaped like an entry of `GET /pulls/{n}/commits`. */
export interface RestPrCommit {
  sha: string;
  author: { login: string } | null;
  commit: { author: { name: string; email?: string } };
}

/** Either half may be absent, and is then asked of REST on its own. */
export interface BatchedPullRequest {
  stats?: PrSize;
  commits?: RestPrCommit[];
}

/**
 * Query `repository { <alias>: <field> ... }` and return the aliases that
 * resolved without errors. GraphQL problems (its own quota, a token without
 * GraphQL access, timeouts) leave REST to answer; only bad credentials abort.
 */
async function queryRepository(
  repo: string,
  fields: Map<string, string>,
): Promise<Map<string, unknown>> {
  const [owner, name, ...rest] = repo.split("/");
  const resolved = new Map<string, unknown>();
  if (fields.size === 0 || !owner || !name || rest.length > 0) return resolved;
  if (!(await getGitHubToken())) return resolved;

  const selections = [...fields].map(([alias, field]) => `${alias}: ${field}`).join("\n");
  const query = `query($owner: String!, $name: String!) {
repository(owner: $owner, name: $name) {
${selections}
}
}`;

  let data: { repository?: Record<string, unknown> | null } | null | undefined;
  let errors: GraphqlError[];
  try {
    const response = await githubGraphql<{ repository?: Record<string, unknown> | null }>(query, {
      owner,
      name,
    });
    data = response.data;
    errors = response.errors ?? [];
  } catch (err) {
    if (asGitHubApiError(err)?.kind === "auth") throw err;
    warnOnError(`graphql[${repo}]`, err);
    return resolved;
  }

  // An error that names no alias could concern any of them.
  if (errors.some((e) => e.path?.[1] === undefined)) {
    warnOnError(`graphql[${repo}]`, errors[0]?.message);
    return resolved;
  }
  const failed = new Set(errors.map((e) => e.path![1]));
  for (const alias of fields.keys()) {
    const value = data?.repository?.[alias];
    if (value && !failed.has(alias)) resolved.set(alias, value);
  }
  return resolved;
}

type CommitNode = {
  commit: {
    oid: string;
    author: {
      name: string | null;
      email: string | null;
      user: { login: string } | null;
    } | null;
  } | null;
} | null;

type PullRequestNode = {
  additions: number | null;
  deletions: number | null;
  changedFiles: number | null;
  commits: { pageInfo: { hasNextPage: boolean }; nodes: CommitNode[] | null } | null;
};

/** The commits in REST's shape, or undefined when REST has to be asked. */
function toRestCommits(commits: PullRequestNode["commits"]): RestPrCommit[] | undefined {
  if (!commits?.nodes || commits.pageInfo.hasNextPage) return undefined;
  const rest: RestPrCommit[] = [];
  for (const node of commits.nodes) {
    const commit = node?.commit;
    if (!commit?.author) return undefined;
    rest.push({
      sha: commit.oid,
      author: commit.author.user,
      commit: {
        author: { name: commit.author.name ?? "", email: commit.author.email ?? undefined },
      },
    });
  }
  return rest;
}

/** Size and commits for up to `PR_BATCH_SIZE` pull requests in one request. */
export async function batchPullRequests(
  repo: string,
  numbers: number[],
): Promise<Map<number, BatchedPullRequest>> {
  const wanted = numbers.filter((n) => Number.isSafeInteger(n)).slice(0, PR_BATCH_SIZE);
  const resolved = await queryRepository(
    repo,
    new Map(
      wanted.map((n) => [
        `p${n}`,
        `pullRequest(number: ${n}) { additions deletions changedFiles commits(first: 100) { pageInfo { hasNextPage } nodes { commit { oid author { name email user { login } } } } } }`,
      ]),
    ),
  );

  const result = new Map<number, BatchedPullRequest>();
  for (const n of wanted) {
    const node = resolved.get(`p${n}`) as PullRequestNode | undefined;
    if (!node) continue;
    const { additions, deletions, changedFiles } = node;
    result.set(n, {
      stats:
        additions != null && deletions != null && changedFiles != null
          ? { additions, deletions, changedFiles }
          : undefined,
      commits: toRestCommits(node.commits),
    });
  }
  return result;
}
