import { dirname, isAbsolute, resolve as resolvePath } from "node:path";
import pLimit from "p-limit";
import { readCsvFacts } from "./adapters/csv.js";
import type { ResponseCache } from "./adapters/github-cache.js";
import {
  RateLimitState,
  readGitHubFacts,
  type FetchFn,
  type SourceWarning,
} from "./adapters/github.js";
import type { LlmCache } from "./adapters/llm-cache.js";
import { readResumeFacts } from "./adapters/resume.js";
import type { ResumeExtractor } from "./adapters/resume-llm.js";
import { groupFactsByCandidate } from "./merge/group.js";
import { resolveCandidateDetailed, type FieldConfidence } from "./merge/resolve.js";
import { normalizeFacts } from "./normalizers/index.js";
import { projectCandidate } from "./projection/project.js";
import type { ProjectionConfig } from "./schemas/config.js";
import type { RawFact } from "./schemas/raw-fact.js";
import { validateProjectedOutput } from "./validate/validate-output.js";
import { sortWarnings } from "./adapters/warnings.js";
import { applyRowEdits, extraRowFacts, githubUsernameFromUrl, type ExtraRow, type RowEdit } from "./roster.js";

/**
 * The whole pipeline as one function with no console or process access, so
 * the CLI, the tests and the benchmark all run exactly the same code.
 */

export interface PipelineOptions {
  /** Recruiter CSV. Optional when extraRows names at least one person. */
  csvPath?: string;
  /** Changes to CSV rows (GitHub username, resume), checked against each row's name. */
  rowEdits?: RowEdit[];
  /** People added outside the CSV (the web roster's "+", the CLI's --resume). */
  extraRows?: ExtraRow[];
  config: ProjectionConfig;
  /** One username for every row (the --github flag). Otherwise each row's github_username. */
  githubUser?: string;
  /** Injected by tests and the benchmark. Defaults to the global fetch. */
  fetch?: FetchFn;
  cache?: ResponseCache;
  /** Max GitHub requests in flight at once. */
  concurrency?: number;
  /**
   * Reads name, location, headline, skills, jobs and degrees from resumes with
   * an LLM (the --llm flag). Without it, resumes contribute only regex facts.
   */
  extractResume?: ResumeExtractor;
  llmCache?: LlmCache;
  /** YYYY-MM that ongoing jobs run to for years_experience. Defaults to the current UTC month. */
  asOf?: string;
  /**
   * Maps a resume_path from the CSV to a file to read, or undefined when there
   * is none. The web server matches uploaded files by name, so a CSV can never
   * point it at other files on the server. Default: relative to the CSV's
   * folder, or to the working directory when there is no CSV.
   */
  resolveResumePath?: (shownAs: string) => string | undefined;
  /** Progress callback: stage starts and ends, each source read, warnings. */
  onEvent?: (event: PipelineEvent) => void;
  /** Also return per-field confidences (result.details). */
  includeFieldConfidence?: boolean;
}

/** The eight stages, in the order they run. */
export const STAGES = [
  "ingest",
  "extract",
  "normalize",
  "merge",
  "confidence",
  "project",
  "validate",
  "emit",
] as const;
/** The name of one stage. */
export type StageName = (typeof STAGES)[number];

/**
 * Progress reported while a run works: a stage starting or ending, a source read, or a warning. The
 * web app streams these.
 */
export type PipelineEvent =
  | { type: "stage"; stage: StageName; status: "start" | "done" }
  | { type: "source"; source: "github" | "resume"; subject: string; ok: boolean }
  | { type: "warning"; warning: SourceWarning };

/**
 * Per-field confidence for one candidate, returned alongside the output for the web app's profile
 * page.
 */
export interface CandidateDetail {
  candidate_id: string;
  fieldConfidence: FieldConfidence;
}

/** One output record: the projected candidate, or why it could not be produced. */
export type OutputRecord = Record<string, unknown> | { error: string };

/** Counts for the end-of-run summary. */
export interface PipelineStats {
  csvRows: number;
  githubUsernames: number;
  githubUsernamesWithWarnings: number;
  githubCacheHits: number;
  /** Last known GitHub hourly budget left, or null if no call was made. */
  githubRateLimitRemaining: number | null;
  /** Resume files named in the CSV (resume_path column). */
  resumes: number;
  resumesWithWarnings: number;
  resumeLlmCalls: number;
  resumeLlmCacheHits: number;
  /** LLM items or values removed because they are not in the resume text. */
  resumeValuesDropped: number;
  candidates: number;
  candidateErrors: number;
}

