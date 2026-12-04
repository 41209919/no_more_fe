import { parse } from "../src/parser.ts";
import { checkDocument } from "../src/checker.ts";
import { compileDocument, type Machine } from "../src/machine/compile.ts";
import { DiagnosticBag, type Diagnostic } from "../src/diagnostics.ts";

export interface Compiled {
  diagnostics: Diagnostic[];
  machine: Machine | null;
}

/** Parse, check and compile a source string exactly the way the CLI does. */
export function compileSource(source: string, file = "memory.mira"): Compiled {
  const bag = new DiagnosticBag();
  const doc = parse(source, file, bag);
  if (doc) checkDocument(doc, bag);
  const machine = doc && !bag.hasErrors() ? compileDocument(doc, source) : null;
  return { diagnostics: bag.items, machine };
}

export function errorCodes(diagnostics: Diagnostic[]): string[] {
  return diagnostics.filter((d) => d.severity === "error").map((d) => d.code);
}

export function mustCompile(source: string, file = "memory.mira"): Machine {
  const { machine, diagnostics } = compileSource(source, file);
  if (!machine) {
    const detail = diagnostics.map((d) => `${d.code} ${d.message}`).join("; ");
    throw new Error(`fixture did not compile: ${detail || "no diagnostics"}`);
  }
  return machine;
}

/** A tiny but complete model used by most tests: one entity with a two-state machine. */
export const LIGHTS = `
spec 0.1

app TinyApp {
  entry: Home
  locales: "zh-CN"
  platforms: web
}

type Flag {
  enum: "off" | "on"
}

type Item {
  key id: ID @len(1..8)
  state: Flag = off
  count: Int = 0
}

entity lights: Item[] {
  machine state {
    initial: off
    states: off, on

    transition turnOn: off -> on do {
      set self.count = self.count + 1
    }
    transition turnOff: on -> off
  }
}

rule onCount: Int = count(lights, x => x.state == on)

action add(id: ID @len(1..8)) returns Item {
  let item = new Item(id = id)
  create lights from item
  return item
}

action powerOn(id: ID) {
  let item = lookup(lights, id)
  requires item != null
  requires item.state == off
  fire lights.turnOn on item
  assert item.count >= 1
}

action powerOff(id: ID) {
  let item = lookup(lights, id)
  requires item != null
  requires item.state == on
  fire lights.turnOff on item
}

action bump(id: ID, by: Int @range(1..5)) {
  let item = lookup(lights, id)
  requires item != null
  set item.count = item.count + by
}

action showDetail(id: ID) {
  let item = lookup(lights, id)
  requires item != null
  goto Detail(id = id)
}

screen Home {
  title "app.home"
  bind allItems = lights
  field remaining: Int = onCount
  input pick: ID
  button "app.add" do add(id = pick)
  repeat thing in allItems {
    show thing.id
    button "app.on" do powerOn(id = thing.id)
    button "app.off" do powerOff(id = thing.id)
    button "app.detail" do showDetail(id = thing.id)
  }
}

screen Detail {
  params {
    id: ID
  }
  title "app.detail"
  bind thing = lookup(lights, id)
  show thing.count
  button "app.bump" do bump(id = id, by = 2)
}

flow lightUp {
  at Home
  do add
  do powerOn
  do showDetail
}

invariant countsAreSane {
  all(lights, x => x.count >= 0)
}

scenario turnsOn {
  given {}
  when {
    let a = add(id = "a1")
    powerOn(id = a.id)
  }
  then {
    lookup(lights, "a1").state == on
    onCount == 1
  }
}

term "app.home" {
  "zh-CN": "首页"
}

term "app.detail" {
  "zh-CN": "详情"
}

term "app.add" {
  "zh-CN": "新增"
}

term "app.on" {
  "zh-CN": "开机"
}

term "app.off" {
  "zh-CN": "关机"
}

term "app.bump" {
  "zh-CN": "加计数"
}
`;
