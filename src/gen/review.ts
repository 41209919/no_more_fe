// The review pack: the one document a human reads before signing off.
//
// It answers three questions and nothing else: what did you ask for and did we get it,
// what does the model actually do, and what is still waiting on you. Platform code stays
// behind the approval gate, so this page is where the loop either stops or proceeds.

import type { Diagnostic } from "../diagnostics.ts";
import type { Machine } from "../machine/compile.ts";
import { machineDigest } from "../machine/compile.ts";
import type { VerifyResult } from "../verify.ts";
import type { Brief, GateAnalysis, GatePayload } from "../gates.ts";
import { constraintsOf, mdCode, mdTable, pretty, stmtOutline, typeLabel } from "./pretty.ts";

const STATUS = { ok: "✅", bad: "✗" };

export interface ReviewInputs {
  machine: Machine;
  brief: Brief | null;
  analysis: GateAnalysis;
  gates: GatePayload;
  verification: VerifyResult | null;
  scenarios: { name: string; pass: boolean; error?: string | null }[];
  diagnostics: Diagnostic[];
  irFile: string;
}

function short(digest: string): string {
  return digest.slice("sha256:".length, "sha256:".length + 16);
}

function requirementRows(inputs: ReviewInputs): string[][] {
  const { brief, analysis } = inputs;
  const rows: string[][] = [["需求", "你说的是什么", "哪个 IR 元素在实现它", "状态"]];
  for (const item of brief?.items.filter((i) => i.kind === "REQ") ?? []) {
    const impls = analysis.coverage[item.id] ?? [];
    rows.push([
      mdCode(item.id),
      item.text,
      impls.length ? impls.map((t) => mdCode(t.key)).join("、") : "_还没有实现_",
      impls.length ? STATUS.ok : STATUS.bad,
    ]);
  }
  return rows;
}

function questionRows(inputs: ReviewInputs): string[][] {
  const rows: string[][] = [["编号", "提问", "回答"]];
  for (const item of inputs.brief?.items.filter((i) => i.kind === "Q") ?? []) {
    rows.push([mdCode(item.id), item.text, item.answer ?? "_等你回答_"]);
  }
  for (const item of inputs.brief?.items.filter((i) => i.kind === "D") ?? []) {
    rows.push([mdCode(item.id), `决策：${item.text}`, "-"]);
  }
  return rows;
}

function actionRows(machine: Machine): string[][] {
  const rows: string[][] = [["动作", "参数", "什么时候允许", "做什么"]];
  for (const action of machine.actions as any[]) {
    const params = (action.params ?? []).map((p: any) => `${p.name}: ${typeLabel(p)}${constraintsOf(p) ? " " + constraintsOf(p) : ""}`).join(", ");
    const pre = (action.preconditions ?? []).map((g: any) => pretty(g.expr));
    const body = stmtOutline((action.effects ?? []).filter((s: any) => s.kind !== "Requires" && s.kind !== "Assert"), 4);
    rows.push([mdCode(action.name), mdCode(params), pre.length ? pre.map((p: string) => mdCode(p)).join("<br>") : "总是可以", mdCode(body)]);
  }
  return rows;
}

function machineRows(machine: Machine): string[][] {
  const rows: string[][] = [["实体", "状态字段", "初始", "迁移"]];
  for (const entity of machine.entities as any[]) {
    if (!entity.machine) continue;
    const moves = entity.machine.transitions.map((t: any) => `${t.from.join("/")} → ${t.to} @ ${t.name}`);
    rows.push([mdCode(entity.name), mdCode(entity.machine.field), mdCode(entity.machine.initial), mdCode(moves.join("; "))]);
  }
  return rows;
}

function screenRows(machine: Machine): string[][] {
  const rows: string[][] = [["屏幕", "入口", "可点的东西"]];
  for (const screen of machine.screens as any[]) {
    const buttons: string[] = [];
    const walk = (elements: any[]): void => {
      for (const el of elements ?? []) {
        if (el.kind === "Button" || el.kind === "Link") buttons.push(`${el.label ?? el.call?.callee ?? "?"}→${el.call?.callee ?? el.screen ?? ""}`);
        if (el.kind === "Repeat") walk(el.elements ?? []);
      }
    };
    walk(screen.elements ?? []);
    rows.push([mdCode(screen.name), screen.name === machine.meta.entry ? "是" : "-", buttons.length ? buttons.join("、") : "-"]);
  }
  return rows;
}

function invariantRows(machine: Machine): string[][] {
  const rows: string[][] = [["不变量", "内容"]];
  for (const inv of machine.invariants as any[]) rows.push([mdCode(inv.name), mdCode(pretty(inv.expr))]);
  return rows;
}

