// Native GitHub transport: one token per process, pooled fetch and ETag
// revalidation. `gh` stays the source of the token, and the whole transport
// when no token can be had (see github.ts).

import { and, eq } from "drizzle-orm";
import { getCacheDb, getDb } from "./cache.ts";
import * as schema from "../db/schema.ts";
import {
  GitHubApiError,
  abortableSleep,
  parseJsonStrict,
  warnOnError,
  withRetry,
} from "./retry.ts";

const API_ORIGIN = "https://api.github.com";
const API_VERSION = "2022-11-28";
const REQUEST_TIMEOUT_MS = 180_000;
const TOKEN_TIMEOUT_MS = 10_000;
const MAX_CONCURRENT_REQUESTS = 8;
/** Longest server-requested pause we sit through before giving up. */
const MAX_PAUSE_MS = 60_000;
/** GitHub asks for at least a minute when a limit comes without timing. */
const UNTIMED_LIMIT_PAUSE_MS = 60_000;
const MAX_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
/** 50,000 items at 100 a page; anything past it is a pagination fault. */
const MAX_PAGES = 500;
const MAX_CACHED_BODY_CHARS = 2_000_000;

/** Stands for "whatever account `gh` is using" when there is no token. */
export const GH_CLI_CREDENTIAL = "gh";

export interface GraphqlError {
  type?: string;
  message: string;
  path?: Array<string | number>;
}

/** Where requests go and which token goes with them. The two never mix. */
interface Transport {
  origin: string;
  token: () => string | null | Promise<string | null>;
}

const github: Transport = { origin: API_ORIGIN, token: resolveToken };
let transport = github;

let tokenPromise: Promise<string | null> | null = null;
let pausedUntil = 0;
let untimedLimitPauseMs = UNTIMED_LIMIT_PAUSE_MS;
let retryBaseDelayMs = 2000;
let activeRequests = 0;
const waitingForSlot: Array<() => void> = [];

/**
 * Point the transport at a local stub. The stub's token source replaces the
 * real one, so a GitHub token can never reach it. Nothing in the app calls
 * this, and no setting or environment variable can.
 */
export function __useGitHubStubForTests(stub: Transport): void {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(stub.origin)) {
    throw new Error(`GitHub stub must be on 127.0.0.1, not ${stub.origin}`);
  }
  transport = stub;
  tokenPromise = null;
}

