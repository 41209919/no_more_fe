package com.nomorefe.mira

import org.json.JSONArray
import org.json.JSONObject
import java.io.InputStream

// ---------------------------------------------------------------------------
// Machine schema – parsed from machine.json via org.json, no third-party deps.
// Expressions and statements remain as JSONObject (kind-discriminated ASTs).
// ---------------------------------------------------------------------------

data class FieldDecl(
    val name: String, val type: String, val optional: Boolean,
    val array: Boolean, val isKey: Boolean, val defaultValue: Any?,
    val constraints: List<Constraint> = emptyList(),
)

/** A value constraint such as @len(1..20); arguments stay raw JSON so the VM can read them. */
data class Constraint(val name: String, val args: List<JSONObject>)

data class TypeDecl(
    val name: String, val kind: String, // "enum" | "record"
    val members: List<String>, val fields: List<FieldDecl>,
)

data class Transition(
    val name: String, val from: List<String>, val to: String,
    val guard: Any?, val effects: List<Any>,
)

data class MachineDecl(
    val field: String, val initial: String, val states: List<String>,
    val transitions: List<Transition>,
)

data class EntityDecl(val name: String, val type: String, val keyField: String?, val machine: MachineDecl?)

data class ParamDecl(
    val name: String, val type: String, val optional: Boolean,
    val array: Boolean, val defaultValue: Any?,
    val constraints: List<Constraint> = emptyList(),
)

data class ActionDecl(
    val name: String, val params: List<ParamDecl>,
    val preconditions: List<Any>, val effects: List<Any>,
)

data class RuleDecl(val name: String, val params: List<ParamDecl>, val body: Any)

data class ScreenBinding(val name: String, val expr: Any)

data class ScreenElement(val kind: String, val data: JSONObject)

data class Screen(
    val name: String, val title: String, val params: List<ParamDecl>,
    val bindings: List<ScreenBinding>, val fields: List<FieldDecl>,
    val inputs: List<FieldDecl>, val elements: List<ScreenElement>,
    val links: List<JSONObject>,
)

data class Scenario(val name: String, val given: List<Any>, val whenStmts: List<Any>, val then: List<Any>)

data class TermEntry(val key: String, val translations: Map<String, String>)

data class MachineMeta(
    val app: String, val entry: String, val locales: List<String>,
)

data class Machine(
    val meta: MachineMeta, val types: List<TypeDecl>, val entities: List<EntityDecl>,
    val actions: List<ActionDecl>, val rules: List<RuleDecl>,
    val screens: List<Screen>, val scenarios: List<Scenario>,
    val terms: Map<String, TermEntry>,
)

fun loadMachine(stream: InputStream): Machine {
    val root = JSONObject(stream.bufferedReader().readText())
    return parseMachine(root)
}

private fun parseMachine(o: JSONObject): Machine {
    val meta = o.getJSONObject("meta")
    return Machine(
        meta = MachineMeta(
            app = meta.getString("app"),
            entry = meta.getString("entry"),
            locales = meta.getJSONArray("locales").toList().map { it.toString() },
        ),
        types = o.optJSONArray("types").toList().map { parseType(it as JSONObject) },
        entities = o.optJSONArray("entities").toList().map { parseEntity(it as JSONObject) },
        actions = o.optJSONArray("actions").toList().map { parseAction(it as JSONObject) },
        rules = o.optJSONArray("rules").toList().map { parseRule(it as JSONObject) },
        screens = o.optJSONArray("screens").toList().map { parseScreen(it as JSONObject) },
        scenarios = o.optJSONArray("scenarios").toList().map { parseScenario(it as JSONObject) },
        terms = parseTerms(o.optJSONObject("terms")),
    )
}

internal fun JSONArray?.toList(): List<Any> =
    if (this == null) emptyList() else List(length()) { get(it) }

internal fun parseConstraints(o: JSONObject): List<Constraint> =
    o.optJSONArray("constraints").toList().map { c ->
        val co = c as JSONObject
        Constraint(name = co.getString("name"), args = co.optJSONArray("args").toList().map { it as JSONObject })
    }

