import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createReplayExtractor } from "../src/adapters/resume-replay.js";
import type { ResumeExtractor } from "../src/adapters/resume-llm.js";
import { runPipeline, type PipelineOptions } from "../src/pipeline.js";
import { applyRowEdits, extraRowFacts, githubUsernameFromUrl } from "../src/roster.js";
import type { RawFact } from "../src/schemas/raw-fact.js";
import { DEFAULT_CONFIG } from "../src/schemas/config.js";
import { offlineGitHub } from "./helpers.js";

/** The parts of an output record the tests read. */
type Candidate = {
  full_name: string | null;
  emails: string[];
  headline: string | null;
  location: { city: string | null } | null;
  links: Record<string, unknown>;
  provenance: Array<{ field: string; source: string; method: string }>;
};

/** An extractor that replays the saved LLM answers. */
const extractor = () => createReplayExtractor("fixtures/resume-llm-responses.json", "fixtures/resumes");

/** Runs the pipeline with the fake GitHub, plus the options given. */
function run(options: Partial<PipelineOptions>) {
  return runPipeline({ config: DEFAULT_CONFIG, asOf: "2026-11", fetch: offlineGitHub, ...options });
}

/** Runs the pipeline and returns its records. Fails the test if the run couldn't start. */
async function records(options: Partial<PipelineOptions>): Promise<Candidate[]> {
  const result = await run(options);
  if (!result.ok) throw new Error(result.error);
  return result.records as Candidate[];
}

describe("roster helpers", () => {
  const facts: RawFact[] = [
    { field: "full_name", rawValue: "Ana Lima", source: "csv", sourceMethod: "csv_column:name", rowIndex: 0 },
    { field: "links.github_username", rawValue: "old-ana", source: "csv", sourceMethod: "csv_column:github_username", rowIndex: 0 },
  ];

  it("sets, replaces and removes a row's username and resume", () => {
    const set = applyRowEdits(facts, 1, [{ row: 0, name: "ana  lima", github_username: "ana-dev", resume_path: "ana.pdf" }]);
    if ("error" in set) throw new Error(set.error);
    expect(set.facts.filter((f) => f.field !== "full_name").map((f) => [f.field, f.rawValue, f.sourceMethod])).toEqual([
      ["links.github_username", "ana-dev", "workbench:github_username"],
      ["resume_path", "ana.pdf", "workbench:resume_path"],
    ]);

    const removed = applyRowEdits(facts, 1, [{ row: 0, name: "Ana Lima", github_username: "" }]);
    if ("error" in removed) throw new Error(removed.error);
    expect(removed.facts.map((f) => f.field)).toEqual(["full_name"]);
  });

  it("refuses an edit whose name doesn't match the row, or a row that doesn't exist", () => {
    expect(applyRowEdits(facts, 1, [{ row: 0, name: "Bo Chen", github_username: "x" }])).toEqual({
      error: 'the CSV changed: row 1 is "Ana Lima", not "Bo Chen".',
    });
    expect(applyRowEdits(facts, 1, [{ row: 3, name: "Ana Lima" }])).toEqual({ error: "the CSV changed: it has no row 4." });
  });

  it("numbers added people after the CSV rows and skips empty ones", () => {
    const added = extraRowFacts([{ name: " Bo " }, {}, { resume_path: "c.pdf", github_username: "  " }], 5);
    expect(added.map((f) => [f.rowIndex, f.field, f.rawValue])).toEqual([
      [5, "full_name", "Bo"],
      [6, "resume_path", "c.pdf"],
    ]);
  });

  it("reads a username only from a plain github.com profile link", () => {
    expect(githubUsernameFromUrl("https://github.com/linked-dev")).toBe("linked-dev");
    expect(githubUsernameFromUrl("https://github.com/linked-dev/")).toBe("linked-dev");
    expect(githubUsernameFromUrl("https://github.com/linked-dev/repo")).toBeUndefined();
    expect(githubUsernameFromUrl("https://gitlab.com/linked-dev")).toBeUndefined();
  });
});

