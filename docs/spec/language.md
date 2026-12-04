# MIRA 0.1 语言参考

MIRA（Model Intermediate Representation for Applications）是一门描述“一个应用到底是什么”的中层表示。
它不是给机器排版的界面语言，而是一份可执行、可验证、可派生的语义契约：一台状态机、一组带前后置条件的操作、
一组界面投影、一组形式义务，全部写在同一个文件里。

本文件是规范性说明，实现见 [parser.ts](../../src/parser.ts)，可执行定义见 [vm.js](../../src/machine/vm.js)，
BNF 见 [grammar.ebnf](../../lang/grammar.ebnf)。

## 分层结构

| 层 | 关键字 | 作用 |
| --- | --- | --- |
| 元信息 | `spec` `app` | 语言版本、入口屏、支持语言、目标平台 |
| 数据 | `type` `entity` | 记录类型、枚举、实体集合与其状态字段 |
| 状态机 | `machine` `transition` | 一个实体字段的自动机：状态、迁移、守卫、效应 |
| 通信 | `event` | 领域事件载荷（对外可观测） |
| 派生 | `rule` | 只读派生量，无副作用，允许递归引用自身（编译期检测环路） |
| 意图 | `action` | 用户/系统的原子意图：参数、前置 `requires`、后置 `assert` |
| 界面 | `screen` | 从模型投影出来的页面：输入、按钮、列表、跳转 |
| 义务 | `invariant` | 全局始终成立的谓词，由 `nfe verify` 检查 |
| 验收 | `scenario` | given/when/then 可执行样例 |
| 主路径 | `flow` | 界面上动作的可达顺序，供覆盖率分析使用 |
| 文案 | `term` | 多语言词条，界面只写 key |

声明顺序自由，除 `spec` 必须在首行了之外没有位置要求。每个声明前可用 `///` 写文档注释，
注释会随 IR 一起进入生成的文档。

## 词法

- 标识符 `A-Za-z_` 开头，只含 `A-Za-z0-9_`。连字符不是标识符字符：`add-task` 会被读成减法。
- 保留字只有 8 个：`not and or implies in where true false null`。其余关键字（`type`、`field`、`input` …）
  都是上下文关键字，出现在名称位置时按普通标识符处理。
- 字符串用双引号，转义 `\n \t \" \\`；数字是小数或整数，无进制前缀。
- 注释 `//` 行注释，`///` 文档注释。分号可省略，换行即分隔符。

## 类型与约束

内建类型：`Text`、`Int`、`Decimal`、`Bool`、`Time`、`ID`、`Any`（`Any` 只出现在工具链内部，源码里不写）。
`Type?` 表示可选，`Type[]` 表示列表，`enum` 成员在表达式里直接写名字（如 `pending`）。

值约束是语义的一部分，不是校验提示：违反约束的整步操作会被拒绝（`E_CONSTRAINT`），
因此生成的界面不需要二次校验，按钮自然失能。

| 约束 | 适用 | 含义 |
| --- | --- | --- |
| `@len(1..20)` | `Text` / 列表 | 长度（字符串按码点数）落在区间内 |
| `@range(0..9)` | 数值 | 数值落在区间内 |
| `@matches("^[A-Z]+$")` | `Text` | 正则匹配 |
| `@oneOf(a, b)` | 任意 | 只能是给定字面量之一 |
| `@nonEmpty` | `Text` / 列表 | 非空且不含纯空白 |

`key` 标记主键字段：实体集合按主键存实例，主键不可被 `set` 改写（诊断 `NFE-208`）。
带默认值的字段可以在 `new` 时省略。

## 表达式

优先级从松到紧：`implies`、`or`、`and`、比较、加减、乘除取模、一元、后缀。
`old(expr)` 只在守卫与后置条件里合法，读取上一步状态的值。
内建函数：`all any count sum filter map sorted lookup concat strLen lower upper trim floor round abs now freshId contains size indexOf`。
`now()` 读的是状态里的逻辑时钟计数器，`freshId()` 递增同一计数并返回 `i<n>`：两者都跟挂钟无关，
因此同一段 IR 在任何平台上重放都能得到同样的指纹。

## 语句

`let` `create … from …` `remove` `set` `fire <entity>.<transition> on <instance>` `emit` `toast "term.key"`
`goto Screen(args)` `assert` `requires` `if/else` `repeat x in list where guard { … }` `return`、动作调用语句。

三条语句承担形式语义职责：

- `requires P` 是输入守卫。不成立时整个动作被拒绝（`E_REQUIRES`），状态不变、无事件外泄，界面对应按钮置灰。
- `assert P` 是后置义务。执行后不成立即报 `E_ASSERT`，模型检查阶段也会被抓出。
- `fire` 只能沿自动机允许的迁移走；不合法的源状态直接拒绝（`E_TRANSITION`）。

## 界面

`screen` 里 `title`/`button`/`show` 的字符串都是词条 key，`input` 决定用户可编辑值，
`field` 是只读投影，`bind` 是本地命名的表达式，`repeat` 展开列表，`link` 指定跳转（可带动作）。
界面绝不写业务判断：可用性由 `requires` 与状态机决定，这是“文档、演示、代码同源”的前提。

## 追溯标记（注释通道）

声明的文档注释 `///` 可以带两个标记，它们不参与语义（不影响 `machine.json` 指纹），但被门径读取：

- `@trace REQ-01, D-02`：这条声明实现的是需求单里的哪几条。缩写形式 `@REQ-01` 同样接受。
- `@local`：这条是实现自造的辅助对象，在需求维度上没有投影，因此免除来源检查。

需要追溯的声明是 `type` / `entity` / `event` / `rule` / `action` / `screen` / `invariant`；
`scenario`、`flow`、`term` 不强制。违反时报 `NFE-501`（引用不存在的需求）、`NFE-502`（没有来源）、
`NFE-503`（需求没人实现）。规则与需求单格式见 [traceability.md](./traceability.md)。

## 与相邻层的关系

IR 里没有的东西都不会出现在产物里：不写 `platforms` 就不生成该平台；界面引用了缺失词条就报 `NFE-307`。
0.1 刻意不支持的构造（守卫之外使用 `old`、非聚合位置的 lambda、纯上下文里的有状态动作调用、无 `returns` 的 `return` 等）
一律报 `NFE-290` 并给出位置，而不是静默降级；未定义的写法会被语法层直接拒绝（`NFE-110` / `NFE-111`）。
