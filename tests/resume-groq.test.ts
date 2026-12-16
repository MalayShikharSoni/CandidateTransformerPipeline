import { describe, expect, it } from "vitest";
import { extractorFromEnv } from "../src/adapters/llm-provider.js";
import { createGroqExtractor, GROQ_MODEL, GROQ_URL } from "../src/adapters/resume-groq.js";
import { RESUME_MODEL, SYSTEM_PROMPT } from "../src/adapters/resume-llm.js";

const OUTPUT = { full_name: null, location: null, headline: null, skills: ["Go"], experience: [], education: [] };

/** A fake response with a JSON body. */
const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

/** A fake Groq answer whose message is `content`. */
const completion = (content: string, finish = "stop") =>
  json(200, { model: GROQ_MODEL, choices: [{ finish_reason: finish, message: { content } }] });

/** A fetch that answers from a queue and records each request. */
function stubFetch(...responses: Response[]) {
  const seen: Array<{ url: string; init: RequestInit }> = [];
  const fetchFn = (async (url: string, init: RequestInit) => {
    seen.push({ url, init });
    const next = responses.shift();
    if (!next) throw new Error("no more responses");
    return next;
  }) as unknown as typeof fetch;
  return { fetchFn, seen };
}

/** A sleep that returns at once, so retry tests don't wait. */
const noSleep = async () => {};

describe("createGroqExtractor", () => {
  it("sends the same prompt as Claude, as strict JSON schema, and parses the answer", async () => {
    const { fetchFn, seen } = stubFetch(completion(JSON.stringify(OUTPUT)));
    const extractor = createGroqExtractor({ apiKey: "gsk_test", fetch: fetchFn, sleep: noSleep });

    expect(extractor.model).toBe(GROQ_MODEL);
    expect(await extractor.extract("Go developer")).toEqual({ ok: true, model: GROQ_MODEL, output: OUTPUT });

    expect(seen[0]?.url).toBe(GROQ_URL);
    expect((seen[0]?.init.headers as Record<string, string>).authorization).toBe("Bearer gsk_test");
    const body = JSON.parse(seen[0]?.init.body as string) as Record<string, unknown>;
    expect(body.messages).toEqual([
      { role: "system", content: SYSTEM_PROMPT },
      { role: "user", content: "<resume>\nGo developer\n</resume>" },
    ]);
    expect(body).toMatchObject({ model: GROQ_MODEL, temperature: 0, reasoning_effort: "low" });
    const format = body.response_format as { type: string; json_schema: { strict: boolean; schema: Record<string, unknown> } };
    expect(format.type).toBe("json_schema");
    expect(format.json_schema.strict).toBe(true);
    expect(format.json_schema.schema.required).toEqual(["full_name", "location", "headline", "skills", "experience", "education"]);
    expect(format.json_schema.schema.additionalProperties).toBe(false);
    expect(JSON.stringify(format.json_schema.schema)).not.toMatch(/\$schema|minimum|maximum/);
  });

  it("keeps a Groq answer apart from a Claude answer in the cache (different model id)", () => {
    expect(createGroqExtractor({ apiKey: "k" }).model).not.toBe(RESUME_MODEL);
  });

  it("sends reasoning_effort only to gpt-oss models", async () => {
    const { fetchFn, seen } = stubFetch(completion(JSON.stringify(OUTPUT)));
    await createGroqExtractor({ apiKey: "k", model: "qwen/qwen3.8-27b", fetch: fetchFn }).extract("x");
    expect(JSON.parse(seen[0]?.init.body as string)).not.toHaveProperty("reasoning_effort");
  });

  it("waits for retry-after on a 429 and then succeeds", async () => {
    const waits: number[] = [];
    const { fetchFn, seen } = stubFetch(
      json(429, { error: { message: "slow down" } }, { "retry-after": "7" }),
      completion(JSON.stringify(OUTPUT)),
    );
    const outcome = await createGroqExtractor({
      apiKey: "k",
      fetch: fetchFn,
      sleep: async (ms) => void waits.push(ms),
    }).extract("x");
    expect(outcome.ok).toBe(true);
    expect(seen).toHaveLength(2);
    expect(waits).toEqual([7000]);
  });

  it.each([
    [[json(401, { error: { message: "bad" } })], "Groq rejected the API key (HTTP 401). Check GROQ_API_KEY in .env."],
    [
      Array.from({ length: 4 }, () => json(429, {})),
      "Groq rate limit reached (HTTP 429), even after waiting. Try again later.",
    ],
    [[json(400, { error: { message: "bad schema" } })], "Groq API error (HTTP 400): bad schema"],
    [[completion("{", "stop")], "the model's answer was not valid JSON."],
    [[completion(JSON.stringify({ skills: "Go" }))], "the model's answer did not match the expected schema."],
    [[completion("", "length")], "the model's answer was cut off (max_tokens)."],
  ])("turns failures into a reason (%#)", async (responses, reason) => {
    const { fetchFn } = stubFetch(...responses);
    expect(await createGroqExtractor({ apiKey: "k", fetch: fetchFn, sleep: noSleep }).extract("x")).toEqual({
      ok: false,
      reason,
    });
  });

  it("reports a network error", async () => {
    const fetchFn = (async () => {
      throw new Error("offline");
    }) as unknown as typeof fetch;
    expect(await createGroqExtractor({ apiKey: "k", fetch: fetchFn }).extract("x")).toEqual({
      ok: false,
      reason: "Network error calling the Groq API: offline",
    });
  });
});

describe("extractorFromEnv", () => {
  it("uses no LLM without a key", () => {
    expect(extractorFromEnv({})).toBeUndefined();
  });

  it("prefers Anthropic when both keys are set, unless LLM_PROVIDER says otherwise", () => {
    const both = { ANTHROPIC_API_KEY: "sk-ant", GROQ_API_KEY: "gsk" };
    expect(extractorFromEnv(both)?.provider).toBe("anthropic");
    expect(extractorFromEnv({ ...both, LLM_PROVIDER: "groq" })?.provider).toBe("groq");
  });

  it("uses Groq when only GROQ_API_KEY is set, with GROQ_MODEL as an override", () => {
    expect(extractorFromEnv({ GROQ_API_KEY: "gsk" })).toMatchObject({ provider: "groq", label: "Groq" });
    expect(extractorFromEnv({ GROQ_API_KEY: "gsk", GROQ_MODEL: "qwen/qwen3.8-27b" })?.extractor.model).toBe(
      "qwen/qwen3.8-27b",
    );
  });

  it("uses no LLM when the chosen provider has no key", () => {
    expect(extractorFromEnv({ LLM_PROVIDER: "groq", ANTHROPIC_API_KEY: "sk-ant" })).toBeUndefined();
  });

  it("rejects an unknown provider", () => {
    expect(() => extractorFromEnv({ LLM_PROVIDER: "gemini" })).toThrow(/LLM_PROVIDER/);
  });
});
