import { useState } from "react";
import { uploadKey, type CsvPerson } from "../lib/csvPreview";

/**
 * The People table: one row per person in the run, each linking a name, a
 * GitHub username and a resume. CSV rows come prefilled and keep their name;
 * people added with "+" (or, with no CSV, one per uploaded resume) are fully
 * editable. Whatever a row links becomes one candidate.
 */

export const PAGE_SIZE = 10;

/** A change to one CSV row; a field left out is unchanged. */
export interface CsvEdit {
  github?: string;
  /** An uploaded file's name, or "" for none. */
  resume?: string;
}

/** A person added with "+ add person", who is not in the CSV. */
export interface AddedPerson {
  id: number;
  name: string;
  github: string;
  /** An uploaded file's name, or "". */
  resume: string;
  /** Made for an uploaded resume when there is no CSV; becomes a normal row once edited. */
  auto?: boolean;
}

/** What a CSV row's resume_path points at: an uploaded file's name, "" or MISSING. */
export const MISSING = "::missing::";

/**
 * The uploaded file a CSV row's resume_path names, "" when it names none, or MISSING when it isn't
 * uploaded.
 */
export function csvResume(person: CsvPerson, uploads: File[]): string {
  if (person.resume === "") return "";
  const match = uploads.find((file) => uploadKey(file.name) === uploadKey(person.resume));
  return match?.name ?? MISSING;
}

/** Upload keys some row links, given the current edits and added people. */
export function linkedUploads(
  people: CsvPerson[],
  edits: Record<number, CsvEdit>,
  added: AddedPerson[],
  uploads: File[],
): Set<string> {
  const linked = new Set<string>();
  people.forEach((person, row) => {
    const resume = edits[row]?.resume ?? csvResume(person, uploads);
    if (resume !== "" && resume !== MISSING) linked.add(uploadKey(resume));
  });
  for (const person of added) {
    if (person.resume !== "") linked.add(uploadKey(person.resume));
  }
  return linked;
}

/** What the People table shows and the callbacks for changing it. The Workbench owns the state. */
interface RosterProps {
  people: CsvPerson[];
  edits: Record<number, CsvEdit>;
  added: AddedPerson[];
  uploads: File[];
  onEdit: (row: number, edit: CsvEdit) => void;
  onAddedChange: (added: AddedPerson[]) => void;
  onAdd: () => void;
}

/** One line of the table: a CSV row or an added person. */
type Row =
  | { kind: "csv"; row: number; person: CsvPerson }
  | { kind: "added"; person: AddedPerson };

/**
 * The dropdown for choosing a row's resume among the uploaded files. Shows a missing file when the
 * CSV names one that isn't uploaded.
 */
function ResumeSelect({
  label,
  value,
  missingPath,
  uploads,
  onChange,
}: {
  label: string;
  value: string;
  missingPath?: string;
  uploads: File[];
  onChange: (value: string) => void;
}) {
  return (
    <select className="mono" aria-label={label} value={value} onChange={(event) => onChange(event.target.value)}>
      <option value="">no resume</option>
      {missingPath !== undefined && <option value={MISSING}>✗ {missingPath} (not uploaded)</option>}
      {uploads.map((file) => (
        <option key={file.name} value={file.name}>
          {file.name}
        </option>
      ))}
    </select>
  );
}

/**
 * The People table: one row per person, ten per page. CSV rows can change their GitHub and resume;
 * added people can change everything.
 */
