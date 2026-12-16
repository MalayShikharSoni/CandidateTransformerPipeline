import { createGroqExtractor, GROQ_MODEL } from "./resume-groq.js";
import { createClaudeExtractor, type ResumeExtractor } from "./resume-llm.js";

/**
 * Picks the resume extractor from the environment, for the CLI, the server and
 * the eval script alike.
 *
 *   LLM_PROVIDER=anthropic | groq   explicit choice
 *   (unset)                         Anthropic if ANTHROPIC_API_KEY is set, else Groq if GROQ_API_KEY is set
 *   GROQ_MODEL                      Groq model id (default openai/gpt-oss-120b)
 */

export type LlmProvider = "anthropic" | "groq";

/**
 * The LLM picked from the environment: which provider, its name for people, and the extractor that
 * calls it.
 */
export interface ProviderChoice {
  provider: LlmProvider;
  /** For people: "Claude" or "Groq". */
  label: string;
  extractor: ResumeExtractor;
}

/** Environment variables, as process.env holds them. Tests pass their own. */
type Env = Record<string, string | undefined>;

/** true when an environment variable is set to something other than blanks. */
const has = (value: string | undefined) => (value ?? "").trim() !== "";

/** Throws on an unknown LLM_PROVIDER; returns undefined when no key is set. */
export function extractorFromEnv(env: Env = process.env): ProviderChoice | undefined {
  const requested = (env.LLM_PROVIDER ?? "").trim().toLowerCase();
  if (requested !== "" && requested !== "anthropic" && requested !== "groq") {
    throw new Error(`LLM_PROVIDER must be "anthropic" or "groq", not "${requested}".`);
  }
  const provider: LlmProvider | undefined =
    requested === "anthropic" || requested === "groq"
      ? requested
      : has(env.ANTHROPIC_API_KEY)
        ? "anthropic"
        : has(env.GROQ_API_KEY)
          ? "groq"
          : undefined;

  if (provider === "groq") {
    if (!has(env.GROQ_API_KEY)) return undefined;
    const model = has(env.GROQ_MODEL) ? (env.GROQ_MODEL ?? "").trim() : GROQ_MODEL;
    return { provider, label: "Groq", extractor: createGroqExtractor({ apiKey: (env.GROQ_API_KEY ?? "").trim(), model }) };
  }
  if (provider === "anthropic") {
    if (!has(env.ANTHROPIC_API_KEY)) return undefined;
    return { provider, label: "Claude", extractor: createClaudeExtractor() };
  }
  return undefined;
}
