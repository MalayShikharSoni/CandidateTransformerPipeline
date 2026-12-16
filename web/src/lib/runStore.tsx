import { createContext, useCallback, useContext, useMemo, useState, type ReactNode } from "react";
import type { RunResult } from "./types";

/**
 * The latest run's results, kept in the browser only: memory, mirrored to
 * sessionStorage so a reload or opening a profile doesn't lose them. Nothing
 * is stored on the server.
 */

const KEY = "canonverge.run.v1";

/** The last run's result, numbered, with when it finished. */
export interface StoredRun {
  runNo: number;
  finishedAt: string;
  result: RunResult;
}

/** The shared run store: the last run and functions to replace or clear it. */
interface RunStore {
  run: StoredRun | null;
  save: (result: RunResult) => StoredRun;
  clear: () => void;
}

/** The React context that holds the run store. */
const Context = createContext<RunStore | null>(null);

/** The run saved in this browser tab (sessionStorage), or null. */
function load(): StoredRun | null {
  try {
    const raw = sessionStorage.getItem(KEY);
    return raw === null ? null : (JSON.parse(raw) as StoredRun);
  } catch {
    return null;
  }
}

/** Keeps the last run for every page and saves it in sessionStorage, so a reload keeps it. */
export function RunProvider({ children, initial }: { children: ReactNode; initial?: StoredRun | null }) {
  const [run, setRun] = useState<StoredRun | null>(() => (initial !== undefined ? initial : load()));

  /** Stores a finished run with the next run number, in state and in sessionStorage. */
  const save = useCallback((result: RunResult) => {
    let next: StoredRun | null = null;
    setRun((previous) => {
      next = { runNo: (previous?.runNo ?? 0) + 1, finishedAt: new Date().toISOString(), result };
      try {
        sessionStorage.setItem(KEY, JSON.stringify(next));
      } catch {
        // storage full or blocked: the run still works for this page view
      }
      return next;
    });
    return next ?? { runNo: 1, finishedAt: new Date().toISOString(), result };
  }, []);

  /** Forgets the stored run. */
  const clear = useCallback(() => {
    setRun(null);
    try {
      sessionStorage.removeItem(KEY);
    } catch {
      // nothing to clear
    }
  }, []);

  /** The store passed to every page, rebuilt only when the run changes. */
  const value = useMemo(() => ({ run, save, clear }), [run, save, clear]);
  return <Context.Provider value={value}>{children}</Context.Provider>;
}

/** The run store. Must be used inside RunProvider. */
export function useRun(): RunStore {
  const store = useContext(Context);
  if (store === null) throw new Error("useRun must be used inside <RunProvider>");
  return store;
}
