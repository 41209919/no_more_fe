package com.nomorefe.mira

import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.abs
import kotlin.math.floor
import kotlin.math.roundToInt

// ---------------------------------------------------------------------------
// Runtime value model
// ---------------------------------------------------------------------------

data class Ref(val entity: String, val id: String)

class RecordData(val type: String, val fields: MutableMap<String, Any?>)

class VmError(val code: String, override val message: String) : Exception(message)

class VmState(
    val entities: MutableMap<String, MutableMap<String, MutableMap<String, Any?>>>,
    var clock: Int = 0,
    var ids: Int = 0,
)

class OutBucket(
    val events: MutableList<JSONObject> = mutableListOf(),
    val toasts: MutableList<String> = mutableListOf(),
    val fired: MutableList<String> = mutableListOf(),
    var goto: JSONObject? = null,
    var returned: Any? = null,
    var created: Int = 0,
)

private const val STOP_MARKER = "\u0000STOP"

// ---------------------------------------------------------------------------
// Context
// ---------------------------------------------------------------------------

class Ctx(
    val m: Machine, val state: VmState,
    val scope: MutableMap<String, Any?> = mutableMapOf(),
    val old: VmState? = null,
    val out: OutBucket? = null,
    val nested: Int = 0,
) {
    fun withScope(extra: Map<String, Any?>): Ctx {
        val s = HashMap(scope); s.putAll(extra)
        return Ctx(m, state, s, old, out, nested + 1)
    }
    fun withState(s: VmState): Ctx = Ctx(m, s, scope, old, out, nested)
}

// ---------------------------------------------------------------------------
// VM operations
// ---------------------------------------------------------------------------

private val AGGREGATES = setOf(
    "all", "any", "count", "sum", "filter", "map", "sorted", "lookup", "concat",
    "strLen", "lower", "upper", "trim", "floor", "round", "abs", "now", "freshId",
    "min", "max", "size", "indexOf", "hasPrefix", "contains",
)

fun initState(machine: Machine): VmState {
    val entities = mutableMapOf<String, MutableMap<String, MutableMap<String, Any?>>>()
    for (e in machine.entities) entities[e.name] = mutableMapOf()
    return VmState(entities)
}

fun cloneState(state: VmState): VmState {
    val out = mutableMapOf<String, MutableMap<String, MutableMap<String, Any?>>>()
    for ((name, bag) in state.entities) {
        val newBag = mutableMapOf<String, MutableMap<String, Any?>>()
        for ((id, row) in bag) newBag[id] = LinkedHashMap(row) // shallow copy of fields
        out[name] = newBag
    }
    return VmState(out, state.clock, state.ids)
}

fun fingerprint(state: VmState): String {
    val parts = mutableListOf<String>()
    for (name in state.entities.keys.sorted()) {
        val bag = state.entities[name]!!
        val rows = bag.keys.sorted().map { id ->
            val fields = bag[id]!!.keys.sorted().joinToString(",") { f -> "$f=${scalarOf(bag[id]!![f])}" }
            "$id:{$fields}"
        }
        parts.add("$name[${rows.joinToString("|")}]")
    }
    parts.add("clock=${state.clock}")
    parts.add("ids=${state.ids}")
    return parts.joinToString(";")
}

private fun scalarOf(v: Any?): String = when (v) {
    is Ref -> v.id
    is List<*> -> v.joinToString("+") { scalarOf(it) }
    is RecordData -> jsonLike(v.fields)
    null -> "null"
    else -> v.toString()
}

private fun jsonLike(fields: Map<String, Any?>): String =
    fields.entries.sortedBy { it.key }.joinToString(",", "{", "}") { "${it.key}=${scalarOf(it.value)}" }

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

private fun describe(v: Any?): String = when (v) {
    is Ref -> "${v.entity}#${v.id}"
    is RecordData -> "${v.type}{...}"
    is List<*> -> "[${v.size}]"
    null -> "null"
    else -> "${v.javaClass.simpleName}($v)"
}

private fun eq(a: Any?, b: Any?): Boolean {
    if (a is Ref && b is Ref) return a.entity == b.entity && a.id == b.id
    if (a == null) return b == null
    if (b == null) return false
    if (a is List<*> && b is List<*>) {
        if (a.size != b.size) return false
        return a.indices.all { eq(a[it], b[it]) }
    }
    if (a is RecordData && b is RecordData) return jsonLike(a.fields) == jsonLike(b.fields)
    return a == b
}

private fun truthy(v: Any?, where: String): Boolean {
    if (v !is Boolean) throw VmError("E_TYPE", "$where: expected Boolean but got ${describe(v)}")
    return v
}

private fun num(v: Any?, where: String): Double {
    if (v !is Double) throw VmError("E_TYPE", "$where: expected number but got ${describe(v)}")
    return v
}

@Suppress("UNCHECKED_CAST")
private fun list(v: Any?, where: String): MutableList<Any?> {
    if (v !is List<*>) throw VmError("E_TYPE", "$where: expected a list but got ${describe(v)}")
    @Suppress("UNCHECKED_CAST")
    return if (v is MutableList<*>) v as MutableList<Any?> else v.toMutableList()
}

