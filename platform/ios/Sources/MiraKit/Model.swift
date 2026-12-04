// Model.swift
// Swift model for a compiled MIRA machine (`machine.json`, spec 0.1).
// The JSON is read with JSONSerialization and dictionary access on purpose: the schema is
// fixed by the compiler, so there is nothing to gain from Codable synthesis, and staying in
// `[String: Any]` land keeps the AST nodes portable across platforms that inline this VM.
import Foundation

/// One raw JSON object: either a schema entry or a serialized AST node.
public typealias Node = [String: Any]

public extension Node {
    var kindName: String { str("kind") ?? "" }

    func str(_ key: String) -> String? { self[key] as? String }
    func flag(_ key: String) -> Bool { (self[key] as? Bool) ?? false }
    func node(_ key: String) -> Node? { self[key] as? Node }
    func nodes(_ key: String) -> [Node] { (self[key] as? [Node]) ?? [] }
    func strings(_ key: String) -> [String] { (self[key] as? [String]) ?? [] }

    /// A node used as an argument slot: `{kind:"NamedArg", name:, value:}` where `value`
    /// may itself be the expression (lambdas arrive double-wrapped, same as the JS reference).
    var argExpr: Node { node("value") ?? self }
    /// Named-argument name; `nil` when the slot is positional (JSON null or "").
    var argName: String? {
        guard let n = str("name"), !n.isEmpty else { return nil }
        return n
    }
}

// ------------------------------------------------------------------ declarations

/// Field/param/constraint-position declaration (same shape everywhere in the IR).
public struct FieldDecl {
    public let name: String
    public let type: String
    public let optional: Bool
    public let isArray: Bool
    public let isKey: Bool
    public let isReadonly: Bool
    public let defaultValue: Node?
    public let constraints: [Constraint]

    init(_ d: Node) {
        name = d.str("name") ?? ""
        type = d.str("type") ?? ""
        optional = d.flag("optional")
        isArray = d.flag("array")
        isKey = d.flag("isKey")
        isReadonly = d.flag("isReadonly")
        defaultValue = d.node("defaultValue")
        constraints = d.nodes("constraints").map(Constraint.init)
    }
}

/// A value constraint such as `@len(1..20)`; arguments stay raw JSON so the VM can read them.
public struct Constraint {
    public let name: String
    public let args: [Node]

    init(_ d: Node) {
        name = d.str("name") ?? ""
        args = d.nodes("args")
    }
}

public struct TypeDecl {
    public let name: String
    public let kind: String
    public let members: [String]
    public let fields: [FieldDecl]

    init(_ d: Node) {
        name = d.str("name") ?? ""
        kind = d.str("kind") ?? ""
        members = d.strings("members")
        fields = d.nodes("fields").map(FieldDecl.init)
    }

    public var isEnum: Bool { kind == "enum" }
    public var isRecord: Bool { kind == "record" }
}

public struct Transition {
    public let name: String
    public let from: [String]
    public let to: String
    public let guardExpr: Node?
    public let effects: [Node]

    init(_ d: Node) {
        name = d.str("name") ?? ""
        from = d.strings("from")
        to = d.str("to") ?? ""
        guardExpr = d.node("guard")
        effects = d.nodes("effects")
    }
}

public struct StateMachineDecl {
    public let field: String
    public let initial: String
    public let states: [String]
    public let transitions: [Transition]

    init(_ d: Node) {
        field = d.str("field") ?? ""
        initial = d.str("initial") ?? ""
        states = d.strings("states")
        transitions = d.nodes("transitions").map(Transition.init)
    }
}

public struct EntityDecl {
    public let name: String
    public let type: String
    public let collection: Bool
    public let keyField: String?
    public let machine: StateMachineDecl?

    init(_ d: Node) {
        name = d.str("name") ?? ""
        type = d.str("type") ?? ""
        collection = d.flag("collection")
        keyField = d.str("keyField")
        machine = d.node("machine").map(StateMachineDecl.init)
    }
}

public struct Precondition {
    public let expr: Node?
    public let note: String

    init(_ d: Node) {
        expr = d.node("expr")
        note = d.str("note") ?? ""
    }
}

public struct ActionDecl {
    public let name: String
    public let params: [FieldDecl]
    public let returns: Node?
    public let preconditions: [Precondition]
    public let effects: [Node]