export function __resetGitHubHttpForTests(
  options: { retryBaseDelayMs?: number; untimedLimitPauseMs?: number } = {},
): void {
  transport = github;
  tokenPromise = null;
  pausedUntil = 0;
  pooledFetch = createPooledFetch();
  retryBaseDelayMs = options.retryBaseDelayMs ?? 2000;
  untimedLimitPauseMs = options.untimedLimitPauseMs ?? UNTIMED_LIMIT_PAUSE_MS;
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
    const pending: Promise<string | null> = Promise.resolve(transport.token()).then((token) => {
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

/** A non-secret tag for whatever a response or a username was fetched with. */
function fingerprint(token: string): string {
  return new Bun.CryptoHasher("sha256").update(token).digest("hex").slice(0, 16);
}

export async function getGitHubCredential(): Promise<string> {
  const token = await getGitHubToken();
  return token ? fingerprint(token) : GH_CLI_CREDENTIAL;
}

// ── Sending ──

async function acquireSlot(signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (activeRequests < MAX_CONCURRENT_REQUESTS) {
    activeRequests++;
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const grant = () => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    };
    const onAbort = () => {
      waitingForSlot.splice(waitingForSlot.indexOf(grant), 1);
      reject(signal!.reason);
    };
    waitingForSlot.push(grant);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function releaseSlot(): void {
  // A waiting request takes the slot over, so the count stays put.
  const next = waitingForSlot.shift();
  if (next) next();
  else activeRequests--;
}

/** The shared deadline can move while we sleep, so check it again after. */
async function waitOutPause(signal?: AbortSignal): Promise<void> {
  let wait: number;
  while ((wait = pausedUntil - Date.now()) > 0) await abortableSleep(wait, signal);
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/**
 * How Bun reports that HTTP/2 could not be negotiated. A server that rejects
 * the offer outright, as an intercepting proxy may, shows up as a different
 * handshake failure in each Bun release.
 */
const NEGOTIATION_FAILURES = new Set([
  "HTTP2Unsupported",
  "ConnectionRefused", // 1.3
  "UNKNOWN_CERTIFICATE_VERIFICATION_ERROR", // 1.4
  "EPROTO", // 1.5
]);

// ConnectionRefused can also be a transient outage, so fall back for the single
// request without permanently pinning the origin to HTTP/1.1.
const PIN_HTTP1_FAILURES = new Set([
  "HTTP2Unsupported",
  "UNKNOWN_CERTIFICATE_VERIFICATION_ERROR",
  "EPROTO",
]);

/**
 * Fetch over HTTP/2, dropping to HTTP/1.1 for an origin that cannot negotiate
 * it. An origin is only written off once HTTP/1.1 gets through on an explicit
 * protocol/TLS negotiation error. Other failures pass straight through.
 */
export function createPooledFetch(doFetch: Fetch = (url, init) => fetch(url, init)): Fetch {
  const http1Origins = new Set<string>();
  const speak = (url: string, init: RequestInit, protocol: "http2" | "http1.1") =>
    doFetch(url, { ...init, protocol } as RequestInit);

  return async (url, init) => {
    if (!url.startsWith("https:")) return doFetch(url, init);
    const { origin } = new URL(url);
    if (http1Origins.has(origin)) return speak(url, init, "http1.1");
    try {
      return await speak(url, init, "http2");
    } catch (err) {
      const code = (err as { code?: string }).code ?? "";
      if (!NEGOTIATION_FAILURES.has(code)) throw err;
      const response = await speak(url, init, "http1.1");
      if (PIN_HTTP1_FAILURES.has(code)) http1Origins.add(origin);
      return response;
    }
  };
}

let pooledFetch = createPooledFetch();

interface RawResponse {
  status: number;
  headers: Headers;
  text: string;
  finalUrl: string;
}

interface SendOptions {
  endpoint: string;
  body?: string;
  etag?: string;
  signal?: AbortSignal;
}

/**
 * One exchange, following redirects by hand so that the token is only ever
 * attached to the API origin it belongs to.
 */
async function send(url: string, token: string, options: SendOptions): Promise<RawResponse> {
  const { endpoint, body, etag, signal } = options;
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    Authorization: `Bearer ${token}`,
    "User-Agent": "shiplog",
    "X-GitHub-Api-Version": API_VERSION,
  };
  if (etag) headers["If-None-Match"] = etag;

  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const refuse = (why: string) => new GitHubApiError("other", `${why} (${endpoint})`, endpoint);

  let target = url;
  for (let redirects = 0; ; redirects++) {
    const { origin } = new URL(target);
    if (origin !== transport.origin) throw refuse(`Refusing to send credentials to ${origin}`);
    // Re-check shared pause before every hop, including redirects.
    await waitOutPause(signal);

    let response: Response;
    let text: string;
    try {
      response = await pooledFetch(target, {
        method: body === undefined ? "GET" : "POST",
        headers,
        body,
        redirect: "manual",
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
      text = await response.text();
    } catch {
      signal?.throwIfAborted();
      throw new GitHubApiError(
        "network",
        timeout.aborted
          ? `GitHub ${endpoint} timed out after ${REQUEST_TIMEOUT_MS / 1000}s`
          : "Network error: could not reach GitHub. Check your internet connection.",
        endpoint,
      );
    }

    const location = response.headers.get("location");
    if (!REDIRECT_STATUSES.has(response.status) || location === null) {
      return { status: response.status, headers: response.headers, text, finalUrl: target };
    }
    if (redirects >= MAX_REDIRECTS) throw refuse("Too many redirects");
    // Only 307 and 308 keep the method and body.
    if (body !== undefined && response.status < 307) throw refuse("Refusing to redirect a POST");
    target = new URL(location, target).toString();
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

function rateLimitError({ headers }: RawResponse, endpoint: string): GitHubApiError {
  const retryAfter = headers.get("retry-after");
  const reset = headers.get("x-ratelimit-reset");
  const exhausted = headers.get("x-ratelimit-remaining") === "0";

  let waitMs = untimedLimitPauseMs;
  if (retryAfter !== null && Number.isFinite(Number(retryAfter))) {
    waitMs = Number(retryAfter) * 1000;
  } else if (exhausted && reset !== null) {
    waitMs = Math.max(0, Number(reset) * 1000 - Date.now());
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

// ── ETag cache ──
// A 304 costs no primary rate limit. Entries belong to the credential that
// fetched them, and cache trouble never fails a fetch.

type CacheEntry = typeof schema.httpCache.$inferSelect;

function readCached(url: string, credential: string): CacheEntry | undefined {
  try {
    const { httpCache } = schema;
    return getDb()
      .select()
      .from(httpCache)
      .where(and(eq(httpCache.url, url), eq(httpCache.credential, credential)))
      .get();
  } catch (err) {
    warnOnError("httpCache.read", err);
    return undefined;
  }
}

function writeCached(entry: Omit<CacheEntry, "updatedAt">): void {
  try {
    const values = { ...entry, updatedAt: Math.floor(Date.now() / 1000) };
    getCacheDb()
      .insert(schema.httpCache)
      .values(values)
      .onConflictDoUpdate({
        target: [schema.httpCache.url, schema.httpCache.credential],
        set: values,
      })
      .run();
  } catch (err) {
    warnOnError("httpCache.write", err);
  }
}

// ── Requests ──

interface RequestOptions {
  endpoint: string;
  body?: string;
  /** Send the stored ETag, if this credential has one for the URL. */
  revalidate: boolean;
  signal?: AbortSignal;
}

interface Answer extends RawResponse {
  credential: string;
  /** The entry whose ETag was sent, and so the body a 304 refers to. */
  cached?: CacheEntry;
}

async function attempt(url: string, token: string, options: RequestOptions): Promise<Answer> {
  await waitOutPause(options.signal);
  const credential = fingerprint(token);
  const cached = options.revalidate ? readCached(url, credential) : undefined;
  const response = await send(url, token, { ...options, etag: cached?.etag });
  return { ...response, credential, cached };
}

function request(url: string, options: RequestOptions): Promise<Answer> {
  const { endpoint, signal } = options;
  return withRetry(
    async () => {
      await acquireSlot(signal);
      try {
        const token = await getGitHubToken();
        if (!token) {
          throw new GitHubApiError(
            "auth",
            "GitHub authentication failed. Run `gh auth login` to fix.",
            endpoint,
          );
        }

        let answer = await attempt(url, token, options);
        if (answer.status === 401) {
          const fresh = await refreshToken(token);
          if (fresh && fresh !== token) answer = await attempt(url, fresh, options);
        }

        if (answer.status === 304 && answer.cached) return answer;
        if (answer.status >= 200 && answer.status < 300) return answer;
        throw classifyError(answer, endpoint);
      } finally {
        releaseSlot();
      }
    },
    {
      maxRetries: 3,
      baseDelay: retryBaseDelayMs,
      signal,
      onRetry: (count, error, delay) => {
        const wait = Math.max(delay, pausedUntil - Date.now());
        console.warn(`    Retry ${count}/3 in ${(wait / 1000).toFixed(1)}s: ${error.message}`);
      },
    },
  );
}

interface GetOptions {
  /** False for responses that are immutable and cached elsewhere. */
  cache?: boolean;
  signal?: AbortSignal;
}

interface Page {
  text: string;
  link: string | null;
  finalUrl: string;
  /** Fingerprint of the token that was answered. */
  credential: string;
}

/** Whether an unchanged page could now be followed by one we have not seen. */
function mayHaveNextPage(url: string, cached: CacheEntry): boolean {
  if (cached.link !== null) return true;
  const perPage = Number(new URL(url).searchParams.get("per_page") ?? 30);
  return (JSON.parse(cached.body) as unknown[]).length >= perPage;
}

async function getUrl(
  url: string,
  endpoint: string,
  options: GetOptions & { paginated: boolean; revalidate: boolean },
): Promise<Page> {
  const { cache = true, paginated, revalidate, signal } = options;
  const answer = await request(url, { endpoint, revalidate: cache && revalidate, signal });
  const { credential, cached, finalUrl } = answer;
  const link = answer.headers.get("link");

  if (answer.status === 304 && cached) {
    if (link === null) {
      // Without a Link header a 304 cannot say whether more pages exist now.
      if (paginated && mayHaveNextPage(finalUrl, cached)) {
        return getUrl(url, endpoint, { ...options, revalidate: false });
      }
      return { text: cached.body, link: cached.link, finalUrl, credential };
    }
    if (link !== cached.link) writeCached({ ...cached, link });
    return { text: cached.body, link, finalUrl, credential };
  }

  const etag = answer.headers.get("etag");
  if (cache && etag && answer.text.length <= MAX_CACHED_BODY_CHARS) {
    writeCached({ url, credential, etag, link, body: answer.text });
  }
  return { text: answer.text, link, finalUrl, credential };
}

function apiUrl(path: string): string {
  return new URL(path.replace(/^\//, ""), `${transport.origin}/`).toString();
}

/** GET one REST response. */
export function githubGet(path: string, endpoint: string, options: GetOptions = {}): Promise<Page> {
  return getUrl(apiUrl(path), endpoint, { ...options, paginated: false, revalidate: true });
}

/** GET a JSON array endpoint, following `Link: rel="next"` like `gh --paginate`. */
export async function githubGetAll<T>(
  path: string,
  endpoint: string,
  options: GetOptions = {},
): Promise<T[]> {
  const items: T[] = [];
  const visited = new Set<string>();
  let url = apiUrl(path);

  while (true) {
    visited.add(url);
    const page = await getUrl(url, endpoint, { ...options, paginated: true, revalidate: true });
    if (page.text.trim()) items.push(...parseJsonStrict<T[]>(page.text, endpoint));

    const next = page.link?.match(/<([^>]+)>;\s*rel="next"/)?.[1];
    if (!next) return items;
    url = new URL(next, page.finalUrl).toString();
    // Failing loudly beats returning a list that is silently short.
    if (visited.has(url)) {
      throw new GitHubApiError("other", `Pagination loops back to ${url}`, endpoint);
    }
    if (visited.size >= MAX_PAGES) {
      throw new GitHubApiError("other", `More than ${MAX_PAGES} pages (${endpoint})`, endpoint);
    }
  }
}

export async function githubGraphql<T>(
  query: string,
  variables: Record<string, string>,
  { signal }: { signal?: AbortSignal } = {},
): Promise<{ data?: T | null; errors?: GraphqlError[] }> {
  const answer = await request(apiUrl("graphql"), {
    endpoint: "POST /graphql",
    body: JSON.stringify({ query, variables }),
    revalidate: false,
    signal,
  });
  return parseJsonStrict(answer.text, "POST /graphql");
}
