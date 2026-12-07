import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { forEachTextLine, ImportCancelledError } from "../src/asc.ts";
import { serveEngine } from "../src/engine-worker.ts";
import {
  LocalPwaBackend,
  localTraceSizeRejection,
  MAX_LOCAL_TRACE_BYTES,
} from "../src/local-backend.ts";
import { createLocalProductBackend, workerEngine } from "../src/product-backend.ts";
import type { ImportProgress } from "../src/types.ts";

const FIX = path.resolve("tests/fixtures");
const SAMPLE_DBC = { name: "sample.dbc", text: readFixture("sample.dbc") };

function readFixture(name: string): string {
  return fs.readFileSync(path.join(FIX, name), "utf8");
}

/* Everything the UI reads after an import, for parity between the
 * whole-text path and the chunked File path. */
function snapshot(backend: LocalPwaBackend): unknown {
  const signals = backend.signals().signals as Array<{ message_name: string; signal_name: string; present: boolean }>;
  const plotted = signals.filter((signal) => signal.present).slice(0, 3);
  return {
    status: backend.status(),
    signals,
    trace: backend.trace({ limit: 1000 }),
    report: backend.report(),
    series: plotted.map((signal) => backend.series(signal.message_name, signal.signal_name)),
  };
}

async function viaText(text: string, name: string, dbcs = [SAMPLE_DBC]): Promise<unknown> {
  const backend = new LocalPwaBackend();
  await backend.importText(text, dbcs, {}, name);
  return snapshot(backend);
}

async function viaFile(text: string, name: string, chunkSize: number, dbcs = [SAMPLE_DBC]): Promise<unknown> {
  const backend = new LocalPwaBackend();
  await backend.importFile(new Blob([text]), dbcs, {}, name, { chunkSize });
  return snapshot(backend);
}

describe("chunked line reader", () => {
  it("yields the same lines as a whole-text split at every chunk size", async () => {
    const text = "a\r\nbb\n\nccc\r\ndéf\r\n\r\nlast";
    for (const chunkSize of [1, 2, 3, 5, 8, 64]) {
      const lines: string[] = [];
      await forEachTextLine(new Blob([text]), (line) => lines.push(line), { chunkSize });
      assert.deepEqual(lines, text.split(/\r?\n/), `chunkSize ${chunkSize}`);
    }
  });

  it("stops with ImportCancelledError when asked between chunks", async () => {
    let chunks = 0;
    await assert.rejects(
      () => forEachTextLine(new Blob(["x\n".repeat(100)]), () => {}, {
        chunkSize: 10,
        onProgress: () => { chunks += 1; },
        shouldCancel: () => chunks >= 2,
      }),
      ImportCancelledError,
    );
    assert.equal(chunks, 2);
  });
});

