// GraphQL batching for the per-PR and per-commit lookups that REST answers one
// request at a time. An item is only returned when the answer is equivalent to
// REST; anything missing from the result is the caller's cue to ask REST.

import { getGitHubToken, githubGraphql, type GraphqlError } from "./github-http.ts";
import { asGitHubApiError, warnOnError } from "./retry.ts";

export const PR_BATCH_SIZE = 20;
const COMMIT_BATCH_SIZE = 50;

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

export interface BatchedPullRequest {
  stats: PrSize;
  /** Absent when the PR has more commits than one page holds. */
  commits?: RestPrCommit[];
}

/** Shaped like an entry of `GET /commits/{sha}/pulls`. */
export interface CommitPull {
  number: number;
  title: string;
  state: string;
  merged_at: string | null;
  created_at: string;
  user: { login: string } | null;
  /** The PR's size, which the batched query returns and REST does not. */
  stats?: PrSize;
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

/** Size and commits for up to `PR_BATCH_SIZE` pull requests in one request. */
export async function batchPullRequests(
  repo: string,
  numbers: number[],
): Promise<Map<number, BatchedPullRequest>> {
  type Node = PrSize & {
    commits: {
      pageInfo: { hasNextPage: boolean };
      nodes: Array<{
        commit: {
          oid: string;
          author: { name: string | null; email: string | null; user: { login: string } | null };
        };
      }>;
    };
  };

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
    const node = resolved.get(`p${n}`) as Node | undefined;
    if (!node) continue;
    result.set(n, {
      stats: {
        additions: node.additions,
        deletions: node.deletions,
        changedFiles: node.changedFiles,
      },
      commits: node.commits.pageInfo.hasNextPage
        ? undefined
        : node.commits.nodes.map(({ commit }) => ({
            sha: commit.oid,
            author: commit.author.user,
            commit: {
              author: { name: commit.author.name ?? "", email: commit.author.email ?? undefined },
            },
          })),
    });
  }
  return result;
}

/**
 * The pull request behind each commit. Commits linked to several PRs, or to a
 * PR in another repository, are left to REST so its choice of PR stands.
 */
export async function batchCommitPulls(
  repo: string,
  shas: string[],
): Promise<Map<string, CommitPull[]>> {
  type Node = {
    associatedPullRequests?: {
      nodes: Array<
        PrSize & {
          number: number;
          title: string;
          state: "OPEN" | "CLOSED" | "MERGED";
          mergedAt: string | null;
          createdAt: string;
          author: { login: string } | null;
          repository: { nameWithOwner: string };
        }
      >;
    } | null;
  };

  const result = new Map<string, CommitPull[]>();
  const wanted = shas.filter((sha) => /^[0-9a-f]{7,64}$/i.test(sha));

  for (let start = 0; start < wanted.length; start += COMMIT_BATCH_SIZE) {
    const chunk = wanted.slice(start, start + COMMIT_BATCH_SIZE);
    const resolved = await queryRepository(
      repo,
      new Map(
        chunk.map((sha, i) => [
          `c${i}`,
          `object(oid: "${sha}") { ... on Commit { associatedPullRequests(first: 2) { nodes { number title state mergedAt createdAt additions deletions changedFiles author { login } repository { nameWithOwner } } } } }`,
        ]),
      ),
    );
    // Nothing resolved means GraphQL is not answering; stop asking it.
    if (resolved.size === 0) break;

    chunk.forEach((sha, i) => {
      const nodes = (resolved.get(`c${i}`) as Node | undefined)?.associatedPullRequests?.nodes;
      if (!nodes || nodes.length > 1) return;
      if (nodes.some((pr) => pr.repository.nameWithOwner.toLowerCase() !== repo.toLowerCase())) {
        return;
      }
      result.set(
        sha,
        nodes.map((pr) => ({
          number: pr.number,
          title: pr.title,
          state: pr.state === "OPEN" ? "open" : "closed",
          merged_at: pr.mergedAt,
          created_at: pr.createdAt,
          user: pr.author,
          stats: {
            additions: pr.additions,
            deletions: pr.deletions,
            changedFiles: pr.changedFiles,
          },
        })),
      );
    });
  }
  return result;
}