export function Roster({ people, edits, added, uploads, onEdit, onAddedChange, onAdd }: RosterProps) {
  const rows: Row[] = [
    ...people.map((person, row) => ({ kind: "csv" as const, row, person })),
    ...added.map((person) => ({ kind: "added" as const, person })),
  ];
  const pages = Math.max(1, Math.ceil(rows.length / PAGE_SIZE));
  const [chosenPage, setPage] = useState(0);
  // Stay on a page that exists when rows are removed.
  const page = Math.min(chosenPage, pages - 1);
  const shown = rows.slice(page * PAGE_SIZE, page * PAGE_SIZE + PAGE_SIZE);

  /** Changes some fields of an added person. */
  const updateAdded = (id: number, change: Partial<AddedPerson>) =>
    onAddedChange(added.map((person) => (person.id === id ? { ...person, ...change, auto: false } : person)));

  return (
    <div className="roster">
      {rows.length === 0 ? (
        <p className="note mono">Add a CSV or resumes, or add a person below.</p>
      ) : (
        <ul className="roster-list" aria-label="People">
          {shown.map((item) => {
            if (item.kind === "csv") {
              const { row, person } = item;
              const edit = edits[row] ?? {};
              const original = csvResume(person, uploads);
              const resume = edit.resume ?? original;
              const changed = edit.github !== undefined || edit.resume !== undefined;
              const label = person.name || `row ${row + 1}`;
              return (
                <li key={`csv-${row}`} className="roster-row">
                  <div className="roster-name">
                    <span className="mono roster-n">{String(row + 1).padStart(2, "0")}</span>
                    <span>{person.name || <span className="muted">(no name)</span>}</span>
                    {changed && <span className="tag mono roster-mark">EDITED</span>}
                  </div>
                  <div className="roster-fields">
                    <input
                      type="text"
                      className="mono"
                      aria-label={`GitHub username for ${label}`}
                      placeholder="github username"
                      value={edit.github ?? person.github}
                      onChange={(event) => {
                        const github = event.target.value;
                        onEdit(row, { ...edit, github: github === person.github ? undefined : github });
                      }}
                    />
                    <ResumeSelect
                      label={`Resume for ${label}`}
                      value={resume}
                      missingPath={original === MISSING ? person.resume : undefined}
                      uploads={uploads}
                      onChange={(value) => onEdit(row, { ...edit, resume: value === original ? undefined : value })}
                    />
                  </div>
                </li>
              );
            }
            const { person } = item;
            const label = person.name || "new person";
            return (
              <li key={`added-${person.id}`} className="roster-row roster-added">
                <div className="roster-name">
                  <input
                    type="text"
                    aria-label="Name"
                    placeholder={person.auto ? "name: read from the resume" : "name"}
                    value={person.name}
                    onChange={(event) => updateAdded(person.id, { name: event.target.value })}
                  />
                  <span className="tag mono roster-mark">{person.auto ? "FROM RESUME" : "ADDED"}</span>
                  <button
                    type="button"
                    className="link-button mono"
                    aria-label={`Remove ${label}`}
                    onClick={() => onAddedChange(added.filter((other) => other.id !== person.id))}
                  >
                    remove
                  </button>
                </div>
                <div className="roster-fields">
                  <input
                    type="text"
                    className="mono"
                    aria-label={`GitHub username for ${label}`}
                    placeholder={person.resume ? "github: link in resume" : "github username"}
                    value={person.github}
                    onChange={(event) => updateAdded(person.id, { github: event.target.value })}
                  />
                  <ResumeSelect
                    label={`Resume for ${label}`}
                    value={person.resume}
                    uploads={uploads}
                    onChange={(value) => updateAdded(person.id, { resume: value })}
                  />
                </div>
              </li>
            );
          })}
        </ul>
      )}
      <div className="roster-foot mono">
        <button
          type="button"
          className="link-button mono"
          onClick={() => {
            onAdd();
            setPage(Math.floor(rows.length / PAGE_SIZE));
          }}
        >
          + add person
        </button>
        <span className="muted">
          {rows.length} {rows.length === 1 ? "person" : "people"}
        </span>
        {pages > 1 && (
          <span className="roster-pages">
            <button type="button" aria-label="Previous page" disabled={page === 0} onClick={() => setPage(page - 1)}>
              ‹
            </button>
            <span>
              {page + 1}/{pages}
            </span>
            <button type="button" aria-label="Next page" disabled={page >= pages - 1} onClick={() => setPage(page + 1)}>
              ›
            </button>
          </span>
        )}
      </div>
    </div>
  );
}