describe("LocalPwaBackend.importFile", () => {
  for (const name of ["sample.asc", "sample_dec.asc", "sample.trc", "malformed.trc"]) {
    it(`matches importText on ${name}, across chunk boundaries and CRLF`, async () => {
      const text = readFixture(name);
      const expected = await viaText(text, name);
      for (const chunkSize of [7, 64, 8 * 1024 * 1024]) {
        assert.deepEqual(await viaFile(text, name, chunkSize), expected, `chunkSize ${chunkSize}`);
      }
      const crlf = text.replaceAll("\r\n", "\n").replaceAll("\n", "\r\n");
      assert.deepEqual(await viaFile(crlf, name, 13), await viaText(crlf, name));
    });
  }

  it("detects a TRC from its header when the name says nothing", async () => {
    const text = readFixture("sample.trc");
    assert.deepEqual(await viaFile(text, "capture.txt", 32), await viaText(text, "capture.txt"));
    const backend = new LocalPwaBackend();
    await backend.importFile(new Blob([text]), [], {}, "capture.txt");
    assert.equal(backend.status().summary.frames, 4);
  });

  it("reports reading and decoding progress, then completes", async () => {
    const jobs: ImportProgress[] = [];
    const backend = new LocalPwaBackend();
    await backend.importFile(new Blob([readFixture("sample.asc")]), [SAMPLE_DBC], {}, "sample.asc", {
      chunkSize: 16,
      onProgress: (job) => jobs.push(job),
    });
    const reading = jobs.filter((job) => job.phase === "indexing");
    assert.ok(reading.length > 3, "one progress report per chunk");
    assert.match(reading.at(-1)?.detail ?? "", /Reading trace 100%/);
    for (let i = 1; i < jobs.length; i += 1) assert.ok(jobs[i].progress >= jobs[i - 1].progress);
    assert.equal(jobs.at(-1)?.phase, "complete");
    assert.equal(backend.importJob().phase, "complete");
  });

  it("cancels between chunks and leaves no trace loaded", async () => {
    const backend = new LocalPwaBackend();
    await backend.importText(readFixture("sample.asc"), [SAMPLE_DBC]);
    let reads = 0;
    await assert.rejects(
      () => backend.importFile(new Blob([readFixture("sample.asc")]), [SAMPLE_DBC], {}, "sample.asc", {
        chunkSize: 16,
        onProgress: (job) => { if (job.phase === "indexing") reads += 1; },
        shouldCancel: () => reads >= 3,
      }),
      (error: Error) => error instanceof ImportCancelledError && /no trace is loaded/.test(error.message),
    );
    assert.equal(backend.status().summary.frames, 0);
    assert.equal(backend.importJob().phase, "cancelled");
    assert.equal(backend.importJob().cancellable, false);
  });

  it("refuses an oversized trace before reading it", async () => {
    let sliced = false;
    const huge = { size: 1024 ** 3, slice: () => { sliced = true; return new Blob([]); } } as unknown as Blob;
    await assert.rejects(
      () => new LocalPwaBackend().importFile(huge, [SAMPLE_DBC], {}, "t1G.asc"),
      /This trace is 1024 MiB\. The browser app opens traces up to \d+ MiB\. Open it with the CanTraceDiag server \(server mode\)/,
    );
    assert.equal(sliced, false);
  });
});