export function reviewPayload(inputs: ReviewInputs): Record<string, unknown> {
  const { machine, brief, analysis, gates } = inputs;
  const coverage: Record<string, string[]> = {};
  for (const [id, traces] of Object.entries(analysis.coverage)) coverage[id] = traces.map((t) => t.key);
  return {
    app: machine.meta.app,
    irFile: inputs.irFile,
    irDigest: machineDigest(machine),
    generatedAt: new Date().toISOString(),
    gates,
    coverage,
    questions: (brief?.items ?? []).filter((i) => i.kind === "Q").map((i) => ({ id: i.id, question: i.text, answer: i.answer })),
    decisions: (brief?.items ?? []).filter((i) => i.kind === "D").map((i) => ({ id: i.id, decision: i.text })),
    verification: inputs.verification
      ? {
          ok: inputs.verification.ok,
          findings: inputs.verification.findings.map((f) => ({ code: f.code, severity: f.severity, message: f.message })),
          statesExplored: inputs.verification.coverage.statesExplored,
          truncated: inputs.verification.coverage.truncated,
        }
      : null,
    scenarios: inputs.scenarios,
    warnings: inputs.diagnostics.filter((d) => d.severity !== "error").map((d) => ({ code: d.code, message: d.message })),
  };
}

export function generateReview(inputs: ReviewInputs): { markdown: string; payload: Record<string, unknown> } {
  const { machine, brief, analysis, gates, verification } = inputs;
  const m = machine.meta;
  const verified = verification ? (verification.ok ? `VERIFIED（${verification.coverage.statesExplored} 个可达状态，深度 ${verification.options.depth}，实例 ${verification.options.instances}${verification.coverage.truncated ? "，已截断" : ""}）` : "NOT VERIFIED") : "未核查";
  const passed = inputs.scenarios.filter((s) => s.pass).length;
  const approvalLine = (() => {
    switch (gates.approval.status) {
      case "approved":
        return `已拍板：${gates.approval.approvedBy} 于 ${gates.approval.approvedAt}`;
      case "stale-ir":
        return `需要重新拍板：拍板之后 IR 又改了（${mdCode(gates.approval.irDigest ?? "")} → 现在 ${short(machineDigest(machine))}）`;
      case "stale-brief":
        return "需要重新拍板：拍板之后需求单又改了";
      default:
        return "还没有人拍板";
    }
  })();

  const intent = brief?.intent.length ? brief.intent.map((line) => `> ${line}`).join("\n") : "> （需求单里没写原话，建议补一段 blockquote）";
  const findings = verification?.findings ?? [];
  const findingsBlock = findings.length
    ? findings
        .map((f) => {
          const steps = (f.trace ?? [])
            .map((step) => {
              const args = Object.entries(step.args).map(([k, v]) => `${k}=${JSON.stringify(v)}`).join(", ");
              return `  - ${step.action}${args ? `(${args})` : ""}`;
            })
            .join("\n");
          return `- **[${f.code}] ${f.severity === "error" ? "反例" : "告警"}** ${f.message}${steps ? `\n  反例序列：\n${steps}` : ""}`;
        })
        .join("\n")
    : "- 没有反例，也没有覆盖告警。";

  const markdown = `# ${m.app}：请你拍板的这一版

> 本页由 IR 生成，不要手改。要改东西就说一声，AI 会动 IR 和需求单，然后重跑 \`nfe review\`。

| 项目 | 值 |
|---|---|
| 需求单 | ${mdCode(brief?.path ?? "缺失")}（摘要 \`${brief ? short(brief.digest) : "-"}\`） |
| IR | \`${inputs.irFile}\`（指纹 \`${short(machineDigest(machine))}\`） |
| 核查 | ${verified} |
| 验收场景 | ${passed}/${inputs.scenarios.length} 通过 |
| 追溯 | 规范性对象 ${gates.trace.normative}，有来源 ${gates.trace.traced}，实现自造 ${gates.trace.local} |
| 需求覆盖 | ${gates.coverage.covered}/${gates.coverage.requirements} 已实现${analysis.uncovered.length ? `（缺 ${analysis.uncovered.map((i) => i.id).join(", ")}）` : ""} |
| 拍板 | ${approvalLine} |

## 你说的原话

${intent}

## 需求与实现

${mdTable(requirementRows(inputs))}

## 提问、回答与决策

${mdTable(questionRows(inputs))}

## 模型里有哪些动作

${mdTable(actionRows(machine))}

## 状态机

${mdTable(machineRows(machine))}

## 界面能点什么

${mdTable(screenRows(machine))}

## 承诺不变的性质

${mdTable(invariantRows(machine))}

## 工具链的结论

${findingsBlock}

${
  inputs.diagnostics.length
    ? `其余诊断：\n\n${inputs.diagnostics.map((d) => `- \`${d.code}\` ${d.severity === "error" ? "错误" : d.severity === "warning" ? "警告" : "提示"}：${d.message}`).join("\n")}`
    : "诊断：零条。"
}

## 怎么算你点了这个头

- 认可这一版：\`node bin/nfe.mjs approve ${inputs.irFile} --by "你的名字"\`，结论会写进 \`${gates.approval.path.replace(/\\/g, "/")}\`。
- 不认可：说出哪里不对就行，AI 改完 IR 会重跑 \`nfe review\`；旧拍板自动失效（\`NFE-504\`）。
- 拍板之后才会生成平台代码；文档、站点、演示在拍板前就能看。
`;
  return { markdown, payload: reviewPayload(inputs) };
}
