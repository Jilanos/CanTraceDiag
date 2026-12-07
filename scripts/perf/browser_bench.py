"""Headless-Chromium benchmark of trace opening and plot navigation.

Drives the real UI (file pickers, Load button, signal checkboxes, wheel zoom,
pan through the same ``setView`` the pointer handler uses) in either:

* ``--mode pwa``: the static PWA from ``spikes/pwa-local-engine/site`` served by
  a plain static HTTP server (the same artifact as the hosted app);
* ``--mode server``: ``cantracediag serve`` with an ephemeral workspace.

Timings are taken inside the page (``performance.now()``); long tasks come from
a ``PerformanceObserver('longtask')``; memory is sampled from the process tree
(browser renderer, whole browser, server) every 200 ms, plus the CDP JS heap.

    .venv/bin/python scripts/perf/browser_bench.py --mode pwa \
        --trace tmp/perf/t10M.asc --dbc tmp/perf/perf.dbc --out tmp/perf/results

A memory watchdog kills the browser if browser+server RSS exceeds
``--rss-limit-mb`` so a runaway import cannot take the host down.
"""

from __future__ import annotations

import argparse
import json
import os
import socket
import subprocess
import sys
import threading
import time
import urllib.request
from pathlib import Path

import psutil

INIT_JS = r"""
(() => {
  const perf = window.__perf = { lt: [] };
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) perf.lt.push([e.startTime, e.duration]);
    }).observe({ type: "longtask", buffered: true });
  } catch (e) { perf.ltError = String(e); }
  perf.frame = () => new Promise((r) => requestAnimationFrame(() => r(performance.now())));
  perf.until = (cond, timeoutMs = 3600000) => new Promise((resolve, reject) => {
    const start = performance.now();
    const tick = () => {
      let ok = false;
      try { ok = cond(); } catch (e) { ok = false; }
      if (ok) return resolve(performance.now());
      if (performance.now() - start > timeoutMs) return reject(new Error("timeout"));
      setTimeout(tick, 4);
    };
    tick();
  });
  perf.longTasksSince = (t) => {
    const xs = perf.lt.filter(([s]) => s >= t).map(([, d]) => d);
    return { count: xs.length, total_ms: Math.round(xs.reduce((a, b) => a + b, 0)),
             max_ms: Math.round(xs.length ? Math.max(...xs) : 0) };
  };
})();
"""

READY_JS = """() => { const c = window.__ctd; return !!(c && c.state.loaded &&
  document.getElementById('statusLed').classList.contains('indexed') &&
  c.state.trace && c.state.trace.rows && c.state.trace.rows.length > 0); }"""


def free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def wait_http(url: str, timeout: float = 60) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        try:
            urllib.request.urlopen(url, timeout=2).read(64)
            return
        except Exception:
            time.sleep(0.2)
    raise TimeoutError(url)


class Sampler:
    """Peak RSS of browser renderer / whole browser / server, with a watchdog."""

    def __init__(self, server_pid: int | None, limit_mb: int):
        self.server_pid = server_pid
        self.limit = limit_mb * 1024 * 1024
        self.peak = {"renderer_mb": 0.0, "browser_total_mb": 0.0, "server_mb": 0.0}
        self.killed = False
        self._stop = threading.Event()
        self._thread = threading.Thread(target=self._run, daemon=True)
        self.marks: dict[str, dict] = {}

    def start(self) -> Sampler:
        self._thread.start()
        return self

    def stop(self) -> dict:
        self._stop.set()
        self._thread.join(2)
        return {k: round(v, 1) for k, v in self.peak.items()}

    def snapshot(self) -> dict:
        me = psutil.Process()
        renderer = browser = server = 0
        server_tree = set()
        if self.server_pid:
            try:
                sp = psutil.Process(self.server_pid)
                server_tree = {sp.pid, *(c.pid for c in sp.children(recursive=True))}
                server = sum(psutil.Process(p).memory_info().rss for p in server_tree)
            except psutil.Error:
                pass
        for child in me.children(recursive=True):
            if child.pid in server_tree:
                continue
            try:
                cmd = " ".join(child.cmdline())
                if "chrom" not in cmd and "headless_shell" not in cmd:
                    continue
                rss = child.memory_info().rss
            except psutil.Error:
                continue
            browser += rss
            if "--type=renderer" in cmd:
                renderer = max(renderer, rss)
        return {
            "renderer_mb": renderer / 2**20,
            "browser_total_mb": browser / 2**20,
            "server_mb": server / 2**20,
        }

    def _run(self) -> None:
        while not self._stop.is_set():
            snap = self.snapshot()
            for k, v in snap.items():
                self.peak[k] = max(self.peak[k], v)
            if (
                snap["browser_total_mb"] + snap["server_mb"]
            ) * 2**20 > self.limit and not self.killed:
                self.killed = True
                for child in psutil.Process().children(recursive=True):
                    try:
                        if "--type=renderer" in " ".join(child.cmdline()):
                            child.kill()
                    except psutil.Error:
                        pass
            self._stop.wait(0.2)


