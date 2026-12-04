// RootView.swift
// App-agnostic SwiftUI shell for a compiled MIRA machine. Nothing here knows about the
// demo application: it walks machine.screens, labels everything through runner.term(),
// binds text inputs to a per-screen map, enables buttons only when can(action,args),
// renders `repeat` collections, follows `link`/`goto`, and offers a Self-check tab.
import SwiftUI
import MiraKit

public struct RootView: View {
    @ObservedObject var runner: Runner

    /// Sentinel tag for the Self-check tab so it never collides with a real screen name.
    static let checkTag = "\u{FFFF}"

    public init(runner: Runner) { self.runner = runner }

    private var machine: Machine { runner.machine }

    public var body: some View {
        TabView(selection: selection) {
            ForEach(Array(machine.screens.enumerated()), id: \.offset) { _, screen in
                ScreenView(runner: runner, screen: screen)
                    .tabItem { Text(runner.term(screen.title)) }
                    .tag(screen.name)
            }
            SelfCheckView(runner: runner)
                .tabItem { Text("Self check") }
                .tag(RootView.checkTag)
        }
        .overlay(alignment: .bottom) { banner }
    }

    private var selection: Binding<String> {
        Binding(get: { runner.selectedScreen }, set: { runner.selectTab($0) })
    }

    /// Toast + last-error strip shown over whichever tab is active.
    @ViewBuilder private var banner: some View {
        if let toast = runner.toast {
            strip(toast, "checkmark.circle.fill", .green) { runner.toast = nil }
        } else if let err = runner.lastError {
            strip(err, "exclamationmark.triangle.fill", .orange) { runner.lastError = nil }
        }
    }

    private func strip(_ text: String, _ system: String, _ tint: Color, close: @escaping () -> Void) -> some View {
        HStack {
            Image(systemName: system).foregroundColor(tint)
            Text(text).font(.footnote).lineLimit(2)
            Spacer()
            Button(action: close) { Image(systemName: "xmark.circle.fill").foregroundColor(.secondary) }
        }
        .padding(10)
        .background(.thinMaterial, in: RoundedRectangle(cornerRadius: 8))
        .padding()
    }
}

// MARK: - one screen

private struct ScreenView: View {
    @ObservedObject var runner: Runner
    let screen: ScreenDecl

    private var machine: Machine { runner.machine }

