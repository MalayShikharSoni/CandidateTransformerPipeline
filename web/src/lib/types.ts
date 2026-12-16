// Shapes the API sends (see src/server/run.ts and src/schemas/canonical.ts).
// Kept separate from the server code so the browser bundle never pulls in Node modules.

export type SourceName = "csv" | "resume" | "github";

/** Where one field's value came from: the source and how it was found. */
export interface ProvenanceEntry {
  field: string;
  source: SourceName;
  method: string;
}

/** One skill, with its confidence and the sources that listed it. */
export interface SkillEntry {
  name: string;
  confidence: number;
  sources: SourceName[];
}

/** One job. Dates are YYYY-MM; an end of null means a current job. */
export interface ExperienceEntry {
  company: string;
  title: string;
  start: string | null;
  end: string | null;
  summary: string | null;
}

/** One degree. */
export interface EducationEntry {
  institution: string;
  degree: string;
  field: string;
  end_year: number | null;
}

/** A record in the default schema. Custom-schema records are plain objects. */
export interface Candidate {
  candidate_id: string;
  full_name: string;
  emails: string[];
  phones: string[];
  location: { city: string | null; region: string | null; country: string | null } | null;
  links: { linkedin: string | null; github: string | null; portfolio: string | null; other: string[] } | null;
  headline: string | null;
  years_experience: number | null;
  skills: SkillEntry[];
  experience: ExperienceEntry[];
  education: EducationEntry[];
  provenance?: ProvenanceEntry[];
  overall_confidence?: number;
}

/**
 * One output record: a candidate in the requested shape, or an error for a candidate that failed
 * validation.
 */
export type OutputRecord = Record<string, unknown> | { error: string };

/** A problem with one source (a GitHub lookup or resume) that didn't stop the run. */
export interface SourceWarning {
  source: "github" | "resume";
  subject: string;
  message: string;
}

/** Counts from a finished run, as the API sends them. */
export interface RunStats {
  csvRows: number;
  githubUsernames: number;
  githubUsernamesWithWarnings: number;
  githubCacheHits: number;
  githubRateLimitRemaining: number | null;
  resumes: number;
  resumesWithWarnings: number;
  resumeLlmCalls: number;
  resumeLlmCacheHits: number;
  resumeValuesDropped: number;
  candidates: number;
  candidateErrors: number;
}

/** Per-field confidence for one candidate. */
export interface CandidateDetail {
  candidate_id: string;
  fieldConfidence: Record<string, number>;
}

/** Everything a finished run sends back. */
export interface RunResult {
  records: OutputRecord[];
  stats: RunStats;
  warnings: SourceWarning[];
  details: CandidateDetail[];
  schema: "default" | "custom";
  asOf: string | null;
  llmUsed: boolean;
  llmMode?: "claude" | "demo" | "none";
}

/** The eight pipeline stages, in order. */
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
 * One event in the run stream: stage progress, a source read, a warning, a log line, the result or
 * an error.
 */
export type RunEvent =
  | { event: "stage"; data: { stage: StageName; status: "start" | "done" } }
  | { event: "source"; data: { source: string; subject: string; ok: boolean } }
  | { event: "warning"; data: SourceWarning }
  | { event: "log"; data: { level: "info" | "note"; text: string } }
  | { event: "result"; data: RunResult }
  | { event: "error"; data: { error: string } };

/** What /api/health says the server can do. */
export interface Health {
  ok: boolean;
  llmAvailable: boolean;
  /** The real model behind LLM runs ("Claude" or "Groq"), or null when there is none. */
  llmProvider?: string | null;
  /** Real LLM runs: open to all, behind an access code, or not set up. */
  llmAccess: "open" | "code" | "off";
  /** LLM runs without real access replay saved answers for the sample batch. */
  llmDemo: boolean;
  githubToken: boolean;
}