private fun sortedIds(state: VmState, entity: String): List<String> =
    (state.entities[entity] ?: emptyMap()).keys.sorted()

private fun listOf(state: VmState, entity: String): MutableList<Any?> =
    sortedIds(state, entity).map { Ref(entity, it) as Any? }.toMutableList()

// ---------------------------------------------------------------------------
// Expression evaluation
// ---------------------------------------------------------------------------

private fun entityTypeOfMachine(m: Machine, entityName: String): TypeDecl? {
    val e = m.entities.find { it.name == entityName } ?: return null
    return m.types.find { it.name == e.type }
}

private fun resolveIdent(ctx: Ctx, name: String): Pair<Boolean, Any?> {
    if (ctx.scope.containsKey(name)) return true to ctx.scope[name]
    val ent = ctx.m.entities.find { it.name == name }
    if (ent != null) return true to listOf(ctx.state, name)
    for (t in ctx.m.types) {
        if (t.kind == "enum" && name in t.members) return true to name
    }
    for (r in ctx.m.rules) {
        if (r.name == name && r.params.isEmpty()) return true to evalExpr(ctx, r.body as JSONObject)
    }
    return false to null
}

private fun readField(ctx: Ctx, target: Any?, name: String): Any? {
    if (target is Ref) {
        val bag = ctx.state.entities[target.entity]
        val row = bag?.get(target.id) ?: throw VmError("E_REF", "dangling reference ${target.entity}/${target.id}")
        if (!row.containsKey(name)) throw VmError("E_FIELD", "${target.entity}.$name is not a field")
        return row[name]
    }
    if (target is RecordData) {
        if (!target.fields.containsKey(name)) throw VmError("E_FIELD", "${target.type}.$name is not a field")
        return target.fields[name]
    }
    if (target is List<*>) {
        if (name == "size") return target.size.toDouble()
        throw VmError("E_FIELD", "lists have no field $name")
    }
    throw VmError("E_FIELD", "cannot read .$name from ${describe(target)}")
}

fun evalExpr(ctx: Ctx, e: JSONObject): Any? {
    val kind = e.getString("kind")
    when (kind) {
        "Lit" -> return jsonToValue(e.opt("value"))
        "Ident" -> {
            val (found, value) = resolveIdent(ctx, e.getString("name"))
            if (!found) throw VmError("E_NAME", "unknown name \"${e.getString("name")}\"")
            return value
        }
        "Old" -> {
            val oldState = ctx.old ?: throw VmError("E_OLD", "old(...) is only available where a previous state exists")
            return evalExpr(ctx.withState(oldState), e.getJSONObject("operand"))
        }
        "Member" -> return readField(ctx, evalExpr(ctx, e.getJSONObject("object")), e.getString("name"))
        "Index" -> {
            val obj = evalExpr(ctx, e.getJSONObject("object"))
            val idx = num(evalExpr(ctx, e.getJSONObject("index")), "index").toInt()
            val arr = list(obj, "index target")
            if (idx < 0 || idx >= arr.size) throw VmError("E_INDEX", "index out of bounds")
            return arr[idx]
        }
        "New" -> {
            val typeName = e.getString("typeName")
            val t = ctx.m.types.find { it.name == typeName && it.kind == "record" }
                ?: throw VmError("E_TYPE", "unknown record type $typeName")
            val args = evalArgsMap(ctx, e.optJSONArray("args"))
            val fields = mutableMapOf<String, Any?>()
            for (f in t.fields) {
                if (args.containsKey(f.name)) fields[f.name] = args[f.name]
                else if (f.defaultValue != null && f.defaultValue is JSONObject) fields[f.name] = evalExpr(ctx, f.defaultValue as JSONObject)
                else if (f.optional) fields[f.name] = null
                else throw VmError("E_TYPE", "$typeName.${f.name} has no value")
            }
            return RecordData(typeName, fields)
        }
        "Unary" -> {
            val v = evalExpr(ctx, e.getJSONObject("operand"))
            val op = e.getString("op")
            if (op == "!") return !truthy(v, "not")
            if (op == "-") return -num(v, "negation")
            throw VmError("E_OP", "unknown unary operator $op")
        }
        "Binary" -> return evalBinary(ctx, e)
        "Ternary" -> return if (truthy(evalExpr(ctx, e.getJSONObject("cond")), "condition"))
            evalExpr(ctx, e.getJSONObject("yes")) else evalExpr(ctx, e.getJSONObject("no"))
        "Lambda" -> throw VmError("E_LAMBDA", "lambda used outside an aggregate")
        "Range" -> throw VmError("E_RANGE", "ranges are only allowed in constraints")
        "Call" -> return evalCall(ctx, e.getString("callee"), e.optJSONArray("args"))
        "MethodCall" -> return evalMethodCall(ctx, e)
        else -> throw VmError("E_EXPR", "cannot evaluate $kind")
    }
}

