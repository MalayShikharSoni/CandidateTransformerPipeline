import type { RawFact } from "../schemas/raw-fact.js";
import type { CachedResponse, ResponseCache } from "./github-cache.js";
import type { SourceWarning } from "./warnings.js";

export type { SourceWarning } from "./warnings.js";

/** Base URL of GitHub's REST endpoint for user profiles. */
const GITHUB_USER_API = "https://api.github.com/users";

/** Longest we will pause for a rate-limit retry. Longer waits are reported, not waited out. */
const MAX_RETRY_WAIT_MS = 60_000;

/**
 * What one GitHub lookup returns: facts from the profile and repos, warnings, and how many answers
 * came from the cache.
 */
export interface GitHubAdapterResult {
  facts: RawFact[];
  warnings: SourceWarning[];
  /** How many of this user's calls (0–2) GitHub answered with 304 Not Modified. */
  cacheHits: number;
}

/** The fetch function to call GitHub with. Tests pass a fake one. */
export type FetchFn = typeof fetch;
/** Waits `ms` milliseconds. Tests pass one that returns at once. */
export type SleepFn = (ms: number) => Promise<void>;

/**
 * Shared by every GitHub call in one run. GitHub sends the remaining hourly
 * budget on each response; once it hits 0, later calls are skipped instead of
 * being sent and failing one by one.
 */
export class RateLimitState {
  remaining: number | null = null;
  resetAt: Date | null = null;

  /** Reads GitHub's rate-limit headers from a response and remembers the budget left. */
  update(headers: Headers): void {
    const remaining = Number(headers.get("x-ratelimit-remaining") ?? Number.NaN);
    const reset = Number(headers.get("x-ratelimit-reset") ?? Number.NaN);
    if (Number.isNaN(remaining) || Number.isNaN(reset)) {
      return;
    }

    const resetAt = new Date(reset * 1000);
    const sameWindow = this.resetAt?.getTime() === resetAt.getTime();

    // Responses from parallel calls can arrive out of order, so within one
    // window keep the lowest count seen rather than the latest one.
    this.remaining =
      sameWindow && this.remaining !== null
        ? Math.min(this.remaining, remaining)
        : remaining;
    this.resetAt = resetAt;
  }

  /** true when the hourly budget is used up and has not reset yet. */
  isExhausted(now: number = Date.now()): boolean {
    return (
      this.remaining === 0 &&
      this.resetAt !== null &&
      this.resetAt.getTime() > now
    );
  }
}

/** Options for one GitHub lookup. Everything is optional; tests use them to inject fakes. */
export interface ReadGitHubFactsOptions {
  fetch?: FetchFn;
  token?: string;
  /** Source-local bundle id for this API call. Defaults to 0. */
  callIndex?: number;
  /** Pass one instance to every call in a run so they share the budget. */
  rateLimit?: RateLimitState;
  /** Injected in tests so retries don't really wait. */
  sleep?: SleepFn;
  /** Optional ETag cache; see github-cache.ts. */
  cache?: ResponseCache;
}

/** The parts of GitHub's user profile response that become facts. */
interface GitHubUserProfile {
  name?: string | null;
  bio?: string | null;
  html_url?: string | null;
  blog?: string | null;
  location?: string | null;
  email?: string | null;
}

/** The part of a GitHub repo that is used: its main language, which becomes a skill. */
interface GitHubRepo {
  language?: string | null;
}

/** Everything one GitHub call needs, built once per lookup. */
interface CallContext {
  fetchFn: FetchFn;
  headers: Record<string, string>;
  rateLimit: RateLimitState;
  sleep: SleepFn;
  cache?: ResponseCache;
}

/**
 * The outcome of one GitHub call: the parsed body (and whether it came from the cache) or the
 * reason it failed.
 */
type CallResult =
  | { ok: true; body: unknown; fromCache: boolean }
  | { ok: false; reason: string };

/** The real sleep, used outside tests. */
const defaultSleep: SleepFn = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