describe("pipeline with a roster", () => {
  it("runs on resumes alone: each is one candidate, named by the LLM", async () => {
    const people = await records({
      extraRows: [{ resume_path: "kenji-watanabe.txt" }, { resume_path: "ananya-iyer.pdf" }],
      resolveResumePath: (path) => `fixtures/resumes/${path}`,
      extractResume: await extractor(),
    });
    // Copied as written: Kenji's resume spells his name in capitals.
    expect(people.map((p) => p.full_name).sort()).toEqual(["Ananya Iyer", "KENJI WATANABE"]);
    const ananya = people.find((p) => p.full_name === "Ananya Iyer");
    expect(ananya?.location?.city).toBe("Bengaluru");
    expect(ananya?.provenance).toContainEqual({ field: "full_name", source: "resume", method: "llm_extracted" });
  });

  it("without the LLM, resume-only candidates have emails but no name", async () => {
    const people = await records({
      extraRows: [{ resume_path: "kenji-watanabe.txt" }],
      resolveResumePath: (path) => `fixtures/resumes/${path}`,
    });
    expect(people).toHaveLength(1);
    expect(people[0].full_name).toBe("");
    expect(people[0].emails).toEqual(["kenji.w@example.com"]);
  });

  it("merges two rows that turn out to be the same person (same resume email)", async () => {
    const people = await records({
      extraRows: [{ resume_path: "kenji-watanabe.txt" }, { name: "Kenji", resume_path: "kenji-watanabe.txt" }],
      resolveResumePath: (path) => `fixtures/resumes/${path}`,
    });
    expect(people).toHaveLength(1);
  });

  it("follows the GitHub link in a resume when the row has no username; GitHub beats the LLM", async () => {
    // No fixture resume links a profile (the web demo must never look up a
    // real account), so this one is written here and GitHub is the offline stub.
    const dir = mkdtempSync(join(tmpdir(), "roster-"));
    const resume = join(dir, "dee.txt");
    writeFileSync(resume, ["Dee Example", "Lagos, Nigeria", "dee@example.com", "github.com/linked-dev"].join(String.fromCharCode(10)));
    const llm: ResumeExtractor = {
      model: "fake",
      extract: () =>
        Promise.resolve({
          ok: true,
          model: "fake",
          output: { full_name: "Dee Example", location: "Lagos, Nigeria", headline: null, skills: [], experience: [], education: [] },
        }),
    };
    const people = await records({ extraRows: [{ resume_path: resume }], resolveResumePath: (path) => path, extractResume: llm });
    expect(people).toHaveLength(1);
    const dee = people[0];
    expect(dee.links.github).toBe("https://github.com/linked-dev");
    // GitHub says "Lagos"; the LLM read "Lagos, Nigeria". GitHub ranks higher.
    expect(dee.location?.city).toBe("Lagos");
    expect(dee.provenance.find((p) => p.field === "location")?.source).toBe("github");
    // And GitHub's bio is the headline, since the LLM found none.
    expect(dee.headline).toBe("Frontend lead. React, TypeScript, design systems.");
  });

  it("follows no link when the sample batch is run: no fixture resume names a profile", async () => {
    const result = await run({ csvPath: "fixtures/recruiter-with-resumes.csv" });
    if (!result.ok) throw new Error(result.error);
    expect(result.stats.githubUsernames).toBe(0);
  });

  it("an added person links a name, a GitHub profile and a resume into one candidate", async () => {
    const people = await records({
      csvPath: "fixtures/recruiter.csv",
      extraRows: [{ name: "Daniel Okafor", github_username: "linked-dev", resume_path: "daniel-okafor.pdf" }],
      resolveResumePath: (path) => `fixtures/resumes/${path}`,
    });
    const daniel = people.filter((p) => p.full_name === "Daniel Okafor");
    expect(daniel).toHaveLength(1);
    const sources = new Set(daniel[0].provenance.map((p) => p.source));
    expect([...sources].sort()).toEqual(["csv", "github", "resume"]);
  });

  it("refuses a run with no CSV and no people, and an edit for the wrong person", async () => {
    const empty = await run({});
    expect(empty.ok ? "" : empty.error).toContain("nothing to read");
    const wrong = await run({
      csvPath: "fixtures/recruiter-with-resumes.csv",
      rowEdits: [{ row: 0, name: "Someone Else", github_username: "x" }],
    });
    expect(wrong.ok ? "" : wrong.error).toContain("the CSV changed: row 1");
  });

  it("an edit replaces a row's username", async () => {
    const result = await run({
      csvPath: "fixtures/recruiter-with-resumes.csv",
      rowEdits: [{ row: 1, name: "Daniel Okafor", github_username: "someone-else" }],
    });
    if (!result.ok) throw new Error(result.error);
    // The edited username is fetched (a 404 from the offline stub).
    expect(result.warnings.map((w) => w.subject)).toContain("someone-else");
  });
});