private fun evalBinary(ctx: Ctx, e: JSONObject): Any? {
    val op = e.getString("op")
    if (op == "&&") return if (truthy(evalExpr(ctx, e.getJSONObject("left")), "and"))
        truthy(evalExpr(ctx, e.getJSONObject("right")), "and") else false
    if (op == "||") return if (truthy(evalExpr(ctx, e.getJSONObject("left")), "or")) true
        else truthy(evalExpr(ctx, e.getJSONObject("right")), "or")
    val a = evalExpr(ctx, e.getJSONObject("left"))
    val b = evalExpr(ctx, e.getJSONObject("right"))
    return when (op) {
        "==" -> eq(a, b)
        "!=" -> !eq(a, b)
        "<" -> cmp(a, b) < 0
        "<=" -> cmp(a, b) <= 0
        ">" -> cmp(a, b) > 0
        ">=" -> cmp(a, b) >= 0
        "+" -> {
            if (a is String || b is String) strOf(a) + strOf(b)
            else num(a, "+") + num(b, "+")
        }
        "-" -> num(a, "-") - num(b, "-")
        "*" -> num(a, "*") * num(b, "*")
        "/" -> divnum(a, b, "/")
        "%" -> { num(a, "%"); num(b, "%").let { if (it == 0.0) throw VmError("E_ZERO_DIV", "division by zero in %"); num(a, "%") % it } }
        "=>" -> !truthy(a, "implies") || truthy(b, "implies")
        else -> throw VmError("E_OP", "unknown operator $op")
    }
}

private fun divnum(a: Any?, b: Any?, op: String): Double {
    val x = num(a, op); val y = num(b, op)
    if (y == 0.0) throw VmError("E_ZERO_DIV", "division by zero in $op")
    return if (op == "%") x % y else x / y
}

private fun cmp(a: Any?, b: Any?): Int {
    if (a is Ref && b is Ref) return a.id.compareTo(b.id)
    if (a is Double && b is Double) return a.compareTo(b)
    return strOf(a).compareTo(strOf(b))
}

private fun strOf(v: Any?): String = when (v) {
    null -> "null"
    is Double -> if (v == v.toLong().toDouble()) v.toLong().toString() else v.toString()
    else -> v.toString()
}

// ---------------------------------------------------------------------------
// Args helpers
// ---------------------------------------------------------------------------

private class ArgInfo(val name: String?, val value: Any?, val isLambda: Boolean, val lambdaNode: JSONObject?)

private fun evalArgsMap(ctx: Ctx, argsJson: JSONArray?): Map<String, Any?> {
    val out = LinkedHashMap<String, Any?>()
    if (argsJson == null) return out
    for (i in 0 until argsJson.length()) {
        val a = argsJson.getJSONObject(i)
        val name = if (a.isNull("name")) null else a.getString("name")
        val valueNode = a.getJSONObject("value")
        val value: Any? = if (valueNode.optString("kind") == "Lambda") valueNode else evalExpr(ctx, valueNode)
        out[name ?: "\$${out.size}"] = value
    }
    return out
}

private fun positionalArgs(ctx: Ctx, argsJson: JSONArray?): List<ArgInfo> {
    if (argsJson == null) return emptyList()
    return (0 until argsJson.length()).map { i ->
        val a = argsJson.getJSONObject(i)
        val name = if (a.isNull("name")) null else a.getString("name")
        val valueNode = a.getJSONObject("value")
        if (valueNode.optString("kind") == "Lambda") ArgInfo(name ?: "\$$i", null, true, valueNode)
        else ArgInfo(name ?: "\$$i", evalExpr(ctx, valueNode), false, null)
    }
}

private fun argNodeExpr(argsJson: JSONArray?, index: Int): JSONObject? {
    if (argsJson == null || index >= argsJson.length()) return null
    val a = argsJson.getJSONObject(index)
    return a.optJSONObject("value") ?: a
}

// ---------------------------------------------------------------------------
// Lambda resolution
// ---------------------------------------------------------------------------

private class LambdaFn(val fn: (Ctx, Any?) -> Any?)

private fun lambdaOf(ctx: Ctx, expr: JSONObject?, where: String): LambdaFn {
    if (expr == null) return LambdaFn { _, item -> item }
    return when (expr.optString("kind")) {
        "Lambda" -> {
            val params = expr.optJSONArray("params")
            val body = expr.getJSONObject("body")
            val paramName = if (params != null && params.length() > 0) params.getString(0) else "_"
            LambdaFn { outer, item -> evalExpr(outer.withScope(mapOf(paramName to item)), body) }
        }
        "Ident" -> {
            val n = expr.getString("name")
            if (n == "_") LambdaFn { _, item -> item }
            else LambdaFn { c, item -> readField(c, item, n) }
        }
        else -> { val v = evalExpr(ctx, expr); LambdaFn { _, _ -> v } }
    }
}

// ---------------------------------------------------------------------------
// Method calls and builtins
// ---------------------------------------------------------------------------

