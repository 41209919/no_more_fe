# 平台外壳

这里放 Android 与 iOS 的工程外壳。它们是**通用**的：不写业务代码，只读 `machine.json`，
按 IR 里的 `screens`、`terms`、`scenarios` 渲染界面并执行自检。

| 目录 | 说明 |
 | --- | --- |
 | [android/](./android) | Kotlin + Jetpack Compose，`app/src/main/assets/machine.json` |
 | [ios/](./ios) | Swift + SwiftUI，bundle 资源 `Resources/machine.json` |

## 用法

```powershell
node bin/nfe.mjs codegen examples\todo\todo.mira --target android,ios -o build\todo
```

生成器把外壳整棵树复制到 `build\todo\android`、`build\todo\ios`，并把当前编译产物写入各自的 `machine.json`。
换需求只需要改 `.mira` 再重跑这一条命令，外壳本身不动。

- Android：JDK 17 + Android SDK 34，用 Android Studio 打开或本地 `gradle assembleDebug`。
- iOS：把 `Sources/` 与 `Package.swift` 放进 Xcode 工程，`machine.json` 作为 bundle 资源。

## 外壳里的自检

两端都带一个 Self check 页，逐条运行 IR 里的 `scenario` 并显示 PASS/FAIL。
这是移植正确性的第一道防线：语义走偏时先在这里红起来，而不是在业务代码里查半天。

## 来源与维护状态

两个外壳由本仓库的 X99 子 agent 按 [docs/spec/formal-semantics.md](../docs/spec/formal-semantics.md)
逐条移植 [src/machine/vm.js](../src/machine/vm.js) 得到，主 agent 已审阅并补齐值约束（`E_CONSTRAINT`）。
**本环境没有 Android SDK 与 Xcode，未做过编译验证**，首次集成时的报错属预期；
跨运行时指纹对拍列入 [roadmap](../docs/roadmap.md) 的 M2，届时纳入 CI。
