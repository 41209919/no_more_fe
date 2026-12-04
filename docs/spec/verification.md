# 诊断码与验证契约

码值就是 API。改动语义时新增码，绝不重命名或删除旧码，AI 反馈回路依赖这些字符串。
定义位置：[diagnostics.ts](../../src/diagnostics.ts)。运行时拒绝码由
[vm.js](../../src/machine/vm.js) 产生，见 [formal-semantics.md](./formal-semantics.md) 的步进表。

## 退出码

| 命令 | 0 | 1 | 2 |
| --- | --- | --- | --- |
| `check` / `machine` | 无错误 | 有错误 | 文件读不到 |
| `run` | 场景全通过 | 有场景失败 | 文件读不到 |
| `verify` | 界内无反例 | 有不变量反例或场景失败 | 文件读不到 |
| `docs` / `site` | 生成成功 | 输入未编译 | 文件读不到 |
| `review` | 反馈件与演示生成成功、界内无反例 | 有反例或输入未编译 | 文件读不到 |
| `approve` | 前置全绿，写进拍板记录 | 前置未满足（`NFE-505`）、缺 `--by` | 文件读不到 |
| `build` | 已拍板，生成且验证与场景全绿 | 未拍板（`NFE-504`）、验证或场景不绿、目标名非法 | 文件读不到 |

## 语法与词法

| 码 | 含义 |
| --- | --- |
| `NFE-101` | 字符串未闭合 |
| `NFE-102` | 非法字符 |
| `NFE-110` | 期望某个记号但未见到 |
| `NFE-112` | 空文件 |
| `NFE-111` | 预留：出现不该出现的记号（当前由 `NFE-110` 代报） |

## 名字与类型

| 码 | 含义 |
| --- | --- |
| `NFE-201` | 同名声明重复 |
| `NFE-202` | 引用了不存在的名字 |
| `NFE-203` | 参数数量不符 |
| `NFE-204` | 类型不匹配 |
| `NFE-205` | 字段不存在 |
| `NFE-206` | 约束名未知、元数不对、区间非常量或下界大于上界 |
| `NFE-207` | 规则循环引用 |
| `NFE-208` | 主键被改写 |
| `NFE-290` | 0.1 明确不支持的构造（守卫外使用 `old`、纯上下文调用有状态动作等） |

## 结构良构性

| 码 | 含义 |
| --- | --- |
| `NFE-301` | 自动机缺初始状态 |
| `NFE-302` | 迁移引用了未声明的状态 |
| `NFE-303` | 状态在源码里没有任何进入路径，或执行中从未到达 |
| `NFE-306` | 动作从未被界面使用，或在探索中始终不可用 |
| `NFE-307` | 界面引用的词条缺失 |
| `NFE-308` | 事件没有任何发送方 |
| `NFE-309` | 屏幕从入口屏不可达 |
| `NFE-310` | `entry` 指向的屏幕不存在 |
| `NFE-304` | 预留：死锁状态（进入后无法继续），尚未由工具链发出 |
| `NFE-305` | 预留：同一源状态下多条可触发迁移（语义非确定），尚未发出 |
| `NFE-311` | 预留：实体永不产生实例，尚未发出 |

## 模型检查结果

| 码 | 含义 |
| --- | --- |
| `NFE-402` | 不变量有反例，附动作序列 |
| `NFE-405` | 搜索被 `--depth` / `--instances` 截断，覆盖不完整 |
| `NFE-411` | 场景失败 |
| `NFE-312` | 迁移在可达状态集内永不触发 |
| `NFE-313` | 按钮在所有探索状态里都失能 |
| `NFE-401` / `NFE-404` | 预留：不变量与后置义务成立的正面记录 |
| `NFE-403` | 预留：某动作后置 `assert` 的反例，尚未单独发出（目前表现为 `NFE-402` 或 `E_ASSERT`） |
| `NFE-410` | 预留：场景通过的正面记录 |

## 需求追溯与拍板

完整规则见 [traceability.md](./traceability.md)。这里只列码值：

| 码 | 含义 |
| --- | --- |
| `NFE-501` | `@trace` 引用了需求单里不存在的编号 |
| `NFE-502` | 规范性声明没有来源标注（既无 `@trace` 也无 `@local`） |
| `NFE-503` | 需求单里的需求在 IR 里没有任何实现 |
| `NFE-504` | 没有拍板记录、或拍板与当前 IR / 需求单不符，拒绝生成平台代码 |
| `NFE-505` | 拍板前置条件未满足 |
| `NFE-506` | `--skip-gate` 生效，平台代码未经拍板 |
| `NFE-507` | 提问没有回答 |
| `NFE-508` | 预留：需求单自身格式问题，尚未发出 |
| `NFE-509` | 没找到需求单，追溯检查整体跳过 |

## 覆盖指标

`report.json` 的 `gates` 字段是这套门径的机器可读结论：需求单指纹与条数、声明追溯完成度、
需求覆盖数、拍板状态。`build/<app>/review/review.json` 是同一次评审的人读版镜像。

`nfe verify --json` 与 `build/<app>/report.json` 里的字段含义如下：

- `statesExplored` 指纹去重后的状态数；`stepsExplored` 尝试应用动作的次数（含被拒）。
- `maxDepthReached` 最深有效路径；`truncated` 是否触到深度或实例上限。
- `automatonStates[].visits` 每个自动机状态被访问次数；`transitions[].fires` 迁移触发次数。
- `actions[].enabledVisits` 与 `refused{code -> count}`：动作在多少状态里可用、因哪些码被拒。
  这是排查“界面按钮永远点不动”的最快路径（配合 `NFE-313`）。
- `buttons[]` 每个界面按钮的启用次数，`scenarios[]` 场景结果。

## 复现方式

```powershell
node bin/nfe.mjs check   examples/todo/todo.mira
node bin/nfe.mjs review  examples/todo/todo.mira -o build/todo
node bin/nfe.mjs approve examples/todo/todo.mira --by "你的名字"
node bin/nfe.mjs verify  examples/todo/todo.mira --depth 5 --instances 3
node bin/nfe.mjs build   examples/todo/todo.mira -o build/todo
node --test test/
```

CI（[ci.yml](../../.github/workflows/ci.yml)）依次执行上述步骤，任何一条非零退出即失败。
CI 依赖仓库里提交的 `specs/todo/approval.json`：那份拍板记录绑定的是当前 IR 指纹，
所以改动示例 IR 之后 CI 会以 `NFE-504` 失败——这是预期行为，说明这一版没人签过字。