private fun evalMethodCall(ctx: Ctx, e: JSONObject): Any? {
    val target = evalExpr(ctx, e.getJSONObject("object"))
    val args = positionalArgs(ctx, e.optJSONArray("args"))
    return when (e.getString("name")) {
        "contains" -> list(target, "${describe(target)}.contains").any { eq(it, args.getOrNull(0)?.value) }
        "indexOf" -> list(target, "indexOf").indexOfFirst { eq(it, args[0].value) }.toDouble()
        "size" -> (if (target is List<*>) target.size else strOf(target).length).toDouble()
        else -> throw VmError("E_METHOD", "unsupported method .${e.getString("name")}()")
    }
}

private fun idFieldOf(ctx: Ctx, items: List<Any?>): String {
    if (items.isEmpty()) return "id"
    val first = items[0]
    if (first is Ref) {
        val ent = ctx.m.entities.find { it.name == first.entity }
        if (ent?.keyField != null) return ent.keyField!!
        val t = entityTypeOfMachine(ctx.m, first.entity)
        val k = t?.fields?.find { f -> f.isKey }
        if (k != null) return k.name
    }
    return "id"
}

private fun nextId(ctx: Ctx): String {
    ctx.state.ids += 1
    return "i${ctx.state.ids}"
}

private fun evalCall(ctx: Ctx, callee: String, argNodes: JSONArray?): Any? {
    if (callee !in AGGREGATES) {
        // Try rule
        val rule = ctx.m.rules.find { it.name == callee }
        if (rule != null) {
            val named = LinkedHashMap<String, JSONObject>()
            if (argNodes != null) for (i in 0 until argNodes.length()) {
                val a = argNodes.getJSONObject(i)
                val n = if (a.isNull("name")) null else a.getString("name")
                named[n ?: rule.params.getOrNull(named.size)?.name ?: "\$${named.size}"] = a.getJSONObject("value")
            }
            val scope = mutableMapOf<String, Any?>()
            rule.params.forEachIndexed { i, p ->
                val node = named[p.name] ?: named.values.toList().getOrNull(i)
                scope[p.name] = if (node != null) evalExpr(ctx, node)
                    else if (p.defaultValue is JSONObject) evalExpr(ctx, p.defaultValue as JSONObject)
                    else if (p.optional) null else null
            }
            return evalExpr(ctx.withScope(scope), rule.body as JSONObject)
        }
        // Try action as expression
        val actionDecl = ctx.m.actions.find { it.name == callee }
        if (actionDecl != null) {
            if (ctx.nested > 8) throw VmError("E_CYCLE", "action $callee is nested too deeply")
            val provided = mutableMapOf<String, Any?>()
            var posIdx = 0
            if (argNodes != null) for (i in 0 until argNodes.length()) {
                val a = argNodes.getJSONObject(i)
                val n = if (a.isNull("name")) null else a.getString("name")
                if (n != null) provided[n] = evalExpr(ctx, a.getJSONObject("value"))
                else {
                    val p = actionDecl.params.filter { !provided.containsKey(it.name) }.getOrNull(posIdx)
                    if (p != null) provided[p.name] = evalExpr(ctx, a.getJSONObject("value"))
                    posIdx++
                }
            }
            val tmpCtx = Ctx(ctx.m, ctx.state, out = ctx.out)
            val scope = bindParams(tmpCtx, actionDecl.params, provided)
            val local = OutBucket()
            val sub = Ctx(ctx.m, ctx.state, scope, out = local, nested = ctx.nested + 1)
            runStmts(sub, actionDecl.effects, local, ctx.nested + 1)
            ctx.out?.let { o ->
                o.events.addAll(local.events); o.toasts.addAll(local.toasts)
                o.fired.addAll(local.fired); if (local.goto != null) o.goto = local.goto
            }
            return local.returned
        }
        throw VmError("E_NAME", "unknown function \"$callee\"")
    }
    // Builtin aggregates
    return when (callee) {
        "all", "any" -> {
            val items = list(evalExpr(ctx, argNodeExpr(argNodes, 0)!!), "$callee source")
            val pred = lambdaOf(ctx, argNodeExpr(argNodes, 1) ?: JSONObject().put("kind", "Lit").put("value", true), callee)
            if (callee == "all") items.all { truthy(pred.fn(ctx, it), callee) }
            else items.any { truthy(pred.fn(ctx, it), callee) }
        }
        "count" -> {
            val items = list(evalExpr(ctx, argNodeExpr(argNodes, 0)!!), "count source")
            if (argNodes == null || argNodes.length() <= 1) items.size.toDouble()
            else items.count { truthy(lambdaOf(ctx, argNodeExpr(argNodes, 1), "count").fn(ctx, it), "count") }.toDouble()
        }
        "sum" -> {
            val items = list(evalExpr(ctx, argNodeExpr(argNodes, 0)!!), "sum source")
            val f = if (argNodes != null && argNodes.length() > 1) lambdaOf(ctx, argNodeExpr(argNodes, 1), "sum")
                else LambdaFn { _, x -> x }
            items.fold(0.0) { acc, item -> acc + num(f.fn(ctx, item), "sum") }
        }
        "min", "max" -> {
            val items = list(evalExpr(ctx, argNodeExpr(argNodes, 0)!!), "$callee source")
            if (items.isEmpty()) null
            else {
                val f = if (argNodes != null && argNodes.length() > 1) lambdaOf(ctx, argNodeExpr(argNodes, 1), callee)
                    else LambdaFn { _, x -> x }
                var best = items[0]; var bestV = f.fn(ctx, items[0])
                for (i in 1 until items.size) {
                    val v = f.fn(ctx, items[i])
                    if ((cmp(v, bestV) * (if (callee == "min") 1 else -1)) > 0) { best = items[i]; bestV = v }
                }
                best
            }
        }
        "filter" -> {
            val items = list(evalExpr(ctx, argNodeExpr(argNodes, 0)!!), "filter source")
            val pred = lambdaOf(ctx, argNodeExpr(argNodes, 1), "filter")
            items.filter { truthy(pred.fn(ctx, it), "filter") }.toMutableList() as Any
        }
        "map" -> {
            val items = list(evalExpr(ctx, argNodeExpr(argNodes, 0)!!), "map source")
            val f = lambdaOf(ctx, argNodeExpr(argNodes, 1), "map")
            items.map { f.fn(ctx, it) as Any? }.toMutableList<Any?>() as Any
        }
        "sorted" -> {
            val items = list(evalExpr(ctx, argNodeExpr(argNodes, 0)!!), "sorted source").toMutableList()
            val f = if (argNodes != null && argNodes.length() > 1) lambdaOf(ctx, argNodeExpr(argNodes, 1), "sorted")
                else LambdaFn { _, x -> x }
            items.sortWith(Comparator { x, y -> cmp(f.fn(ctx, x), f.fn(ctx, y)) })
            items
        }
        "lookup" -> {
            val items = list(evalExpr(ctx, argNodeExpr(argNodes, 0)!!), "lookup source")
            val key = evalExpr(ctx, argNodeExpr(argNodes, 1)!!)
            if (items.isEmpty()) null
            else {
                val field = idFieldOf(ctx, items)
                items.firstOrNull { item ->
                    eq(item, key) || try { eq(readField(ctx, item, field), key) } catch (_: Exception) { false }
                }
            }
        }
        "size" -> list(evalExpr(ctx, argNodeExpr(argNodes, 0)!!), "size").size.toDouble()
        "contains" -> list(evalExpr(ctx, argNodeExpr(argNodes, 0)!!), "contains")
            .any { eq(it, evalExpr(ctx, argNodeExpr(argNodes, 1)!!)) }
        "concat" -> positionalArgs(ctx, argNodes).joinToString("") { strOf(it.value) }
        "strLen" -> strOf(evalExpr(ctx, argNodeExpr(argNodes, 0)!!)).length.toDouble()
        "lower" -> strOf(evalExpr(ctx, argNodeExpr(argNodes, 0)!!)).lowercase()
        "upper" -> strOf(evalExpr(ctx, argNodeExpr(argNodes, 0)!!)).uppercase()
        "trim" -> strOf(evalExpr(ctx, argNodeExpr(argNodes, 0)!!).toString()).trim()
        "floor" -> floor(num(evalExpr(ctx, argNodeExpr(argNodes, 0)!!), "floor")).toDouble()
        "round" -> num(evalExpr(ctx, argNodeExpr(argNodes, 0)!!), "round").roundToInt().toDouble()
        "abs" -> abs(num(evalExpr(ctx, argNodeExpr(argNodes, 0)!!), "abs"))
        "now" -> ctx.state.clock.toDouble()
        "freshId" -> nextId(ctx)
        else -> throw VmError("E_NAME", "unsupported builtin $callee")
    }
}

