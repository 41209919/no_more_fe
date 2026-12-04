# no_more_fe

MIRA：一门可执行、可验证的中层前端 IR，以及它的工具链 `nfe`。
一份 `.mira` 源文件同时是规范、演示和代码生成器的输入：文档、状态图、可点演示、Android/iOS 工程
全部由同一份编译产物派生，不存在“文档另写一套逻辑”的可能。工作顺序是硬性的：人提需求，AI 写 IR，工具链出文档与可点演示给人确认，人签字之后才生成平台代码。

## 快速开始

需要 Node 24（直接运行 TypeScript 源码，零依赖、零构建步骤）。

```powershell
node bin/nfe.mjs check  examples\todo\todo.mira    # 静态检查，退出码即结论
node bin/nfe.mjs run    examples\todo\todo.mira    # 执行验收场景
node bin/nfe.mjs verify examples\todo\todo.mira    # 有界模型检查不变量
node bin/nfe.mjs review examples\todo\todo.mira -o build\todo  # 反馈件：需求对照 + 文档 + 可点演示
node bin/nfe.mjs approve examples\todo\todo.mira --by "你的名字" # 拍板：写进 specs\todo\approval.json
node bin/nfe.mjs build  examples\todo\todo.mira -o build\todo   # 拍板之后才有平台工程
node --test test\                                  # 回归测试
```

`build\todo\site\index.html` 是可浏览的规范文档（含 mermaid 状态图），
`build\todo\web\index.html` 双击即可运行的交互演示，`build\todo\android`、`build\todo\ios`
是放入 `machine.json` 就能跑的工程外壳——它们只在接受拍板之后才出现。

对话与签字的落盘处：`specs/todo/brief.md`（原话、需求编号、提问与回答、决策）与
`specs/todo/approval.json`（绑定 IR 指纹与需求单指纹）。规则见 [追溯与门径](./docs/spec/traceability.md)。

## 仓库结构

| 路径 | 内容 |
 | --- | --- |
 | [src/lexer.ts](./src/lexer.ts) | 词法与保留字 |
 | [src/parser.ts](./src/parser.ts) | 语法与分析树 |
 | [src/checker.ts](./src/checker.ts) | 名字解析、类型、良构性诊断 |
 | [src/machine/vm.js](./src/machine/vm.js) | 可执行的语义定义（唯一真相） |
 | [src/machine/compile.ts](./src/machine/compile.ts) | 编译为 `machine.json` |
 | [src/verify.ts](./src/verify.ts) | 有界模型检查与覆盖统计 |
 | [src/gates.ts](./src/gates.ts) | 需求单、追溯、覆盖、拍板门径 |
 | [src/gen/](./src/gen) | 文档站、web 演示、平台外壳生成 |
 | [lang/grammar.ebnf](./lang/grammar.ebnf) | 语法规范 |
 | [docs/spec/](./docs/spec) | 语言、形式语义、诊断码、追溯与门径 |
 | [specs/](./specs) | 每个示例的需求单与拍板记录 |
 | [examples/](./examples) | 语料，同时是回归对象 |
 | [platform/](./platform) | Android / iOS 外壳源码 |

## 保证与限度

- 诊断码与 `report.json` 是稳定接口，只增不改；AI 反馈回路可以直接依赖。
- 平台代码只从已签字的那份 IR 生成：指纹对不上就拒绝（`NFE-504`），改一行需求单签字就作废。
- web 演示把 VM 源码原文内嵌，行为与 `nfe run` 完全一致；Android/iOS 外壳是同一语义的移植，
  自带场景自检页，但本仓库环境没有 SDK/Xcode，未做编译验证。
- `nfe verify` 是“给定深度与实例数下无反例”，不是定理证明；截断会报 `NFE-405` 提示放宽参数。

延伸阅读：[追溯与门径](./docs/spec/traceability.md)、[语言参考](./docs/spec/language.md)、[形式语义](./docs/spec/formal-semantics.md)、
[诊断码表](./docs/spec/verification.md)、[工作方式](./docs/methodology.md)、[路线图](./docs/roadmap.md)。
