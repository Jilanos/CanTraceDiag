import { LocalPwaBackend, localTraceRejection, localTraceSizeRejection } from "./local-backend.ts";
import type { ImportProgress } from "./types.ts";

type LocalDbc = {
  digest: string;
  name: string;
  text: string;
  last_used: string;
};

type PendingImport = {
  trace: Blob;
  traceName: string;
  dbcs: Array<{ name: string; text: string }>;
  digests: string[];
};

const LIBRARY_KEY = "ctd.pwa.dbc-library.v1";
/* Ordered content digests of the last successfully completed load (req_032).
 * Survives a browser reload; a legacy value (plain array of DBC names) is
 * migrated only where the name matches exactly one library entry. */
const HISTORY_KEY = "ctd.pwa.last-dbc-selection.v1";

/* Where the engine runs. The browser build hosts it in a dedicated worker
 * (engine-worker.ts) so parsing, decoding and queries never block the page;
 * Node tests run the same LocalPwaBackend in process. Both answer the same
 * calls asynchronously. */
export type LocalEngine = {
  call: (method: string, ...args: unknown[]) => Promise<unknown>;
  importFile: (
    file: Blob,
    dbcs: Array<{ name: string; text: string }>,
    resolution: Record<number, string>,
    traceName: string,
    onProgress: (job: ImportProgress) => void,
  ) => Promise<Record<string, unknown>>;
  cancel: () => void;
};

export function inProcessEngine(backend: LocalPwaBackend): LocalEngine {
  let cancelRequested = false;
  return {
    async call(method, ...args) {
      const fn = (backend as unknown as Record<string, (...rest: unknown[]) => unknown>)[method];
      if (typeof fn !== "function") throw new Error(`Unsupported engine call: ${method}`);
      return fn.apply(backend, args);
    },
    async importFile(file, dbcs, resolution, traceName, onProgress) {
      cancelRequested = false;
      const result = await backend.importFile(file, dbcs, resolution, traceName, {
        onProgress,
        shouldCancel: () => cancelRequested,
      });
      backend.traceName = traceName;
      return result;
    },
    cancel() {
      cancelRequested = true;
    },
  };
}

type WorkerLike = {
  postMessage: (message: unknown) => void;
  onmessage: ((event: { data: any }) => void) | null;
  onerror: ((event: { message?: string }) => void) | null;
};

export function workerEngine(worker: WorkerLike): LocalEngine {
  let nextId = 1;
  const waiting = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  let progressListener: ((job: ImportProgress) => void) | null = null;
  worker.onmessage = (event) => {
    const message = event.data || {};
    if (message.type === "progress") {
      progressListener?.(message.job);
      return;
    }
    const entry = waiting.get(message.id);
    if (!entry) return;
    waiting.delete(message.id);
    if (message.type === "result") {
      entry.resolve(message.value);
    } else {
      const error = new Error(message.message || "Browser engine request failed.");
      error.name = message.name || "Error";
      entry.reject(error);
    }
  };
  worker.onerror = (event) => {
    const error = new Error(`Browser engine stopped: ${event?.message || "worker error"}. Reload the page.`);
    for (const entry of waiting.values()) entry.reject(error);
    waiting.clear();
  };
  const send = (message: Record<string, unknown>) => new Promise<any>((resolve, reject) => {
    const id = nextId++;
    waiting.set(id, { resolve, reject });
    worker.postMessage({ ...message, id });
  });
  return {
    call: (method, ...args) => send({ type: "call", method, args }),
    async importFile(file, dbcs, resolution, traceName, onProgress) {
      progressListener = onProgress;
      try {
        return await send({ type: "import", file, dbcs, resolution, traceName });
      } finally {
        progressListener = null;
      }
    },
    cancel() {
      worker.postMessage({ type: "cancel" });
    },
  };
}