def worker_heap_mb(browser) -> dict | None:
    """JS heap used by the engine worker, through a browser-level CDP session.

    The page heap metric does not include dedicated workers, and
    performance.memory is not exposed in them.
    """
    try:
        cdp = browser.new_browser_cdp_session()
        targets = cdp.send("Target.getTargets")["targetInfos"]
        workers = [t for t in targets if t.get("type") == "worker"]
        if not workers:
            return None
        replies: list[dict] = []
        cdp.on("Target.receivedMessageFromTarget", lambda e: replies.append(e))
        session = cdp.send(
            "Target.attachToTarget", {"targetId": workers[0]["targetId"], "flatten": False}
        )["sessionId"]
        request = json.dumps({"id": 1, "method": "Runtime.getHeapUsage"})
        cdp.send("Target.sendMessageToTarget", {"sessionId": session, "message": request})
        for _ in range(50):
            for reply in replies:
                message = json.loads(reply["message"])
                if message.get("id") == 1:
                    cdp.send("Target.detachFromTarget", {"sessionId": session})
                    cdp.detach()
                    usage = message["result"]
                    # Typed-array storage sits outside usedSize; report both.
                    return {
                        "used_mb": round(usage["usedSize"] / 2**20, 1),
                        "backing_store_mb": round(usage.get("backingStorageSize", 0) / 2**20, 1),
                    }
            cdp.send("Browser.getVersion")  # a round trip delivers pending events
            time.sleep(0.02)
        print("worker heap: no reply from the worker target", file=sys.stderr)
        cdp.detach()
    except Exception as exc:
        print(f"worker heap: {exc}", file=sys.stderr)
        return None
    return None


def js_heap_mb(cdp) -> float | None:
    try:
        metrics = {m["name"]: m["value"] for m in cdp.send("Performance.getMetrics")["metrics"]}
        return round(metrics.get("JSHeapUsedSize", 0) / 2**20, 1)
    except Exception:
        return None


def pick_signals(page, n: int) -> list[str]:
    # Heaviest realistic picks: first signal of the 10 ms messages (Msg0, Msg5, ...).
    return page.evaluate(
        """(n) => { const s = window.__ctd.state.signals.filter((x) => x.present !== false);
        const byName = new Map(s.map((x) => [`${x.message_name}.${x.signal_name}`, x]));
        const out = [];
        for (let i = 0; out.length < n && i < 150; i += 5) {
          const k = `Msg${i}.S${i}_0`; if (byName.has(k)) out.push(k);
        }
        return out; }""",
        n,
    )


TOGGLE_JS = """async ([label, on]) => {
  const p = window.__perf, st = window.__ctd.state;
  const input = [...document.querySelectorAll('input[type=checkbox]')]
    .find((el) => el.getAttribute('aria-label') === `Plot ${label}`);
  if (!input) return { error: `no checkbox for ${label}` };
  const [m, s] = label.split('.');
  const before = st.selected.length;
  const t0 = performance.now();
  input.click();
  const tSync = performance.now();
  if (on) await p.until(() => st.selected.length === before + 1 &&
      st.selected.some((e) => e.message === m && e.signal === s && e.t.length > 0));
  else await p.until(() => st.selected.length === before - 1);
  // toggleSignal re-renders list + plot right after: let it finish, then paint.
  await new Promise((r) => setTimeout(r, 0));
  const t1 = await p.frame();
  const pts = on ? st.selected.find((e) => e.message === m && e.signal === s).t.length : 0;
  return { ms: +(t1 - t0).toFixed(1), sync_ms: +(tSync - t0).toFixed(1), points: pts,
           lt: p.longTasksSince(t0) };
}"""

