package com.nomorefe.mira

import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.setValue

class Runner(val machine: Machine, val locale: String) {
    var state: VmState by mutableStateOf(initState(machine))
        private set
    var screenName: String by mutableStateOf(machine.meta.entry)
        private set
    var screenParams: Map<String, Any?> by mutableStateOf(emptyMap())
        private set
    var lastOut: OutBucket? by mutableStateOf(null)
        private set

    fun term(key: String): String {
        val entry = machine.terms[key] ?: return key
        val locales = machine.meta.locales
        return entry.translations[locale]
            ?: entry.translations[locales.firstOrNull() ?: ""]
            ?: entry.translations.values.firstOrNull()
            ?: key
    }

    fun can(name: String, args: Map<String, Any?> = emptyMap()): Boolean =
        attempt(machine, state, name, args).ok

    fun dispatch(name: String, args: Map<String, Any?> = emptyMap()): OutBucket? {
        val result = try {
            callAction(machine, state, name, args)
        } catch (_: VmError) {
            return null
        }
        state = result.first
        lastOut = result.second
        result.second.goto?.let { g ->
            screenName = g.getString("screen")
            val argsObj = g.optJSONObject("args")
            screenParams = if (argsObj != null) {
                argsObj.keys().associateWith { jsonToValue(argsObj.get(it)) }
            } else emptyMap()
        }
        return result.second
    }

    fun reset() {
        state = initState(machine)
        screenName = machine.meta.entry
        screenParams = emptyMap()
        lastOut = null
    }

    fun goToScreen(name: String, params: Map<String, Any?> = emptyMap()) {
        if (machine.screens.none { it.name == name }) return
        screenName = name
        screenParams = params
    }

    fun evalBindings(screen: Screen): MutableMap<String, Any?> {
        val scope = mutableMapOf<String, Any?>()
        // inject screen params into scope
        for ((k, v) in screenParams) scope[k] = v
        // evaluate bindings in order
        for (b in screen.bindings) {
            val ctx = Ctx(machine, state, scope)
            scope[b.name] = evalExpr(ctx, b.expr as JSONObject)
        }
        // evaluate fields (computed display values)
        for (f in screen.fields) {
            val ctx = Ctx(machine, state, scope)
            scope[f.name] = if (f.defaultValue is JSONObject) evalExpr(ctx, f.defaultValue as JSONObject) else null
        }
        return scope
    }
}