// ---------------------------------------------------------------------------
// Statements
// ---------------------------------------------------------------------------

private fun findEntity(m: Machine, name: String): EntityDecl =
    m.entities.find { it.name == name } ?: throw VmError("E_NAME", "unknown entity \"$name\"")

private fun keyFieldOfMachine(m: Machine, entityDecl: EntityDecl): String {
    if (entityDecl.keyField != null) return entityDecl.keyField!!
    val t = m.types.find { it.name == entityDecl.type }
    return t?.fields?.find { f -> f.isKey }?.name ?: "id"
}

private fun boundPair(c: Constraint): Pair<Double, Double>? {
    val range = c.args.firstOrNull() ?: return null
    if (range.optString("kind") != "Range") return null
    val from = range.optJSONObject("from")?.opt("value")
    val to = range.optJSONObject("to")?.opt("value")
    return if (from is Number && to is Number) from.toDouble() to to.toDouble() else null
}

private fun boundText(bound: Double): String =
    if (bound == bound.toLong().toDouble()) bound.toLong().toString() else bound.toString()

private fun constraintLiteral(arg: JSONObject): Any? = when (arg.optString("kind")) {
    "Lit" -> arg.opt("value")
    "Ident" -> arg.optString("name")
    else -> null
}

/**
 * Value constraints (@len, @range, @matches, @oneOf, @nonEmpty). They belong to the executable
 * semantics: a violation refuses the whole step with E_CONSTRAINT, mirroring src/machine/vm.js.
 */