STEP_JS = """async ([kind, arg]) => {
  const p = window.__perf, c = window.__ctd, st = c.state;
  const canvas = document.getElementById('plot');
  // Refresh ends when every plotted signal holds its refetched series.
  const refs = st.selected.map((e) => e.t);
  const t0 = performance.now();
  if (kind === 'wheel') {
    const r = canvas.getBoundingClientRect();
    canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: arg, clientX: r.left + r.width / 2,
      clientY: r.top + r.height / 2, bubbles: true, cancelable: true }));
  } else if (kind === 'pan') {
    const [a, b] = st.view; const d = (b - a) * arg;
    c.setView(a + d, b + d, { preserveSpan: true });
  }
  const tSync = performance.now();          // synchronous re-render on old data
  await p.until(() => st.selected.every((e, i) => e.t !== refs[i]));
  await new Promise((r) => setTimeout(r, 0));
  const t1 = await p.frame();               // refetched series painted
  // pure re-render cost with the refreshed data
  const r0 = performance.now(); c.renderPlot(); const r1 = performance.now();
  return { sync_ms: +(tSync - t0).toFixed(1), refresh_ms: +(t1 - t0).toFixed(1),
           render_ms: +(r1 - r0).toFixed(1),
           points: st.selected.reduce((a, e) => a + e.t.length, 0),
           span_s: +(st.view[1] - st.view[0]).toFixed(3), lt: p.longTasksSince(t0) };
}"""

BURST_JS = """async ([deltas, gapMs]) => {
  // A fast wheel gesture: events every gapMs; record frame-to-frame intervals
  // until the debounced refetch has landed.
  const p = window.__perf, st = window.__ctd.state;
  const canvas = document.getElementById('plot');
  const r = canvas.getBoundingClientRect();
  const frames = []; let run = true;
  const loop = (ts) => { frames.push(ts); if (run) requestAnimationFrame(loop); };
  requestAnimationFrame(loop);
  const refs = st.selected.map((e) => e.t);
  const t0 = performance.now();
  for (const d of deltas) {
    canvas.dispatchEvent(new WheelEvent('wheel', { deltaY: d, clientX: r.left + r.width / 2,
      clientY: r.top + r.height / 2, bubbles: true, cancelable: true }));
    await new Promise((res) => setTimeout(res, gapMs));
  }
  await p.until(() => st.selected.every((e, i) => e.t !== refs[i]));
  const t1 = await p.frame(); await p.frame();
  run = false;
  const iv = frames.slice(1).map((t, i) => t - frames[i]).sort((a, b) => a - b);
  const q = (x) => +(iv[Math.min(iv.length - 1, Math.floor(x * iv.length))] || 0).toFixed(1);
  return { events: deltas.length, settle_ms: +(t1 - t0).toFixed(1), frames: iv.length,
           frame_p50_ms: q(0.5), frame_p95_ms: q(0.95), frame_max_ms: q(0.9999),
           lt: p.longTasksSince(t0) };
}"""


PAINT_JS = """async (noGlow) => {
  // Paint probe: re-render every frame for 60 frames and measure the real
  // frame interval (JS + canvas raster), optionally with the glow disabled.
  const c = window.__ctd;
  const proto = CanvasRenderingContext2D.prototype;
  const desc = Object.getOwnPropertyDescriptor(proto, 'shadowBlur');
  const flat = { configurable: true, get() { return 0; }, set() {} };
  if (noGlow) Object.defineProperty(proto, 'shadowBlur', flat);
  const ts = [];
  await new Promise((done) => {
    const loop = (t) => {
      ts.push(t);
      c.renderPlot();
      if (ts.length < 61) requestAnimationFrame(loop);
      else done();
    };
    requestAnimationFrame(loop);
  });
  if (noGlow) Object.defineProperty(proto, 'shadowBlur', desc);
  const iv = ts.slice(1).map((t, i) => t - ts[i]).sort((a, b) => a - b);
  return { frame_p50_ms: +iv[30].toFixed(1), frame_p95_ms: +iv[56].toFixed(1),
           points: c.state.selected.reduce((a, e) => a + e.t.length, 0) };
}"""


