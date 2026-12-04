package com.nomorefe.mira

import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import org.json.JSONArray
import org.json.JSONObject

class MainActivity : ComponentActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val machine = loadMachine(assets.open("machine.json"))
        val locale = machine.meta.locales.firstOrNull() ?: "en-US"
        setContent { MaterialTheme { MainScreen(machine, locale) } }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun MainScreen(machine: Machine, locale: String) {
    val runner = remember { Runner(machine, locale) }
    var selectedTab by remember { mutableStateOf(0) }
    val tabs = listOf("App", "Self check")
    Scaffold(topBar = {
        TopAppBar(title = { Text(runner.term("app.home").ifEmpty { machine.meta.app }) })
    }) { padding ->
        Column(Modifier.padding(padding).fillMaxSize()) {
            TabRow(selectedTabIndex = selectedTab) {
                tabs.forEachIndexed { i, t ->
                    Tab(selected = selectedTab == i, onClick = { selectedTab = i }, text = { Text(t) })
                }
            }
            when (selectedTab) {
                0 -> AppTab(runner)
                1 -> SelfCheckTab(machine)
            }
        }
    }
}

@Composable
fun AppTab(runner: Runner) {
    val screen = runner.machine.screens.find { it.name == runner.screenName }
        ?: runner.machine.screens.firstOrNull() ?: return
    val inputs = remember(runner.screenName) { mutableStateMapOf<String, String>() }
    LaunchedEffect(runner.state) { /* trigger recomposition on state change */ }

    val bindings = try { runner.evalBindings(screen) } catch (_: Exception) { mutableMapOf<String, Any?>() }

    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        // Inputs
        for (input in screen.inputs) {
            OutlinedTextField(
                value = inputs[input.name] ?: "",
                onValueChange = { inputs[input.name] = it },
                label = { Text(input.name) },
                modifier = Modifier.fillMaxWidth(),
                singleLine = true,
            )
        }
        // Screen elements
        RenderElements(runner, screen.elements, bindings, inputs)

        // Computed display fields (read-only rows)
        for (f in screen.fields) {
            val value = bindings[f.name]
            if (value != null) Text("${runner.term(f.name)}: ${strDisplay(value)}")
        }

        // Navigation links
        for (link in screen.links) {
            val dest = listOf("go", "screen", "target", "to")
                .mapNotNull { if (link.has(it)) link.optString(it) else null }
                .firstOrNull { it.isNotEmpty() }
            if (dest.isNullOrEmpty()) continue
            val labelText = listOf("label", "text", "title", "name")
                .mapNotNull { if (link.has(it)) link.optString(it) else null }
                .firstOrNull { it.isNotEmpty() }.orEmpty()
            TextButton(onClick = { runner.goToScreen(dest!!) }) { Text(runner.term(labelText.ifEmpty { dest!! })) }
        }
    }
}

@Composable
fun RenderElements(runner: Runner, elements: List<ScreenElement>, scope: MutableMap<String, Any?>, inputs: MutableMap<String, String>) {
    for (el in elements) {
        when (el.kind) {
            "Button" -> RenderButton(runner, el.data, scope, inputs)
            "Show" -> RenderShow(runner, el.data, scope)
            "Repeat" -> RenderRepeat(runner, el.data, scope, inputs)
            "Field" -> {
                val name = el.data.optString("name", "")
                val value = scope[name]
                if (value != null) Text(strDisplay(value))
            }
        }
    }
}

@Composable
fun RenderButton(runner: Runner, data: JSONObject, scope: Map<String, Any?>, inputs: Map<String, String> = emptyMap()) {
    val call = data.optJSONObject("call") ?: return
    val callee = call.getString("callee")
    // Input text fields are part of the expression scope for button arguments.
    val argScope = HashMap<String, Any?>(scope).apply { putAll(inputs) }
    val resolvedArgs = evalCallArgs(runner, call, argScope)
    val enabled = remember(runner.state, resolvedArgs) { runner.can(callee, resolvedArgs) }
    Button(
        onClick = { runner.dispatch(callee, resolvedArgs) },
        enabled = enabled,
        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 4.dp),
    ) { Text(runner.term(data.optString("label", callee))) }
}