/** Trims a profile value. Empty or null becomes undefined, so it produces no fact. */
function nonEmpty(value: string | null | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * The GitHub token to use: the one passed in, else GITHUB_TOKEN or GH_TOKEN from the environment.
 * Blank means none.
 */
export function resolveToken(options?: ReadGitHubFactsOptions): string | undefined {
  if (options?.token !== undefined) {
    const trimmed = options.token.trim();
    return trimmed === "" ? undefined : trimmed;
  }
  const fromEnv = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  const trimmed = fromEnv?.trim();
  return trimmed === "" ? undefined : trimmed;
}

/** Request headers for the GitHub API, with the token when there is one. */
function buildGitHubHeaders(token?: string): Record<string, string> {
  const headers: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "User-Agent": "candidate-data-transformer",
    "X-GitHub-Api-Version": "2022-11-28",
  };

  if (token !== undefined) {
    headers.Authorization = `Bearer ${token}`;
  }

  return headers;
}

/**
 * true when GitHub refused a request because of its rate limit (429, or 403 with no budget left).
 */
function isRateLimited(response: Response): boolean {
  if (response.status === 429) {
    return true;
  }
  return (
    response.status === 403 &&
    (response.headers.get("x-ratelimit-remaining") === "0" ||
      response.headers.has("retry-after"))
  );
}

/** How long GitHub asked us to wait before retrying, or null if this isn't a rate limit. */
function retryWaitMs(response: Response, now: number = Date.now()): number | null {
  if (!isRateLimited(response)) {
    return null;
  }

  const retryAfter = Number(response.headers.get("retry-after") ?? Number.NaN);
  if (!Number.isNaN(retryAfter)) {
    return retryAfter * 1000;
  }

  const reset = Number(response.headers.get("x-ratelimit-reset") ?? Number.NaN);
  if (!Number.isNaN(reset)) {
    return Math.max(0, reset * 1000 - now);
  }

  return null;
}

/**
 * Turns a failed GitHub response into a message a person can act on (bad token, rate limit, no such
 * user...).
 */
function describeFailure(response: Response, rateLimit: RateLimitState): string {
  const status = response.status;

  if (status === 401) {
    return "GitHub rejected the token (HTTP 401). Check GITHUB_TOKEN in .env.";
  }
  if (isRateLimited(response)) {
    const resetText =
      rateLimit.resetAt !== null ? `; resets at ${rateLimit.resetAt.toISOString()}` : "";
    return `GitHub rate limit reached (HTTP ${status})${resetText}.`;
  }
  if (status === 403) {
    return "GitHub refused the request (HTTP 403).";
  }
  if (status === 404) {
    return "GitHub user not found (HTTP 404).";
  }
  return `GitHub returned HTTP ${status}.`;
}

/**
 * Sends one GET. With a cached copy it asks GitHub to answer 304 if nothing changed. Network errors
 * are returned, not thrown.
 */
async function sendOnce(
  url: string,
  ctx: CallContext,
  cached: CachedResponse | undefined,
): Promise<{ response: Response; body: string } | { error: string }> {
  // With a cached copy, ask GitHub "only send it if it changed since this ETag".
  const headers =
    cached !== undefined ? { ...ctx.headers, "If-None-Match": cached.etag } : ctx.headers;
  try {
    const response = await ctx.fetchFn(url, { headers });
    ctx.rateLimit.update(response.headers);
    const body = await response.text();
    return { response, body };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { error: `Network error calling GitHub: ${message}` };
  }
}

/** One GET to GitHub, with at most one retry when GitHub asks us to slow down. */
async function callGitHub(url: string, ctx: CallContext): Promise<CallResult> {
  if (ctx.rateLimit.isExhausted()) {
    const resetAt = ctx.rateLimit.resetAt?.toISOString() ?? "unknown";
    return {
      ok: false,
      reason: `Skipped: GitHub rate limit used up until ${resetAt}.`,
    };
  }

  const cached = await ctx.cache?.get(url);

  let attempt = await sendOnce(url, ctx, cached);
  if ("error" in attempt) {
    return { ok: false, reason: attempt.error };
  }

  const waitMs = retryWaitMs(attempt.response);
  if (waitMs !== null && waitMs <= MAX_RETRY_WAIT_MS) {
    await ctx.sleep(waitMs);
    attempt = await sendOnce(url, ctx, cached);
    if ("error" in attempt) {
      return { ok: false, reason: attempt.error };
    }
  }

  // 304 Not Modified: our cached copy is still current.
  const notModified = attempt.response.status === 304 && cached !== undefined;
  if (!attempt.response.ok && !notModified) {
    return { ok: false, reason: describeFailure(attempt.response, ctx.rateLimit) };
  }

  const bodyText = notModified ? cached.body : attempt.body;
  let body: unknown;
  try {
    body = JSON.parse(bodyText);
  } catch {
    return { ok: false, reason: "GitHub response was not valid JSON." };
  }

  const etag = attempt.response.headers.get("etag");
  if (!notModified && etag !== null && ctx.cache !== undefined) {
    await ctx.cache.set(url, { etag, body: bodyText });
  }

  return { ok: true, body, fromCache: notModified };
}

