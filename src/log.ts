import type { SourceWarning } from "./adapters/warnings.js";
import type { PipelineStats } from "./pipeline.js";

/**
 * Everything except the output itself goes to stderr, so stdout stays pure
 * JSON that can be piped into jq or a file. "text" is for people;
 * "json" (one JSON object per line) is for CI logs and log collectors.
 */
export type LogFormat = "text" | "json";

/**
 * Where the CLI's messages for people go: notes, source warnings, errors and the end-of-run
 * summary.
 */
export interface Logger {
  note(message: string): void;
  warning(warning: SourceWarning): void;
  error(message: string): void;
  summary(stats: PipelineStats, durationMs: number): void;
}

/** Writes one line of log output. */
type WriteLine = (line: string) => void;

/** Writes a line to stderr, so stdout carries only the JSON output. */
const toStderr: WriteLine = (line) => {
  process.stderr.write(`${line}\n`);
};

/** "1 row", "2 rows": a count with the word in singular or plural. */
function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

/**
 * The one-line summary printed after a run: rows, candidates, errors, GitHub and resume counts, and
 * time taken.
 */
function textSummary(stats: PipelineStats, durationMs: number): string {
  const parts = [
    `${plural(stats.csvRows, "CSV row")} -> ${plural(stats.candidates, "candidate")} (${plural(stats.candidateErrors, "error")})`,
  ];
  if (stats.githubUsernames > 0) {
    const left =
      stats.githubRateLimitRemaining === null
        ? ""
        : `, ${stats.githubRateLimitRemaining} requests left this hour`;
    parts.push(
      `GitHub: ${plural(stats.githubUsernames, "username")}, ${stats.githubUsernamesWithWarnings} with warnings, ${plural(stats.githubCacheHits, "cache hit")}${left}`,
    );
  }
  if (stats.resumes > 0) {
    parts.push(
      `Resumes: ${plural(stats.resumes, "file")}, ${stats.resumesWithWarnings} with warnings, ${plural(stats.resumeLlmCalls, "LLM call")}, ${plural(stats.resumeLlmCacheHits, "cache hit")}, ${plural(stats.resumeValuesDropped, "value")} dropped by grounding`,
    );
  }
  parts.push(`${Math.round(durationMs)} ms`);
  return `summary: ${parts.join(" | ")}`;
}

/** Builds a logger that writes plain text, or one JSON object per line when `format` is "json". */
export function createLogger(format: LogFormat, write: WriteLine = toStderr): Logger {
  if (format === "json") {
    /** Writes one log record as a line of JSON. */
    const emit = (record: Record<string, unknown>) => write(JSON.stringify(record));
    return {
      note: (message) => emit({ level: "info", event: "note", message }),
      warning: (w) => emit({ level: "warn", event: "source_warning", ...w }),
      error: (message) => emit({ level: "error", event: "error", message }),
      summary: (stats, durationMs) =>
        emit({ level: "info", event: "run_summary", ...stats, durationMs: Math.round(durationMs) }),
    };
  }

  return {
    note: (message) => write(`note: ${message}`),
    warning: (w) => write(`warning: ${w.source} "${w.subject}": ${w.message}`),
    error: (message) => write(`Error: ${message}`),
    summary: (stats, durationMs) => write(textSummary(stats, durationMs)),
  };
}
