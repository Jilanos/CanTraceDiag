import { describe, it, before } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

import {
  availableModules,
  bundledModules,
  resolveProductModules,
  shellModules,
} from "../product-modules.mjs";

const siteDir = path.resolve("spikes/pwa-local-engine/site");
const bundlePath = path.join(siteDir, "browser", "product-app.mjs");
const indexPath = path.join(siteDir, "index.html");

describe("Static PWA bundle parity", () => {
  before(() => {
    // The delivered artifact is what the audit found broken, so assert against
    // a freshly generated site rather than whatever is left in the worktree.
    execFileSync(process.execPath, ["spikes/pwa-local-engine/build-browser.mjs"], { stdio: "pipe" });
  });

  it("declares every product module that exists on disk", () => {
    assert.deepEqual(resolveProductModules().slice().sort(), availableModules());
  });

  it("bundles the shell modules in the shell's execution order", () => {
    const bundle = fs.readFileSync(bundlePath, "utf8");
    assert.deepEqual(bundledModules(bundle), shellModules());
  });

  it("keeps the fullscreen controller in the delivered bundle", () => {
    const bundle = fs.readFileSync(bundlePath, "utf8");
    assert.ok(shellModules().includes("fullscreen.js"), "shell must declare fullscreen.js");
    // Assert with `ok` rather than `match`: a failed `match` prints the whole
    // generated bundle, which drowns the actual signal.
    assert.ok(bundle.includes("function toggleFullscreen("), "bundle is missing toggleFullscreen()");
    assert.ok(bundle.includes('$("fullscreenBtn")'), "bundle never wires #fullscreenBtn");
  });

  it("does not leave any shell module out of the generated bundle", () => {
    const bundle = fs.readFileSync(bundlePath, "utf8");
    for (const entry of shellModules()) {
      const source = fs.readFileSync(path.resolve("src/cantracediag/web/js", entry), "utf8");
      const marker = source.split("\n").find((line) => /^(function|async function|const|class) /.test(line));
      assert.ok(marker, `no stable marker found in ${entry}`);
      assert.ok(bundle.includes(marker), `generated bundle is missing ${entry} (marker: ${marker})`);
    }
  });

  it("does not offer BLF or MF4 in the static picker the bundle cannot read", () => {
    const shell = fs.readFileSync(path.resolve("src/cantracediag/web/index.html"), "utf8");
    assert.ok(shell.includes('accept=".asc,.trc,.blf,.mf4"'), "server shell must still offer BLF and MF4");

    const html = fs.readFileSync(indexPath, "utf8");
    assert.ok(html.includes('accept=".asc,.trc"'), "static picker lost its text trace formats");
    assert.ok(!html.includes(".blf"), "static picker offers BLF, which the bundle cannot import");
    assert.ok(!html.includes(".mf4") && !html.includes("MF4"), "static shell advertises MF4");
  });

  it("does not offer the server-only raw ASC export in the static shell", () => {
    const shell = fs.readFileSync(path.resolve("src/cantracediag/web/index.html"), "utf8");
    assert.ok(shell.includes('value="asc_raw"'), "server shell must still offer raw ASC export");

    const html = fs.readFileSync(indexPath, "utf8");
    assert.ok(!html.includes('value="asc_raw"'), "static shell offers raw ASC export");
    assert.ok(html.includes('value="csv"'), "static shell lost its signal CSV export");
  });

  it("serves the generated site without stale FastAPI script tags", () => {
    const html = fs.readFileSync(indexPath, "utf8");
    assert.ok(!html.includes("/static/js/"), "generated shell still loads FastAPI script tags");
    assert.ok(html.includes("browser/product-app.mjs"), "generated shell does not load the bundle");
  });

  it("defines every upload helper the shell calls", () => {
    // The upload block is rewritten for the local engine; a helper the shell
    // still calls but the rewrite dropped is a ReferenceError at click time
    // (Cancel was dead in the static app this way).
    const bundle = fs.readFileSync(bundlePath, "utf8");
    for (const name of ["uploadWithProgress", "abortActiveUpload"]) {
      assert.ok(bundle.includes(`${name}(`), `bundle never calls ${name}`);
      assert.ok(bundle.includes(`function ${name}(`), `bundle calls ${name} but does not define it`);
    }
  });

  it("starts the engine in a worker and ships the worker module offline", () => {
    const bundle = fs.readFileSync(bundlePath, "utf8");
    assert.ok(bundle.includes('new Worker(new URL("./engine-worker.mjs", import.meta.url), { type: "module" })'));
    assert.ok(fs.existsSync(path.join(siteDir, "browser", "engine-worker.mjs")), "worker module missing from the site");
    const sw = fs.readFileSync(path.join(siteDir, "sw.js"), "utf8");
    for (const entry of fs.readdirSync(path.join(siteDir, "browser"))) {
      assert.ok(sw.includes(`"./browser/${entry}"`), `service worker does not cache browser/${entry}`);
    }
  });
});