private fun parseType(o: JSONObject): TypeDecl = TypeDecl(
    name = o.getString("name"), kind = o.getString("kind"),
    members = o.optJSONArray("members").toList().map { it.toString() },
    fields = o.optJSONArray("fields").toList().map { parseField(it as JSONObject) },
)

private fun parseField(o: JSONObject): FieldDecl = FieldDecl(
    name = o.getString("name"), type = o.optString("type", ""),
    optional = o.optBoolean("optional"), array = o.optBoolean("array"),
    isKey = o.optBoolean("isKey"), defaultValue = jsonToValue(o.opt("defaultValue")),
    constraints = parseConstraints(o),
)

private fun parseEntity(o: JSONObject): EntityDecl {
    val machine = o.optJSONObject("machine")?.let {
        MachineDecl(
            field = it.getString("field"), initial = it.optString("initial", ""),
            states = it.optJSONArray("states").toList().map { s -> s.toString() },
            transitions = it.optJSONArray("transitions").toList().map { t ->
                val tr = t as JSONObject
                Transition(
                    name = tr.getString("name"),
                    from = tr.optJSONArray("from").toList().map { f -> f.toString() },
                    to = tr.getString("to"), guard = tr.opt("guard"),
                    effects = tr.optJSONArray("effects").toList(),
                )
            },
        )
    }
    return EntityDecl(
        name = o.getString("name"), type = o.getString("type"),
        keyField = o.optString("keyField", "").ifEmpty { null }, machine = machine,
    )
}

private fun parseAction(o: JSONObject): ActionDecl = ActionDecl(
    name = o.getString("name"),
    params = o.optJSONArray("params").toList().map { parseParam(it as JSONObject) },
    preconditions = o.optJSONArray("preconditions").toList(),
    effects = o.optJSONArray("effects").toList(),
)

private fun parseParam(o: JSONObject): ParamDecl = ParamDecl(
    name = o.getString("name"), type = o.optString("type", ""),
    optional = o.optBoolean("optional"), array = o.optBoolean("array"),
    defaultValue = o.opt("defaultValue"),
    constraints = parseConstraints(o),
)

private fun parseRule(o: JSONObject): RuleDecl = RuleDecl(
    name = o.getString("name"),
    params = o.optJSONArray("params").toList().map { parseParam(it as JSONObject) },
    body = o.get("body"),
)

private fun parseScreen(o: JSONObject): Screen = Screen(
    name = o.getString("name"), title = o.optString("title", ""),
    params = o.optJSONArray("params").toList().map { parseParam(it as JSONObject) },
    bindings = o.optJSONArray("bindings").toList().map { b ->
        ScreenBinding(name = (b as JSONObject).getString("name"), expr = b.get("expr"))
    },
    fields = o.optJSONArray("fields").toList().map { parseField(it as JSONObject) },
    inputs = o.optJSONArray("inputs").toList().map { parseField(it as JSONObject) },
    elements = o.optJSONArray("elements").toList().map { e ->
        val eo = e as JSONObject
        ScreenElement(kind = eo.getString("kind"), data = eo)
    },
    links = o.optJSONArray("links").toList().map { it as JSONObject },
)

private fun parseScenario(o: JSONObject): Scenario = Scenario(
    name = o.getString("name"),
    given = o.optJSONArray("given").toList(),
    whenStmts = o.optJSONArray("when").toList(),
    then = o.optJSONArray("then").toList(),
)

private fun parseTerms(o: JSONObject?): Map<String, TermEntry> {
    if (o == null) return emptyMap()
    val result = mutableMapOf<String, TermEntry>()
    for (key in o.keys()) {
        val translations = mutableMapOf<String, String>()
        val obj = o.getJSONObject(key)
        for (loc in obj.keys()) translations[loc] = obj.getString(loc)
        result[key] = TermEntry(key, translations)
    }
    return result
}

// Convert org.json value to Kotlin runtime value
internal fun jsonToValue(v: Any?): Any? = when (v) {
    JSONObject.NULL -> null
    is Int -> v.toDouble()
    is Long -> v.toDouble()
    is Double -> v
    is Boolean -> v
    is String -> v
    is JSONArray -> v.toList().map { jsonToValue(it) }
    else -> v // JSONObject stays as-is (AST nodes)
}
