#!/usr/bin/env node
import "dotenv/config";
import { readFile, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve as resolvePath } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { FileResponseCache } from "./adapters/github-cache.js";
import { resolveToken } from "./adapters/github.js";
import { FileLlmCache } from "./adapters/llm-cache.js";
import { extractorFromEnv } from "./adapters/llm-provider.js";
import { createClaudeExtractor } from "./adapters/resume-llm.js";
import { createLogger, type LogFormat, type Logger } from "./log.js";
import { runPipeline, type OutputRecord } from "./pipeline.js";
import { DEFAULT_CONFIG, ProjectionConfig } from "./schemas/config.js";

/** Exit codes: 0 success, 1 setup error, 2 a source failed and --strict was set. */
const EXIT_OK = 0;
/** Exit code for a run that couldn't start: bad options, unreadable CSV or config. */
const EXIT_SETUP_ERROR = 1;
/** Exit code for a run that finished but had source warnings (a GitHub lookup or resume failed). */
const EXIT_SOURCE_WARNINGS = 2;

/** Where GitHub responses and LLM answers are cached between runs. */
const DEFAULT_CACHE_DIR = ".cache";
/** A YYYY-MM month, as --as-of expects. */
const YEAR_MONTH = /^\d{4}-(0[1-9]|1[0-2])$/;

/** The text printed by --help. */
const HELP = `Usage: candidate-transformer --csv <path> [options]
       candidate-transformer --resume <file> [--resume <file> ...] [options]

Merge a recruiter CSV with GitHub profiles and resumes into one canonical JSON
profile per candidate. Each CSV row is one person; so is each --resume file.

Options:
  --csv <path>          Recruiter CSV (needed unless --resume is given)
  --resume <path>       Add one person from a resume file (repeatable). With
                        --llm their name comes from the resume; a GitHub link
                        in it is followed when the row has no username.
  --github <username>   Use this GitHub username for every row
                        (default: each row's github_username column)
  --llm                 Also read name, location, headline, skills, jobs and
                        degrees from resumes with an LLM (Claude or Groq).
                        Sends resume text to the model provider. Without it,
                        resumes give only emails, phones and profile links.
  --as-of <YYYY-MM>     Month that ongoing jobs run to for years_experience
                        (default: the current month)
  --config <path>       ProjectionConfig JSON (default: full canonical schema)
  --output <path>       Write output to a file instead of stdout
  --format <json|ndjson>  JSON array (default) or one JSON object per line
  --strict              Exit with code 2 if any GitHub call or resume failed
  --cache-dir <path>    Cache folder: GitHub ETags in github/, LLM answers in llm/
                        (default: ${DEFAULT_CACHE_DIR})
  --no-cache            Don't read or write either cache
  --log-format <text|json>  Format of stderr messages (default: text)
  -h, --help            Show this help

Exit codes: 0 ok, 1 setup error, 2 --strict and a source failed.
Set GITHUB_TOKEN (or GH_TOKEN) in the environment or .env for 5,000 GitHub requests/hour.
Set ANTHROPIC_API_KEY (Claude) or GROQ_API_KEY (Groq, free tier) in the
environment or .env to use --llm; LLM_PROVIDER=anthropic|groq picks one when both are set.`;

/** json: one array. ndjson: one record per line. */
type OutputFormat = "json" | "ndjson";

/** The command-line options, after parsing and checking. */
interface CliArgs {
  help: boolean;
  csvPath?: string;
  resumes: string[];
  githubUser?: string;
  configPath?: string;
  outputPath?: string;
  format: OutputFormat;
  strict: boolean;
  llm: boolean;
  /** YYYY-MM; undefined means the current month. */
  asOf?: string;
  /** undefined when --no-cache is set */
  cacheDir?: string;
  logFormat: LogFormat;
}

/** A problem with how the CLI was called or set up; reported, then exit 1. */
class SetupError extends Error {}

/** Returns `value` if it is one of `allowed`, else stops with a setup error naming the flag. */
function oneOf<T extends string>(value: string, allowed: readonly T[], flag: string): T {
  if ((allowed as readonly string[]).includes(value)) {
    return value as T;
  }
  throw new SetupError(`${flag} must be one of: ${allowed.join(", ")} (got "${value}")`);
}

/**
 * Parses and checks the command-line arguments. Bad input becomes a SetupError with a readable
 * message.
 */
function parseCliArgs(argv: string[]): CliArgs {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        csv: { type: "string" },
        resume: { type: "string", multiple: true },
        github: { type: "string" },
        config: { type: "string" },
        output: { type: "string" },
        format: { type: "string", default: "json" },
        strict: { type: "boolean", default: false },
        llm: { type: "boolean", default: false },
        "as-of": { type: "string" },
        "cache-dir": { type: "string", default: DEFAULT_CACHE_DIR },
        "no-cache": { type: "boolean", default: false },
        "log-format": { type: "string", default: "text" },
        help: { type: "boolean", short: "h", default: false },
      },
    }));
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new SetupError(`${message}\nRun with --help to see the options.`);
  }

  const asOf = values["as-of"];
  if (asOf !== undefined && !YEAR_MONTH.test(asOf)) {
    throw new SetupError(`--as-of must be a month like 2026-11 (got "${asOf}")`);
  }

  return {
    help: values.help,
    csvPath: values.csv,
    resumes: values.resume ?? [],
    githubUser: values.github,
    configPath: values.config,
    outputPath: values.output,
    format: oneOf(values.format, ["json", "ndjson"], "--format"),
    strict: values.strict,
    llm: values.llm,
    asOf,
    cacheDir: values["no-cache"] ? undefined : values["cache-dir"],
    logFormat: oneOf(values["log-format"], ["text", "json"], "--log-format"),
  };
}

