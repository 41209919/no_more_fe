// Vm.swift
// Faithful port of ctx/vm-reference.js (MIRA Machine VM, spec 0.1).
// Operational semantics live ONLY here; the CLI/web/android interpreters share the same JS,
// so this file mirrors it node-for-node. Error codes are kept identical on purpose.
import Foundation

// ------------------------------------------------------------------ value model

/// A runtime value. Records carry their declared type under the reserved key "$type";
/// stored entity rows never keep "$type" (it is stripped at `Create`).
public enum Value: Equatable {
    case num(Double)
    case text(String)
    case bool(Bool)
    case null
    case ref(entity: String, id: String)
    case record([String: Value])
    case list([Value])

    public static func == (lhs: Value, rhs: Value) -> Bool {
        switch (lhs, rhs) {
        case let (.num(a), .num(b)): return a == b
        case let (.text(a), .text(b)): return a == b
        case let (.bool(a), .bool(b)): return a == b
        case (.null, .null): return true
        case let (.ref(e1, i1), .ref(e2, i2)): return e1 == e2 && i1 == i2
        case let (.record(a), .record(b)): return a == b
        case let (.list(a), .list(b)): return a == b
        default: return false
        }
    }
}

extension Value {
    static func num(_ d: Double) -> Value { .num(d) }
    static func bool(_ b: Bool) -> Value { .bool(b) }

    /// Build a value from a decoded JSON scalar/object used as a literal.
    static func json(_ obj: Any?) -> Value {
        guard let obj = obj else { return .null }
        if obj is NSNull { return .null }
        if let s = obj as? String { return .text(s) }
        if obj is Bool { return .bool(obj as! Bool) }
        if CFGetTypeID(obj as AnyObject) == CFBooleanGetTypeID() { return .bool((obj as! NSNumber).boolValue) }
        if let n = obj as? NSNumber { return .num(n.doubleValue) }
        if let arr = obj as? [Any] { return .list(arr.map { Value.json($0) }) }
        if let dict = obj as? [String: Any] {
            var out: [String: Value] = [:]
            for (k, v) in dict { out[k] = Value.json(v) }
            return .record(out)
        }
        return .text(String(describing: obj))
    }

    /// Literal node value, honoring the `lit` discriminator ("num"/"text"/"bool"/"null").
    static func literal(_ node: Node) -> Value {
        if let lit = node.str("lit") {
            switch lit {
            case "num": return .num((node["value"] as? NSNumber)?.doubleValue ?? 0)
            case "text":
                if let s = node["value"] as? String { return .text(s) }
                return .text((node["value"] as? NSNumber)?.stringValue ?? "")
            case "bool": return .bool((node["value"] as? NSNumber)?.boolValue ?? false)
            case "null": return .null
            default: break
            }
        }
        return .json(node["value"])
    }
}

// ------------------------------------------------------------------ errors / state / output

public struct VmError: Error {
    public let code: String
    public let message: String
    init(code: String, message: String) { self.code = code; self.message = message }
}

/// A single machine run: entity bags plus the deterministic clock and id counter.
public final class VmState {
    var entities: [String: [String: [String: Value]]] = [:]
    var clock: Double = 0
    var ids: Double = 0

    init() {}

    func clone() -> VmState {
        let c = VmState()
        // Swift dictionaries are copy-on-write; nested rows copy too, like structuredClone.
        c.entities = entities
        c.clock = clock
        c.ids = ids
        return c
    }

    func sortedIds(_ entity: String) -> [String] { (entities[entity] ?? [:]).keys.sorted() }

    func listOf(_ entity: String) -> [Value] { sortedIds(entity).map { .ref(entity: entity, id: $0) } }
}

struct EmittedEvent { let event: String; let args: [String: Value] }
struct GotoTarget { let screen: String; let args: [String: Value] }

/// Accumulator for observable outputs. Shared by reference so nested-call observables fold
/// into the enclosing step (mirrors the JS `Object.assign` trick).
final class EmitBox {
    var events: [EmittedEvent] = []
    var toasts: [String] = []
    var fired: [String] = []
}

/// The per-step sink passed through `runStmts`. Owns goto/return/created; shares an EmitBox.
final class Step {
    var box = EmitBox()
    var action: String?
    var clock: Double?
    var goto: GotoTarget?
    var returned: Value?
    var created = 0
    init(box: EmitBox = EmitBox()) { self.box = box }
    func child() -> Step { Step(box: box) }
}

/// Evaluation context: machine + state + lexical scope + optional previous state (`old`).
final class Ctx {
    let m: Machine
    let state: VmState
    var scope: [String: Value]
    let old: VmState?
    let out: Step?
    let nested: Int

    init(_ m: Machine, _ state: VmState, scope: [String: Value] = [:], old: VmState? = nil,
         out: Step?, nested: Int = 0) {
        self.m = m; self.state = state; self.scope = scope; self.old = old; self.out = out; self.nested = nested
    }
    func withScope(_ extra: [String: Value]) -> Ctx {
        var s = scope
        for (k, v) in extra { s[k] = v }
        return Ctx(m, state, scope: s, old: old, out: out, nested: nested + 1)
    }
    func withState(_ s: VmState) -> Ctx { Ctx(m, s, scope: scope, old: old, out: out, nested: nested) }
}

typealias Lambda = (Ctx, Value) throws -> Value

// ------------------------------------------------------------------ VM

public enum Vm {

    static let aggregates: Set<String> = [
        "all", "any", "count", "sum", "filter", "map", "sorted", "lookup", "concat", "strLen", "lower",
        "upper", "trim", "floor", "round", "abs", "now", "freshId", "min", "max", "size", "indexOf",
        "hasPrefix", "contains",
    ]

    // MARK: coercions / text

