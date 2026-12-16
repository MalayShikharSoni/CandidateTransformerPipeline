// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryRouter } from "react-router";
import { RunProvider } from "../lib/runStore";
import { SAMPLE_RESULT } from "../test/fixtures";
import { Workbench } from "./Workbench";

const STAGES = ["ingest", "extract", "normalize", "merge", "confidence", "project", "validate", "emit"];

/** One server-sent event, written as the API sends it. */
function sse(event: string, data: unknown) {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

/** A streaming /api/runs response, sent in small chunks like a real network. */
function streamResponse(text: string): Response {
  const bytes = new TextEncoder().encode(text);
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 37) controller.enqueue(bytes.slice(i, i + 37));
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { "content-type": "text/event-stream" } });
}

let runBody: FormData | null = null;
let runHeaders: Record<string, string> = {};
let health: Record<string, unknown> = {};
let runStatus = 200;

beforeEach(() => {
  sessionStorage.clear();
  runBody = null;
  runHeaders = {};
  runStatus = 200;
  health = { ok: true, llmAvailable: false, llmAccess: "off", llmDemo: false, githubToken: false };
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/health") {
        return Promise.resolve(Response.json(health));
      }
      if (url === "/api/runs") {
        runBody = init?.body as FormData;
        runHeaders = (init?.headers ?? {}) as Record<string, string>;
        if (runStatus !== 200) {
          return Promise.resolve(
            Response.json({ error: "Too many runs from your network. Try again in 12 min." }, { status: runStatus }),
          );
        }
        const events =
          STAGES.flatMap((stage) => [sse("stage", { stage, status: "start" }), sse("stage", { stage, status: "done" })]).join("") +
          sse("warning", SAMPLE_RESULT.warnings[0]) +
          sse("result", SAMPLE_RESULT);
        return Promise.resolve(streamResponse(events));
      }
      return Promise.reject(new Error(`unexpected fetch ${url}`));
    }),
  );
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** Renders the Workbench with an empty run store. */
function renderBench() {
  return render(
    <MemoryRouter>
      <RunProvider initial={null}>
        <Workbench />
      </RunProvider>
    </MemoryRouter>,
  );
}

describe("Workbench", () => {
  it("can't run with nothing added, and says the LLM is off on this server", async () => {
    renderBench();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /run pipeline/i }).disabled).toBe(true);
    await waitFor(() => expect(screen.getByText(/Not set up on this server/)).toBeTruthy());
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "LLM extraction" }).disabled).toBe(true);
  });

  it("previews the CSV, runs it, streams the log and shows the results", async () => {
    renderBench();
    const csv = new File(
      ["name,email,phone,current_company,title,resume_path\nAnanya Iyer,a@x.com,,Northwind Labs,SBE,resumes/ananya-iyer.pdf\n"],
      "batch.csv",
      { type: "text/csv" },
    );
    fireEvent.change(screen.getByLabelText("Recruiter CSV"), { target: { files: [csv] } });
    await waitFor(() => expect(screen.getByText("1 rows · 6 columns")).toBeTruthy());
    expect(screen.getByText("✗ MISSING")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /run pipeline/i }));

    await waitFor(() => expect(screen.getByRole("link", { name: "Open Ananya Iyer" })).toBeTruthy());
    expect(screen.getByText(/no uploaded file has this name/)).toBeTruthy();
    expect(screen.getByRole("status").textContent).toContain("DONE · 1 WARNING");
    expect(screen.getByText("9/10")).toBeTruthy();

    // The request carried the CSV and the chosen options.
    expect(runBody?.get("csv")).toBeInstanceOf(File);
    const options = runBody?.get("options");
    expect(typeof options).toBe("string");
    expect(JSON.parse(options as string)).toMatchObject({ llm: false });

    // The run is kept in this tab for the profile pages.
    expect(sessionStorage.getItem("canonverge.run.v1")).toContain("Ananya Iyer");
  });

  it("flags a CSV that is missing required columns", async () => {
    renderBench();
    const bad = new File(["name,email\nA,a@x.com\n"], "bad.csv");
    fireEvent.change(screen.getByLabelText("Recruiter CSV"), { target: { files: [bad] } });
    await waitFor(() => expect(screen.getByRole("alert").textContent).toContain("phone, current_company, title"));
  });

  async function loadCsv() {
    const csv = new File(["name,email,phone,current_company,title\nA,a@x.com,,Acme,Dev\n"], "batch.csv");
    fireEvent.change(screen.getByLabelText("Recruiter CSV"), { target: { files: [csv] } });
    await waitFor(() => expect(screen.getByText("1 rows · 5 columns")).toBeTruthy());
  }

  it("offers the demo without a code and sends a typed access code as a header, never in the form", async () => {
    health = { ok: true, llmAvailable: true, llmProvider: "Claude", llmAccess: "code", llmDemo: true, githubToken: false };
    renderBench();
    await loadCsv();
    const toggle = screen.getByRole<HTMLButtonElement>("button", { name: "LLM extraction" });
    await waitFor(() => expect(toggle.disabled).toBe(false));
    fireEvent.click(toggle);
    expect(screen.getByText(/Demo: replays saved answers for the sample batch/)).toBeTruthy();

    const codeField = screen.getByLabelText(/ACCESS CODE/);
    expect(codeField.getAttribute("type")).toBe("password");
    fireEvent.change(codeField, { target: { value: " open sesame " } });
    expect(screen.getByText(/Sends resume text to the Anthropic API/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /run pipeline/i }));
    await waitFor(() => expect(runHeaders["x-access-code"]).toBe("open sesame"));
    expect(runBody?.get("options")).not.toContain("sesame");
    expect(JSON.stringify(sessionStorage)).not.toContain("sesame");
  });

  it("shows the server's message when the run is refused", async () => {
    runStatus = 429;
    renderBench();
    await loadCsv();
    fireEvent.click(screen.getByRole("button", { name: /run pipeline/i }));
    await waitFor(() => expect(screen.getByRole("alert").textContent).toBe("Too many runs from your network. Try again in 12 min."));
    expect(screen.getByRole("status").textContent).toContain("FAILED");
  });
});