export function createLocalProductBackend(options: { engine?: LocalEngine } = {}): {
  api: (path: string, opts?: RequestInit) => Promise<unknown>;
  uploadWithProgress: (
    formData: FormData,
    onProgress: (fraction: number) => void,
    onUploadComplete?: () => void,
  ) => Promise<unknown>;
  engine: LocalEngine;
  /** In-process engine only (Node tests); undefined when the engine runs in a worker. */
  __backend: LocalPwaBackend | undefined;
} {
  const backend = options.engine ? undefined : new LocalPwaBackend();
  const engine = options.engine ?? inProcessEngine(backend as LocalPwaBackend);
  let pending: PendingImport | null = null;
  const IDLE_JOB: ImportProgress = { phase: "idle", progress: 0, cancellable: false };
  let job: ImportProgress = IDLE_JOB;
  let importing = false;
  let cancelPending = false;

  // The UI polls /api/import-job every 500 ms: it is answered here from the
  // last progress message, without a round trip to a worker busy importing.
  async function runImport(
    trace: Blob,
    dbcs: Array<{ name: string; text: string }>,
    resolution: Record<number, string>,
    traceName: string,
  ): Promise<Record<string, unknown>> {
    importing = true;
    job = { phase: "indexing", progress: 0.02, cancellable: true, detail: "Starting import" };
    try {
      if (cancelPending) {
        // Cancelled while the DBC files were read: the engine was not touched.
        throw new Error("Import cancelled; the previous analysis is unchanged.");
      }
      return await engine.importFile(trace, dbcs, resolution, traceName, (next) => { job = next; });
    } catch (error) {
      if (job.cancellable) job = { phase: "failed", progress: 1, cancellable: false };
      throw error;
    } finally {
      importing = false;
      cancelPending = false;
    }
  }

  async function api(path: string, opts: RequestInit = {}): Promise<unknown> {
    const url = new URL(path, window.location.href);
    if (url.pathname === "/api/status") return engine.call("status");
    if (url.pathname.startsWith("/api/export-asc")) {
      // Server-only capability; the status above advertises no capabilities,
      // so the UI never offers it. Refuse explicitly should anything ask.
      throw new Error("Raw ASC trace export needs the CanTraceDiag server app; the browser app exports selected signals as CSV.");
    }
    if (url.pathname === "/api/signals") return engine.call("signals");
    if (url.pathname === "/api/import-job") return job;
    if (url.pathname === "/api/import-cancel") {
      if (!importing) return { cancelled: false, reason: "No cancellable import job." };
      cancelPending = true;
      engine.cancel();
      job = { ...job, phase: "cancelling", cancellable: false, detail: "Cancelling import" };
      return { cancelled: true };
    }
    if (url.pathname === "/api/dbc-library") {
      const library = await readLibrary();
      const digests = readHistory(library);
      const names = new Map(library.map((entry) => [entry.digest, entry.name]));
      return {
        dbcs: library.map(({ text, ...entry }) => entry),
        last_session_digests: digests,
        last_session: digests.map((digest) => names.get(digest)).filter(Boolean),
      };
    }
    if (url.pathname === "/api/report") return engine.call("report");
    if (url.pathname === "/api/workspace-purge") {
      await engine.call("purge");
      pending = null;
      job = IDLE_JOB;
      removeStored(LIBRARY_KEY);
      removeStored(HISTORY_KEY);
      return { purged: true };
    }
    if (url.pathname === "/api/resolve") {
      if (!pending) throw new Error("No load is awaiting DBC conflict resolution.");
      const body = JSON.parse(String(opts.body || "{}"));
      const resolution = parseResolution(body.resolution || {});
      const result = await runImport(pending.trace, pending.dbcs, resolution, pending.traceName);
      if (!result.needs_resolution) {
        writeHistory(pending.digests);
        pending = null;
      }
      return result;
    }
    if (url.pathname === "/api/series") {
      return engine.call("series", required(url, "message"), required(url, "signal"), {
        start: numberParam(url, "start"),
        end: numberParam(url, "end"),
        maxPoints: numberParam(url, "max_points"),
      });
    }
    if (url.pathname === "/api/cursor") {
      const result = await engine.call("cursor", required(url, "message"), required(url, "signal"), Number(required(url, "at")));
      if (!result) throw new Error("No sample for that signal.");
      return result;
    }
    if (url.pathname === "/api/cursors") {
      const body = JSON.parse(String(opts.body || "{}"));
      return engine.call("cursors", body.signals || [], body.a, body.b);
    }
    if (url.pathname === "/api/signal-stats") {
      return engine.call(
        "signalStats",
        required(url, "message"),
        required(url, "signal"),
        numberParam(url, "start"),
        numberParam(url, "end"),
      );
    }
    if (url.pathname === "/api/signal-integral") {
      return engine.call(
        "signalIntegral",
        required(url, "message"),
        required(url, "signal"),
        Number(required(url, "a")),
        Number(required(url, "b")),
      );
    }
    if (url.pathname === "/api/trace") return engine.call("trace", traceParams(url));
    if (url.pathname === "/api/trace-locate") return engine.call("traceLocate", Number(required(url, "at")), traceParams(url));
    if (url.pathname === "/api/frame-signals") return engine.call("frameSignals", Number(required(url, "at")), Number(required(url, "id")));
    throw new Error(`Unsupported local PWA endpoint: ${url.pathname}`);
  }

  async function uploadWithProgress(
    formData: FormData,
    onProgress: (fraction: number) => void,
    onUploadComplete?: () => void,
  ): Promise<unknown> {
    onProgress(0.05);
    const trace = formData.get("trace");
    if (!(trace instanceof File)) throw new Error("Trace file must be selected.");
    // The picker's accept filter is advisory -- an operator can still choose
    // "All files" -- so the boundary is enforced here, before any read.
    const rejection = localTraceRejection(trace.name) ?? localTraceSizeRejection(trace.size);
    if (rejection) throw new Error(rejection);
    importing = true;
    cancelPending = false;
    job = { phase: "loading_dbc", progress: 0.01, cancellable: true, detail: "Reading DBC files" };
    try {
      return await importTrace(trace, formData, onUploadComplete);
    } catch (error) {
      importing = false;
      if (job.cancellable) job = { phase: "failed", progress: 1, cancellable: false };
      throw error;
    }
  }

  async function importTrace(trace: File, formData: FormData, onUploadComplete?: () => void): Promise<unknown> {
    const freshDbcs = formData.getAll("dbcs").filter((entry): entry is File => entry instanceof File);
    const libraryDigests = formData.getAll("library").map(String);
    const library = await readLibrary();
    const uploadedDbcs = await Promise.all(freshDbcs.map(async (file) => {
      const text = await file.text();
      return { name: file.name, text, digest: await digestText(text) };
    }));
    // Content identity, not names: identical content is loaded (and
    // remembered) once, while same-name different content stays distinct.
    const byDigest = new Map(library.map((entry) => [entry.digest, entry]));
    const chosen = new Map<string, { name: string; text: string }>();
    for (const dbc of uploadedDbcs) if (!chosen.has(dbc.digest)) chosen.set(dbc.digest, { name: dbc.name, text: dbc.text });
    for (const digest of libraryDigests) {
      const entry = byDigest.get(digest);
      if (entry && !chosen.has(digest)) chosen.set(digest, { name: entry.name, text: entry.text });
    }
    const dbcs = [...chosen.values()];
    const digests = [...chosen.keys()];
    if (!dbcs.length) throw new Error("Choose at least one DBC file or local library entry.");
    // No transfer phase: hand over to import-job polling right away, which
    // shows the engine's per-chunk progress and enables cancel.
    const importRun = runImport(trace, dbcs, {}, trace.name);
    onUploadComplete?.();
    const result = await importRun;
    try {
      await saveDbcs(uploadedDbcs);
    } catch (error) {
      throw new Error(storageErrorMessage(error));
    }
    if (result && typeof result === "object" && "needs_resolution" in result && result.needs_resolution) {
      // History only moves once the conflict is resolved (see /api/resolve).
      pending = { trace, traceName: trace.name, dbcs, digests };
    } else {
      pending = null;
      writeHistory(digests);
    }
    return result;
  }

  return { api, uploadWithProgress, engine, __backend: backend };
}