/** What a run returns: the records with their warnings and stats, or why it couldn't run. */
export type PipelineResult =
  | {
      ok: true;
      records: OutputRecord[];
      warnings: SourceWarning[];
      stats: PipelineStats;
      /** Same order as records; only with includeFieldConfidence. */
      details?: CandidateDetail[];
    }
  | { ok: false; error: string };

/** One GitHub username to look up, and the row it belongs to. */
interface FetchJob {
  rowIndex: number;
  username: string;
  /** true when the username came from this row's github_username column, not --github. */
  linkedFromRow: boolean;
}

/** How many GitHub lookups run at once. */
const DEFAULT_CONCURRENCY = 10;
/** LLM calls are slower and pricier; keep fewer in flight. */
const RESUME_CONCURRENCY = 4;

/** Groups the row facts by row index, so each row's facts can be looked at together. */
function bucketCsvFactsByRow(facts: RawFact[]): Map<number, RawFact[]> {
  const buckets = new Map<number, RawFact[]>();

  for (const fact of facts) {
    const bucket = buckets.get(fact.rowIndex);
    if (bucket === undefined) {
      buckets.set(fact.rowIndex, [fact]);
    } else {
      bucket.push(fact);
    }
  }

  return buckets;
}

/** The GitHub username a row names, or undefined. */
function githubUsernameFromRow(rowFacts: RawFact[]): string | undefined {
  for (const fact of rowFacts) {
    if (fact.field !== "links.github_username" || typeof fact.rawValue !== "string") {
      continue;
    }
    const trimmed = fact.rawValue.trim();
    if (trimmed !== "") {
      return trimmed;
    }
  }

  return undefined;
}

/** The resume file a row names, or undefined. */
function resumePathFromRow(rowFacts: RawFact[]): string | undefined {
  for (const fact of rowFacts) {
    if (fact.field === "resume_path" && typeof fact.rawValue === "string") {
      const trimmed = fact.rawValue.trim();
      if (trimmed !== "") {
        return trimmed;
      }
    }
  }
  return undefined;
}

/** What reading every row's resume returns: the facts, warnings, and file, LLM and drop counts. */
interface ResumeReadResult {
  facts: RawFact[];
  warnings: SourceWarning[];
  files: number;
  llmCalls: number;
  llmCacheHits: number;
  valuesDropped: number;
}

/** Reads every resume a row names. A path is relative to the CSV's folder. */
async function readResumesForRows(
  rowBuckets: Map<number, RawFact[]>,
  options: PipelineOptions,
): Promise<ResumeReadResult> {
  const csvDir = options.csvPath === undefined ? process.cwd() : dirname(options.csvPath);
  /** A resume path from the CSV is read relative to the CSV's folder, unless it is absolute. */
  const resolveDefault = (shownAs: string) =>
    isAbsolute(shownAs) ? shownAs : resolvePath(csvDir, shownAs);
  const resolveFile = options.resolveResumePath ?? resolveDefault;
  const jobs: Array<{ rowIndex: number; path: string | undefined; shownAs: string }> = [];
  for (const [rowIndex, rowFacts] of rowBuckets) {
    const shownAs = resumePathFromRow(rowFacts);
    if (shownAs !== undefined) {
      jobs.push({ rowIndex, path: resolveFile(shownAs), shownAs });
    }
  }

  const limit = pLimit(RESUME_CONCURRENCY);
  const results = await Promise.all(
    jobs.map((job) =>
      limit(async () => {
        const result =
          job.path === undefined
            ? {
                facts: [],
                warnings: [
                  {
                    source: "resume" as const,
                    subject: job.shownAs,
                    message: "no uploaded file has this name.",
                  },
                ],
                llmCalled: false,
                llmCacheHit: false,
                droppedValues: 0,
              }
            : await readResumeFacts(job.path, {
                rowIndex: job.rowIndex,
                subject: job.shownAs,
                extract: options.extractResume,
                cache: options.llmCache,
              });
        options.onEvent?.({
          type: "source",
          source: "resume",
          subject: job.shownAs,
          ok: result.warnings.length === 0,
        });
        return result;
      }),
    ),
  );

  return {
    // Promise.all keeps job order, so facts stay in CSV row order.
    facts: results.flatMap((result) => result.facts),
    warnings: results.flatMap((result) => result.warnings),
    files: jobs.length,
    llmCalls: results.filter((result) => result.llmCalled).length,
    llmCacheHits: results.filter((result) => result.llmCacheHit).length,
    valuesDropped: results.reduce((sum, result) => sum + result.droppedValues, 0),
  };
}