    static func truthy(_ v: Value, _ where: String) throws -> Bool {
        guard case .bool(let b) = v else { throw VmError(code: "E_TYPE", message: "\(where): expected Boolean but got \(describeText(v))") }
        return b
    }
    static func numV(_ v: Value, _ where: String) throws -> Double {
        guard case .num(let d) = v else { throw VmError(code: "E_TYPE", message: "\(where): expected number but got \(describeText(v))") }
        return d
    }
    static func listV(_ v: Value, _ where: String) throws -> [Value] {
        guard case .list(let xs) = v else { throw VmError(code: "E_TYPE", message: "\(where): expected a list but got \(describeText(v))") }
        return xs
    }

    /// JS `describe`: a short type-tagged rendering used inside error messages.
    public static func describeText(_ v: Value) -> String {
        switch v {
        case .ref(let e, let id): return "\(e)#\(id)"
        case .record(let f): return "\(typeName(of: f)){...}"
        case .list(let xs): return "[\(xs.count)]"
        case .null: return "null"
        case .bool(let b): return "boolean(\(b))"
        case .num(let d): return "number(\(numString(d)))"
        case .text(let s): return "string(\(s))"
        }
    }

    /// JS `String(v)` for value positions.
    static func stringValue(_ v: Value) -> String {
        switch v {
        case .text(let s): return s
        case .num(let d): return numString(d)
        case .bool(let b): return b ? "true" : "false"
        case .null: return "null"
        case .ref(_, let id): return id
        case .list(let xs): return xs.map { stringValue($0) }.joined(separator: ",")
        case .record: return describeText(v)
        }
    }

    /// JS `scalarOf`: compact form used by the state fingerprint.
    static func scalarString(_ v: Value) -> String {
        switch v {
        case .ref(_, let id): return id
        case .list(let xs): return xs.map { scalarString($0) }.joined(separator: "+")
        case .record(let f):
            let inner = fieldsOf(f).map { "\($0)=\(scalarString(f[$0]!))" }.joined(separator: ",")
            return "{\(inner)}"
        default: return stringValue(v)
        }
    }

    static func numString(_ d: Double) -> String {
        if d.isNaN { return "NaN" }
        if d.isInfinite { return d < 0 ? "-Infinity" : "Infinity" }
        if d.rounded() == d && abs(d) < 1e15 { return String(Int64(d)) }
        return String(d)
    }

    static func typeName(of fields: [String: Value]) -> String {
        if case .text(let t)? = fields["$type"] { return t }
        return "record"
    }
    static func fieldsOf(_ fields: [String: Value]) -> [String] { fields.keys.filter { $0 != "$type" }.sorted() }
    static func makeRecord(_ type: String, _ fields: [String: Value]) -> Value {
        var f = fields; f["$type"] = .text(type); return .record(f)
    }
    static func stripType(_ fields: [String: Value]) -> [String: Value] {
        var f = fields; f["$type"] = nil; return f
    }

    // MARK: helpers over raw nodes

