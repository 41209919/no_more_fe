# MIRA 0.1 形式语义

本文件规定 IR 的数学含义。[vm.js](../../src/machine/vm.js) 是这个定义的**可执行版本**：
`nfe run`、`nfe verify`、生成的 web 演示、Android/iOS 外壳都调用同一套规则，
不存在“文档说一套、代码跑一套”的两份实现。

## 状态

```text
State = { entities : EntityName -> (Id -> FieldBag) , clock : Nat , ids : Nat }
```

- `entities` 每个实体一张以主键为键的表；实例字段值只能是布尔、数、文本、`null`、引用、列表、记录。
- 引用是 `Ref(entity, id)`，不是对象共享：读字段时若实例已不存在则报 `E_REF`，不会读到过期快照。
- `clock` 是每步动作递增一次的计数器，`ids` 是 `freshId()` 的来源。二者把“时间”变成模型内的显量，
  产物里没有隐藏的当前时间依赖。

`fingerprint(State)` 把状态规范化成有序文本（实体名排序、实例主键排序），因此状态相等就是指纹相等。
模型检查器的闭包判断只用指纹，不看对象身份。

## 步进关系

一个动作的应用是一个偏函数：

```text
step : Action x State x Args -> (State x Obs) | refuse(Code)
Obs  = { events , toasts , firedTransitions , goto , return }
```

`refuse` 表示整步被拒绝：新状态未产生、观测未外泄、副作用一个都没有。实现方式是先深拷贝状态再执行，
中途抛错即丢弃拷贝，所以拒绝天然原子。拒绝原因是一个错误码：

| 码 | 触发 |
| --- | --- |
| `E_REQUIRES` | `requires` 前置不成立 |
| `E_TRANSITION` | `fire` 的源状态不在迁移允许集合内 |
| `E_GUARD` | 迁移守卫 `when` 不成立 |
| `E_ASSERT` | 后置义务执行后不成立 |
| `E_CONSTRAINT` | 参数/字段值违反 `@len`、`@range`、`@matches`、`@oneOf`、`@nonEmpty` |
| `E_ARG` | 实参缺失且无默认值 |
| `E_DUP_KEY` | 主键重复 |
| `E_REF` / `E_FIELD` / `E_TYPE` / `E_ZERO_DIV` | 引用悬空 / 字段不存在 / 类型不符 / 除以零 |

`attempt()` 是这个偏函数的全函数版本（返回 `{ok:false}` 而不是抛异常），界面用它决定按钮是否可点，
模型检查器用它枚举下一步。这就是“界面可用性等于语义可执行性”的实现路径。

## 自动机

每个 `machine` 声明一台有限自动机：`(states, initial, field, transitions)`，
迁移形如 `from 集合 -> to`，可带守卫与效应。`fire` 只有在当前状态属于 `from` 且守卫成立时才生效，
效应在新状态里按顺序执行；`old(e)` 在守卫中读上一步的值。状态字段只能通过 `fire` 改变。

## 不变量与后置义务

- `invariant` 是谓词 `P(state)`，要求对所有可达状态成立。
- `assert` 是动作局部后置条件 `S -a-> S' ⊢ P(S')`。
- `rule` 是无状态派生函数，编译期检测自环（`NFE-207`），因此不变量表达式不会发散。

## 有界模型检查

`nfe verify` 做的是自包含的有界可达性分析，不是定理证明：

1. 从初始状态开始，对每个动作取其参数的**有限抽象**取值组合（枚举取前 K 个成员、文本取满足 `@len` 的字料池、
   `ID` 取当前实例主键加若干新值、数值取 `@range` 端点与中点）。
2. 对每个组合调用 `attempt`，成功则把指纹未出现过的状态入队，深度上限 `--depth`，实例数量上限 `--instances`。
3. 每进入一个新状态就检查全部不变量；违反即输出 `NFE-402` 并附上反例动作序列。
4. 顺带统计自动机状态/迁移访问、动作启用与被拒原因、界面按钮启用次数，用于覆盖类诊断
   （`NFE-312` 永不启用的迁移、`NFE-313` 永远灰的按钮、`NFE-303` 不可达状态）。
5. 搜索被边界截断时报 `NFE-405`，提示放宽参数。

结论形式是“在给定界内没有反例”，而不是“证明成立”。超出界的东西（更多实例、更长动作序列）需要调高参数继续查；
把 IR 导出给 SMT / TLA+ 外部模型的路线记录在 [roadmap.md](../roadmap.md)。

## 同源等价

“文档、图表演示、平台代码逻辑等价”这条主张的实现方式如下，逐层可核：

1. `.mira` 源码经 `checker.ts` 静态检查后由 `machine/compile.ts` 编译为 `machine.json`（含源码哈希）。
2. 文档站与 markdown 文档由 `docs.ts` 从 `machine.json` 生成，图的边来自同一份 AST。
3. web 演示把 `vm.js` **原文**包装成浏览器全局（见 [web.ts](../../src/gen/web.ts) 的 `runtimeSource()`），
   不重新实现任何规则；界面渲染器只读 `screens`。
4. Android/iOS 外壳是把 VM 语义逐条移植后的独立实现，读取同一份 `machine.json`，
   并在自带自检页里跑 IR 中的全部 `scenario`；移植正确性靠场景自测而非证明，这一限度在文档里明说。
5. 回归测试同时检查 IR 语义、生成物存在性与指纹一致性，见 [test/](../../test/)。

已知的不确定源只有两个：`now()` 与 `freshId()` 都走状态计数器，任何平台都不会引入外部随机性。
跨平台的数值与文本比较按 IR 定义统一处理，`sorted` 使用稳定顺序。
