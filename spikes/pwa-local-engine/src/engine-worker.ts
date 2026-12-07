/* Dedicated worker hosting the browser-local engine.
 *
 * The page never parses, decodes or queries a trace itself: it posts requests
 * here (see product-backend.ts, `workerEngine`) and gets structured-clone
 * replies. Import reads the File chunk by chunk (LocalPwaBackend.importFile),
 * posts progress after every chunk and decode slice, and stops when a
 * `cancel` message arrives (the import awaits between chunks and slices, so
 * the message is delivered while it runs).
 */
import { LocalPwaBackend } from "./local-backend.ts";
import type { ImportProgress } from "./types.ts";

type WorkerRequest =
  | { type: "call"; id: number; method: string; args: unknown[] }
  | {
    type: "import";
    id: number;
    file: Blob;
    dbcs: Array<{ name: string; text: string }>;
    resolution: Record<number, string>;
    traceName: string;
  }
  | { type: "cancel" };

/* Read-only queries plus purge; import goes through its own message so it
 * can report progress and be cancelled. */
export const ENGINE_METHODS = [
  "status",
  "signals",
  "importJob",
  "trace",
  "traceLocate",
  "series",
  "cursor",
  "cursors",
  "frameSignals",
  "signalStats",
  "signalIntegral",
  "report",
  "exportCsv",
  "purge",
] as const;

type EngineScope = {
  postMessage: (message: unknown) => void;
  onmessage: ((event: { data: WorkerRequest }) => void) | null;
};

/** Answer engine requests arriving on `scope` (a worker global or, in tests, a MessagePort). */
export function serveEngine(scope: EngineScope, backend = new LocalPwaBackend()): LocalPwaBackend {
  let cancelRequested = false;

  const reply = (id: number, value: unknown) => scope.postMessage({ type: "result", id, value });
  const fail = (id: number, error: unknown) => scope.postMessage({
    type: "error",
    id,
    name: error instanceof Error ? error.name : "Error",
    message: error instanceof Error ? error.message : String(error),
  });

  const runImport = async (request: Extract<WorkerRequest, { type: "import" }>) => {
    cancelRequested = false;
    try {
      const result = await backend.importFile(request.file, request.dbcs, request.resolution, request.traceName, {
        shouldCancel: () => cancelRequested,
        onProgress: (job: ImportProgress) => scope.postMessage({ type: "progress", job }),
      });
      backend.traceName = request.traceName;
      reply(request.id, result);
    } catch (error) {
      fail(request.id, error);
    }
  };

  scope.onmessage = (event) => {
    const request = event.data;
    if (request.type === "cancel") {
      cancelRequested = true;
      return;
    }
    if (request.type === "import") {
      void runImport(request);
      return;
    }
    if (request.type === "call") {
      try {
        if (!(ENGINE_METHODS as readonly string[]).includes(request.method)) {
          throw new Error(`Unsupported engine call: ${request.method}`);
        }
        const method = (backend as unknown as Record<string, (...args: unknown[]) => unknown>)[request.method];
        reply(request.id, method.apply(backend, request.args));
      } catch (error) {
        fail(request.id, error);
      }
    }
  };
  return backend;
}

// Started as a dedicated worker: serve the page. Imported elsewhere (Node
// tests): do nothing until serveEngine is called.
const workerScope = (globalThis as { WorkerGlobalScope?: new () => unknown }).WorkerGlobalScope;
if (workerScope && globalThis instanceof workerScope) serveEngine(globalThis as unknown as EngineScope);