    static func quote(_ s: String) -> String { "\"\(s.replacingOccurrences(of: "\"", with: "\\\""))\"" }

    static func req(_ n: Node, _ key: String) throws -> Node {
        guard let v = n.node(key) else { throw VmError(code: "E_EXPR", message: "missing \(key) node") }
        return v
    }

    static func cmpValues(_ a: Value, _ b: Value) -> Int {
        switch (a, b) {
        case let (.ref(_, i1), .ref(_, i2)): return i1 < i2 ? -1 : (i1 > i2 ? 1 : 0)
        case let (.num(x), .num(y)): return x < y ? -1 : (x > y ? 1 : 0)
        default:
            let x = stringValue(a); let y = stringValue(b)
            return x < y ? -1 : (x > y ? 1 : 0)
        }
    }

    // MARK: state lifecycle

    public static func initState(_ m: Machine) -> VmState {
        let s = VmState()
        for e in m.entities { s.entities[e.name] = [:] }
        return s
    }

    public static func cloneState(_ s: VmState) -> VmState { s.clone() }

    public static func fingerprint(_ s: VmState) -> String {
        var parts: [String] = []
        for name in s.entities.keys.sorted() {
            let bag = s.entities[name] ?? [:]
            let rows = bag.keys.sorted().map { id -> String in
                let row = bag[id]!
                let inner = row.keys.sorted().map { "\(it($0))=\(scalarString(row[$0]!))" }.joined(separator: ",")
                return "\(id):{\(inner)}"
            }
            parts.append("\(name)[\(rows.joined(separator: "|"))]")
        }
        parts.append("clock=\(numString(s.clock))")
        parts.append("ids=\(numString(s.ids))")
        return parts.joined(separator: ";")
    }
    private static func it(_ s: String) -> String { s }

    // MARK: identifier / field resolution

    static func keyField(of m: Machine, entityName: String) -> String? {
        guard let ent = m.entity(entityName) else { return nil }
        if let k = ent.keyField, !k.isEmpty { return k }
        if let t = m.type(ent.type), t.isRecord, let k = t.fields.first(where: { $0.isKey }) { return k.name }
        return "id"
    }

    /// Resolve a bare identifier: local scope, entity collection, or enum member.
    static func resolveIdent(_ ctx: Ctx, _ name: String) throws -> Value? {
        if let v = ctx.scope[name] { return v }
        if ctx.m.entities.contains(where: { $0.name == name }) { return .list(ctx.state.listOf(name)) }
        for t in ctx.m.types where t.isEnum && t.members.contains(name) { return .text(name) }
        for r in ctx.m.rules where r.name == name && r.params.isEmpty {
            if let body = r.body { return try evalExpr(ctx, body) }
        }
        return nil
    }

    static func readField(_ ctx: Ctx, _ target: Value, _ name: String) throws -> Value {
        switch target {
        case .ref(let e, let id):
            guard let row = ctx.state.entities[e]?[id] else { throw VmError(code: "E_REF", message: "dangling reference \(e)/\(id)") }
            guard let v = row[name] else { throw VmError(code: "E_FIELD", message: "\(e).\(name) is not a field") }
            return v
        case .record(let f):
            guard let v = f[name] else { throw VmError(code: "E_FIELD", message: "\(typeName(of: f)).\(name) is not a field") }
            return v
        case .list(let xs):
            if name == "size" { return .num(Double(xs.count)) }
            throw VmError(code: "E_FIELD", message: "lists have no field \(name)")
        default:
            throw VmError(code: "E_FIELD", message: "cannot read .\(name) from \(describeText(target))")
        }
    }

    // MARK: expressions

    public static func evalExpr(_ ctx: Ctx, _ e: Node) throws -> Value {
        switch e.kindName {
        case "Lit": return Value.literal(e)
        case "Ident":
            let name = e.str("name") ?? ""
            guard let v = try resolveIdent(ctx, name) else { throw VmError(code: "E_NAME", message: "unknown name \(quote(name))") }
            return v
        case "Old":
            guard let prev = ctx.old else { throw VmError(code: "E_OLD", message: "old(...) is only available where a previous state exists") }
            return try evalExpr(ctx.withState(prev), try req(e, "operand"))
        case "Member":
            return try readField(ctx, evalExpr(ctx, try req(e, "object")), e.str("name") ?? "")
        case "Index":
            let obj = try evalExpr(ctx, try req(e, "object"))
            let idx = try numV(evalExpr(ctx, try req(e, "index")), "index")
            let arr = try listV(obj, "index target")
            if idx < 0 || Int(idx) >= arr.count { throw VmError(code: "E_INDEX", message: "index out of bounds") }
            return arr[Int(idx)]
        case "New": return try evalNew(ctx, e)
        case "Unary":
            let v = try evalExpr(ctx, try req(e, "operand"))
            let op = e.str("op") ?? ""
            if op == "!" { return .bool(!(try truthy(v, "not"))) }
            if op == "-" { return .num(-(try numV(v, "negation"))) }
            throw VmError(code: "E_OP", message: "unknown unary operator \(op)")
        case "Binary": return try evalBinary(ctx, e)
        case "Ternary":
            return try truthy(evalExpr(ctx, try req(e, "cond")), "condition")
                ? evalExpr(ctx, try req(e, "yes")) : evalExpr(ctx, try req(e, "no"))
        case "Lambda": throw VmError(code: "E_LAMBDA", message: "lambda used outside an aggregate")
        case "Range": throw VmError(code: "E_RANGE", message: "ranges are only allowed in constraints")
        case "Call": return try evalCall(ctx, e.str("callee") ?? "", e.nodes("args"))
        case "MethodCall": return try evalMethodCall(ctx, e)
        default: throw VmError(code: "E_EXPR", message: "cannot evaluate \(e.kindName)")
        }
    }

    static func evalNew(_ ctx: Ctx, _ e: Node) throws -> Value {
        let tname = e.str("typeName") ?? ""
        guard let t = ctx.m.type(tname), t.isRecord else { throw VmError(code: "E_TYPE", message: "unknown record type \(tname)") }
        let args = try evalArgs(ctx, e.nodes("args"))
        var fields: [String: Value] = [:]
        for f in t.fields {
            if let v = args[f.name] { fields[f.name] = v }
            else if let dv = f.defaultValue { fields[f.name] = try evalExpr(ctx, dv) }
            else if f.optional { fields[f.name] = .null }
            else { throw VmError(code: "E_TYPE", message: "\(tname).\(f.name) has no value") }
        }
        return makeRecord(tname, fields)
    }

    static func evalArgs(_ ctx: Ctx, _ args: [Node]) throws -> [String: Value] {
        var out: [String: Value] = [:]
        for a in args {
            let raw = a.argExpr
            let value: Value = raw.kindName == "Lambda" ? .null : try evalExpr(ctx, raw)
            let name = a.argName ?? "$\(out.count)"
            out[name] = value
        }
        return out
    }

    static func evalBinary(_ ctx: Ctx, _ e: Node) throws -> Value {
        let op = e.str("op") ?? ""
        if op == "&&" { return try truthy(evalExpr(ctx, try req(e, "left")), "and") ? .bool(try truthy(evalExpr(ctx, try req(e, "right")), "and")) : .bool(false) }
        if op == "||" { return try truthy(evalExpr(ctx, try req(e, "left")), "or") ? .bool(true) : .bool(try truthy(evalExpr(ctx, try req(e, "right")), "or")) }
        let a = try evalExpr(ctx, try req(e, "left"))
        let b = try evalExpr(ctx, try req(e, "right"))
        switch op {
        case "==": return .bool(a == b)
        case "!=": return .bool(!(a == b))
        case "<": return .bool(cmpValues(a, b) < 0)
        case "<=": return .bool(cmpValues(a, b) <= 0)
        case ">": return .bool(cmpValues(a, b) > 0)
        case ">=": return .bool(cmpValues(a, b) >= 0)
        case "+":
            if case .text(let x) = a { return .text(x + stringValue(b)) }
            if case .text(let y) = b { return .text(stringValue(a) + y) }
            return .num(try numV(a, "+") + numV(b, "+"))
        case "-": return .num(try numV(a, "-") - numV(b, "-"))
        case "*": return .num(try numV(a, "*") * numV(b, "*"))
        case "/": return .num(try divValues(a, b, "/"))
        case "%": return .num(try divValues(a, b, "%"))
        case "=>": return .bool(!(try truthy(a, "implies")) || (try truthy(b, "implies")))
        default: throw VmError(code: "E_OP", message: "unknown operator \(op)")
        }
    }

    /// Division/remainder with the reference's `E_ZERO_DIV`. `%` is implemented as a sane
    /// truncated remainder; the JS source literally computes `(x%y) % (x%y)` (a quirk that
    // yields 0 or NaN), which we deliberately correct here -- see README.
    private static func divValues(_ a: Value, _ b: Value, _ op: String) throws -> Double {
        let x = try numV(a, op)
        let y = try numV(b, op)
        if y == 0 { throw VmError(code: "E_ZERO_DIV", message: "division by zero in \(op)") }
        return op == "%" ? x.truncatingRemainder(dividingBy: y) : x / y
    }

    static func evalMethodCall(_ ctx: Ctx, _ e: Node) throws -> Value {
        let target = try evalExpr(ctx, try req(e, "object"))
        let name = e.str("name") ?? ""
        let argNodes = e.nodes("args")
        let first: () throws -> Value = {
            guard !argNodes.isEmpty else { return .null }
            let raw = argNodes[0].argExpr
            if raw.kindName == "Lambda" { throw VmError(code: "E_LAMBDA", message: "lambda not valid here") }
            return try evalExpr(ctx, raw)
        }
        switch name {
        case "contains":
            let needle = try first()
            return .bool(try listV(target, "\(describeText(target)).contains").contains { $0 == needle })
        case "indexOf":
            let needle = try first()
            return .num(Double(try listV(target, "indexOf").firstIndex(where: { $0 == needle }).map { Double($0) } ?? -1))
        case "size":
            if case .list(let xs) = target { return .num(Double(xs.count)) }
            return .num(Double(stringValue(target).count))
        default: throw VmError(code: "E_METHOD", message: "unsupported method .\(name)()")
        }
    }

    // MARK: calls (rules, actions-as-expression, builtins)

    static func argNodeExpr(_ args: [Node], _ i: Int) throws -> Node {
        guard i < args.count else { throw VmError(code: "E_ARG", message: "missing argument") }
        return args[i].argExpr
    }

    static func lambdaOf(_ ctx: Ctx, _ expr: Node) -> Lambda {
        if expr.kindName == "Lambda" {
            let pname = expr.strings("params").first ?? "_"
            let body = expr.node("body") ?? [:]
            return { outer, item in try evalExpr(outer.withScope([pname: item]), body) }
        }
        if expr.kindName == "Ident", (expr.str("name") ?? "") == "_" { return { _, item in item } }
        if expr.kindName == "Ident" {
            let fname = expr.str("name") ?? ""
            return { c, item in try readField(c, item, fname) }
        }
        let value = (try? evalExpr(ctx, expr)) ?? .null
        return { _, _ in value }
    }

    static func evalCall(_ ctx: Ctx, _ callee: String, _ argNodes: [Node]) throws -> Value {
        if !aggregates.contains(callee) {
            if let rule = ctx.m.rule(callee) { return try evalRule(ctx, rule, argNodes) }
            if let actionDecl = ctx.m.action(callee) { return try applyActionExpression(ctx, actionDecl, argNodes) }
            throw VmError(code: "E_NAME", message: "unknown function \(quote(callee))")
        }
        switch callee {
        case "all", "any":
            let items = try listV(evalExpr(ctx, try argNodeExpr(argNodes, 0)), "\(callee) source")
            let predNode: Node = argNodes.count > 1 ? argNodes[1].argExpr : ["kind": "Lit", "lit": "bool", "value": true]
            let pred = lambdaOf(ctx, predNode)
            if callee == "all" {
                for x in items where !(try truthy(pred(ctx, x), callee)) { return .bool(false) }
                return .bool(true)
            } else {
                for x in items where try truthy(pred(ctx, x), callee) { return .bool(true) }
                return .bool(false)
            }
        case "count":
            let items = try listV(evalExpr(ctx, try argNodeExpr(argNodes, 0)), "count source")
            guard argNodes.count > 1 else { return .num(Double(items.count)) }
            let pred = lambdaOf(ctx, argNodes[1].argExpr)
            var n = 0
            for x in items where try truthy(pred(ctx, x), "count") { n += 1 }
            return .num(Double(n))
        case "sum":
            let items = try listV(evalExpr(ctx, try argNodeExpr(argNodes, 0)), "sum source")
            let f = argNodes.count > 1 ? lambdaOf(ctx, argNodes[1].argExpr) : ({ _, x in x } as Lambda)
            var acc: Double = 0
            for x in items { acc += try numV(f(ctx, x), "sum") }
            return .num(acc)
        case "min", "max":
            let items = try listV(evalExpr(ctx, try argNodeExpr(argNodes, 0)), "\(callee) source")
            if items.isEmpty { return .null }
            let f = argNodes.count > 1 ? lambdaOf(ctx, argNodes[1].argExpr) : ({ _, x in x } as Lambda)
            var best = items[0]
            var bestV = try f(ctx, items[0])
            for x in items.dropFirst() {
                let v = try f(ctx, x)
                let c = cmpValues(v, bestV) * (callee == "min" ? 1 : -1)
                if c > 0 { best = x; bestV = v }
            }
            return best
        case "filter":
            let items = try listV(evalExpr(ctx, try argNodeExpr(argNodes, 0)), "filter source")
            let pred = lambdaOf(ctx, try argNodeExpr(argNodes, 1))
            return .list(try items.filter { try truthy(pred(ctx, $0), "filter") })
        case "map":
            let items = try listV(evalExpr(ctx, try argNodeExpr(argNodes, 0)), "map source")
            let f = lambdaOf(ctx, try argNodeExpr(argNodes, 1))
            return .list(try items.map { try f(ctx, $0) })
        case "sorted":
            let items = try listV(evalExpr(ctx, try argNodeExpr(argNodes, 0)), "sorted source")
            let f = argNodes.count > 1 ? lambdaOf(ctx, argNodes[1].argExpr) : ({ _, x in x } as Lambda)
            // Precompute keys so the comparator stays pure and the sort is stable (index tiebreak).
            var keyed: [(Int, Value)] = []
            for (i, x) in items.enumerated() { keyed.append((i, try f(ctx, x))) }
            func key(_ i: Int) -> Value { keyed[i].1 }
            let order = (0..<items.count).sorted { a, b -> Bool in
                let c = cmpValues(key(a), key(b))
                return c != 0 ? c < 0 : a < b
            }
            return .list(order.map { items[$0] })
        case "lookup":
            let items = try listV(evalExpr(ctx, try argNodeExpr(argNodes, 0)), "lookup source")
            let key = try evalExpr(ctx, try argNodeExpr(argNodes, 1))
            if items.isEmpty { return .null }
            let field = idFieldOf(ctx, items)
            for item in items {
                if item == key { return item }
                if let f = try? readField(ctx, item, field), f == key { return item }
            }
            return .null
        case "size": return .num(Double(try listV(evalExpr(ctx, try argNodeExpr(argNodes, 0)), "size").count))
        case "contains":
            let needle = try evalExpr(ctx, try argNodeExpr(argNodes, 1))
            return .bool(try listV(evalExpr(ctx, try argNodeExpr(argNodes, 0)), "contains").contains { $0 == needle })
        case "concat":
            var s = ""
            for a in argNodes {
                let raw = a.argExpr
                if raw.kindName == "Lambda" { throw VmError(code: "E_LAMBDA", message: "lambda not valid here") }
                s += stringValue(try evalExpr(ctx, raw))
            }
            return .text(s)
        case "strLen": return .num(Double(stringValue(try evalExpr(ctx, try argNodeExpr(argNodes, 0))).count))
        case "lower": return .text(stringValue(try evalExpr(ctx, try argNodeExpr(argNodes, 0))).lowercased())
        case "upper": return .text(stringValue(try evalExpr(ctx, try argNodeExpr(argNodes, 0))).uppercased())
        case "trim": return .text(stringValue(try evalExpr(ctx, try argNodeExpr(argNodes, 0))).trimmingCharacters(in: .whitespacesAndNewlines))
        case "floor": return .num((try numV(evalExpr(ctx, try argNodeExpr(argNodes, 0)), "floor")).rounded(.down))
        case "round": return .num((try numV(evalExpr(ctx, try argNodeExpr(argNodes, 0)), "round")).rounded())
        case "abs": return .num(Swift.abs(try numV(evalExpr(ctx, try argNodeExpr(argNodes, 0)), "abs")))
        case "now": return .num(ctx.state.clock)
        case "freshId": return nextId(ctx)
        default: throw VmError(code: "E_NAME", message: "unsupported builtin \(callee)")
        }
    }

    static func idFieldOf(_ ctx: Ctx, _ items: [Value]) -> String {
        guard let first = items.first, case .ref(let e, _) = first else { return "id" }
        if let k = keyField(of: ctx.m, entityName: e) { return k }
        return "id"
    }

    static func nextId(_ ctx: Ctx) -> Value {
        ctx.state.ids += 1
        return .text("i\(numString(ctx.state.ids))")
    }

    static func evalRule(_ ctx: Ctx, _ rule: RuleDecl, _ argNodes: [Node]) throws -> Value {
        var namedNodes: [String: Node] = [:]
        var ordered: [Node] = []
        for (i, a) in argNodes.enumerated() {
            if let n = a.argName { namedNodes[n] = a.argExpr }
            else if i < rule.params.count { namedNodes[rule.params[i].name] = a.argExpr }
            ordered.append(a.argExpr)
        }
        var scope: [String: Value] = [:]
        for (i, p) in rule.params.enumerated() {
            if let node = namedNodes[p.name] { scope[p.name] = try evalExpr(ctx, node) }
            else if i < ordered.count { scope[p.name] = try evalExpr(ctx, ordered[i]) }
            else if let dv = p.defaultValue { scope[p.name] = try evalExpr(ctx, dv) }
            else { scope[p.name] = .null }
        }
        guard let body = rule.body else { return .null }
        return try evalExpr(ctx.withScope(scope), body)
    }

    static func applyActionExpression(_ ctx: Ctx, _ decl: ActionDecl, _ argNodes: [Node]) throws -> Value {
        if ctx.nested > 8 { throw VmError(code: "E_CYCLE", message: "action \(decl.name) is nested too deeply (recursive action?)") }
        var provided: [String: Value] = [:]
        var positionalIndex = 0
        for a in argNodes {
            let raw = a.argExpr
            if raw.kindName == "Lambda" { throw VmError(code: "E_LAMBDA", message: "lambda not valid here") }
            if let n = a.argName { provided[n] = try evalExpr(ctx, raw) }
            else {
                let candidates = decl.params.filter { provided[$0.name] == nil }
                if positionalIndex < candidates.count { provided[candidates[positionalIndex].name] = try evalExpr(ctx, raw) }
                positionalIndex += 1
            }
        }
        let scope = try bindParams(Ctx(ctx.m, ctx.state, out: ctx.out), decl.params, provided)
        // run the nested action in its own bucket, then fold observables into the parent step.
        let local = Step()
        let sub = Ctx(ctx.m, ctx.state, scope: scope, out: local, nested: ctx.nested + 1)
        _ = try runStmts(sub, decl.effects, local, depth: ctx.nested + 1)
        if let out = ctx.out {
            out.box.events.append(contentsOf: local.box.events)
            out.box.toasts.append(contentsOf: local.box.toasts)
            out.box.fired.append(contentsOf: local.box.fired)
            if let g = local.goto { out.goto = g }
        }
        return local.returned ?? .null
    }

    // MARK: parameter binding

    static func bindParams(_ ctx: Ctx, _ params: [FieldDecl], _ provided: [String: Value]) throws -> [String: Value] {
        var scope: [String: Value] = [:]
        for p in params {
            if let v = provided[p.name] { scope[p.name] = v }
            else if let dv = p.defaultValue { scope[p.name] = try evalExpr(ctx, dv) }
            else if p.optional { scope[p.name] = .null }
            else { throw VmError(code: "E_ARG", message: "missing argument \(quote(p.name))") }
            try checkConstraints("argument \(quote(p.name))", scope[p.name] ?? .null, p.constraints)
        }
        return scope
    }

    // MARK: value constraints

    /// @len / @range / @matches / @oneOf / @nonEmpty. A violation refuses the whole step with
    /// E_CONSTRAINT, which is what keeps generated UIs free of a second copy of the checks.
    static func checkConstraints(_ whereText: String, _ value: Value, _ constraints: [Constraint]) throws {
        if constraints.isEmpty { return }
        if case Value.null = value { return }
        let shown = describeText(value)
        for c in constraints {
            switch c.name {
            case "nonEmpty":
                if case .text(let s) = value, s.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                    throw VmError(code: "E_CONSTRAINT", message: "\(whereText): @nonEmpty rejects an empty text")
                }
                if case .list(let items) = value, items.isEmpty {
                    throw VmError(code: "E_CONSTRAINT", message: "\(whereText): @nonEmpty rejects an empty list")
                }
            case "len":
                guard let bounds = constraintBounds(c) else { throw VmError(code: "E_TYPE", message: "@len needs a literal range") }
                var size = -1
                switch value {
                case .text(let s): size = s.count
                case .list(let items): size = items.count
                default: throw VmError(code: "E_TYPE", message: "\(whereText): @len applies to Text or a list")
                }
                if Double(size) < bounds.0 || Double(size) > bounds.1 {
                    throw VmError(code: "E_CONSTRAINT", message: "\(whereText): @len(\(boundText(bounds.0))..\(boundText(bounds.1))) rejects \(shown) (length \(size))")
                }
            case "range":
                guard let bounds = constraintBounds(c) else { throw VmError(code: "E_TYPE", message: "@range needs a literal range") }
                guard case .num(let n) = value else { throw VmError(code: "E_TYPE", message: "\(whereText): @range applies to numbers") }
                if n < bounds.0 || n > bounds.1 {
                    throw VmError(code: "E_CONSTRAINT", message: "\(whereText): @range(\(boundText(bounds.0))..\(boundText(bounds.1))) rejects \(n)")
                }
            case "matches":
                guard let arg = c.args.first, case .text(let pattern) = Value.literal(arg) else {
                    throw VmError(code: "E_TYPE", message: "\(whereText): @matches needs a text pattern")
                }
                guard case .text(let text) = value else { throw VmError(code: "E_TYPE", message: "\(whereText): @matches applies to Text") }
                guard let regex = try? NSRegularExpression(pattern: pattern) else {
                    throw VmError(code: "E_TYPE", message: "\(whereText): @matches has an invalid pattern \(pattern)")
                }
                if regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) == nil {
                    throw VmError(code: "E_CONSTRAINT", message: "\(whereText): @matches(\(pattern)) rejects \(shown)")
                }
            case "oneOf":
                let options = c.args.map { $0.kindName == "Ident" ? Value.text($0.str("name") ?? "") : Value.literal($0) }
                if !options.contains(where: { $0 == value }) {
                    throw VmError(code: "E_CONSTRAINT", message: "\(whereText): @oneOf rejects \(shown)")
                }
            default:
                break
            }
        }
    }

    static func constraintBounds(_ c: Constraint) -> (Double, Double)? {
        guard let range = c.args.first, range.kindName == "Range",
              let from = range.node("from"), let to = range.node("to") else { return nil }
        guard case .num(let lo) = Value.literal(from), case .num(let hi) = Value.literal(to) else { return nil }
        return (lo, hi)
    }

    static func boundText(_ bound: Double) -> String {
        bound == bound.rounded() ? String(Int(bound)) : String(bound)
    }

    // MARK: statements

    @discardableResult
    static func runStmts(_ ctx: Ctx, _ stmts: [Node], _ out: Step, depth: Int) throws -> Bool {
        for st in stmts { if try runStmt(ctx, st, out, depth: depth) { return true } }
        return false
    }

    /// Returns true when the statement short-circuits the enclosing body (`Return`).
    static func runStmt(_ ctx: Ctx, _ st: Node, _ out: Step, depth: Int) throws -> Bool {
        if depth > 8 { throw VmError(code: "E_CYCLE", message: "action call nesting too deep (recursive action?)") }
        switch st.kindName {
        case "Let":
            ctx.scope[st.str("name") ?? ""] = try evalExpr(ctx, try req(st, "expr"))
            return false
        case "Create": return try runCreate(ctx, st, out)
        case "Remove":
            let target = try evalExpr(ctx, try req(st, "target"))
            let refs: [Value]
            if case .list(let xs) = target { refs = xs } else { refs = [target] }
            for r in refs {
                guard case .ref(let e, let id) = r else { throw VmError(code: "E_REMOVE", message: "remove expects an entity instance or a list of instances") }
                ctx.state.entities[e]?.removeValue(forKey: id)
            }
            return false
        case "Set": return try runSet(ctx, st)
        case "Fire": return try runFire(ctx, st, out, depth: depth)
        case "Emit":
            var values: [String: Value] = [:]
            for a in st.nodes("args") {
                let raw = a.argExpr
                if raw.kindName == "Lambda" { throw VmError(code: "E_LAMBDA", message: "lambda not valid here") }
                values[a.argName ?? "$\(values.count)"] = try evalExpr(ctx, raw)
            }
            out.box.events.append(EmittedEvent(event: st.str("event") ?? "", args: values))
            return false
        case "Toast":
            out.box.toasts.append(st.str("termKey") ?? "")
            return false
        case "Goto":
            var values: [String: Value] = [:]
            for a in st.nodes("args") {
                let raw = a.argExpr
                if raw.kindName == "Lambda" { throw VmError(code: "E_LAMBDA", message: "lambda not valid here") }
                values[a.argName ?? "$\(values.count)"] = try evalExpr(ctx, raw)
            }
            out.goto = GotoTarget(screen: st.str("screen") ?? "", args: values)
            return false
        case "Assert":
            if !(try truthy(evalExpr(ctx, try req(st, "expr")), "assert")) {
                let note = st.str("note") ?? ""
                throw VmError(code: "E_ASSERT", message: note.isEmpty ? "assert failed: \(jsonDump(try req(st, "expr")))" : "assert failed: \(note)")
            }
            return false
        case "Requires":
            if !(try truthy(evalExpr(ctx, try req(st, "expr")), "requires")) {
                let note = st.str("note") ?? ""
                throw VmError(code: "E_REQUIRES", message: note.isEmpty ? "guard refused: precondition of the current step is false" : "guard refused: \(note)")
            }
            return false
        case "If":
            let branch = try truthy(evalExpr(ctx, try req(st, "cond")), "if") ? st.nodes("then") : st.nodes("else")
            return try runStmts(ctx.withScope([:]), branch, out, depth: depth + 1)
        case "Each":
            let items = try listV(evalExpr(ctx, try req(st, "source")), "repeat source")
            let body = st.nodes("body")
            let whereNode = st.node("where")
            let varName = st.str("varName") ?? "item"
            for item in items {
                let inner = ctx.withScope([varName: item])
                if let w = whereNode, !(try truthy(evalExpr(inner, w), "repeat where")) { continue }
                if try runStmts(inner, body, out, depth: depth + 1) { return true }
            }
            return false
        case "Return":
            out.returned = try evalExpr(ctx, try req(st, "expr"))
            return true
        case "CallStmt":
            let sub = try findAction(ctx.m, st.str("callee") ?? "")
            var provided: [String: Value] = [:]
            for a in st.nodes("args") {
                let raw = a.argExpr
                if raw.kindName == "Lambda" { throw VmError(code: "E_LAMBDA", message: "lambda not valid here") }
                provided[a.argName ?? ""] = try evalExpr(ctx, raw)
            }
            let scope = try bindParams(Ctx(ctx.m, ctx.state, out: out.child()), sub.params, provided)
            let scoped = Ctx(ctx.m, ctx.state, scope: scope, old: ctx.old, out: out, nested: ctx.nested + 1)
            // observables flow into the caller's bucket; a nested `return` must not leak.
            return try runStmts(scoped, sub.effects, out, depth: depth + 1)
        default:
            throw VmError(code: "E_STMT", message: "cannot execute \(st.kindName)")
        }
    }

    static func runCreate(_ ctx: Ctx, _ st: Node, _ out: Step) throws -> Bool {
        let ent = try findEntity(ctx.m, st.str("entity") ?? "")
        let exprNode = try req(st, "expr")
        let value = try evalExpr(ctx, exprNode)
        guard case .record(let recordFields) = value else {
            throw VmError(code: "E_CREATE", message: "\(ent.name): expected a record built with new")
        }
        let keyName = m_keyField(ctx.m, ent)
        guard let keyVal = recordFields[keyName], keyVal != .null else {
            throw VmError(code: "E_CREATE", message: "\(ent.name): key field \(keyName) has no value")
        }
        let id = stringValue(keyVal)
        if ctx.state.entities[ent.name]?[id] != nil { throw VmError(code: "E_DUP_KEY", message: "\(ent.name): duplicate key \(id)") }
        for decl in ctx.m.type(ent.type)?.fields ?? [] {
            try checkConstraints("\(ent.type).\(decl.name)", recordFields[decl.name] ?? .null, decl.constraints)
        }
        var bag = ctx.state.entities[ent.name] ?? [:]
        bag[id] = stripType(recordFields)
        ctx.state.entities[ent.name] = bag
        // rebind the source variable so later statements address the stored instance.
        if exprNode.kindName == "Ident", (ctx.scope[exprNode.str("name") ?? ""]) == value {
            ctx.scope[exprNode.str("name") ?? ""] = .ref(entity: ent.name, id: id)
        }
        out.created += 1
        return false
    }

    static func m_keyField(_ m: Machine, _ ent: EntityDecl) -> String {
        if let k = ent.keyField, !k.isEmpty { return k }
        if let t = m.type(ent.type), t.isRecord, let k = t.fields.first(where: { $0.isKey }) { return k.name }
        return "id"
    }

    static func runSet(_ ctx: Ctx, _ st: Node) throws -> Bool {
        guard let path = st.node("path"), path.kindName == "Member" else {
            throw VmError(code: "E_SET", message: "assignment target must be a field path")
        }
        let base = try req(path, "object")
        let holder = try evalExpr(ctx, base)
        let field = path.str("name") ?? ""
        let value = try evalExpr(ctx, try req(st, "expr"))
        switch holder {
        case .ref(let e, let id):
            try writeFieldRef(ctx, e: e, id: id, field: field, value: value)
        case .record(let f):
            guard base.kindName == "Ident", let name = base.str("name"), ctx.scope[name] != nil else {
                throw VmError(code: "E_SET", message: "cannot assign to \(describeText(holder))")
            }
            guard f[field] != nil else { throw VmError(code: "E_FIELD", message: "\(typeName(of: f)).\(field) is not a field") }
            if let decl = ctx.m.type(typeName(of: f))?.fields.first(where: { $0.name == field }) {
                try checkConstraints("\(typeName(of: f)).\(field)", value, decl.constraints)
            }
            var copy = f; copy[field] = value
            ctx.scope[name] = .record(copy)
        default:
            throw VmError(code: "E_SET", message: "cannot assign to \(describeText(holder))")
        }
        return false
    }

    static func writeFieldRef(_ ctx: Ctx, e: String, id: String, field: String, value: Value) throws {
        guard var row = ctx.state.entities[e]?[id] else { throw VmError(code: "E_REF", message: "dangling reference \(e)/\(id)") }
        guard row[field] != nil else { throw VmError(code: "E_FIELD", message: "\(e).\(field) is not a field") }
        if let typeName = ctx.m.entity(e)?.type,
           let decl = ctx.m.type(typeName)?.fields.first(where: { $0.name == field }) {
            try checkConstraints("\(e).\(field)", value, decl.constraints)
        }
        row[field] = value
        var bag = ctx.state.entities[e]!
        bag[id] = row
        ctx.state.entities[e] = bag
    }

    static func runFire(_ ctx: Ctx, _ st: Node, _ out: Step, depth: Int) throws -> Bool {
        let ent = try findEntity(ctx.m, st.str("entity") ?? "")
        guard let machine = ent.machine else { throw VmError(code: "E_FIRE", message: "\(ent.name) has no machine") }
        let target = try evalExpr(ctx, try req(st, "target"))
        guard case .ref = target else { throw VmError(code: "E_FIRE", message: "fire expects an instance reference, got \(describeText(target))") }
        let transition = st.str("transition") ?? ""
        let current = try readField(ctx, target, machine.field)
        guard let tr = machine.transitions.first(where: { $0.name == transition }) else {
            throw VmError(code: "E_TRANSITION", message: "\(ent.name): unknown transition \(transition)")
        }
        let currentText = stringValue(current)
        if !(tr.from.contains("*") || tr.from.contains(currentText)) {
            throw VmError(code: "E_TRANSITION", message: "\(ent.name).\(transition) is not applicable from \(currentText)")
        }
        if let g = tr.guard {
            let gv = try evalExpr(ctx.withScope(["self": target]), g)
            if !(try truthy(gv, "transition guard")) { throw VmError(code: "E_GUARD", message: "\(ent.name).\(transition) guard refused the fire") }
        }
        if case .ref(let e, let id) = target { try writeFieldRef(ctx, e: e, id: id, field: machine.field, value: .text(tr.to)) }
        if !tr.effects.isEmpty { _ = try runStmts(ctx.withScope(["self": target]), tr.effects, out, depth: depth + 1) }
        out.box.fired.append("\(ent.name).\(transition): \(currentText) -> \(tr.to)")
        return false
    }

    static func findAction(_ m: Machine, _ name: String) throws -> ActionDecl {
        guard let decl = m.action(name) else { throw VmError(code: "E_NAME", message: "unknown action \(quote(name))") }
        return decl
    }
    static func findEntity(_ m: Machine, _ name: String) throws -> EntityDecl {
        guard let e = m.entity(name) else { throw VmError(code: "E_NAME", message: "unknown entity \(quote(name))") }
        return e
    }

    // MARK: action application / attempt / scenarios

    public static func callAction(_ m: Machine, _ state: VmState, _ name: String, _ providedArgs: [String: Value]) throws -> (state: VmState, out: Step) {
        let decl = try findAction(m, name)
        let next = state.clone()
        next.clock += 1
        let out = Step()
        out.action = name
        out.clock = next.clock
        let scope = try bindParams(Ctx(m, next, out: out), decl.params, providedArgs)
        let ctx = Ctx(m, next, scope: scope, out: out)
        _ = try runStmts(ctx, decl.effects, out, depth: 0)
        return (next, out)
    }

    public struct Attempt {
        public let ok: Bool
        public let state: VmState?
        public let out: Step?
        public let code: String?
        public let message: String?
    }

    /// Run an action without throwing; `{ok:false}` covers guards and runtime errors alike.
    public static func attempt(_ m: Machine, _ state: VmState, _ name: String, _ providedArgs: [String: Value] = [:]) -> Attempt {
        do {
            let r = try callAction(m, state, name, providedArgs)
            return Attempt(ok: true, state: r.state, out: r.out, code: nil, message: nil)
        } catch let err as VmError {
            return Attempt(ok: false, state: nil, out: nil, code: err.code, message: err.message)
        } catch {
            return Attempt(ok: false, state: nil, out: nil, code: "E_TYPE", message: "\(error)")
        }
    }

    public static func canRun(_ m: Machine, _ state: VmState, _ name: String, _ providedArgs: [String: Value] = [:]) -> Bool {
        attempt(m, state, name, providedArgs).ok
    }

    public static func evalInMachine(_ m: Machine, _ state: VmState, _ expr: Node, scope: [String: Value] = [:]) throws -> Value {
        try evalExpr(Ctx(m, state, scope: scope, out: nil), expr)
    }

    public struct Check { public let ok: Bool; public let detail: String }
    public struct ScenarioResult {
        public let pass: Bool
        public let error: String?
        public let checks: [Check]
        public let out: Step
        public let state: VmState
    }

    public static func runScenario(_ m: Machine, _ scenario: Scenario) -> ScenarioResult {
        let state = initState(m)
        let scope: [String: Value] = [:]
        let ctx = Ctx(m, state, scope: scope, out: Step())
        var checks: [Check] = []
        do {
            _ = try runStmts(ctx, scenario.given, ctx.out!, depth: 0)
            _ = try runStmts(ctx, scenario.when, ctx.out!, depth: 0)
            for e in scenario.then {
                let value = try evalExpr(Ctx(m, state, scope: ctx.scope, old: nil, out: nil), e)
                checks.append(Check(ok: try truthy(value, "then"), detail: describeText(value)))
            }
        } catch let err as VmError {
            return ScenarioResult(pass: false, error: "\(err.code): \(err.message)", checks: checks, out: ctx.out!, state: state)
        } catch {
            return ScenarioResult(pass: false, error: "E_TYPE: \(error)", checks: checks, out: ctx.out!, state: state)
        }
        return ScenarioResult(pass: checks.allSatisfy { $0.ok }, error: nil, checks: checks, out: ctx.out!, state: state)
    }
}

// MARK: - JSON dump helper (used by Assert messages)

func jsonDump(_ node: Node) -> String {
    guard JSONSerialization.isValidJSONObject(node),
          let data = try? JSONSerialization.data(withJSONObject: node, options: [.sortedKeys]),
          let s = String(data: data, encoding: .utf8) else {
        return "<expr>"
    }
    return s
}