describe("People table", () => {
  const HEADER = "name,email,phone,current_company,title,github_username,resume_path";

  async function pickCsv(lines: string[]) {
    const csv = new File([[HEADER, ...lines].join("\n") + "\n"], "batch.csv");
    fireEvent.change(screen.getByLabelText("Recruiter CSV"), { target: { files: [csv] } });
    await waitFor(() => expect(screen.getByText(`${lines.length} rows · 7 columns`)).toBeTruthy());
  }

  function sentOptions() {
    return JSON.parse(runBody?.get("options") as string) as Record<string, unknown>;
  }

  it("prefills CSV rows, and sends only changed rows, each with its name", async () => {
    renderBench();
    await pickCsv(["Ana Lima,ana@x.com,,Acme,Dev,ana-gh,", "Bo Chen,bo@x.com,,Acme,Dev,,"]);
    const ana = screen.getByLabelText<HTMLInputElement>("GitHub username for Ana Lima");
    expect(ana.value).toBe("ana-gh");

    fireEvent.change(screen.getByLabelText("GitHub username for Bo Chen"), { target: { value: "bo-dev" } });
    expect(screen.getByText("EDITED")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: /run pipeline/i }));
    await waitFor(() => expect(runBody).not.toBeNull());
    expect(sentOptions().rowEdits).toEqual([{ row: 1, name: "Bo Chen", github_username: "bo-dev" }]);
    expect(sentOptions()).not.toHaveProperty("githubUser");
  });

  it("adds a person with + and links an uploaded resume to them", async () => {
    renderBench();
    await pickCsv(["Ana Lima,ana@x.com,,Acme,Dev,,"]);
    fireEvent.change(screen.getByLabelText("Resume files"), { target: { files: [new File(["cv"], "Kim Park.pdf")] } });
    await waitFor(() => expect(screen.getByText("NOT LINKED")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: "+ add person" }));
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Kim Park" } });
    fireEvent.change(screen.getByLabelText("GitHub username for Kim Park"), { target: { value: "kimp" } });
    fireEvent.change(screen.getByLabelText("Resume for Kim Park"), { target: { value: "Kim Park.pdf" } });
    expect(screen.getByText("READY")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /run pipeline/i }));
    await waitFor(() => expect(runBody).not.toBeNull());
    expect(sentOptions().extraRows).toEqual([{ name: "Kim Park", github_username: "kimp", resume_path: "Kim Park.pdf" }]);
  });

  it("runs on resumes alone: one row per resume, and no CSV in the request", async () => {
    renderBench();
    expect(screen.getByRole<HTMLButtonElement>("button", { name: /run pipeline/i }).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Resume files"), {
      target: { files: [new File(["a"], "a.pdf"), new File(["b"], "b.txt")] },
    });
    await waitFor(() => expect(screen.getByText("2 people")).toBeTruthy());
    expect(screen.getAllByText("FROM RESUME")).toHaveLength(2);
    expect(screen.getByText(/gets one only from its resume/)).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /run pipeline/i }));
    await waitFor(() => expect(runBody).not.toBeNull());
    expect(runBody?.get("csv")).toBeNull();
    expect(sentOptions().extraRows).toEqual([{ resume_path: "a.pdf" }, { resume_path: "b.txt" }]);
  });

  it("pages through a long CSV, ten people at a time", async () => {
    renderBench();
    await pickCsv(Array.from({ length: 12 }, (_, i) => `Person ${i + 1},p${i}@x.com,,Acme,Dev,,`));
    expect(screen.getByText("12 people")).toBeTruthy();
    expect(screen.getByText("1/2")).toBeTruthy();
    expect(screen.queryByLabelText("GitHub username for Person 11")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    expect(screen.getByLabelText("GitHub username for Person 11")).toBeTruthy();
    expect(screen.queryByLabelText("GitHub username for Person 1")).toBeNull();
  });
});