/**
 * Loads a projection config from a JSON file and checks it, or returns the default config when none
 * is given.
 */
async function loadConfig(configPath?: string): Promise<ProjectionConfig> {
  if (configPath === undefined) {
    return DEFAULT_CONFIG;
  }

  let raw: string;
  try {
    raw = await readFile(configPath, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new SetupError(`cannot read config file: ${message}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new SetupError(`config file is not valid JSON: ${message}`);
  }

  const result = ProjectionConfig.safeParse(parsed);
  if (!result.success) {
    throw new SetupError(`invalid ProjectionConfig:\n${z.prettifyError(result.error)}`);
  }

  return result.data;
}

/** Formats the output records as JSON or NDJSON text. */
function formatOutput(records: OutputRecord[], format: OutputFormat): string {
  if (format === "ndjson") {
    return records.map((record) => `${JSON.stringify(record)}\n`).join("");
  }
  return `${JSON.stringify(records, null, 2)}\n`;
}

/** Writes the output to a file, or to stdout when no file is given. */
async function writeOutput(text: string, outputPath?: string): Promise<void> {
  if (outputPath === undefined) {
    process.stdout.write(text);
    return;
  }
  try {
    await writeFile(outputPath, text, "utf8");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new SetupError(`cannot write output file: ${message}`);
  }
}

/** Runs the pipeline with the parsed options, writes the output and returns the exit code. */
async function run(args: CliArgs, log: Logger): Promise<number> {
  if (args.csvPath === undefined && args.resumes.length === 0) {
    throw new SetupError("give --csv or at least one --resume. Run with --help to see the options.");
  }

  const config = await loadConfig(args.configPath);
  // With no key in the environment, fall back to Claude: an `ant auth login`
  // profile may still work, and a missing key shows up as a warning per resume.
  let extractResume;
  if (args.llm) {
    let choice;
    try {
      choice = extractorFromEnv();
    } catch (error) {
      throw new SetupError(error instanceof Error ? error.message : String(error));
    }
    extractResume = choice?.extractor ?? createClaudeExtractor();
  }
  const started = performance.now();

  const result = await runPipeline({
    csvPath: args.csvPath,
    extraRows: args.resumes.map((path) => ({ resume_path: path })),
    // --resume paths are read from where the user is; resume_path values in the
    // CSV stay relative to the CSV's folder.
    resolveResumePath: (shownAs) =>
      args.resumes.includes(shownAs) || args.csvPath === undefined || isAbsolute(shownAs)
        ? resolvePath(shownAs)
        : resolvePath(dirname(args.csvPath), shownAs),
    config,
    githubUser: args.githubUser,
    cache:
      args.cacheDir === undefined
        ? undefined
        : new FileResponseCache(join(args.cacheDir, "github")),
    extractResume,
    llmCache: args.cacheDir === undefined ? undefined : new FileLlmCache(join(args.cacheDir, "llm")),
    asOf: args.asOf,
  });
  if (!result.ok) {
    throw new SetupError(result.error);
  }

  if (result.stats.githubUsernames > 0 && resolveToken() === undefined) {
    log.note("no GITHUB_TOKEN set, so GitHub allows only 60 requests/hour (2 per candidate).");
  }
  if (result.stats.resumes > 0 && !args.llm) {
    log.note(
      args.resumes.length > 0
        ? "resumes were read for emails, phones and links only, so --resume candidates have no name. Add --llm to also read name, location, headline, skills, jobs and degrees."
        : "resumes were read for emails, phones and links only. Add --llm to also read name, location, headline, skills, jobs and degrees (sends resume text to the model provider).",
    );
  }
  if (args.githubUser !== undefined && result.stats.csvRows + args.resumes.length > 1) {
    log.note(
      `--github applies "${args.githubUser}" to every row, replacing each row's own github_username. It joins a row only when nothing contradicts it; otherwise it becomes a candidate of its own.`,
    );
  }
  for (const warning of result.warnings) {
    log.warning(warning);
  }

  await writeOutput(formatOutput(result.records, args.format), args.outputPath);
  log.summary(result.stats, performance.now() - started);

  if (args.strict && result.warnings.length > 0) {
    log.error(`--strict: ${result.warnings.length} source warning(s), exiting with code 2.`);
    return EXIT_SOURCE_WARNINGS;
  }
  return EXIT_OK;
}

/**
 * The CLI entry point: parses arguments, runs, and turns errors into a message and an exit code.
 */
async function main(): Promise<number> {
  let log = createLogger("text");
  try {
    const args = parseCliArgs(process.argv.slice(2));
    log = createLogger(args.logFormat);
    if (args.help) {
      process.stdout.write(`${HELP}\n`);
      return EXIT_OK;
    }
    return await run(args, log);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log.error(error instanceof SetupError ? message : `unexpected failure: ${message}`);
    return EXIT_SETUP_ERROR;
  }
}

// Set exitCode instead of calling process.exit(), so a large output piped to
// another program is fully flushed before Node exits. main() catches its own
// errors, so `void` here only marks that nothing awaits the top-level call.
void main().then((code) => {
  process.exitCode = code;
});