/** This month as YYYY-MM, used to count years of experience for a current job. */
function currentMonth(): string {
  return new Date().toISOString().slice(0, 7);
}

/**
 * One GitHub lookup per row that names a username. With --github, every row gets that username
 * instead.
 */
function buildFetchJobs(
  rowBuckets: Map<number, RawFact[]>,
  globalGithubUser?: string,
): FetchJob[] {
  const jobs: FetchJob[] = [];

  for (const [rowIndex, rowFacts] of rowBuckets) {
    const username = globalGithubUser ?? githubUsernameFromRow(rowFacts);
    if (username === undefined) {
      continue;
    }

    jobs.push({ rowIndex, username, linkedFromRow: globalGithubUser === undefined });
  }

  return jobs;
}

/** What the GitHub lookups return, combined over all usernames. */
interface GitHubFetchResult {
  facts: RawFact[];
  warnings: SourceWarning[];
  usernames: number;
  cacheHits: number;
  rateLimitRemaining: number | null;
}

/**
 * Looks up every username once, a few at a time, sharing one rate-limit budget, and gives each row
 * its facts.
 */
async function fetchGitHubFactsForJobs(
  jobs: FetchJob[],
  options: PipelineOptions,
): Promise<GitHubFetchResult> {
  // Each username is fetched once, even if several rows name it.
  const uniqueUsernames = [...new Set(jobs.map((job) => job.username))];
  // p-limit caps how many requests are in flight at once. The hourly budget
  // is a separate limit, tracked by the shared RateLimitState.
  const limit = pLimit(options.concurrency ?? DEFAULT_CONCURRENCY);
  const rateLimit = new RateLimitState();
  const factsByUsername = new Map<string, RawFact[]>();
  const warnings: SourceWarning[] = [];
  let cacheHits = 0;

  await Promise.all(
    uniqueUsernames.map((username) =>
      limit(async () => {
        const result = await readGitHubFacts(username, {
          rateLimit,
          fetch: options.fetch,
          cache: options.cache,
        });
        factsByUsername.set(username, result.facts);
        warnings.push(...result.warnings);
        cacheHits += result.cacheHits;
        options.onEvent?.({
          type: "source",
          source: "github",
          subject: username,
          ok: result.warnings.length === 0,
        });
      }),
    ),
  );

  // Stamp each fetched fact with the CSV row it belongs to (see merge/group.ts).
  const facts: RawFact[] = [];
  for (const { rowIndex, username, linkedFromRow } of jobs) {
    for (const fact of factsByUsername.get(username) ?? []) {
      facts.push({ ...fact, rowIndex, rowLinked: linkedFromRow });
    }
  }

  return {
    facts,
    warnings: sortWarnings(warnings),
    usernames: uniqueUsernames.length,
    cacheHits,
    rateLimitRemaining: rateLimit.remaining,
  };
}

/** A lookup for each row that has no GitHub username but whose resume links a GitHub profile. */
function fetchJobsFromResumeLinks(
  rowBuckets: Map<number, RawFact[]>,
  resumeFacts: RawFact[],
): FetchJob[] {
  const jobs: FetchJob[] = [];
  for (const [rowIndex, facts] of rowBuckets) {
    if (githubUsernameFromRow(facts) !== undefined) {
      continue;
    }
    const link = resumeFacts.find(
      (fact) =>
        fact.rowIndex === rowIndex &&
        fact.field === "links.github" &&
        !fact.sourceMethod.startsWith("resume_llm:"),
    );
    const username =
      typeof link?.rawValue === "string" ? githubUsernameFromUrl(link.rawValue) : undefined;
    if (username !== undefined) {
      jobs.push({ rowIndex, username, linkedFromRow: true });
    }
  }
  return jobs;
}

/** Adds two sets of GitHub results together; the later one's rate-limit figure wins. */
function combineGitHub(a: GitHubFetchResult, b: GitHubFetchResult): GitHubFetchResult {
  return {
    facts: [...a.facts, ...b.facts],
    warnings: sortWarnings([...a.warnings, ...b.warnings]),
    usernames: a.usernames + b.usernames,
    cacheHits: a.cacheHits + b.cacheHits,
    rateLimitRemaining: b.rateLimitRemaining ?? a.rateLimitRemaining,
  };
}

/**
 * Runs the whole pipeline (ingest, extract, normalize, merge, confidence, project, validate, emit)
 * and reports progress through onEvent.
 */