export async function exportLocalProductBlob(payload: {
  signals: Array<{ message: string; signal: string }>;
  scope: string;
  format: string;
  start?: number;
  end?: number;
}, backendApi: ReturnType<typeof createLocalProductBackend>): Promise<Blob> {
  const csv = await backendApi.engine.call("exportCsv", payload.signals, {
    start: payload.scope === "full" ? undefined : payload.start,
    end: payload.scope === "full" ? undefined : payload.end,
    format: payload.format,
  });
  return new Blob([csv], { type: "text/csv;charset=utf-8" });
}

function traceParams(url: URL): Parameters<LocalPwaBackend["trace"]>[0] {
  return {
    offset: numberParam(url, "offset"),
    cursor: textParam(url, "cursor"),
    limit: numberParam(url, "limit"),
    start: numberParam(url, "start"),
    end: numberParam(url, "end"),
    includeFrames: boolParam(url, "frames", true),
    includeEvents: boolParam(url, "events", true),
    idHex: textParam(url, "id"),
    message: textParam(url, "message"),
    direction: textParam(url, "direction"),
    decodeStatus: textParam(url, "status"),
    eventType: textParam(url, "event_type"),
    signal: textParam(url, "signal"),
  };
}

function required(url: URL, key: string): string {
  const value = url.searchParams.get(key);
  if (value === null || value === "") throw new Error(`Missing parameter: ${key}`);
  return value;
}

