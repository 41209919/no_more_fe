import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { formatDiagnostic, type DiagnosticBag } from "./diagnostics.ts";
import type { Document } from "./ast.ts";
import type { Machine } from "./machine/compile.ts";
import { machineDigest } from "./machine/compile.ts";
import { generateDocs } from "./gen/docs.ts";
import { writeSite } from "./gen/site.ts";
import { writeWeb } from "./gen/web.ts";
import { platformSourcesDir, writePlatformShell, type Platform } from "./gen/mobile.ts";
import { generateReview } from "./gen/review.ts";
import { approvalRefusal, gateBlockers, unapprovedWarning, type GateContext } from "./gates.ts";
import { verify, type VerifyResult } from "./verify.ts";
import { reportPayload } from "./report.ts";
import * as vm from "./machine/vm.js";

export interface ArtifactArgs {
  out: string;
  targets: string[];
  depth: number;
  instances: number;
  json?: boolean;
  skipGate?: boolean;
}

export interface Loaded {
  file: string;
  source: string;
  diagnostics: DiagnosticBag;
  machine: Machine | null;
  doc: Document | null;
  gate: GateContext | null;
}

const PLATFORMS = ["web", "android", "ios"] as const;
type PlatformName = (typeof PLATFORMS)[number];

function writeFile(outDir: string, rel: string, text: string): void {
  const dest = join(outDir, rel);
  mkdirSync(dirname(dest), { recursive: true });
  writeFileSync(dest, text, "utf8");
}

function listFiles(label: string, dir: string, files: string[]): void {
  console.log(`  ${label} -> ${dir}`);
  for (const f of files) console.log(`    ${f}`);
}

function writeDocsBundle(outDir: string, machine: Machine, verification: VerifyResult | null): string[] {
  const bundle = generateDocs(machine, verification);
  const docsDir = join(outDir, "docs");
  const written: string[] = [];
  for (const name of bundle.order) {
    writeFile(docsDir, `${name}.md`, bundle.files[name]);
    written.push(`${name}.md`);
  }
  const index = [
    `# ${machine.meta.app} MIRA 文档`,
    "",
    `由 \`${machine.meta.sourceFile}\` 编译而来（${machineDigest(machine).slice(0, 24)}...），以下内容由同一份 IR 生成。`,
    "",
    ...bundle.order.map((name) => `- [${name}](./${name}.md)`),
    "",
  ].join("\n");
  writeFile(docsDir, "index.md", index);
  written.unshift("index.md");
  listFiles("docs", docsDir, written);
  return written;
}

function runVerification(machine: Machine, args: ArtifactArgs): VerifyResult {
  const result = verify(machine, { depth: args.depth, instances: args.instances });
  const c = result.coverage;
  console.log(
    `  verify: states ${c.statesExplored}, applications ${c.stepsExplored}, deepest ${c.maxDepthReached}${c.truncated ? ", truncated" : ""}, findings ${result.findings.length}`,
  );
  for (const f of result.findings) console.log(`    ${f.severity === "error" ? "FAIL" : "warn"} [${f.code}] ${f.message}`);
  return result;
}

function generatePlatform(machine: Machine, target: PlatformName, outDir: string): boolean {
  if (target === "web") {
    const webDir = join(outDir, "web");
    listFiles("web", webDir, writeWeb(machine, webDir));
    return true;
  }
  const dest = join(outDir, target);
  try {
    listFiles(target, dest, writePlatformShell(machine, target as Platform, dest));
    return true;
  } catch (err) {
    console.log(`  ${target}: skipped (${(err as Error).message})`);
    console.log(`         place a shell under ${platformSourcesDir(target as Platform)} to enable it`);
    return false;
  }
}

/** The path the user would type for this IR file, or the basename when it is elsewhere. */
function irPathFor(loaded: Loaded): string {
  const rel = relative(process.cwd(), loaded.file);
  return rel && !rel.startsWith("..") ? rel : loaded.file.replace(/\\/g, "/").split("/").pop() ?? loaded.file;
}

/** One-line traceability/approval state, printed by both review and the refusal paths. */
function printGateState(loaded: Loaded, verification: VerifyResult): void {
  const gate = loaded.gate!;
  const payload = gate.payload;
  console.log(
    `  追溯: 规范性声明 ${payload.trace.normative}（有来源 ${payload.trace.traced}，实现自造 ${payload.trace.local}）；需求 ${payload.coverage.covered}/${payload.coverage.requirements} 已实现`,
  );
  console.log(`  需求单: ${payload.brief ? payload.brief.path : "缺失"}${payload.brief ? ` (${payload.brief.openQuestions} 个提问未回答)` : ""}`);
  console.log(`  拍板记录: ${gate.approvalFile}${gate.approval ? ` -> ${gate.approval.approvedBy} @ ${gate.approval.approvedAt}` : " (无)"} [${gate.approvalState}]`);
  const blockers = gateBlockers({
    machine: loaded.machine!,
    doc: loaded.doc!,
    brief: gate.brief,
    analysis: gate.analysis,
    diagnostics: loaded.diagnostics.items,
    verifyFindings: verification.findings,
    scenarios: verification.coverage.scenarios.map((s) => ({ name: s.scenario, pass: s.pass })),
  });
  if (blockers.length) {
    console.log("  还不能拍板:");
    for (const b of blockers) console.log(`    - ${b}`);
  } else if (gate.approvalState === "approved") {
    console.log("  已拍板，平台代码现在允许生成；再改 IR 或需求单就必须重新拍板。");
  } else {
    console.log(`  可以拍板: node bin/nfe.mjs approve ${irPathFor(loaded)} --by "你的名字"`);
  }
}

