// Native GitHub transport: one token per process, pooled fetch and ETag
// revalidation. `gh` stays the source of the token, and the whole transport
// when no token can be had (see github.ts).

import { eq } from "drizzle-orm";
import { getCacheDb, getDb } from "./cache.ts";
import * as schema from "../db/schema.ts";
import { GitHubApiError, parseJsonStrict, warnOnError, withRetry } from "./retry.ts";

const DEFAULT_API_URL = "https://api.github.com";
const API_VERSION = "2022-11-28";
const REQUEST_TIMEOUT_MS = 180_000;
const TOKEN_TIMEOUT_MS = 10_000;
const MAX_CONCURRENT_REQUESTS = 8;
/** Longest server-requested pause we sit through before giving up. */
const MAX_PAUSE_MS = 60_000;
const MAX_CACHED_BODY_CHARS = 2_000_000;

export interface GraphqlError {
  type?: string;
  message: string;
  path?: Array<string | number>;
}

let tokenPromise: Promise<string | null> | null = null;
let pausedUntil = 0;
let http2Unavailable = false;
let retryBaseDelayMs = 2000;
let activeRequests = 0;
const waitingForSlot: Array<() => void> = [];

export function __resetGitHubHttpForTests(options: { retryBaseDelayMs?: number } = {}): void {
  tokenPromise = null;
  pausedUntil = 0;
  http2Unavailable = false;
  retryBaseDelayMs = options.retryBaseDelayMs ?? 2000;
}

/**
 * Loopback-only override so tests and benchmarks can point at a stub. Bun loads
 * `.env` from the working directory, so a wider override would let any checkout
 * redirect the token.
 */
function apiBaseUrl(): string {
  const override = process.env.SHIPLOG_GITHUB_API_URL;
  if (override && /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/.test(override)) {
    return override;
  }
  return DEFAULT_API_URL;
}

async function resolveToken(): Promise<string | null> {
  // Enterprise hosts stay on `gh`, which knows their API roots and tokens.
  const host = process.env.GH_HOST;
  if (host && host !== "github.com") return null;

  // Same precedence as `gh` itself.
  const fromEnv = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (fromEnv) return fromEnv;

  try {
    const proc = Bun.spawn(["gh", "auth", "token", "--hostname", "github.com"], {
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
      env: process.env,
      timeout: TOKEN_TIMEOUT_MS,
    });
    const token = (await new Response(proc.stdout).text()).trim();
    return (await proc.exited) === 0 && token ? token : null;
  } catch {
    return null;
  }
}

/**
 * The cached GitHub token, or null when requests must go through `gh`.
 * Failures are not cached, so a later `gh auth login` takes effect.
 */
export function getGitHubToken(): Promise<string | null> {
  if (!tokenPromise) {
    const pending: Promise<string | null> = resolveToken().then((token) => {
      if (!token && tokenPromise === pending) tokenPromise = null;
      return token;
    });
    tokenPromise = pending;
  }
  return tokenPromise;
}

/** Drop `stale` from the cache and resolve again. Concurrent 401s resolve once. */
async function refreshToken(stale: string): Promise<string | null> {
  const cached = tokenPromise;
  if (cached && (await cached) === stale && tokenPromise === cached) tokenPromise = null;
  return getGitHubToken();
}

async function withRequestSlot<T>(fn: () => Promise<T>): Promise<T> {
  if (activeRequests >= MAX_CONCURRENT_REQUESTS) {
    // The finishing request hands its slot over, so the count stays put.
    await new Promise<void>((resolve) => waitingForSlot.push(resolve));
  } else {
    activeRequests++;
  }
  try {
    return await fn();
  } finally {
    const next = waitingForSlot.shift();
    if (next) next();
    else activeRequests--;
  }
}

