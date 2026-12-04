# 需求单、追溯与拍板门径

这套工具链只解决一件事：把“人说的需求”一层层传到“平台代码”，并且让每一层的丢失与擅自添加都能被机器发现。
实现位置：[src/gates.ts](../../src/gates.ts)，反馈件渲染在 [src/gen/review.ts](../../src/gen/review.ts)。

## 链条与门径

| 层 | 产物 | 谁写 | 上层语义单元怎么带下来 | 门径 |
| --- | --- | --- | --- | --- |
| 需求 | `specs/<slug>/brief.md` | 人提，AI 整理 | 每条需求有稳定编号 | 提问必须回答完（`NFE-507`） |
| 模型 | `examples/**/<app>.mira` | AI | 每个规范性声明标 `@trace` 指回需求 | `nfe check` 零错误；`NFE-501`/`NFE-502`/`NFE-503` |
| 核查 | 反例与覆盖报告 | 工具链 | 不变量、场景随 IR 一起走 | `nfe verify` 界内无反例 |
| 反馈件 | `build/<app>/review/review.md` + 文档站 + web 演示 | 工具链 | 需求 → 实现逐条对照给人看 | 人读得懂、点得动 |
| 拍板 | `specs/<slug>/approval.json` | 人 | 记录 IR 指纹与需求单指纹 | `nfe approve` 前置条件全绿 |
| 代码 | `build/<app>/{android,ios,web}` | 工具链 | 只从已拍板的那一份 IR 生成 | 未拍板即拒绝（`NFE-504`） |

一句话：**下一层不许少掉上一层的语义，也不许自己长出新语义。**少掉需求会被 `NFE-503` 抓到，
凭空发明需求会被 `NFE-501` 抓到，没来源的声明会被 `NFE-502` 抓到。这三条就是全部形式化承诺——
本仓库不做层演算、不做范畴论记号，只做机器能判定的三件事。

## 需求单格式

`specs/<slug>/brief.md` 是对话的落盘处，纯 markdown，但有几个约定行必须被工具读到：

```markdown
> 原话：我要一个待办清单……        <!-- blockquote = 用户原话，反馈件会照抄 -->

- [REQ-01] 标题必填，长度 1 到 20 个字。 ← 用户 2026-12-04
- [Q-01] 要不要截止日期？
  - A: 不要，v1 只有标题、优先级、状态。
- [D-01] 不做归档与软删除。
```

- `REQ-n`：需求。编号一旦使用就不许改含义，要换就换新编号。
- `Q-n`：AI 提出的提问。没有回答就是“还没谈完”，`nfe check` 报 `NFE-507`，`nfe approve` 直接拦下。
- `D-n`：已经拍过板的决策，可以像需求一样被 `@trace` 引用。
- `←` 之后的文字是来源标注（谁在什么时候说的），反馈件会显示出处。
- 编号格式固定为 `[REQ-01]`、`[Q-1]`、`[D-3]`；散文部分工具不管，随便写。

## IR 侧的追溯标记

标记写在声明的文档注释里（`///`），跟语法一起读得懂，也不会污染语义：

```mira
/// 新增一条待办。 @trace REQ-01, REQ-08
action addTask(title: Text @len(1..20)) { ... }

/// 防御性不变量，没人要求，实现自己加。 @local
invariant doingWithoutDoneAt { ... }
```

- `@trace REQ-01, REQ-02`：指向需求或决策，也可以写缩写形式 `@REQ-01`。
- `@local`：声明这是实现自造的辅助对象（等价于“在需求维度上没有投影”）。它免掉 `NFE-502`，
  但不能免掉“不许带进需求维度的语义”这条常识：评审时看到 `@local` 就该问一句为什么。
- 必须追溯的是规范性声明：`type` / `entity` / `event` / `rule` / `action` / `screen` / `invariant`。
  `scenario`、`flow`、`term`、`app` 不强制（测试、导航、文案本身不是业务承诺），但鼓励标出来。
- 需求单里存在但没有实现的编号 → `NFE-503`；IR 里引用了需求单没有的编号 → `NFE-501`。

## 拍板记录

`specs/<slug>/approval.json` 由 `nfe approve` 写入，人（或 CI 里的脚本代人）签一次字：

```json
{
  "kind": "nfe-approval",
  "app": "TodoApp",
  "irDigest": "sha256:…",
  "briefDigest": "sha256:…",
  "approvedBy": "41209919",
  "note": "按需求单实现，先看反馈件再放行",
  "approvedAt": "…",
  "verified": { "depth": 4, "instances": 2, "findings": 0, "statesExplored": 2889, "scenariosPassed": 2, "scenariosTotal": 2 }
}
```

`codegen` 与 `build` 会重算 IR 指纹和需求单指纹，两个都对不上就拒绝生成平台代码（`NFE-504`）。
也就是说：**能生成代码的那份 IR，一定是有人看过反馈件并签过字的那一份。**
改完 IR 或需求单，旧签字自动过期，重新走 `review` → `approve` 即可。

`nfe approve` 的前置条件（缺一即拒，`NFE-505`）：静态检查零错误、有需求单、没有 `NFE-501/502/503/507`、
`verify` 无反例、验收场景全通过。想拿未经拍板的产物做实验用 `--skip-gate`，产物会带 `NFE-506` 警告。

## 诊断码

| 码 | 严重度 | 含义 |
| --- | --- | --- |
| `NFE-501` | error | `@trace` 引用了需求单里不存在的编号 |
| `NFE-502` | warning | 规范性声明既没 `@trace` 也没 `@local` |
| `NFE-503` | warning | 需求单里的需求在 IR 里没有任何实现 |
| `NFE-504` | error | 缺拍板记录 / 拍板与当前 IR 或需求单不符，拒绝生成平台代码 |
| `NFE-505` | error | 拍板前置条件未满足 |
| `NFE-506` | warning | `--skip-gate` 生效，产物未经拍板 |
| `NFE-507` | warning | 提问没有回答 |
| `NFE-508` | — | 预留：需求单自身格式问题，尚未发出 |
| `NFE-509` | info | 没找到需求单，追溯检查整体跳过 |

## 需求单在哪里

工具按这个顺序找需求单：`--brief` 显式指定 → IR 同目录的 `brief.md` → `specs/<IR文件名>/brief.md`。
拍板记录写在需求单同一目录。找不到需求单只报 `NFE-509`（info），方便老语料不受阻。