internal fun checkConstraints(where: String, value: Any?, constraints: List<Constraint>) {
    if (constraints.isEmpty() || value == null) return
    for (c in constraints) {
        val shown = describe(value)
        when (c.name) {
            "nonEmpty" -> {
                if (value is String && value.trim().isEmpty()) throw VmError("E_CONSTRAINT", "$where: @nonEmpty rejects an empty text")
                if (value is List<*> && value.isEmpty()) throw VmError("E_CONSTRAINT", "$where: @nonEmpty rejects an empty list")
            }
            "len" -> {
                val bounds = boundPair(c) ?: throw VmError("E_TYPE", "@len needs a literal range")
                val size = when (value) {
                    is String -> value.codePointCount(0, value.length)
                    is List<*> -> value.size
                    else -> throw VmError("E_TYPE", "$where: @len applies to Text or a list")
                }
                if (size < bounds.first || size > bounds.second)
                    throw VmError("E_CONSTRAINT", "$where: @len(${boundText(bounds.first)}..${boundText(bounds.second)}) rejects $shown (length $size)")
            }
            "range" -> {
                val bounds = boundPair(c) ?: throw VmError("E_TYPE", "@range needs a literal range")
                if (value !is Number) throw VmError("E_TYPE", "$where: @range applies to numbers")
                val number = value.toDouble()
                if (number < bounds.first || number > bounds.second)
                    throw VmError("E_CONSTRAINT", "$where: @range(${boundText(bounds.first)}..${boundText(bounds.second)}) rejects $value")
            }
            "matches" -> {
                val pattern = constraintLiteral(c.args.firstOrNull() ?: JSONObject())
                if (pattern !is String) throw VmError("E_TYPE", "$where: @matches needs a text pattern")
                if (value !is String) throw VmError("E_TYPE", "$where: @matches applies to Text")
                val regex = try {
                    Regex(pattern)
                } catch (err: Exception) {
                    throw VmError("E_TYPE", "$where: @matches has an invalid pattern $pattern")
                }
                if (!regex.matches(value)) throw VmError("E_CONSTRAINT", "$where: @matches($pattern) rejects $shown")
            }
            "oneOf" -> {
                val options = c.args.map { constraintLiteral(it) }.filterNotNull()
                if (options.none { eq(it, value) }) throw VmError("E_CONSTRAINT", "$where: @oneOf rejects $shown")
            }
            else -> {}
        }
    }
}

private fun writeField(ctx: Ctx, target: Any?, name: String, value: Any?) {
    if (target is Ref) {
        val row = ctx.state.entities[target.entity]?.get(target.id)
            ?: throw VmError("E_REF", "dangling reference ${target.entity}/${target.id}")
        if (!row.containsKey(name)) throw VmError("E_FIELD", "${target.entity}.$name is not a field")
        val decl = entityTypeOfMachine(ctx.m, target.entity)?.fields?.find { f -> f.name == name }
        checkConstraints("${target.entity}.$name", value, decl?.constraints ?: emptyList())
        row[name] = value; return
    }
    if (target is RecordData) {
        if (!target.fields.containsKey(name)) throw VmError("E_FIELD", "${target.type}.$name is not a field")
        val decl = ctx.m.types.find { t -> t.name == target.type && t.kind == "record" }?.fields?.find { f -> f.name == name }
        checkConstraints("${target.type}.$name", value, decl?.constraints ?: emptyList())
        target.fields[name] = value; return
    }
    throw VmError("E_SET", "cannot assign to ${describe(target)}")
}

private fun evalEffectTarget(ctx: Ctx, e: JSONObject): Pair<Any?, String> {
    if (e.getString("kind") != "Member") throw VmError("E_SET", "assignment target must be a field path")
    return evalExpr(ctx, e.getJSONObject("object")) to e.getString("name")
}

private fun bindParams(ctx: Ctx, params: List<ParamDecl>, providedArgs: Map<String, Any?>): MutableMap<String, Any?> {
    val scope = mutableMapOf<String, Any?>()
    for (p in params) {
        if (providedArgs.containsKey(p.name)) scope[p.name] = providedArgs[p.name]
        else if (p.defaultValue is JSONObject) scope[p.name] = evalExpr(ctx, p.defaultValue as JSONObject)
        else if (p.optional) scope[p.name] = null
        else throw VmError("E_ARG", "missing argument \"${p.name}\"")
        checkConstraints("argument \"${p.name}\"", scope[p.name], p.constraints)
    }
    return scope
}

fun runStmts(ctx: Ctx, stmts: List<Any>, out: OutBucket, depth: Int): String? {
    for (st in stmts) {
        val r = runStmt(ctx, st as JSONObject, out, depth)
        if (r == STOP_MARKER) return STOP_MARKER
    }
    return null
}