/** Fetch over HTTP/2 where the server and network allow it, else HTTP/1.1. */
async function pooledFetch(url: string, init: RequestInit): Promise<Response> {
  if (http2Unavailable || !url.startsWith("https:")) return fetch(url, init);
  try {
    return await fetch(url, { ...init, protocol: "http2" } as RequestInit);
  } catch (err) {
    if (init.signal?.aborted) throw err;
    const response = await fetch(url, init);
    // HTTP/1.1 worked where HTTP/2 just failed, so stay on it.
    http2Unavailable = true;
    return response;
  }
}

interface RawResponse {
  status: number;
  headers: Headers;
  text: string;
}

interface RequestOptions {
  endpoint: string;
  etag?: string;
  body?: string;
}

async function send(url: string, token: string, options: RequestOptions): Promise<RawResponse> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "User-Agent": "shiplog",
    "X-GitHub-Api-Version": API_VERSION,
  };
  if (options.etag) headers["If-None-Match"] = options.etag;

  const signal = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  try {
    const response = await pooledFetch(url, {
      method: options.body === undefined ? "GET" : "POST",
      headers,
      body: options.body,
      signal,
    });
    return { status: response.status, headers: response.headers, text: await response.text() };
  } catch {
    throw new GitHubApiError(
      "network",
      signal.aborted
        ? `GitHub ${options.endpoint} timed out after ${REQUEST_TIMEOUT_MS / 1000}s`
        : "Network error: could not reach GitHub. Check your internet connection.",
      options.endpoint,
    );
  }
}

function errorMessage(text: string): string {
  try {
    const body = JSON.parse(text) as { message?: string };
    if (body.message) return body.message;
  } catch {
    // Proxies and outages answer with HTML; fall through to the raw text.
  }
  return text.slice(0, 200).trim() || "Unknown error";
}

function rateLimitError(
  { headers }: RawResponse,
  endpoint: string,
): GitHubApiError {
  const retryAfter = headers.get("retry-after");
  const reset = headers.get("x-ratelimit-reset");
  const exhausted = headers.get("x-ratelimit-remaining") === "0";

  let waitMs: number | null = null;
  if (retryAfter !== null && Number.isFinite(Number(retryAfter))) {
    waitMs = Number(retryAfter) * 1000;
  } else if (exhausted && reset !== null) {
    waitMs = Math.max(0, Number(reset) * 1000 - Date.now());
  }

  // A secondary limit without timing: ordinary backoff is all we can do.
  if (waitMs === null) {
    return new GitHubApiError("rate-limit", "GitHub API rate limit exceeded", endpoint);
  }

  if (waitMs <= MAX_PAUSE_MS) {
    pausedUntil = Math.max(pausedUntil, Date.now() + waitMs);
    return new GitHubApiError("rate-limit", "GitHub API rate limit exceeded", endpoint);
  }

  const resetAt = new Date(Date.now() + waitMs).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
  });
  const limit = headers.get("x-ratelimit-limit");
  return new GitHubApiError(
    "rate-limit",
    `GitHub API rate limit exceeded${exhausted && limit ? ` (0/${limit} remaining)` : ""}. Resets at ${resetAt} (~${Math.ceil(waitMs / 60_000)}m).`,
    endpoint,
    false,
  );
}

function classifyError(response: RawResponse, endpoint: string): GitHubApiError {
  const { status, headers } = response;
  const message = errorMessage(response.text);

  const rateLimited =
    status === 429 ||
    (status === 403 &&
      (headers.get("x-ratelimit-remaining") === "0" ||
        headers.has("retry-after") ||
        /rate limit|abuse detection/i.test(message)));
  if (rateLimited) return rateLimitError(response, endpoint);

  if (status === 401) {
    return new GitHubApiError(
      "auth",
      "GitHub authentication failed. Run `gh auth login` to fix.",
      endpoint,
    );
  }
  if (status === 404) {
    return new GitHubApiError("not-found", `GitHub API 404: ${endpoint}`, endpoint);
  }
  // Server errors are worth retrying, but stay per-request ("other") so one
  // broken resource does not abort the whole sync.
  return new GitHubApiError(
    "other",
    `GitHub ${endpoint} failed (HTTP ${status}): ${message}`,
    endpoint,
    status >= 500,
  );
}