@Composable
fun RenderShow(runner: Runner, data: JSONObject, scope: Map<String, Any?>) {
    val expr = data.optJSONObject("expr") ?: return
    val value = try {
        evalExpr(Ctx(runner.machine, runner.state, scope.toMutableMap()), expr)
    } catch (_: Exception) { null }
    if (value != null) Text(strDisplay(value), fontWeight = FontWeight.Medium)
}

@Composable
fun RenderRepeat(runner: Runner, data: JSONObject, scope: Map<String, Any?>, inputs: MutableMap<String, String>) {
    val varName = data.getString("varName")
    val sourceNode = data.getJSONObject("source")
    val items = try {
        evalExpr(Ctx(runner.machine, runner.state, scope.toMutableMap()), sourceNode) as? List<*> ?: emptyList<Any?>()
    } catch (_: Exception) { emptyList<Any?>() }
    val elementsArr = data.optJSONArray("elements") ?: JSONArray()
    val childElements = (0 until elementsArr.length()).map { i ->
        val eo = elementsArr.getJSONObject(i)
        ScreenElement(kind = eo.getString("kind"), data = eo)
    }
    for ((idx, item) in items.withIndex()) {
        val childScope = scope.toMutableMap()
        childScope[varName] = item
        Divider(Modifier.padding(vertical = 4.dp))
        RenderElements(runner, childElements, childScope, inputs)
    }
}

fun evalCallArgs(runner: Runner, call: JSONObject, scope: Map<String, Any?>): Map<String, Any?> {
    val result = mutableMapOf<String, Any?>()
    val argsArr = call.optJSONArray("args") ?: return result
    val ctx = Ctx(runner.machine, runner.state, scope.toMutableMap())
    for (i in 0 until argsArr.length()) {
        val a = argsArr.getJSONObject(i)
        val name = if (a.isNull("name")) "\$${i}" else a.getString("name")
        val valueNode = a.getJSONObject("value")
        result[name] = try { evalExpr(ctx, valueNode) } catch (_: Exception) { null }
    }
    return result
}

@Composable
fun SelfCheckTab(machine: Machine) {
    val results = remember { machine.scenarios.map { sc -> sc.name to runScenario(machine, sc) } }
    Column(
        Modifier.fillMaxSize().verticalScroll(rememberScrollState()).padding(16.dp),
        verticalArrangement = Arrangement.spacedBy(8.dp),
    ) {
        Text("Scenarios", style = MaterialTheme.typography.titleMedium)
        for ((name, result) in results) {
            Card(Modifier.fillMaxWidth()) {
                Column(Modifier.padding(12.dp)) {
                    Row(verticalAlignment = Alignment.CenterVertically) {
                        Text(name, fontWeight = FontWeight.Bold)
                        Spacer(Modifier.width(8.dp))
                        Text(
                            if (result.pass) "PASS" else "FAIL",
                            color = if (result.pass) MaterialTheme.colorScheme.primary
                                else MaterialTheme.colorScheme.error,
                            fontWeight = FontWeight.Bold,
                        )
                    }
                    if (result.error != null) {
                        Text(result.error, color = MaterialTheme.colorScheme.error, style = MaterialTheme.typography.bodySmall)
                    }
                    result.checks.forEachIndexed { i, c ->
                        Text("  check[$i]: ${if (c.ok) "true" else "false"} (${c.detail})")
                    }
                }
            }
        }
    }
}

private fun strDisplay(v: Any?): String = when (v) {
    is Double -> if (v == v.toLong().toDouble()) v.toLong().toString() else v.toString()
    is Ref -> "${v.entity}#${v.id}"
    is RecordData -> v.fields.toString()
    null -> ""
    else -> v.toString()
}