private fun runStmt(ctx: Ctx, st: JSONObject, out: OutBucket, depth: Int): String? {
    if (depth > 8) throw VmError("E_CYCLE", "action call nesting too deep (recursive action?)")
    when (st.getString("kind")) {
        "Let" -> { ctx.scope[st.getString("name")] = evalExpr(ctx, st.getJSONObject("expr")); return null }
        "Create" -> {
            val ent = findEntity(ctx.m, st.getString("entity"))
            val value = evalExpr(ctx, st.getJSONObject("expr"))
            if (value !is RecordData) throw VmError("E_CREATE", "${st.getString("entity")}: expected a record built with new")
            val keyName = keyFieldOfMachine(ctx.m, ent)
            val rawKey = value.fields[keyName]
                ?: throw VmError("E_CREATE", "${st.getString("entity")}: key field $keyName has no value")
            val id = strOf(rawKey)
            if (ctx.state.entities[ent.name]!!.containsKey(id)) throw VmError("E_DUP_KEY", "${st.getString("entity")}: duplicate key $id")
            for (f in entityTypeOfMachine(ctx.m, ent.name)?.fields ?: emptyList()) {
                checkConstraints("${ent.type}.${f.name}", value.fields[f.name], f.constraints)
            }
            ctx.state.entities[ent.name]!![id] = LinkedHashMap(value.fields)
            // rebind source variable if it was an Ident pointing to this record
            val exprNode = st.getJSONObject("expr")
            if (exprNode.optString("kind") == "Ident" && ctx.scope[exprNode.getString("name")] === value)
                ctx.scope[exprNode.getString("name")] = Ref(ent.name, id)
            out.created++
            return null
        }
        "Remove" -> {
            val target = evalExpr(ctx, st.getJSONObject("target"))
            val refs = if (target is List<*>) target else listOf(target)
            for (r in refs) {
                if (r !is Ref) throw VmError("E_REMOVE", "remove expects an entity instance or a list of instances")
                ctx.state.entities[r.entity]?.remove(r.id)
            }
            return null
        }
        "Set" -> {
            val (holder, field) = evalEffectTarget(ctx, st.getJSONObject("path"))
            writeField(ctx, holder, field, evalExpr(ctx, st.getJSONObject("expr")))
            return null
        }
        "Fire" -> {
            val ent = findEntity(ctx.m, st.getString("entity"))
            val machineDecl = ent.machine ?: throw VmError("E_FIRE", "${ent.name} has no machine")
            val target = evalExpr(ctx, st.getJSONObject("target"))
            if (target !is Ref) throw VmError("E_FIRE", "fire expects an instance reference, got ${describe(target)}")
            val trName = st.getString("transition")
            val tr = machineDecl.transitions.find { it.name == trName }
                ?: throw VmError("E_TRANSITION", "${ent.name}: unknown transition $trName")
            val current = strOf(readField(ctx, target, machineDecl.field))
            if (!tr.from.contains("*") && !tr.from.contains(current))
                throw VmError("E_TRANSITION", "${ent.name}.$trName is not applicable from $current")
            if (tr.guard != null && tr.guard is JSONObject) {
                val g = evalExpr(ctx.withScope(mapOf("self" to target)), tr.guard as JSONObject)
                if (!truthy(g, "transition guard")) throw VmError("E_GUARD", "${ent.name}.$trName guard refused the fire")
            }
            writeField(ctx, target, machineDecl.field, tr.to)
            if (tr.effects.isNotEmpty()) runStmts(ctx.withScope(mapOf("self" to target)), tr.effects, out, depth + 1)
            out.fired.add("${ent.name}.$trName: $current -> ${tr.to}")
            return null
        }
        "Emit" -> {
            val values = JSONObject()
            val argsArr = st.optJSONArray("args")
            if (argsArr != null) for (i in 0 until argsArr.length()) {
                val a = argsArr.getJSONObject(i)
                val n = if (a.isNull("name")) "\$${i}" else a.getString("name")
                values.put(n, toJsonValue(evalExpr(ctx, a.getJSONObject("value"))))
            }
            out.events.add(JSONObject().put("event", st.getString("event")).put("args", values))
            return null
        }
        "Toast" -> { out.toasts.add(st.getString("termKey")); return null }
        "Goto" -> {
            val argsObj = JSONObject()
            val argsArr = st.optJSONArray("args")
            if (argsArr != null) for (i in 0 until argsArr.length()) {
                val a = argsArr.getJSONObject(i)
                val n = if (a.isNull("name")) "\$${i}" else a.getString("name")
                argsObj.put(n, toJsonValue(evalExpr(ctx, a.getJSONObject("value"))))
            }
            out.goto = JSONObject().put("screen", st.getString("screen")).put("args", argsObj)
            return null
        }
        "Assert" -> {
            if (!truthy(evalExpr(ctx, st.getJSONObject("expr")), "assert")) {
                val note = st.optString("note", "")
                throw VmError("E_ASSERT", if (note.isNotEmpty()) "assert failed: $note" else "assert failed")
            }
            return null
        }
        "Requires" -> {
            if (!truthy(evalExpr(ctx, st.getJSONObject("expr")), "requires")) {
                val note = st.optString("note", "")
                throw VmError("E_REQUIRES", if (note.isNotEmpty()) "guard refused: $note" else "guard refused: precondition of the current step is false")
            }
            return null
        }
        "If" -> {
            val branch = if (truthy(evalExpr(ctx, st.getJSONObject("cond")), "if")) st.optJSONArray("then")
                else st.optJSONArray("else")
            val stmtList = (branch ?: JSONArray()).toList()
            return runStmts(ctx.withScope(emptyMap()), stmtList, out, depth + 1)
        }
        "Each" -> {
            val items = list(evalExpr(ctx, st.getJSONObject("source")), "repeat source")
            val varName = st.getString("varName")
            val bodyArr = st.optJSONArray("body") ?: JSONArray()
            val whereNode = st.optJSONObject("where")
            for (item in items) {
                val inner = ctx.withScope(mapOf(varName to item))
                if (whereNode != null && !truthy(evalExpr(inner, whereNode), "repeat where")) continue
                val r = runStmts(inner, bodyArr.toList(), out, depth + 1)
                if (r == STOP_MARKER) return STOP_MARKER
            }
            return null
        }
        "Return" -> { out.returned = evalExpr(ctx, st.getJSONObject("expr")); return STOP_MARKER }
        "CallStmt" -> {
            val sub = ctx.m.actions.find { it.name == st.getString("callee") }
                ?: throw VmError("E_NAME", "unknown action \"${st.getString("callee")}\"")
            val provided = mutableMapOf<String, Any?>()
            val argsArr = st.optJSONArray("args")
            if (argsArr != null) for (i in 0 until argsArr.length()) {
                val a = argsArr.getJSONObject(i)
                val n = if (a.isNull("name")) "" else a.getString("name")
                provided[n] = evalExpr(ctx, a.getJSONObject("value"))
            }
            val childOut = OutBucket(
                events = out.events, toasts = out.toasts, fired = out.fired, goto = null, returned = null
            )
            val scoped = Ctx(ctx.m, ctx.state, bindParams(Ctx(ctx.m, ctx.state, out = childOut), sub.params, provided), out = childOut)
            return runStmts(scoped, sub.effects, out, depth + 1)
        }
        else -> throw VmError("E_STMT", "cannot execute ${st.getString("kind")}")
    }
}

