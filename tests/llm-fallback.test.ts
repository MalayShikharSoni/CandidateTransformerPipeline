import { describe, expect, it } from "vitest";
import { groupFactsByCandidate } from "../src/merge/group.js";
import { resolveCandidateDetailed } from "../src/merge/resolve.js";
import { normalizeFacts } from "../src/normalizers/index.js";
import type { RawFact } from "../src/schemas/raw-fact.js";

/**
 * The LLM is the last resort for single values: a value it read from a resume
 * is used only when the CSV, the resume's regex matches and GitHub have none.
 * Lists (skills, jobs, degrees) still combine every source.
 */

const csv = (field: string, rawValue: string): RawFact => ({
  field,
  rawValue,
  source: "csv",
  sourceMethod: `csv_column:${field}`,
  rowIndex: 0,
});
/** A GitHub fact for row 0. */
const github = (field: string, rawValue: string): RawFact => ({
  field,
  rawValue,
  source: "github",
  sourceMethod: `github_field:${field}`,
  rowIndex: 0,
  rowLinked: true,
});
/** A fact the LLM read from row 0's resume. */
const llm = (field: string, rawValue: unknown): RawFact => ({
  field,
  rawValue,
  source: "resume",
  sourceMethod: `resume_llm:${field}`,
  rowIndex: 0,
  rowLinked: true,
});
/** A fact the regex read from row 0's resume. */
const regex = (field: string, rawValue: string): RawFact => ({
  field,
  rawValue,
  source: "resume",
  sourceMethod: `resume_regex:${field}`,
  rowIndex: 0,
  rowLinked: true,
});

/**
 * Normalizes and merges the facts, expecting one candidate, and returns it with its field
 * confidences.
 */
function resolve(facts: RawFact[]) {
  const groups = groupFactsByCandidate(normalizeFacts(facts));
  expect(groups).toHaveLength(1);
  return resolveCandidateDetailed(groups[0], "2026-11");
}

const row = [csv("emails", "ana@example.com")];

describe("LLM values rank below every other source", () => {
  it("an LLM headline loses to GitHub's, and is used (as llm_extracted) only when no one else has one", () => {
    const both = resolve([...row, llm("headline", "Platform Engineer"), github("headline", "Builds payment systems")]);
    expect(both.canonical.headline).toBe("Builds payment systems");
    // They disagree, so the winner is marked as an override, as for any two sources.
    expect(both.canonical.provenance).toContainEqual({
      field: "headline",
      source: "github",
      method: "precedence_override_conflict",
    });

    const alone = resolve([...row, llm("headline", "Platform Engineer")]);
    expect(alone.canonical.headline).toBe("Platform Engineer");
    expect(alone.canonical.provenance).toContainEqual({ field: "headline", source: "resume", method: "llm_extracted" });
  });

  it("a CSV name beats the LLM's; the LLM's name fills a row that has none", () => {
    const both = resolve([...row, csv("full_name", "Ana Lima"), llm("full_name", "ANA LIMA SOUZA")]);
    expect(both.canonical.full_name).toBe("Ana Lima");

    const alone = resolve([...row, llm("full_name", "Ana Lima Souza")]);
    expect(alone.canonical.full_name).toBe("Ana Lima Souza");
    expect(alone.canonical.provenance).toContainEqual({ field: "full_name", source: "resume", method: "llm_extracted" });
  });

  it("GitHub's location beats the LLM's, even though resume facts come first", () => {
    const both = resolve([...row, llm("location.raw", "Porto, Portugal"), github("location.raw", "Lisbon")]);
    expect(both.canonical.location?.city).toBe("Lisbon");
    expect(both.canonical.provenance).toContainEqual({ field: "location", source: "github", method: "direct" });

    const alone = resolve([...row, llm("location.raw", "Porto, Portugal")]);
    expect(alone.canonical.location?.city).toBe("Porto");
    expect(alone.canonical.provenance).toContainEqual({ field: "location", source: "resume", method: "llm_extracted" });
  });

  it("still combines LLM skills with GitHub's, LLM-only ones last", () => {
    const { canonical } = resolve([...row, llm("skills", "Kafka"), llm("skills", "Go"), github("skills", "Go")]);
    expect(canonical.skills.map((skill) => skill.name)).toEqual(["Go", "Kafka"]);
    expect(canonical.skills[0].sources.sort()).toEqual(["github", "resume"]);
  });

  it("does not count a resume's regex value and its own LLM value as two sources agreeing", () => {
    const own = resolve([...row, regex("full_name", "Ana Lima"), llm("full_name", "Ana Lima")]);
    const github_ = resolve([...row, regex("full_name", "Ana Lima"), github("full_name", "Ana Lima")]);
    // Resume regex is 0.8; only another source agreeing adds 0.1.
    expect(own.fieldConfidence.full_name).toBe(0.8);
    expect(github_.fieldConfidence.full_name).toBeCloseTo(0.9);
  });
});