export async function runPipeline(options: PipelineOptions): Promise<PipelineResult> {
  const emit = options.onEvent ?? (() => undefined);
  /** Runs one stage's work between its start and done events. */
  const stage = <T>(name: StageName, work: () => T): T => {
    emit({ type: "stage", stage: name, status: "start" });
    const result = work();
    emit({ type: "stage", stage: name, status: "done" });
    return result;
  };

  emit({ type: "stage", stage: "ingest", status: "start" });
  let csv: { facts: RawFact[]; rowCount: number } = { facts: [], rowCount: 0 };
  if (options.csvPath !== undefined) {
    const read = await readCsvFacts(options.csvPath);
    if (read.error !== undefined) {
      return { ok: false, error: read.error };
    }
    csv = read;
  }
  if (options.rowEdits !== undefined && options.rowEdits.length > 0) {
    const edited = applyRowEdits(csv.facts, csv.rowCount, options.rowEdits);
    if ("error" in edited) {
      return { ok: false, error: edited.error };
    }
    csv = { ...csv, facts: edited.facts };
  }
  const extra = extraRowFacts(options.extraRows ?? [], csv.rowCount);
  // Rows are the run's people: CSV rows plus any added ones.
  const rowFacts = [...csv.facts, ...extra];
  if (options.csvPath === undefined && extra.length === 0) {
    return { ok: false, error: "nothing to read: give a CSV or at least one person (e.g. a resume)." };
  }

  const rowBuckets = bucketCsvFactsByRow(rowFacts);
  const jobs = buildFetchJobs(rowBuckets, options.githubUser);
  // GitHub and resumes are independent, so read them at the same time.
  const [firstGithub, resumes] = await Promise.all([
    jobs.length > 0
      ? fetchGitHubFactsForJobs(jobs, options)
      : Promise.resolve<GitHubFetchResult>({
          facts: [],
          warnings: [],
          usernames: 0,
          cacheHits: 0,
          rateLimitRemaining: null,
        }),
    readResumesForRows(rowBuckets, options),
  ]);
  // A row with a resume but no GitHub username: use the GitHub link the
  // candidate wrote in that resume. Explicit, like a CSV github_username.
  const linkJobs =
    options.githubUser === undefined ? fetchJobsFromResumeLinks(rowBuckets, resumes.facts) : [];
  const github =
    linkJobs.length === 0
      ? firstGithub
      : combineGitHub(firstGithub, await fetchGitHubFactsForJobs(linkJobs, options));
  const warnings = sortWarnings([...github.warnings, ...resumes.warnings]);
  for (const warning of warnings) {
    emit({ type: "warning", warning });
  }
  emit({ type: "stage", stage: "ingest", status: "done" });

  // Every source already mapped its data to RawFacts while being read; this
  // stage just pools them.
  const facts = stage("extract", () => [...rowFacts, ...resumes.facts, ...github.facts]);
  const normalized = stage("normalize", () => normalizeFacts(facts));
  const groups = stage("merge", () => groupFactsByCandidate(normalized));
  const asOf = options.asOf ?? currentMonth();
  const resolved = stage("confidence", () =>
    groups.map((group) => resolveCandidateDetailed(group, asOf)),
  );
  const projected = stage("project", () =>
    resolved.map(({ canonical }) => projectCandidate(canonical, options.config)),
  );
  const records = stage("validate", () =>
    projected.map((record): OutputRecord => {
      if ("error" in record) {
        return { error: record.error };
      }
      const validated = validateProjectedOutput(record, options.config);
      return validated.ok ? validated.data : { error: validated.error };
    }),
  );

  emit({ type: "stage", stage: "emit", status: "start" });
  const result: PipelineResult = {
    ok: true,
    records,
    warnings,
    stats: {
      csvRows: csv.rowCount,
      githubUsernames: github.usernames,
      githubUsernamesWithWarnings: new Set(github.warnings.map((w) => w.subject)).size,
      githubCacheHits: github.cacheHits,
      githubRateLimitRemaining: github.rateLimitRemaining,
      resumes: resumes.files,
      resumesWithWarnings: new Set(resumes.warnings.map((w) => w.subject)).size,
      resumeLlmCalls: resumes.llmCalls,
      resumeLlmCacheHits: resumes.llmCacheHits,
      resumeValuesDropped: resumes.valuesDropped,
      candidates: records.length,
      candidateErrors: records.filter((record) => "error" in record).length,
    },
    details: options.includeFieldConfidence
      ? resolved.map(({ canonical, fieldConfidence }) => ({
          candidate_id: canonical.candidate_id,
          fieldConfidence,
        }))
      : undefined,
  };
  emit({ type: "stage", stage: "emit", status: "done" });
  return result;
}