// ---------------------------------------------------------------------------
// Public API: callAction, attempt, runScenario
// ---------------------------------------------------------------------------

fun callAction(machine: Machine, state: VmState, name: String, providedArgs: Map<String, Any?>): Pair<VmState, OutBucket> {
    val decl = machine.actions.find { it.name == name }
        ?: throw VmError("E_NAME", "unknown action \"$name\"")
    val next = cloneState(state)
    next.clock += 1
    val out = OutBucket()
    val ctx = Ctx(machine, next, bindParams(Ctx(machine, next, out = out), decl.params, providedArgs), out = out)
    runStmts(ctx, decl.effects, out, 0)
    return next to out
}

data class AttemptResult(val ok: Boolean, val code: String? = null, val message: String? = null, val state: VmState? = null, val out: OutBucket? = null)

fun attempt(machine: Machine, state: VmState, name: String, providedArgs: Map<String, Any?>): AttemptResult {
    return try {
        val (s, o) = callAction(machine, state, name, providedArgs)
        AttemptResult(true, state = s, out = o)
    } catch (err: VmError) {
        AttemptResult(false, code = err.code, message = err.message)
    }
}

data class ScenarioResult(val pass: Boolean, val error: String?, val checks: List<CheckResult>)
data class CheckResult(val ok: Boolean, val detail: String)

fun runScenario(machine: Machine, scenario: Scenario): ScenarioResult {
    val state = initState(machine)
    val scope = mutableMapOf<String, Any?>()
    val out = OutBucket()
    val ctx = Ctx(machine, state, scope, out = out)
    val checks = mutableListOf<CheckResult>()
    try {
        runStmts(ctx, scenario.given, out, 0)
        runStmts(ctx, scenario.whenStmts, out, 0)
        for (e in scenario.then) {
            val value = evalExpr(Ctx(machine, state, scope, old = null, out = out), e as JSONObject)
            checks.add(CheckResult(truthy(value, "then"), describe(value)))
        }
    } catch (err: VmError) {
        return ScenarioResult(false, "${err.code}: ${err.message}", checks)
    }
    return ScenarioResult(checks.all { it.ok }, null, checks)
}

internal fun toJsonValue(v: Any?): Any? = when (v) {
    null -> JSONObject.NULL
    is Ref -> v.id
    is RecordData -> {
        val obj = JSONObject()
        v.fields.forEach { (k, fv) -> obj.put(k, toJsonValue(fv)) }
        obj
    }
    is List<*> -> JSONArray().apply { v.forEach { put(toJsonValue(it)) } }
    else -> v
}