    var body: some View {
        NavigationStack {
            ScrollView {
                VStack(alignment: .leading, spacing: 12) {
                    errorLine
                    fields
                    inputs
                    ForEach(Array(screen.elements.enumerated()), id: \.offset) { _, el in
                        ElementView(runner: runner, element: el, scope: scope)
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding()
            }
            .navigationTitle(runner.term(screen.title))
            .toolbar { localeMenu }
        }
    }

    private var scope: [String: Value] { runner.scope(for: screen) }

    @ViewBuilder private var errorLine: some View {
        if let e = runner.lastError {
            Text(e).font(.caption).foregroundColor(.red)
        }
    }

    @ViewBuilder private var fields: some View {
        ForEach(Array(screen.fields.enumerated()), id: \.offset) { _, f in
            let value = scope[f.name] ?? .null
            if value != .null {
                HStack {
                    Text(runner.term(f.name)).foregroundColor(.secondary)
                    Spacer()
                    Text(runner.display(value))
                }
            }
        }
    }

    @ViewBuilder private var inputs: some View {
        ForEach(Array(screen.inputs.enumerated()), id: \.offset) { _, i in
            TextField(runner.term(i.name), text: runner.binding(screen: screen.name, field: i.name))
                .textFieldStyle(.roundedBorder)
                .autocorrectionDisabled(true)
        }
    }

    @ToolbarContentBuilder private var localeMenu: some ToolbarContent {
        ToolbarItem(placement: .topBarTrailing) {
            Menu {
                Picker("Locale", selection: $runner.locale) {
                    ForEach(runner.localeOptions, id: \.self) { Text($0).tag($0) }
                }
            } label: { Image(systemName: "globe") }
        }
    }
}

// MARK: - recursive element renderer

private struct ElementView: View {
    @ObservedObject var runner: Runner
    let element: ScreenElement
    let scope: [String: Value]

    private var machine: Machine { runner.machine }

    var body: some View {
        switch element.kind {
        case "Show":
            Text(runner.display(runner.eval(element.expr ?? Node(), in: scope)))
                .frame(maxWidth: .infinity, alignment: .leading)
        case "Button":
            actionButton
        case "Goto", "Link":
            linkButton
        case "Repeat":
            repeatBlock
        default:
            EmptyView()
        }
    }

    // A button wired to an action call site.
    private var actionButton: some View {
        let callee = element.call?.callee ?? ""
        let args = resolve(element.call?.args ?? [], params: machine.action(callee)?.params ?? [])
        return Button {
            if let args { runner.dispatch(callee, args) }
        } label: {
            Text(runner.term(element.label))
        }
        .buttonStyle(.borderedProminent)
        .disabled(args == nil || !runner.can(callee, args ?? [:]))
    }

    // A button that switches screens (link / goto element).
    private var linkButton: some View {
        let args = resolve(element.args, params: [])
        return Button {
            if let args { runner.gotoScreen(element.screen, args: args) }
        } label: {
            Text(runner.term(element.label))
        }
        .buttonStyle(.bordered)
    }

    @ViewBuilder private var repeatBlock: some View {
        let items = listItems(element.source.map { runner.eval($0, in: scope) } ?? .null)
        ForEach(Array(items.enumerated()), id: \.offset) { _, item in
            var inner = scope
            if !element.varName.isEmpty { inner[element.varName] = item }
            VStack(alignment: .leading, spacing: 8) {
                ForEach(Array(element.elements.enumerated()), id: \.offset) { _, child in
                    ElementView(runner: runner, element: child, scope: inner)
                }
            }
            .padding(8)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(Color(.secondarySystemBackground), in: RoundedRectangle(cornerRadius: 8))
        }
    }

    /// Resolve NamedArg slots into a value map; `nil` when any argument fails to evaluate.
    private func resolve(_ nodes: [Node], params: [FieldDecl]) -> [String: Value]? {
        var out: [String: Value] = [:]
        for (idx, a) in nodes.enumerated() {
            let name = a.argName ?? (idx < params.count ? params[idx].name : "$\(idx)")
            guard let v = try? Vm.evalInMachine(machine, runner.state, a.argExpr, scope: scope) else {
                return nil
            }
            out[name] = v
        }
        return out
    }

    private func listItems(_ v: Value) -> [Value] {
        if case .list(let xs) = v { return xs }
        return []
    }
}

// MARK: - self check tab

private struct SelfCheckView: View {
    @ObservedObject var runner: Runner
    @State private var reports: [ScenarioReport] = []
    @State private var ran = false

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Button("Run all scenarios") {
                        reports = runner.runAllScenarios()
                        ran = true
                    }
                    .buttonStyle(.borderedProminent)
                }
                if ran {
                    ForEach(Array(reports.enumerated()), id: \.offset) { _, r in
                        scenarioRow(r)
                    }
                }
            }
            .navigationTitle("Self check")
        }
    }

    @ViewBuilder private func scenarioRow(_ r: ScenarioReport) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            HStack {
                Text(r.name).font(.headline)
                Spacer()
                Text(r.pass ? "PASS" : "FAIL")
                    .fontWeight(.bold)
                    .foregroundColor(r.pass ? .green : .red)
            }
            if let e = r.error {
                Text(e).font(.caption).foregroundColor(.red)
            }
            ForEach(Array(r.checks.enumerated()), id: \.offset) { _, c in
                HStack(alignment: .top) {
                    Image(systemName: c.ok ? "checkmark.circle" : "xmark.circle")
                        .foregroundColor(c.ok ? .green : .red)
                    Text(c.detail).font(.caption)
                }
            }
        }
        .padding(.vertical, 2)
    }
}
