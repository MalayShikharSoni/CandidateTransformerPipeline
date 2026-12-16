import { z } from "zod";
import type { FetchFn, SleepFn } from "./github.js";
import { ResumeExtraction, SYSTEM_PROMPT, type ExtractOutcome, type ResumeExtractor } from "./resume-llm.js";

/**
 * A second, free-tier option for the one LLM step: the same prompt and schema
 * as the Claude extractor, sent to Groq's OpenAI-compatible API. Nothing else
 * changes: the answer goes through the same grounding check, cache and
 * confidence rules, and the model id is part of the cache key, so Claude and
 * Groq answers never mix.
 */

export const GROQ_MODEL = "openai/gpt-oss-120b";
/** Groq's OpenAI-compatible chat endpoint. */
export const GROQ_URL = "https://api.groq.com/openai/v1/chat/completions";

/** Free-tier limits are per minute, so a batch can hit 429s: wait and retry. */
const MAX_ATTEMPTS = 4;
/** Longest wait before retrying a rate-limited Groq call. */
const MAX_WAIT_MS = 60_000;

/** The real sleep, used outside tests. */
const realSleep: SleepFn = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Strict json_schema mode wants every property required and no extra keys,
 * which z.toJSONSchema already gives. Drop the parts some validators reject:
 * the $schema tag and Zod's safe-integer bounds.
 */
function strictSchema(): Record<string, unknown> {
  /**
   * Removes the JSON-schema keywords Groq's strict mode rejects ($schema, minimum, maximum), at
   * every depth.
   */
  const strip = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(strip);
    if (node === null || typeof node !== "object") return node;
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      if (key === "$schema" || key === "minimum" || key === "maximum") continue;
      out[key] = strip(value);
    }
    return out;
  };
  return strip(z.toJSONSchema(ResumeExtraction)) as Record<string, unknown>;
}

/** Tells Groq to answer with JSON matching the extraction schema exactly (strict mode). */
export const GROQ_RESPONSE_FORMAT = {
  type: "json_schema",
  json_schema: { name: "resume_extraction", strict: true, schema: strictSchema() },
} as const;

/** The parts of Groq's chat-completion response that are read. */
interface ChatCompletion {
  model?: string;
  choices?: Array<{ finish_reason?: string; message?: { content?: string | null; refusal?: string | null } }>;
}

/**
 * How long to wait before retry `attempt`: Groq's retry-after header if sent, else 1 s, 2 s, 4
 * s..., capped at MAX_WAIT_MS.
 */
function retryDelayMs(response: Response, attempt: number): number {
  const header = Number(response.headers.get("retry-after"));
  const ms = Number.isFinite(header) && header > 0 ? header * 1000 : 2 ** attempt * 1000;
  return Math.min(ms, MAX_WAIT_MS);
}

/** The error message from a failed Groq response, or its status text when the body has none. */
async function errorMessage(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: { message?: string } };
    return body.error?.message ?? response.statusText;
  } catch {
    return response.statusText;
  }
}

/** Settings for the Groq extractor. fetch and sleep are replaced in tests. */
export interface GroqOptions {
  apiKey: string;
  model?: string;
  fetch?: FetchFn;
  sleep?: SleepFn;
}

/**
 * Builds a ResumeExtractor that asks Groq to read a resume, retrying on rate limits. Errors come
 * back as reasons, never thrown.
 */
export function createGroqExtractor(options: GroqOptions): ResumeExtractor {
  const model = options.model ?? GROQ_MODEL;
  const fetchFn = options.fetch ?? fetch;
  const sleep = options.sleep ?? realSleep;
  // Reasoning effort is a gpt-oss parameter; other Groq models reject it.
  const reasoning = model.startsWith("openai/gpt-oss") ? { reasoning_effort: "low", include_reasoning: false } : {};

  /** One request to Groq. Retries when rate-limited, then checks the answer against the schema. */
  async function call(text: string): Promise<ExtractOutcome> {
    const body = JSON.stringify({
      model,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        { role: "user", content: `<resume>\n${text}\n</resume>` },
      ],
      response_format: GROQ_RESPONSE_FORMAT,
      temperature: 0,
      max_completion_tokens: 8000,
      ...reasoning,
    });

    for (let attempt = 1; ; attempt++) {
      let response: Response;
      try {
        response = await fetchFn(GROQ_URL, {
          method: "POST",
          headers: { authorization: `Bearer ${options.apiKey}`, "content-type": "application/json" },
          body,
        });
      } catch (error) {
        return { ok: false, reason: `Network error calling the Groq API: ${error instanceof Error ? error.message : String(error)}` };
      }

      const retryable = response.status === 429 || response.status >= 500;
      if (retryable && attempt < MAX_ATTEMPTS) {
        await sleep(retryDelayMs(response, attempt));
        continue;
      }
      if (response.status === 401) {
        return { ok: false, reason: "Groq rejected the API key (HTTP 401). Check GROQ_API_KEY in .env." };
      }
      if (response.status === 429) {
        return { ok: false, reason: "Groq rate limit reached (HTTP 429), even after waiting. Try again later." };
      }
      if (!response.ok) {
        return { ok: false, reason: `Groq API error (HTTP ${String(response.status)}): ${await errorMessage(response)}` };
      }

      const completion = (await response.json()) as ChatCompletion;
      const choice = completion.choices?.[0];
      if (choice?.message?.refusal) {
        return { ok: false, reason: "the model declined to read this resume (refusal)." };
      }
      if (choice?.finish_reason === "length") {
        return { ok: false, reason: "the model's answer was cut off (max_tokens)." };
      }
      let json: unknown;
      try {
        json = JSON.parse(choice?.message?.content ?? "");
      } catch {
        return { ok: false, reason: "the model's answer was not valid JSON." };
      }
      const parsed = ResumeExtraction.safeParse(json);
      if (!parsed.success) {
        return { ok: false, reason: "the model's answer did not match the expected schema." };
      }
      return { ok: true, model: completion.model ?? model, output: parsed.data };
    }
  }

  return { model, extract: call };
}
