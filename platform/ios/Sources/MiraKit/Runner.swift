// Runner.swift
// A thin ObservableObject bridge between the pure MIRA VM and a SwiftUI shell.
// It owns the live machine state, the current screen route, per-screen text inputs,
// the selected locale and a last-error banner. The App target talks only to this type;
// the VM's internal step payload (goto / toasts) is folded into plain published values here.
import SwiftUI

/// Where the shell currently is and what parameters the screen received.
public struct Route {
    public var screen: String
    public var args: [String: Value]
    public init(screen: String, args: [String: Value] = [:]) {
        self.screen = screen
        self.args = args
    }
}

/// Self-check tab rows: one report per declared scenario.
public struct CheckReport {
    public let ok: Bool
    public let detail: String
}

public struct ScenarioReport {
    public let name: String
    public let pass: Bool
    public let error: String?
    public let checks: [CheckReport]
}

public final class Runner: ObservableObject {
    public let machine: Machine

    /// Live machine world. Replaced wholesale after each successful action.
    @Published public private(set) var state: VmState
    /// Screen shown by the tab bar (mirrors meta.entry until an action navigates).
    @Published public var selectedScreen: String
    /// Parameters handed to the current screen (from params, links or action goto).
    @Published public var routeArgs: [String: Value] = [:]
    /// screen -> field -> raw user text, kept as strings and coerced when evaluated.
    @Published public var inputs: [String: [String: String]] = [:]
    @Published public var locale: String
    @Published public var toast: String?
    @Published public var lastError: String?

    /// Numeric field types that should arrive in scope as `.num` rather than `.text`.
    static let numericTypes: Set<String> = ["Int", "Int64", "Number", "Double", "Float", "Decimal"]

    public init(_ machine: Machine) {
        self.machine = machine
        self.state = Vm.initState(machine)
        self.selectedScreen = machine.entryScreen?.name ?? ""
        self.locale = machine.meta.locales.first ?? "en"
    }

    // MARK: terms + app metadata

    public var appName: String { machine.meta.app }
    public var localeOptions: [String] { machine.meta.locales.isEmpty ? [locale] : machine.meta.locales }

    /// Term lookup with locale fallback: current locale, then meta.locales order, then any value.
    public func term(_ key: String) -> String {
        guard let per = machine.terms[key], !per.isEmpty else { return key }
        if let t = per[locale] { return t }
        for l in machine.meta.locales { if let t = per[l] { return t } }
        if let first = per.values.sorted(by: { $0 < $1 }).first { return first }
        return key
    }

    // MARK: dispatch

    /// Run an action; on success swap in the new state and honor goto/toasts, on failure keep state.
    public func dispatch(_ name: String, _ args: [String: Value] = [:]) {
        let a = Vm.attempt(machine, state, name, args)
        if a.ok {
            if let s = a.state { state = s }
            if let out = a.out {
                if !out.box.toasts.isEmpty { toast = out.box.toasts.map { term($0) }.joined(separator: "  ") }
                if let g = out.goto { selectedScreen = g.screen; routeArgs = g.args }
            }
            lastError = nil
        } else {
            lastError = "\(a.code ?? "?"): \(a.message ?? "")"
        }
    }

    /// Whether an action is currently enabled (guards/preconditions) without running it.
    public func can(_ name: String, _ args: [String: Value] = [:]) -> Bool {
        Vm.canRun(machine, state, name, args)
    }

    /// Direct screen switch used by `link` / `goto` elements.
    public func gotoScreen(_ name: String, args: [String: Value] = [:]) {
        selectedScreen = name
        routeArgs = args
    }

    /// Tab-bar selection: switch screens and drop stale navigation parameters.
    public func selectTab(_ name: String) {
        selectedScreen = name
        routeArgs = [:]
    }

    /// Rebuild the world from scratch (used by the Self-check tab).
    public func reset() {
        state = Vm.initState(machine)
        inputs = [:]
        toast = nil
        lastError = nil
        selectedScreen = machine.entryScreen?.name ?? ""
        routeArgs = [:]
    }

    // MARK: scopes + evaluation

    /// Build the lexical scope for a screen: params, declared field defaults, inputs, bindings.
    public func scope(for screen: ScreenDecl) -> [String: Value] {
        var scope: [String: Value] = [:]
        for p in screen.params { scope[p.name] = routeArgs[p.name] ?? .null }
        for f in screen.fields {
            if let dv = f.defaultValue { scope[f.name] = eval(dv, in: scope) }
        }
        let perScreen = inputs[screen.name] ?? [:]
        for i in screen.inputs {
            scope[i.name] = coerceInput(perScreen[i.name] ?? "", type: i.type)
        }
        // Bindings evaluate in order so later ones can see earlier results.
        for b in screen.bindings {
            guard let e = b.expr else { continue }
            scope[b.name] = eval(e, in: scope)
        }
        return scope
    }

    /// Evaluate an expression against a scope; failures collapse to `.null` (best-effort render).
    public func eval(_ expr: Node, in scope: [String: Value]) -> Value {
        (try? Vm.evalInMachine(machine, state, expr, scope: scope)) ?? .null
    }

    /// User-facing rendering of a value (raw text/number, not the error-style describeText).
    public func display(_ v: Value) -> String { Vm.stringValue(v) }

    private func coerceInput(_ raw: String, type: String) -> Value {
        if raw.isEmpty { return .text("") }
        if Runner.numericTypes.contains(type), let d = Double(raw) { return .num(d) }
        return .text(raw)
    }

    /// Two-way binding for a screen's text input.
    public func binding(screen: String, field: String) -> Binding<String> {
        Binding(
            get: { self.inputs[screen]?[field] ?? "" },
            set: { newValue in
                var bag = self.inputs[screen] ?? [:]
                bag[field] = newValue
                self.inputs[screen] = bag
            }
        )
    }

    // MARK: scenarios

    /// Run every declared scenario against a fresh world and report PASS/FAIL.
    public func runAllScenarios() -> [ScenarioReport] {
        machine.scenarios.map { s in
            let r = Vm.runScenario(machine, s)
            return ScenarioReport(
                name: s.name,
                pass: r.pass,
                error: r.error,
                checks: r.checks.map { CheckReport(ok: $0.ok, detail: $0.detail) }
            )
        }
    }
}
