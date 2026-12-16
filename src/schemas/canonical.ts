import { z } from "zod";
import { SourceName } from "./raw-fact.js";

// Provenance method enum — concrete, not vague, so it's defensible in the demo.
export const ProvenanceMethod = z.enum([
  "direct", // value came straight from a source with no transformation needed
  "normalized", // value was transformed by a normalizer (e.g. phone -> E.164)
  "normalization_failed", // fact existed but normalizer returned null
  "precedence_override_conflict", // sources disagreed; higher-precedence source won
  "fallback_match", // candidate was matched via name+company, not email
  "llm_extracted", // value was pulled from resume text by the LLM and passed the grounding check
  "derived", // value was computed from other resolved fields (years_experience)
]);
/** The TypeScript type of ProvenanceMethod. */
export type ProvenanceMethod = z.infer<typeof ProvenanceMethod>;

/** Where one field's value came from: the source and how it was found. */
export const ProvenanceEntry = z.object({
  field: z.string(),
  source: SourceName,
  method: ProvenanceMethod,
});
/** The TypeScript type of ProvenanceEntry. */
export type ProvenanceEntry = z.infer<typeof ProvenanceEntry>;

/** One skill of a candidate, with its confidence and every source that listed it. */
export const Skill = z.object({
  name: z.string(), // canonical skill name
  confidence: z.number().min(0).max(1),
  sources: z.array(SourceName),
});
/** The TypeScript type of Skill. */
export type Skill = z.infer<typeof Skill>;

/** One job of a candidate. Dates are YYYY-MM; an end of null means a current job. */
export const ExperienceEntry = z.object({
  company: z.string(),
  title: z.string(),
  start: z.string().nullable(), // YYYY-MM
  end: z.string().nullable(), // YYYY-MM, null = current
  summary: z.string().nullable(),
});
/** The TypeScript type of ExperienceEntry. */
export type ExperienceEntry = z.infer<typeof ExperienceEntry>;

/** One degree of a candidate. */
export const EducationEntry = z.object({
  institution: z.string(),
  degree: z.string(),
  field: z.string(),
  end_year: z.number().nullable(),
});
/** The TypeScript type of EducationEntry. */
export type EducationEntry = z.infer<typeof EducationEntry>;

// The canonical candidate profile — internal representation, never returned directly.
// Always pass through the projection stage before emitting.
export const CanonicalCandidate = z.object({
  candidate_id: z.string(),
  full_name: z.string(),
  emails: z.array(z.string()),
  phones: z.array(z.string()), // E.164 format
  location: z.object({
    city: z.string().nullable(),
    region: z.string().nullable(),
    country: z.string().nullable(), // ISO-3166 alpha-2
  }),
  links: z.object({
    linkedin: z.string().nullable(),
    github: z.string().nullable(),
    portfolio: z.string().nullable(),
    other: z.array(z.string()),
  }),
  headline: z.string().nullable(),
  years_experience: z.number().nullable(), // only from resume jobs read with --llm; null otherwise
  skills: z.array(Skill),
  experience: z.array(ExperienceEntry),
  education: z.array(EducationEntry), // only from resumes read with --llm; empty otherwise
  provenance: z.array(ProvenanceEntry),
  overall_confidence: z.number().min(0).max(1),
});
/** The TypeScript type of CanonicalCandidate. */
export type CanonicalCandidate = z.infer<typeof CanonicalCandidate>;
