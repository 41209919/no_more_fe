import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import * as vmNode from "node:vm";
import { LIGHTS, mustCompile } from "./helpers.ts";
import { generateDocs } from "../src/gen/docs.ts";
import { renderMarkdown, writeSite } from "../src/gen/site.ts";
import { machineDataScript, runtimeSource, writeWeb } from "../src/gen/web.ts";
import { platformSourcesDir, writePlatformShell } from "../src/gen/mobile.ts";
import { verify } from "../src/verify.ts";
import * as vm from "../src/machine/vm.js";

const machine = mustCompile(LIGHTS);
const root = mkdtempSync(join(tmpdir(), "nfe-artifacts-"));

before(() => {
  writeWeb(machine, join(root, "web"));
});

after(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("docs bundle", () => {
  it("covers every model facet and keeps mermaid diagrams", () => {
    const result = verify(machine as never, { depth: 2, instances: 2 });
    const bundle = generateDocs(machine, result);
    assert.ok(bundle.order.length >= 8, `got ${bundle.order.join(",")}`);
    const all = Object.values(bundle.files).join("\n");
    assert.match(all, /powerOn/);
    assert.match(all, /turnOn/);
    assert.match(all, /```mermaid/);
    assert.match(all, /VERIFIED|all invariants|invariant/i);
  });

  it("renders markdown headings, tables and escaped code", () => {
    const html = renderMarkdown("# A\n\n## B\n\n| k | v |\n| --- | --- |\n| 1 | `<b>` |\n\n- item\n\n```text\nx < y\n```\n");
    assert.match(html, /<h1>A<\/h1>/);
    assert.match(html, /<section class="card" id="b">/);
    assert.match(html, /<table><thead>/);
    assert.match(html, /&lt;b&gt;/);
    assert.match(html, /<ul><li>item<\/li><\/ul>/);
    assert.match(html, /x &lt; y/);
  });

  it("writes a site page wired to the demo entry point", () => {
    const bundle = generateDocs(machine, null);
    const dir = join(root, "site");
    const files = writeSite(machine, bundle, dir);
    assert.deepEqual(files.sort(), ["index.html", "styles.css"]);
    const html = readFileSync(join(dir, "index.html"), "utf8");
    assert.match(html, /TinyApp/);
    assert.match(html, /<pre class="mermaid">/);
    assert.match(html, /\.\/web\/index\.html/);
  });
});

describe("web generator", () => {
  it("emits a runnable bundle without re-implementing semantics", () => {
    const dir = join(root, "web");
    for (const name of ["index.html", "app.js", "styles.css", "runtime.js", "machine.data.js"]) {
      assert.ok(existsSync(join(dir, name)), `missing ${name}`);
    }
    const runtime = readFileSync(join(dir, "runtime.js"), "utf8");
    const source = readFileSync(new URL("../src/machine/vm.js", import.meta.url), "utf8");
    assert.ok(runtime.includes(source.replace(/^export\s+/gm, "")), "runtime.js must embed vm.js verbatim");
    assert.match(readFileSync(join(dir, "machine.data.js"), "utf8"), /window\.MIRA_MACHINE/);
    assert.match(readFileSync(join(dir, "app.js"), "utf8"), /MIRA_MACHINE/);
  });

  it("keeps the embedded runtime behaviourally identical to the module VM", () => {
    // the page gets these globals from the browser; a bare vm context does not have them
    const context: any = { window: {}, structuredClone: (value: unknown) => structuredClone(value) };
    vmNode.createContext(context);
    vmNode.runInContext(runtimeSource(), context);
    const embedded = context.MiraVM;
    assert.ok(embedded && typeof embedded.createRuntime === "function", "globalThis.MiraVM missing");

    const script = [{ action: "add", args: { id: "p1" } }, { action: "powerOn", args: { id: "p1" } }];
    let moduleState = vm.initState(machine);
    const moduleFingerprints = [vm.fingerprint(moduleState)];
    for (const step of script) {
      moduleState = vm.callAction(machine, moduleState, step.action, step.args).state;
      moduleFingerprints.push(vm.fingerprint(moduleState));
    }
    let embeddedState = embedded.initState(machine);
    const embeddedFingerprints = [embedded.fingerprint(embeddedState)];
    for (const step of script) {
      embeddedState = embedded.callAction(machine, embeddedState, step.action, step.args).state;
      embeddedFingerprints.push(embedded.fingerprint(embeddedState));
    }
    assert.deepEqual(embeddedFingerprints, moduleFingerprints);
    assert.equal(embedded.runScenario(machine, machine.scenarios[0]).pass, true);
    assert.equal(embedded.attempt(machine, moduleState, "powerOff", { id: "nope" }).code, "E_REQUIRES");
    assert.ok(machineDataScript(machine).length > 200);
  });
});

describe("platform shells", () => {
  const shells = ["android", "ios"] as const;
  for (const platform of shells) {
    const sources = platformSourcesDir(platform);
    const has = existsSync(sources);
    it(`copies machine.json into the ${platform} shell`, { skip: has ? false : "platform shell not present" }, () => {
      const dir = join(root, platform);
      const written = writePlatformShell(machine, platform, dir);
      assert.ok(written.some((f) => f.endsWith("machine.json")), `got ${written.join(",")}`);
      const payload = JSON.parse(readFileSync(join(dir, written.find((f) => f.endsWith("machine.json"))!), "utf8"));
      assert.equal(payload.meta.app, "TinyApp");
      assert.ok(written.length > 3, "shell sources should be copied alongside the machine");
    });
  }
});
