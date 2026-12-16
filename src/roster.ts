import type { RawFact } from "./schemas/raw-fact.js";

/**
 * The roster: one row per person, each linking that person's sources (a name,
 * a GitHub username, a resume). A CSV fills it in; the web workbench lets the
 * recruiter change a row's GitHub username or resume, or add people. Edits and
 * added rows become ordinary CSV facts, so everything downstream (resume and
 * GitHub reads, grouping, merge) is unchanged: whatever a row links becomes
 * one candidate.
 */

/** Changes one CSV row. undefined = keep, "" = remove, otherwise set. */
export interface RowEdit {
  /** 0-based data row (header excluded). */
  row: number;
  /** The row's name as the editor saw it; must match the parsed CSV. */
  name: string;
  github_username?: string;
  resume_path?: string;
}

/** A person added outside the CSV. */
export interface ExtraRow {
  name?: string;
  github_username?: string;
  resume_path?: string;
}

/** The CSV columns a People-table edit may change, and the fact field each one fills. */
const EDITABLE: Record<"github_username" | "resume_path", string> = {
  github_username: "links.github_username",
  resume_path: "resume_path",
};

/** true when two names are the same apart from case and spacing. */
const sameName = (a: string, b: string) =>
  a.trim().toLowerCase().replace(/\s+/g, " ") === b.trim().toLowerCase().replace(/\s+/g, " ");

/** The name in a CSV row, as written, or "" when the row has none. */
function rowName(facts: RawFact[], row: number): string {
  const fact = facts.find((f) => f.rowIndex === row && f.field === "full_name");
  return typeof fact?.rawValue === "string" ? fact.rawValue : "";
}

/**
 * Applies edits to the CSV facts. Each edit names the row's person, and a
 * mismatch is an error, so an edit can never attach a profile to the wrong
 * person (e.g. if the browser and the server read the CSV differently).
 */
export function applyRowEdits(
  facts: RawFact[],
  rowCount: number,
  edits: RowEdit[],
): { facts: RawFact[] } | { error: string } {
  let result = facts;
  for (const edit of edits) {
    if (!Number.isInteger(edit.row) || edit.row < 0 || edit.row >= rowCount) {
      return { error: `the CSV changed: it has no row ${String(edit.row + 1)}.` };
    }
    const actual = rowName(result, edit.row);
    if (!sameName(actual, edit.name)) {
      return {
        error: `the CSV changed: row ${String(edit.row + 1)} is "${actual}", not "${edit.name}".`,
      };
    }
    for (const key of ["github_username", "resume_path"] as const) {
      const value = edit[key];
      if (value === undefined) {
        continue;
      }
      const field = EDITABLE[key];
      result = result.filter((fact) => !(fact.rowIndex === edit.row && fact.field === field));
      if (value.trim() !== "") {
        result.push({
          field,
          rawValue: value.trim(),
          source: "csv",
          sourceMethod: `workbench:${key}`,
          rowIndex: edit.row,
        });
      }
    }
  }
  return { facts: result };
}

/** Facts for people added outside the CSV, numbered after its rows. Empty rows are skipped. */
export function extraRowFacts(rows: ExtraRow[], firstRow: number): RawFact[] {
  const facts: RawFact[] = [];
  let rowIndex = firstRow;
  for (const row of rows) {
    const values: Array<[string, string, string | undefined]> = [
      ["full_name", "name", row.name],
      ["links.github_username", "github_username", row.github_username],
      ["resume_path", "resume_path", row.resume_path],
    ];
    const present = values.filter(([, , value]) => value !== undefined && value.trim() !== "");
    if (present.length === 0) {
      continue;
    }
    for (const [field, key, value] of present) {
      facts.push({
        field,
        rawValue: (value ?? "").trim(),
        source: "csv",
        sourceMethod: `workbench:${key}`,
        rowIndex,
      });
    }
    rowIndex++;
  }
  return facts;
}

/** "https://github.com/octocat" -> "octocat"; undefined for anything else. */
export function githubUsernameFromUrl(url: string): string | undefined {
  const match = /^https:\/\/github\.com\/([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/?$/.exec(url.trim());
  return match?.[1];
}