def summarize(steps: list[dict], key: str) -> dict:
    xs = sorted(s[key] for s in steps)
    if not xs:
        return {}
    return {"median": xs[len(xs) // 2], "max": xs[-1], "n": len(xs)}


def run(args) -> dict:
    from playwright.sync_api import sync_playwright

    trace = Path(args.trace).resolve()
    dbc = Path(args.dbc).resolve()
    result: dict = {
        "mode": args.mode,
        "trace": trace.name,
        "trace_bytes": trace.stat().st_size,
        "signals_requested": args.signals,
    }
    port = free_port()
    server = None
    if args.mode == "pwa":
        server = subprocess.Popen(
            [
                sys.executable,
                "-m",
                "http.server",
                str(port),
                "--bind",
                "127.0.0.1",
                "--directory",
                "spikes/pwa-local-engine/site",
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        server_pid = None  # static file server memory is irrelevant
    else:
        ws = Path("tmp/perf/ws").resolve()
        ws.mkdir(parents=True, exist_ok=True)
        env = {**os.environ, "CANTRACEDIAG_EPHEMERAL": "1", "CANTRACEDIAG_DATA_DIR": str(ws)}
        server = subprocess.Popen(
            [str(Path(".venv/bin/cantracediag")), "serve", "--port", str(port)],
            env=env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        server_pid = server.pid
    url = f"http://127.0.0.1:{port}/"
    try:
        wait_http(url)
        sampler = Sampler(server_pid, args.rss_limit_mb).start()
        with sync_playwright() as pw:
            browser = pw.chromium.launch(headless=True)
            result["browser"] = f"Chromium {browser.version} (headless)"
            context = browser.new_context(viewport={"width": 1600, "height": 900})
            context.add_init_script(INIT_JS)
            page = context.new_page()
            crashed = []
            page.on("crash", lambda *_: crashed.append(True))
            errors: list[str] = []
            page.on("pageerror", lambda e: errors.append(str(e)[:300]))
            page.on(
                "console",
                lambda m: errors.append(f"{m.type}: {m.text[:300]}") if m.type == "error" else None,
            )
            cdp = context.new_cdp_session(page)
            cdp.send("Performance.enable")
            page.goto(url)
            page.wait_for_function("() => window.__ctd && window.__ctd.state")
            result["js_heap_idle_mb"] = js_heap_mb(cdp)

            # ---- (1) open the trace --------------------------------------
            page.set_input_files("#traceFile", str(trace))
            page.set_input_files("#dbcFiles", str(dbc))
            page.wait_for_function("() => !document.getElementById('loadBtn').disabled")
            try:
                t_click = page.evaluate(
                    "() => { const t = performance.now();"
                    " document.getElementById('loadBtn').click(); return t; }"
                )
                t_ready = page.evaluate(f"""async () => {{
                    const led = () => document.getElementById('statusLed').classList;
                    await window.__perf.until(() => led().contains('importing'), 30000);
                    return window.__perf.until(() => ({READY_JS})() || led().contains('idle'),
                                               {args.import_timeout_s * 1000});
                }}""")
                if not page.evaluate(READY_JS):
                    msg = page.evaluate(
                        "() => [...document.querySelectorAll("
                        "'.err, .error, [role=alert], #summary')]"
                        ".map((e) => e.textContent.trim()).filter(Boolean)"
                        ".join(' | ').slice(0, 400)"
                    )
                    raise RuntimeError(
                        f"import failed in UI after {(t_ready - t_click) / 1000:.1f} s: {msg}"
                    )
                result["import_ready_s"] = round((t_ready - t_click) / 1000, 2)
                result["import_longtasks"] = page.evaluate(
                    "(t) => window.__perf.longTasksSince(t)", t_click
                )
                result["summary_text"] = page.evaluate(
                    "() => document.getElementById('summary').textContent.slice(0, 160)"
                )
            except Exception as exc:  # crash, OOM, string length...
                if not crashed:
                    try:
                        result["ui_state_on_failure"] = page.evaluate(
                            "() => ({summary:"
                            " document.getElementById('summary').textContent.slice(0, 200),"
                            " led: document.getElementById('statusLed').className})"
                        )
                    except Exception:
                        pass
                result["import_error"] = (
                    f"{type(exc).__name__}: {str(exc)[:300]}"
                    + (" [renderer crashed]" if crashed else "")
                    + (" [killed by RSS watchdog]" if sampler.killed else "")
                )
                result["page_errors"] = errors[-5:]
                result["rss_peak_mb"] = sampler.stop()
                browser.close()
                return result
            result["js_heap_after_import_mb"] = js_heap_mb(cdp)
            result["worker_js_heap_after_import_mb"] = worker_heap_mb(browser)
            result["rss_after_import_mb"] = {k: round(v, 1) for k, v in sampler.snapshot().items()}
            result["rss_peak_import_mb"] = {k: round(v, 1) for k, v in sampler.peak.items()}

            # ---- (2) add signals -------------------------------------------
            labels = pick_signals(page, args.signals)
            adds = []
            for label in labels:
                adds.append({"signal": label, **page.evaluate(TOGGLE_JS, [label, True])})
            result["add_signal"] = adds
            result["time_to_first_plot_s"] = (
                round(result["import_ready_s"] + adds[0]["ms"] / 1000, 2)
                if adds and "ms" in adds[0]
                else None
            )
            result["js_heap_with_signals_mb"] = js_heap_mb(cdp)
            result["worker_js_heap_with_signals_mb"] = worker_heap_mb(browser)

            # ---- (3) zoom in / zoom out / pan ------------------------------
            zin = [page.evaluate(STEP_JS, ["wheel", -100]) for _ in range(10)]
            pan = [page.evaluate(STEP_JS, ["pan", 0.1]) for _ in range(10)]
            zout = [page.evaluate(STEP_JS, ["wheel", 100]) for _ in range(10)]
            result["zoom_in"] = {
                "steps": zin,
                "refresh": summarize(zin, "refresh_ms"),
                "sync": summarize(zin, "sync_ms"),
                "render": summarize(zin, "render_ms"),
            }
            result["pan"] = {
                "steps": pan,
                "refresh": summarize(pan, "refresh_ms"),
                "sync": summarize(pan, "sync_ms"),
                "render": summarize(pan, "render_ms"),
            }
            result["zoom_out"] = {
                "steps": zout,
                "refresh": summarize(zout, "refresh_ms"),
                "sync": summarize(zout, "sync_ms"),
                "render": summarize(zout, "render_ms"),
            }
            page.evaluate("() => window.__ctd.fitView()")
            page.wait_for_timeout(400)
            if args.trace_burst:
                # Chromium performance trace of both wheel bursts, to attribute
                # main-thread long tasks (open it in DevTools > Performance).
                categories = args.trace_categories.split(",") if args.trace_categories else None
                browser.start_tracing(
                    page=page, path=args.trace_burst, screenshots=False, categories=categories
                )
            result["wheel_burst_in"] = page.evaluate(BURST_JS, [[-100] * 12, 16])
            result["wheel_burst_out"] = page.evaluate(BURST_JS, [[100] * 12, 16])
            if args.trace_burst:
                browser.stop_tracing()
                result["burst_trace"] = args.trace_burst

            page.wait_for_timeout(300)
            result["paint_probe"] = {
                "glow": page.evaluate(PAINT_JS, False),
                "no_glow": page.evaluate(PAINT_JS, True),
            }

            # ---- (4) remove signals ----------------------------------------
            result["remove_signal"] = [
                {"signal": label, **page.evaluate(TOGGLE_JS, [label, False])}
                for label in reversed(labels)
            ]
            result["js_heap_end_mb"] = js_heap_mb(cdp)
            result["page_errors"] = errors[-5:]
            browser.close()
        result["rss_peak_mb"] = sampler.stop()
        result["watchdog_killed"] = sampler.killed
    finally:
        server.terminate()
        try:
            server.wait(10)
        except subprocess.TimeoutExpired:
            server.kill()
    return result


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", choices=["pwa", "server"], required=True)
    ap.add_argument("--trace", required=True)
    ap.add_argument("--dbc", default="tmp/perf/perf.dbc")
    ap.add_argument("--signals", type=int, default=8)
    ap.add_argument("--rss-limit-mb", type=int, default=5500)
    ap.add_argument("--out", default="tmp/perf/results")
    ap.add_argument("--import-timeout-s", type=int, default=1800)
    ap.add_argument(
        "--trace-burst",
        metavar="PATH",
        help="write a Chromium performance trace (JSON) of the wheel bursts to PATH",
    )
    ap.add_argument(
        "--trace-categories",
        help="comma-separated Chromium trace categories for --trace-burst"
        " (default: Playwright's DevTools timeline set)",
    )
    args = ap.parse_args()
    if "PLAYWRIGHT_BROWSERS_PATH" not in os.environ:
        import pwd

        for home in (Path.home(), Path(pwd.getpwuid(os.getuid()).pw_dir)):
            if (home / ".cache/ms-playwright").is_dir():
                os.environ["PLAYWRIGHT_BROWSERS_PATH"] = str(home / ".cache/ms-playwright")
                break
    started = time.monotonic()
    result = run(args)
    result["wall_s"] = round(time.monotonic() - started, 1)
    out = Path(args.out)
    out.mkdir(parents=True, exist_ok=True)
    path = out / f"{args.mode}-{Path(args.trace).name}.json"
    path.write_text(json.dumps(result, indent=1))
    brief = {
        k: v
        for k, v in result.items()
        if k not in {"add_signal", "remove_signal", "zoom_in", "zoom_out", "pan"}
    }
    for k in ("zoom_in", "zoom_out", "pan"):
        if k in result:
            brief[k] = {x: result[k][x] for x in ("refresh", "sync", "render")}
    for k in ("add_signal", "remove_signal"):
        if k in result:
            brief[k + "_ms"] = [s.get("ms", s.get("error")) for s in result[k]]
    print(json.dumps(brief, indent=1))


if __name__ == "__main__":
    main()