function request(url: string, options: RequestOptions): Promise<RawResponse> {
  return withRetry(
    () =>
      withRequestSlot(async () => {
        const wait = pausedUntil - Date.now();
        if (wait > 0) await Bun.sleep(wait);

        const token = await getGitHubToken();
        if (!token) {
          throw new GitHubApiError(
            "auth",
            "GitHub authentication failed. Run `gh auth login` to fix.",
            options.endpoint,
          );
        }

        let response = await send(url, token, options);
        if (response.status === 401) {
          const fresh = await refreshToken(token);
          if (fresh && fresh !== token) response = await send(url, fresh, options);
        }

        if (response.status === 304 && options.etag) return response;
        if (response.status >= 200 && response.status < 300) return response;
        throw classifyError(response, options.endpoint);
      }),
    {
      maxRetries: 3,
      baseDelay: retryBaseDelayMs,
      onRetry: (attempt, error, delay) => {
        console.warn(`    Retry ${attempt}/3 in ${(delay / 1000).toFixed(1)}s: ${error.message}`);
      },
    },
  );
}

// ── ETag cache ──
// A 304 costs no primary rate limit. Cache trouble never fails a fetch.

function readCached(url: string) {
  try {
    return getDb().select().from(schema.httpCache).where(eq(schema.httpCache.url, url)).get();
  } catch (err) {
    warnOnError("httpCache.read", err);
    return undefined;
  }
}

function writeCached(url: string, etag: string, link: string | null, body: string): void {
  try {
    const values = { url, etag, link, body, updatedAt: Math.floor(Date.now() / 1000) };
    getCacheDb()
      .insert(schema.httpCache)
      .values(values)
      .onConflictDoUpdate({ target: schema.httpCache.url, set: values })
      .run();
  } catch (err) {
    warnOnError("httpCache.write", err);
  }
}

/**
 * GET a REST path. `cache: false` skips ETag storage for responses that are
 * immutable and cached elsewhere (commit details).
 */
export async function githubGet(
  path: string,
  endpoint: string,
  { cache = true }: { cache?: boolean } = {},
): Promise<{ text: string; link: string | null }> {
  const base = apiBaseUrl();
  const url = new URL(path.replace(/^\//, ""), `${base}/`).toString();
  return getUrl(url, endpoint, cache);
}

async function getUrl(url: string, endpoint: string, cache: boolean) {
  const cached = cache ? readCached(url) : undefined;
  const response = await request(url, { endpoint, etag: cached?.etag });
  if (response.status === 304 && cached) {
    // The body is unchanged, but a later page may have appeared since.
    return { text: cached.body, link: response.headers.get("link") ?? cached.link };
  }

  const etag = response.headers.get("etag");
  const link = response.headers.get("link");
  if (cache && etag && response.text.length <= MAX_CACHED_BODY_CHARS) {
    writeCached(url, etag, link, response.text);
  }
  return { text: response.text, link };
}

/** GET a JSON array endpoint, following `Link: rel="next"` like `gh --paginate`. */
export async function githubGetAll<T>(path: string, endpoint: string): Promise<T[]> {
  const origin = new URL(apiBaseUrl()).origin;
  const items: T[] = [];
  let page = await githubGet(path, endpoint);

  while (true) {
    if (page.text.trim()) items.push(...parseJsonStrict<T[]>(page.text, endpoint));

    const next = page.link?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
    if (!next) return items;
    // The token only ever goes to the API it was meant for.
    if (new URL(next).origin !== origin) {
      throw new GitHubApiError("other", `Refusing to follow pagination to ${next}`, endpoint);
    }
    page = await getUrl(next, endpoint, true);
  }
}

export async function githubGraphql<T>(
  query: string,
  variables: Record<string, string>,
): Promise<{ data?: T | null; errors?: GraphqlError[] }> {
  const response = await request(`${apiBaseUrl()}/graphql`, {
    endpoint: "POST /graphql",
    body: JSON.stringify({ query, variables }),
  });
  return parseJsonStrict(response.text, "POST /graphql");
}
