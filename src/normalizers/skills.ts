/** Common spellings of skills, mapped to one canonical name. */
const SKILL_SYNONYMS: Record<string, string> = {
  js: "JavaScript",
  javascript: "JavaScript",
  "java script": "JavaScript",
  ts: "TypeScript",
  typescript: "TypeScript",
  node: "Node.js",
  nodejs: "Node.js",
  "node.js": "Node.js",
  py: "Python",
  python: "Python",
  postgres: "PostgreSQL",
  postgresql: "PostgreSQL",
};

/** The lookup key for a skill: trimmed, lower case, single spaces. */
function normalizeSkillKey(value: string): string {
  return value.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * Turns a skill into its canonical name ("js" becomes "JavaScript"). Unknown skills keep their own
 * spelling.
 */
export function normalizeSkill(rawValue: unknown): string | null {
  if (typeof rawValue !== "string") {
    return null;
  }

  const trimmed = rawValue.trim();
  if (trimmed === "") {
    return null;
  }

  const canonical = SKILL_SYNONYMS[normalizeSkillKey(trimmed)];
  if (canonical !== undefined) {
    return canonical;
  }

  return trimmed;
}