function textParam(url: URL, key: string): string | undefined {
  return url.searchParams.get(key) || undefined;
}

function numberParam(url: URL, key: string): number | undefined {
  const value = url.searchParams.get(key);
  if (value === null || value === "") return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function boolParam(url: URL, key: string, fallback: boolean): boolean {
  const value = url.searchParams.get(key);
  if (value === null || value === "") return fallback;
  return value === "true" || value === "1";
}

function parseResolution(input: Record<string, string>): Record<number, string> {
  return Object.fromEntries(Object.entries(input).map(([id, choice]) => [Number.parseInt(id, 16), choice]));
}

async function readLibrary(): Promise<LocalDbc[]> {
  try {
    const parsed = JSON.parse(localStorage.getItem(LIBRARY_KEY) || "[]");
    if (!Array.isArray(parsed)) return [];
    return migrateLibrary(parsed.filter(isLocalDbc));
  } catch {
    return [];
  }
}

function readHistory(library: LocalDbc[]): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(localStorage.getItem(HISTORY_KEY) || "null");
  } catch {
    return [];
  }
  const known = new Set(library.map((entry) => entry.digest));
  if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
    const digests = (parsed as { digests?: unknown }).digests;
    if (!Array.isArray(digests)) return [];
    return [...new Set(digests.filter((d): d is string => typeof d === "string" && known.has(d)))];
  }
  if (Array.isArray(parsed)) {
    // Legacy name-only history: migrate unique exact name matches only.
    const migrated: string[] = [];
    for (const name of parsed) {
      if (typeof name !== "string") continue;
      const matches = library.filter((entry) => entry.name === name);
      if (matches.length === 1 && !migrated.includes(matches[0].digest)) migrated.push(matches[0].digest);
    }
    writeHistory(migrated);
    return migrated;
  }
  return [];
}

function writeHistory(digests: string[]): void {
  try {
    localStorage.setItem(HISTORY_KEY, JSON.stringify({ version: 1, digests }));
  } catch (error) {
    // Remembered defaults are a convenience: never fail a completed import.
    console.warn("Could not remember the DBC selection", error);
  }
}

function removeStored(key: string): void {
  try {
    localStorage.removeItem(key);
  } catch (error) {
    console.warn("Could not clear local storage entry", key, error);
  }
}

async function saveDbcs(dbcs: Array<{ name: string; text: string }>): Promise<void> {
  const now = new Date().toISOString();
  const current = await readLibrary();
  const byDigest = new Map(current.map((entry) => [entry.digest, entry]));
  for (const dbc of dbcs) {
    const digest = await digestText(dbc.text);
    byDigest.set(digest, { digest, name: dbc.name, text: dbc.text, last_used: now });
  }
  localStorage.setItem(LIBRARY_KEY, JSON.stringify([...byDigest.values()].slice(-20)));
}

async function migrateLibrary(entries: LocalDbc[]): Promise<LocalDbc[]> {
  const byDigest = new Map<string, LocalDbc>();
  let changed = false;
  for (const entry of entries) {
    const digest = await digestText(entry.text);
    if (digest !== entry.digest) changed = true;
    byDigest.set(digest, { ...entry, digest });
  }
  const migrated = [...byDigest.values()].slice(-20);
  if (changed || migrated.length !== entries.length) {
    localStorage.setItem(LIBRARY_KEY, JSON.stringify(migrated));
  }
  return migrated;
}

function storageErrorMessage(error: unknown): string {
  if (error instanceof DOMException && error.name === "QuotaExceededError") {
    return "Local DBC library quota exceeded. Purge saved DBCs or use fewer/lighter DBC files, then retry.";
  }
  if (error instanceof Error) return error.message;
  return "Local DBC library storage failed.";
}

async function digestText(text: string): Promise<string> {
  if (!globalThis.crypto?.subtle) {
    throw new Error("Secure browser cryptography is required to store DBC files safely.");
  }
  const bytes = new TextEncoder().encode(text);
  const hash = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function isLocalDbc(value: unknown): value is LocalDbc {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.digest === "string"
    && typeof entry.name === "string"
    && typeof entry.text === "string"
    && typeof entry.last_used === "string";
}