    init(_ d: Node) {
        name = d.str("name") ?? ""
        params = d.nodes("params").map(FieldDecl.init)
        returns = d.node("returns")
        preconditions = d.nodes("preconditions").map(Precondition.init)
        effects = d.nodes("effects")
    }
}

public struct RuleDecl {
    public let name: String
    public let params: [FieldDecl]
    public let body: Node?

    init(_ d: Node) {
        name = d.str("name") ?? ""
        params = d.nodes("params").map(FieldDecl.init)
        body = d.node("body")
    }
}

public struct EventDecl {
    public let name: String
    public let fields: [FieldDecl]

    init(_ d: Node) {
        name = d.str("name") ?? ""
        fields = d.nodes("fields").map(FieldDecl.init)
    }
}

/// A call site inside a screen element (`{callee, args:[NamedArg]}`).
public struct CallSite {
    public let callee: String
    public let args: [Node]

    init(_ d: Node) {
        callee = d.str("callee") ?? ""
        args = d.nodes("args")
    }
}

/// Screen element. Unknown kinds are kept as-is so new IR versions degrade gracefully.
public struct ScreenElement {
    public let kind: String
    public let label: String
    public let varName: String
    public let source: Node?
    public let expr: Node?
    public let call: CallSite?
    public let elements: [ScreenElement]
    public let screen: String
    public let args: [Node]

    init(_ d: Node) {
        kind = d.kindName
        label = d.str("label") ?? ""
        varName = d.str("varName") ?? ""
        source = d.node("source")
        expr = d.node("expr")
        call = d.node("call").map(CallSite.init)
        elements = d.nodes("elements").map(ScreenElement.init)
        screen = d.str("screen") ?? d.str("to") ?? ""
        args = d.nodes("args")
    }
}

public struct BindingDecl {
    public let name: String
    public let expr: Node?

    init(_ d: Node) {
        name = d.str("name") ?? ""
        expr = d.node("expr")
    }
}

public struct ScreenDecl {
    public let name: String
    public let title: String
    public let params: [FieldDecl]
    public let bindings: [BindingDecl]
    public let fields: [FieldDecl]
    public let inputs: [FieldDecl]
    public let elements: [ScreenElement]
    public let links: [ScreenElement]

    init(_ d: Node) {
        name = d.str("name") ?? ""
        title = d.str("title") ?? d.str("name") ?? ""
        params = d.nodes("params").map(FieldDecl.init)
        bindings = d.nodes("bindings").map(BindingDecl.init)
        fields = d.nodes("fields").map(FieldDecl.init)
        inputs = d.nodes("inputs").map(FieldDecl.init)
        elements = d.nodes("elements").map(ScreenElement.init)
        links = d.nodes("links").map(ScreenElement.init)
    }
}

public struct Invariant {
    public let name: String
    public let expr: Node?
    public let note: String

    init(_ d: Node) {
        name = d.str("name") ?? ""
        expr = d.node("expr")
        note = d.str("note") ?? ""
    }
}

public struct Scenario {
    public let name: String
    public let given: [Node]
    public let when: [Node]
    public let then: [Node]

    init(_ d: Node) {
        name = d.str("name") ?? ""
        given = d.nodes("given")
        when = d.nodes("when")
        then = d.nodes("then")
    }
}

public struct FlowStep {
    public let kind: String
    public let ref: String
    public let label: String

    init(_ d: Node) {
        kind = d.str("kind") ?? ""
        ref = d.str("ref") ?? ""
        label = d.str("label") ?? ""
    }
}

public struct Flow {
    public let name: String
    public let steps: [FlowStep]

    init(_ d: Node) {
        name = d.str("name") ?? ""
        steps = d.nodes("steps").map(FlowStep.init)
    }
}

public struct Meta {
    public let language: String
    public let spec: String
    public let app: String
    public let entry: String
    public let locales: [String]

    init(_ d: Node) {
        language = d.str("language") ?? "MIRA"
        spec = d.str("spec") ?? "0.1"
        app = d.str("app") ?? "App"
        entry = d.str("entry") ?? ""
        locales = d.strings("locales")
    }
}

// ------------------------------------------------------------------ machine

