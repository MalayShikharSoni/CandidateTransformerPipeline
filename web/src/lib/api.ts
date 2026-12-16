import { createSseParser } from "./sse";
import type { Health, RunEvent } from "./types";

/** What the Workbench sends to start a run. */
export interface RunRequest {
  /** Optional when extraRows adds at least one person. */
  csv?: File;
  resumes: File[];
  options: {
    llm: boolean;
    asOf?: string;
    githubUser?: string;
    config?: unknown;
    /** People-table changes to CSV rows, each with the row's name so the server can check it. */
    rowEdits?: Array<{ row: number; name: string; github_username?: string; resume_path?: string }>;
    /** People added outside the CSV. */
    extraRows?: Array<{ name?: string; github_username?: string; resume_path?: string }>;
  };
  /** Unlocks real LLM runs on servers that require one. Sent as a header, never stored. */
  accessCode?: string;
}

/** Asks the API which features are available (LLM, GitHub token...). */
export async function fetchHealth(signal?: AbortSignal): Promise<Health> {
  const response = await fetch("/api/health", { signal });
  if (!response.ok) throw new Error(`health check failed (HTTP ${response.status})`);
  return (await response.json()) as Health;
}

/**
 * Starts a run and calls onEvent for each server-sent event as it arrives.
 * Resolves when the stream ends; rejects with the server's message on a bad request.
 */
export async function startRun(
  request: RunRequest,
  onEvent: (event: RunEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const form = new FormData();
  if (request.csv) form.append("csv", request.csv);
  for (const resume of request.resumes) form.append("resumes", resume);
  form.append("options", JSON.stringify(request.options));

  const headers: Record<string, string> = {};
  if (request.accessCode) headers["x-access-code"] = request.accessCode;
  const response = await fetch("/api/runs", { method: "POST", body: form, headers, signal });
  if (!response.ok || response.body === null) {
    let message = `the server answered HTTP ${response.status}`;
    try {
      const body = (await response.json()) as { error?: string };
      if (body.error) message = body.error;
    } catch {
      // keep the generic message
    }
    throw new Error(message);
  }

  const parser = createSseParser(({ event, data }) => {
    try {
      const parsed: unknown = JSON.parse(data);
      onEvent({ event, data: parsed } as RunEvent);
    } catch {
      // ignore a malformed event rather than abort the run view
    }
  });
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    parser.feed(value);
  }
  parser.end();
}
