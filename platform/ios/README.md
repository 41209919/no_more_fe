# MIRA iOS Shell

A small, app-agnostic SwiftUI front end for a **compiled MIRA machine** (`machine.json`).
`MiraKit` is a faithful Swift port of `vm-reference.js`; `MiraApp` renders whatever screens,
actions and terms the machine declares, with no todo-specific code anywhere.

## Layout

```
Sources/
  MiraKit/
    Model.swift     JSON model + loader (JSONSerialization / dict access)
    Vm.swift        value model, evalExpr, builtins, statements, attempt, runScenario
    Runner.swift    ObservableObject: state, route, inputs, term(), can(), scenarios
  App/
    RootView.swift  declarative screens -> tab bar, fields, inputs, buttons, repeat, self-check
    AppMain.swift   @main entry; loads machine.json from the bundle
Resources/
  machine.json      the compiled machine (Copy Bundle Resources at runtime)
Package.swift       swift-tools-version 5.9, iOS 16 / macOS 13
```

## Run it as-is (SPM executable)

```sh
swift build          # builds MiraShellApp (requires an iOS/Mac SwiftUI toolchain)
```

## Attach to an existing Xcode app target

1. Drag `Sources/MiraKit` and `Sources/App` into your app target (add to target when prompted),
   or add the package via **File > Add Package Dependencies** and link `MiraKit`.
2. Drop `machine.json` into the project and check it under the app target's
   **Copy Bundle Resources**. The loader looks for the resource name `machine` with extension
   `json` in `Bundle.main` first.
3. If you keep `AppMain.swift`, delete its `@main` attribute (or remove the file) so your own
   `App` type drives the shell:

```swift
import SwiftUI
import MiraKit

@main struct MyApp: App {
    var body: some Scene {
        WindowGroup {
            if let m = try? Machine.load() {
                RootView(runner: Runner(m))
            }
        }
    }
}
```

The shell reads `meta.app`, `meta.entry`, `meta.locales`, screens, actions and terms entirely at
runtime, so the same binary runs any machine you swap in.

## Semantics notes

Two deliberate deviations from `vm-reference.js`, both faithful to how the reference behaves:

- **Scenario `preconditions` are not executed.** The reference VM ignores scenario-level
  `preconditions`; guards live inline as `Requires` statements inside action effects, and those
  are enforced by `attempt`/`canRun`.
- **`%` uses real remainder.** The JS reference computes `%` in a way that can yield `0`/`NaN`
  for edge operands; this port uses `truncatingRemainder` for sane modular behavior.

Determinism matches the reference: entity instance ids are iterated sorted, `now()` reads the
state clock, and `freshId()` returns `i<n>` from a per-state counter.

## Not compiled here

**This shell was authored but NOT compiled in the current environment** (no Swift/Xcode
toolchain is available on this machine). It targets Foundation + SwiftUI only, with no
third-party packages. Build it in Xcode 15+ / Swift 5.9 against iOS 16 before shipping.