describe("browser size guard", () => {
  it("accepts the supported 200 MB and refuses above the limit", () => {
    assert.ok(MAX_LOCAL_TRACE_BYTES >= 200 * 1024 * 1024);
    assert.equal(localTraceSizeRejection(200 * 1024 * 1024), null);
    assert.equal(localTraceSizeRejection(MAX_LOCAL_TRACE_BYTES), null);
    assert.match(localTraceSizeRejection(MAX_LOCAL_TRACE_BYTES + 1) ?? "", /server mode/);
  });

  it("ends a 1 GiB upload in the server-mode message, not an empty import", async () => {
    // A sparse file: 1 GiB of size without 1 GiB of disk or memory.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ctd-size-guard-"));
    const big = path.join(dir, "t1G.asc");
    fs.closeSync(fs.openSync(big, "w"));
    fs.truncateSync(big, 1024 ** 3);
    try {
      const file = new File([await fs.openAsBlob(big)], "t1G.asc");
      const form = new FormData();
      form.append("trace", file);
      form.append("dbcs", new File([SAMPLE_DBC.text], "sample.dbc"));
      const backend = createLocalProductBackend();
      await assert.rejects(() => backend.uploadWithProgress(form, () => {}), /server mode/);
      assert.equal(backend.__backend?.status().summary.frames, 0);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("worker engine protocol", () => {
  function connect(): { backend: ReturnType<typeof createLocalProductBackend>; close: () => void } {
    const { port1, port2 } = new MessageChannel();
    serveEngine(port2 as unknown as Parameters<typeof serveEngine>[0]);
    const worker = Object.assign(port1, { onerror: null }) as unknown as Parameters<typeof workerEngine>[0];
    return {
      backend: createLocalProductBackend({ engine: workerEngine(worker) }),
      close: () => { port1.close(); port2.close(); },
    };
  }

  async function withWindow<T>(run: () => Promise<T>): Promise<T> {
    const hadWindow = "window" in globalThis;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { location: { href: "http://localhost/" } },
    });
    try {
      return await run();
    } finally {
      if (!hadWindow) delete (globalThis as { window?: unknown }).window;
    }
  }

  function form(): FormData {
    const data = new FormData();
    data.append("trace", new File([readFixture("sample.asc")], "sample.asc"));
    data.append("dbcs", new File([SAMPLE_DBC.text], "sample.dbc"));
    return data;
  }

  it("imports through the worker and answers the same queries as in process", async () => {
    const expected = new LocalPwaBackend();
    await expected.importText(readFixture("sample.asc"), [SAMPLE_DBC], {}, "sample.asc");
    expected.traceName = "sample.asc";
    const { backend, close } = connect();
    try {
      await withWindow(async () => {
        const storage = new Map<string, string>();
        Object.defineProperty(globalThis, "localStorage", {
          configurable: true,
          value: {
            getItem: (key: string) => storage.get(key) ?? null,
            setItem: (key: string, value: string) => storage.set(key, value),
            removeItem: (key: string) => storage.delete(key),
          },
        });
        try {
          let handedOver = false;
          const result = await backend.uploadWithProgress(form(), () => {}, () => { handedOver = true; });
          assert.ok(handedOver, "import-job polling starts at once");
          assert.equal((result as { needs_resolution: boolean }).needs_resolution, false);
          assert.equal(backend.__backend, undefined);
          assert.deepEqual(await backend.api("/api/status"), expected.status());
          assert.deepEqual(await backend.api("/api/signals"), expected.signals());
          assert.deepEqual(await backend.api("/api/trace?limit=50"), expected.trace({ limit: 50 }));
          assert.deepEqual(await backend.api("/api/report"), expected.report());
          assert.deepEqual(
            await backend.api("/api/series?message=EngineData&signal=EngineSpeed"),
            expected.series("EngineData", "EngineSpeed"),
          );
          assert.equal((await backend.api("/api/import-job") as ImportProgress).phase, "complete");
          assert.deepEqual(await backend.api("/api/import-cancel", { method: "POST" }), {
            cancelled: false,
            reason: "No cancellable import job.",
          });
          await assert.rejects(() => backend.engine.call("importText", "", []), /Unsupported engine call/);
        } finally {
          delete (globalThis as { localStorage?: unknown }).localStorage;
        }
      });
    } finally {
      close();
    }
  });

  it("cancels a running worker import from /api/import-cancel", async () => {
    const { backend, close } = connect();
    try {
      await withWindow(async () => {
        const big = new File([readFixture("sample.asc").repeat(20_000)], "big.asc");
        const data = new FormData();
        data.append("trace", big);
        data.append("dbcs", new File([SAMPLE_DBC.text], "sample.dbc"));
        const run = backend.uploadWithProgress(data, () => {});
        const outcome = run.then(() => "completed", (error: Error) => error.message);
        assert.equal((await backend.api("/api/import-job") as ImportProgress).cancellable, true);
        // Wait until the worker reports reading or sorting, then cancel
        // mid-import. In this single-thread test the poll only runs at the
        // import's yield points.
        for (let tries = 0; tries < 2000; tries += 1) {
          const job = await backend.api("/api/import-job") as ImportProgress;
          if (/Reading trace|Sorting frames|Decoding/.test(job.detail ?? "")) break;
          await new Promise((resolve) => setTimeout(resolve, 1));
        }
        assert.deepEqual(await backend.api("/api/import-cancel", { method: "POST" }), { cancelled: true });
        assert.match(await outcome, /Import cancelled; no trace is loaded/);
        const job = await backend.api("/api/import-job") as ImportProgress;
        assert.equal(job.cancellable, false);
        assert.equal(((await backend.api("/api/status")) as { summary: { frames: number } }).summary.frames, 0);
      });
    } finally {
      close();
    }
  });

  it("cancels before the engine starts while DBC files are read", async () => {
    const { backend, close } = connect();
    try {
      await withWindow(async () => {
        const run = backend.uploadWithProgress(form(), () => {});
        assert.deepEqual(await backend.api("/api/import-cancel", { method: "POST" }), { cancelled: true });
        await assert.rejects(run, /Import cancelled; the previous analysis is unchanged/);
        assert.equal((await backend.api("/api/import-job") as ImportProgress).cancellable, false);
      });
    } finally {
      close();
    }
  });
});