/// A compiled machine. All lookups are runtime dictionary reads; nothing is app-specific.
public struct Machine {
    public let meta: Meta
    public let types: [TypeDecl]
    public let entities: [EntityDecl]
    public let actions: [ActionDecl]
    public let rules: [RuleDecl]
    public let events: [EventDecl]
    public let screens: [ScreenDecl]
    public let invariants: [Invariant]
    public let scenarios: [Scenario]
    public let flows: [Flow]
    /// term key -> locale -> text
    public let terms: [String: [String: String]]

    init(_ d: Node) {
        meta = Meta(d.node("meta") ?? [:])
        types = d.nodes("types").map(TypeDecl.init)
        entities = d.nodes("entities").map(EntityDecl.init)
        actions = d.nodes("actions").map(ActionDecl.init)
        rules = d.nodes("rules").map(RuleDecl.init)
        events = d.nodes("events").map(EventDecl.init)
        screens = d.nodes("screens").map(ScreenDecl.init)
        invariants = d.nodes("invariants").map(Invariant.init)
        scenarios = d.nodes("scenarios").map(Scenario.init)
        flows = d.nodes("flows").map(Flow.init)
        var t: [String: [String: String]] = [:]
        for (key, value) in (d["terms"] as? Node) ?? [:] {
            guard let perLocale = value as? [String: Any] else { continue }
            var out: [String: String] = [:]
            for (locale, text) in perLocale {
                if let s = text as? String { out[locale] = s }
                else if let n = text as? NSNumber { out[locale] = n.stringValue }
            }
            t[key] = out
        }
        terms = t
    }

    // MARK: lookups

    public func type(_ name: String) -> TypeDecl? { types.first { $0.name == name } }
    public func entity(_ name: String) -> EntityDecl? { entities.first { $0.name == name } }
    public func action(_ name: String) -> ActionDecl? { actions.first { $0.name == name } }
    public func rule(_ name: String) -> RuleDecl? { rules.first { $0.name == name } }
    public func screen(_ name: String) -> ScreenDecl? { screens.first { $0.name == name } }
    public func scenario(_ name: String) -> Scenario? { scenarios.first { $0.name == name } }
    public func event(_ name: String) -> EventDecl? { events.first { $0.name == name } }

    /// Entry screen from `meta.entry`, falling back to the first declared screen.
    public var entryScreen: ScreenDecl? {
        if !meta.entry.isEmpty, let s = screen(meta.entry) { return s }
        return screens.first
    }

    /// Key field of an entity: explicit `keyField`, then the record's `isKey` field, else `id`.
    public func keyField(of entity: EntityDecl) -> String {
        if let k = entity.keyField, !k.isEmpty { return k }
        if let k = type(entity.type)?.fields.first(where: { $0.isKey }) { return k.name }
        return "id"
    }
}

// ------------------------------------------------------------------ loading

public enum MachineLoadError: Error, CustomStringConvertible {
    case missingResource(String)
    case unreadable(String)
    case notAnObject

    public var description: String {
        switch self {
        case .missingResource(let r): return "machine resource \(r) was not found in the bundle"
        case .unreadable(let r): return "machine resource \(r) could not be read"
        case .notAnObject: return "machine JSON must be a JSON object"
        }
    }
}

/// Only used so `Bundle(for:)` has a type to hang onto for framework-style bundles.
private final class MiraKitBundleToken {}

public extension Machine {
    /// Load `machine.json` (by default) from the main bundle, then from this bundle.
    static func load(resource name: String = "machine", ext: String = "json") throws -> Machine {
        let candidates = [Bundle.main, Bundle(for: MiraKitBundleToken.self)]
        for bundle in candidates {
            if let url = bundle.url(forResource: name, withExtension: ext) {
                guard let data = try? Data(contentsOf: url) else { throw MachineLoadError.unreadable(name) }
                return try load(data: data)
            }
            if let url = bundle.url(forResource: name, withExtension: ext, subdirectory: nil),
               let data = try? Data(contentsOf: url) {
                return try load(data: data)
            }
        }
        throw MachineLoadError.missingResource("\(name).\(ext)")
    }

    static func load(file url: URL) throws -> Machine {
        guard let data = try? Data(contentsOf: url) else { throw MachineLoadError.unreadable(url.path) }
        return try load(data: data)
    }

    static func load(data: Data) throws -> Machine {
        guard let obj = try JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]) as? Node else {
            throw MachineLoadError.notAnObject
        }
        return Machine(obj)
    }
}