/** The human-facing sign-off page plus its machine-readable twin. */
function writeReviewPack(outDir: string, loaded: Loaded, verification: VerifyResult, scenarios: any[]): void {
  const gate = loaded.gate!;
  const review = generateReview({
    machine: loaded.machine!,
    brief: gate.brief,
    analysis: gate.analysis,
    gates: gate.payload,
    verification,
    scenarios,
    diagnostics: [...loaded.diagnostics.items, ...gate.diagnostics],
    irFile: irPathFor(loaded),
  });
  const dir = join(outDir, "review");
  writeFile(dir, "review.md", review.markdown);
  writeFile(dir, "review.json", JSON.stringify(review.payload, null, 2));
  listFiles("review", dir, ["review.md", "review.json"]);
}

export async function runArtifactCommand(
  command: string,
  machine: Machine | null,
  loaded: Loaded,
  args: ArtifactArgs,
): Promise<number> {
  if (!machine) return 1;
  const outDir = args.out ? resolve(args.out) : resolve("build", machine.meta.app.toLowerCase());
  let verification: VerifyResult | null = null;

  // Platform code lives behind the sign-off gate: no approval, no platform project.
  if ((command === "codegen" || command === "build") && loaded.gate && loaded.doc) {
    if (loaded.gate.approvalState !== "approved") {
      if (!args.skipGate) {
        console.log(formatDiagnostic(approvalRefusal(loaded.gate.approvalFile, loaded.gate.approvalState, loaded.gate.approval, loaded.doc)));
        console.log("  拒绝生成平台代码：先看反馈件（nfe review），再 nfe approve");
        return 1;
      }
      console.log(formatDiagnostic(unapprovedWarning(loaded.gate.approvalFile, loaded.gate.approvalState, loaded.doc)));
    }
  }

  switch (command) {
    case "docs": {
      verification = runVerification(machine, args);
      writeDocsBundle(outDir, machine, verification);
      return 0;
    }
    case "site": {
      verification = runVerification(machine, args);
      const docs = generateDocs(machine, verification);
      const siteDir = join(outDir, "site");
      listFiles("site", siteDir, writeSite(machine, docs, siteDir));
      writeDocsBundle(outDir, machine, verification);
      return 0;
    }
    case "review": {
      // The confirmation half of the loop: everything a human needs to read and click,
      // generated before any code exists. No platform projects here.
      verification = runVerification(machine, args);
      writeDocsBundle(outDir, machine, verification);
      const docs = generateDocs(machine, verification);
      const siteDir = join(outDir, "site");
      listFiles("site", siteDir, writeSite(machine, docs, siteDir));
      listFiles("web", join(outDir, "web"), writeWeb(machine, join(outDir, "web")));
      const scenarios = machine.scenarios.map((sc: any) => {
        const result = vm.runScenario(machine, sc as never);
        return { name: sc.name, pass: result.pass, error: result.error ?? null };
      });
      writeReviewPack(outDir, loaded, verification, scenarios);
      printGateState(loaded, verification);
      const passed = scenarios.filter((s) => s.pass).length;
      console.log(`  verify: ${verification.ok ? "VERIFIED" : "NOT VERIFIED"} | scenarios ${passed}/${scenarios.length} pass`);
      return verification.ok ? 0 : 1;
    }
    case "codegen": {
      const targets = (args.targets.length ? args.targets : machine.meta.platforms) as PlatformName[];
      const bad = targets.filter((t) => !PLATFORMS.includes(t as (typeof PLATFORMS)[number]));
      if (bad.length) {
        console.log(`  unknown target(s): ${bad.join(", ")} (supported: ${PLATFORMS.join(", ")})`);
        return 1;
      }
      for (const t of targets) generatePlatform(machine, t, outDir);
      writeFile(outDir, "machine.json", JSON.stringify(machine, null, 2));
      console.log(`  machine -> ${join(outDir, "machine.json")}`);
      return 0;
    }
    case "build": {
      verification = runVerification(machine, args);
      writeDocsBundle(outDir, machine, verification);
      const docs = generateDocs(machine, verification);
      const siteDir = join(outDir, "site");
      listFiles("site", siteDir, writeSite(machine, docs, siteDir));
      const targets = (args.targets.length ? args.targets : machine.meta.platforms) as PlatformName[];
      for (const t of targets) {
        if (PLATFORMS.includes(t as (typeof PLATFORMS)[number])) generatePlatform(machine, t, outDir);
        else console.log(`  ${t}: skipped (unsupported platform)`);
      }
      writeFile(outDir, "machine.json", JSON.stringify(machine, null, 2));
      const scenarios = machine.scenarios.map((sc: any) => ({ name: sc.name, ...vm.runScenario(machine, sc) }));
      const report = {
        ...reportPayload(machine, loaded.diagnostics.items, loaded.gate?.payload),
        verification,
        scenarios: scenarios.map((s: any) => ({ name: s.name, pass: s.pass, error: s.error ?? null })),
        artifacts: { out: outDir, platforms: targets },
      };
      writeFile(outDir, "report.json", JSON.stringify(report, null, 2));
      console.log(`  report -> ${join(outDir, "report.json")}`);
      const passed = scenarios.filter((s: any) => s.pass).length;
      console.log(`  scenarios ${passed}/${scenarios.length} pass`);
      return verification.ok && passed === scenarios.length ? 0 : 1;
    }
    default:
      console.log(`  nfe: unsupported artifact command ${command}`);
      return 1;
  }
}