/**
 * Turns a GitHub profile into raw facts: name, bio as headline, profile URL, blog, location and
 * public email.
 */
function profileToFacts(profile: GitHubUserProfile, rowIndex: number): RawFact[] {
  const facts: RawFact[] = [];

  const fieldMap: Array<[keyof GitHubUserProfile, string]> = [
    ["name", "full_name"],
    ["bio", "headline"],
    ["html_url", "links.github"],
    ["blog", "links.portfolio"],
    ["location", "location.raw"],
    ["email", "emails"],
  ];

  for (const [githubField, canonicalField] of fieldMap) {
    const value = nonEmpty(profile[githubField]);
    if (value === undefined) {
      continue;
    }
    facts.push({
      field: canonicalField,
      rawValue: value,
      source: "github",
      sourceMethod: `github_field:${githubField}`,
      rowIndex,
    });
  }

  return facts;
}

/** Turns the user's repos into skill facts: each distinct main language, once. */
function reposToSkillFacts(repos: GitHubRepo[], rowIndex: number): RawFact[] {
  const seen = new Set<string>();
  const facts: RawFact[] = [];

  for (const repo of repos) {
    const language = nonEmpty(repo.language);
    if (language === undefined || seen.has(language)) {
      continue;
    }

    seen.add(language);
    facts.push({
      field: "skills",
      rawValue: language,
      source: "github",
      sourceMethod: "github_field:repo_language",
      rowIndex,
    });
  }

  return facts;
}

/**
 * Looks up one GitHub user (profile, then repos) and returns their facts. Failures become warnings,
 * never exceptions.
 */
export async function readGitHubFacts(
  username: string,
  options?: ReadGitHubFactsOptions,
): Promise<GitHubAdapterResult> {
  const trimmedUsername = username.trim();
  if (trimmedUsername === "") {
    return { facts: [], warnings: [], cacheHits: 0 };
  }

  const ctx: CallContext = {
    fetchFn: options?.fetch ?? fetch,
    headers: buildGitHubHeaders(resolveToken(options)),
    rateLimit: options?.rateLimit ?? new RateLimitState(),
    sleep: options?.sleep ?? defaultSleep,
    cache: options?.cache,
  };
  const rowIndex = options?.callIndex ?? 0;
  const userUrl = `${GITHUB_USER_API}/${encodeURIComponent(trimmedUsername)}`;
  /** A warning about this user's lookup. */
  const warn = (message: string): SourceWarning => ({
    source: "github",
    subject: trimmedUsername,
    message,
  });

  const profile = await callGitHub(userUrl, ctx);
  if (!profile.ok) {
    return { facts: [], warnings: [warn(profile.reason)], cacheHits: 0 };
  }
  if (!profile.body || typeof profile.body !== "object") {
    return {
      facts: [],
      warnings: [warn("GitHub profile response was not an object.")],
      cacheHits: 0,
    };
  }

  // Every GitHubUserProfile field is optional, so any object fits the type;
  // profileToFacts still checks each value with nonEmpty().
  const profileFacts = profileToFacts(profile.body, rowIndex);
  const profileHits = profile.fromCache ? 1 : 0;

  // Skills are a bonus: if the repo call fails we keep the profile facts.
  const repos = await callGitHub(`${userUrl}/repos?per_page=10&sort=updated`, ctx);
  if (!repos.ok) {
    return {
      facts: profileFacts,
      warnings: [warn(`Could not read repos for skills. ${repos.reason}`)],
      cacheHits: profileHits,
    };
  }
  if (!Array.isArray(repos.body)) {
    return {
      facts: profileFacts,
      warnings: [warn("GitHub repos response was not a list.")],
      cacheHits: profileHits,
    };
  }

  return {
    facts: [...profileFacts, ...reposToSkillFacts(repos.body as GitHubRepo[], rowIndex)],
    warnings: [],
    cacheHits: profileHits + (repos.fromCache ? 1 : 0),
  };
}
