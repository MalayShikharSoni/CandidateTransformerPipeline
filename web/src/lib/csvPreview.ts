/**
 * Reads a CSV in the browser before a run: the header, and per row the
 * values the People table needs (name, github_username, resume_path). It
 * follows the server's csv-parse settings closely enough that row N here is
 * row N there: BOM removed, quoted fields (with "" escapes and line breaks)
 * kept together, empty lines skipped, values trimmed. The server still does
 * the real parsing, and refuses an edit whose row name doesn't match.
 */
export interface CsvPerson {
  name: string;
  github: string;
  resume: string;
}

/**
 * What the browser reads from a CSV before running: its columns, row count, resume paths and one
 * entry per person.
 */
export interface CsvPreview {
  columns: string[];
  rows: number;
  resumePaths: string[];
  people: CsvPerson[];
}

/** Splits the text into records of cells. Line breaks inside quotes stay in the cell. */
function parseRecords(text: string): string[][] {
  const records: string[][] = [];
  let record: string[] = [];
  let cell = "";
  let quoted = false;
  let sawContent = false;

  /** Finishes the current line: keeps it unless it was empty, then starts a new one. */
  const endRecord = () => {
    record.push(cell.trim());
    if (sawContent) records.push(record);
    record = [];
    cell = "";
    sawContent = false;
  };

  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (c === '"') {
        quoted = false;
      } else {
        cell += c;
      }
      continue;
    }
    if (c === '"') {
      quoted = true;
      sawContent = true;
    } else if (c === ",") {
      record.push(cell.trim());
      cell = "";
      sawContent = true;
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      endRecord();
    } else {
      cell += c;
      if (c.trim() !== "") sawContent = true;
    }
  }
  endRecord();
  return records;
}

/** Reads a CSV in the browser, the way the server will, so the People table can show its rows. */
export function previewCsv(text: string): CsvPreview {
  // Drop a byte-order mark (U+FEFF), like csv-parse does.
  const records = parseRecords(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
  if (records.length === 0) return { columns: [], rows: 0, resumePaths: [], people: [] };

  const [columns, ...rows] = records;
  /** The value in `column` for this row, or "" when the CSV has no such column. */
  const at = (row: string[], column: string) => {
    const index = columns.indexOf(column);
    return index === -1 ? "" : (row[index] ?? "");
  };
  const people = rows.map((row) => ({
    name: at(row, "name"),
    github: at(row, "github_username"),
    resume: at(row, "resume_path"),
  }));
  return {
    columns,
    rows: rows.length,
    resumePaths: people.map((person) => person.resume).filter((path) => path !== ""),
    people,
  };
}

/** The file-name part of a path, lower-cased, the way the server matches uploads. */
export function uploadKey(path: string): string {
  const name = path.replace(/\\/g, "/").split("/").pop() ?? path;
  return name.replace(/[^A-Za-z0-9._-]/g, "_").toLowerCase();
}

/** Columns the server requires. The Workbench warns before running if one is missing. */
export const REQUIRED_COLUMNS = ["name", "email", "phone", "current_company", "title"];
