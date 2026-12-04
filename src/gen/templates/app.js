(function () {
  "use strict";

  // Generic renderer for any compiled MIRA machine. Nothing here names a domain
  // concept: screens, buttons, terms and scenarios all come from window.MIRA_MACHINE.
  const machine = window.MIRA_MACHINE;
  const vm = window.MiraVM;
  const root = document.getElementById("app");

  const screenByName = {};
  for (const s of machine.screens) screenByName[s.name] = s;

  const rt = vm.createRuntime(machine);
  const ui = { screen: machine.meta.entry, params: {}, inputs: {}, last: null };

  function h(tag, cls, text) {
    const node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function fmt(v) {
    if (v === null || v === undefined) return "-";
    if (Array.isArray(v)) return v.map(fmt).join(", ");
    if (typeof v === "object") {
      if (v.entity && v.id !== undefined) return String(v.id);
      if (v.fields) return fmt(v.fields.title !== undefined ? v.fields.title : v.fields.id);
      return JSON.stringify(v);
    }
    return String(v);
  }

  // Renderer chrome strings: the IR may translate them with `term "ui.*"`, otherwise English.
  function chrome(key, english) {
    const dict = machine.terms && machine.terms[key];
    if (!dict) return english;
    return rt.term(key);
  }

  function enumOf(typeName) {
    const t = (machine.types || []).find((x) => x.name === typeName);
    return t && t.kind === "enum" ? t.members : null;
  }

  function coerce(field, raw) {
    if (raw === "" || raw === undefined) return null;
    const t = field.type;
    if (t === "Int" || t === "Number" || t === "Time") {
      const n = Number(raw);
      return Number.isNaN(n) ? raw : n;
    }
    if (t === "Bool") return raw === "true";
    return raw;
  }

  function inputValues(screen) {
    const bag = ui.inputs[screen.name] || {};
    const out = {};
    for (const f of screen.inputs) {
      const raw = Object.prototype.hasOwnProperty.call(bag, f.name) ? bag[f.name] : "";
      out[f.name] = coerce(f, raw);
    }
    return out;
  }

  function baseScope(screen) {
    const scope = Object.assign({}, ui.params, inputValues(screen));
    for (const b of screen.bindings || []) {
      try {
        scope[b.name] = vm.evalInMachine(machine, rt.state, b.expr, scope);
      } catch (err) {
        scope[b.name] = null;
      }
    }
    for (const f of screen.fields || []) {
      try {
        scope[f.name] = f.defaultValue ? vm.evalInMachine(machine, rt.state, f.defaultValue, scope) : null;
      } catch (err) {
        scope[f.name] = null;
      }
    }
    return scope;
  }

  function argsOf(call, scope) {
    const out = {};
    for (const a of call.args) out[a.name] = vm.evalInMachine(machine, rt.state, a.value, scope);
    return out;
  }

  function toast(text) {
    const el = document.getElementById("toast");
    el.textContent = text;
    el.classList.add("show");
    clearTimeout(toast.timer);
    toast.timer = setTimeout(() => el.classList.remove("show"), 2200);
  }

  function afterDispatch(out) {
    ui.last = out;
    if (out.toasts && out.toasts.length) toast(rt.term(out.toasts[out.toasts.length - 1]));
    if (out.goto) {
      ui.screen = out.goto.screen;
      ui.params = Object.assign({}, out.goto.args);
      render();
    }
  }

  function buttonEl(label, call, scope, primary) {
    const btn = h("button", primary ? "primary" : "", rt.term(label));
    let args = null;
    let ready = true;
    try {
      args = argsOf(call, scope);
    } catch (err) {
      ready = false;
      btn.title = String(err.message || err);
    }
    if (ready) {
      const ok = rt.can(call.callee, args);
      btn.disabled = !ok;
      if (!ok) btn.title = chrome("ui.blocked", "Not available in this state");
      btn.addEventListener("click", () => {
        try {
          afterDispatch(rt.dispatch(call.callee, args));
        } catch (err) {
          toast(String(err.message || err));
        }
      });
    } else {
      btn.disabled = true;
    }
    return btn;
  }

  function rowline(name, value) {
    const row = h("div", "rowline");
    row.appendChild(h("span", "subtle", name));
    row.appendChild(h("span", null, fmt(value)));
    return row;
  }

  function renderElements(container, elements, scope, opts) {
    const toolbar = h("div", "toolbar");
    let list = null;
    for (const el of elements) {
      if (el.kind === "Button") {
        const btn = buttonEl(el.label, el.call, scope, !opts.inList && elements.indexOf(el) === firstButton(elements));
        if (opts.inList) container.appendChild(btn);
        else toolbar.appendChild(btn);
      } else if (el.kind === "Show") {
        let value = null;
        try {
          value = vm.evalInMachine(machine, rt.state, el.expr, scope);
        } catch (err) {
          value = "#err";
        }
        if (opts.inList) {
          container.appendChild(h("span", "tag", fmt(value)));
        } else {
          const name = el.expr.kind === "Member" ? el.expr.name : exprName(el.expr);
          container.appendChild(rowline(name, value));
        }
      } else if (el.kind === "Repeat") {
        if (!list) {
          list = h("ul", "items");
          container.appendChild(list);
        }
        let items = [];
        try {
          items = vm.evalInMachine(machine, rt.state, el.source, scope) || [];
        } catch (err) {
          items = [];
        }
        if (!Array.isArray(items)) items = [items];
        for (const item of items) {
          const li = h("li", "item");
          const inner = Object.assign({}, scope, { [el.varName]: item });
          const shows = el.elements.filter((x) => x.kind === "Show");
          if (shows.length) {
            let name = "";
            try {
              name = vm.evalInMachine(machine, rt.state, shows[0].expr, inner);
            } catch (err) {
              name = fmt(item);
            }
            li.appendChild(h("span", "name", fmt(name)));
          } else {
            li.appendChild(h("span", "name", fmt(item)));
          }
          renderElements(li, el.elements.filter((x) => x.kind !== "Show" || x !== shows[0]), inner, { inList: true });
          list.appendChild(li);
        }
        if (!items.length) list.appendChild(h("li", "subtle", chrome("ui.empty", "Nothing here yet")));
      } else if (el.kind === "Link") {
        const btn = linkButton(el, scope);
        if (opts.inList) container.appendChild(btn);
        else toolbar.appendChild(btn);
      }
    }
    if (toolbar.childNodes.length && !opts.inList) container.insertBefore(toolbar, list || null);
  }

  function linkButton(el, scope) {
    const btn = h("button", null, rt.term(el.screen));
    btn.addEventListener("click", () => {
      if (!el.call) {
        ui.screen = el.screen;
        ui.params = {};
        render();
        return;
      }
      try {
        afterDispatch(rt.dispatch(el.call.callee, argsOf(el.call, scope)));
      } catch (err) {
        toast(String(err.message || err));
      }
    });
    return btn;
  }

  function firstButton(elements) {
    for (let i = 0; i < elements.length; i++) if (elements[i].kind === "Button") return i;
    return -1;
  }

  function exprName(expr) {
    if (!expr) return "value";
    if (expr.kind === "Ident") return expr.name;
    if (expr.kind === "Member") return expr.name;
    if (expr.kind === "Lit") return String(expr.value);
    return "value";
  }

  function renderScreen(card, screen) {
    card.appendChild(h("h1", null, rt.term(screen.title)));
    const scope = baseScope(screen);
    for (const f of screen.fields || []) card.appendChild(rowline(f.name, scope[f.name]));
    if ((screen.inputs || []).length) {
      const form = h("form", "inputs");
      form.addEventListener("submit", (e) => e.preventDefault());
      for (const f of screen.inputs) {
        const label = h("label", "field");
        label.appendChild(h("span", null, f.name));
        const options = enumOf(f.type);
        let input;
        if (options) {
          input = document.createElement("select");
          for (const opt of options) {
            const o = document.createElement("option");
            o.value = opt;
            o.textContent = opt;
            input.appendChild(o);
          }
        } else {
          input = document.createElement("input");
          input.type = f.type === "Int" || f.type === "Number" ? "number" : "text";
        }
        const bag = (ui.inputs[screen.name] = ui.inputs[screen.name] || {});
        input.value = bag[f.name] !== undefined ? bag[f.name] : options ? options[0] : "";
        if (options && bag[f.name] === undefined) bag[f.name] = options[0];
        input.name = f.name;
        input.addEventListener("input", () => {
          bag[f.name] = input.value;
          render();
        });
        input.addEventListener("change", () => {
          bag[f.name] = input.value;
          render();
        });
        label.appendChild(input);
        form.appendChild(label);
      }
      card.appendChild(form);
    }
    renderElements(card, screen.elements || [], scope, { inList: false });
    if ((screen.links || []).length) {
      const bar = h("div", "toolbar");
      for (const l of screen.links) {
        const btn = h("button", null, rt.term(l.label || l.target));
        btn.addEventListener("click", () => {
          ui.screen = l.target;
          ui.params = {};
          render();
        });
        bar.appendChild(btn);
      }
      card.appendChild(bar);
    }
  }

  function renderInspector(main) {
    const side = h("div", null);

    const stateCard = h("section", "card");
    stateCard.appendChild(h("h2", null, chrome("ui.state", "State")));
    for (const ent of machine.entities) {
      const rows = Object.keys(rt.state.entities[ent.name] || {}).length;
      let machineState = "";
      if (ent.machine) {
        const ids = Object.keys(rt.state.entities[ent.name] || {}).sort();
        machineState = ids.map((id) => rt.state.entities[ent.name][id][ent.machine.field]).join("/");
      }
      const row = rowline(ent.name, rows);
      if (machineState) row.appendChild(h("span", "subtle", machineState));
      stateCard.appendChild(row);
    }
    for (const r of machine.rules || []) {
      let value = "";
      try {
        value = r.params.length ? "" : vm.evalInMachine(machine, rt.state, { kind: "Ident", name: r.name }, {});
      } catch (err) {
        value = "#err";
      }
      stateCard.appendChild(rowline(r.name, value));
    }
    for (const k of Object.keys(ui.params)) stateCard.appendChild(rowline(`param ${k}`, ui.params[k]));
    side.appendChild(stateCard);

    const checkCard = h("section", "card");
    checkCard.appendChild(h("h2", null, chrome("ui.scenarios", "Acceptance scenarios")));
    for (const sc of rt.scenarios()) {
      const row = h("div", "rowline");
      row.appendChild(h("span", "subtle", sc.name));
      row.appendChild(h("span", sc.result.pass ? "pass" : "fail", sc.result.pass ? "PASS" : "FAIL"));
      checkCard.appendChild(row);
      if (!sc.result.pass) checkCard.appendChild(h("div", "subtle", sc.result.error || "then 条件不成立"));
    }
    for (const inv of machine.invariants || []) {
      let ok = true;
      try {
        ok = !!vm.evalInMachine(machine, rt.state, inv.expr, {});
      } catch (err) {
        ok = false;
      }
      const row = h("div", "rowline");
      row.appendChild(h("span", "subtle", inv.name));
      row.appendChild(h("span", ok ? "pass" : "fail", ok ? "OK" : "BROKEN"));
      checkCard.appendChild(row);
    }
    side.appendChild(checkCard);

    const outCard = h("section", "card");
    outCard.appendChild(h("h2", null, chrome("ui.trace", "Last action")));
    if (!ui.last) {
      outCard.appendChild(h("div", "subtle", "-"));
    } else {
      outCard.appendChild(h("div", "subtle", `action: ${ui.last.action}`));
      for (const f of ui.last.fired || []) outCard.appendChild(h("div", "subtle", f));
      for (const e of ui.last.events || []) outCard.appendChild(h("div", "subtle", `emit ${e.event} ${JSON.stringify(e.args)}`));
      for (const t of ui.last.toasts || []) outCard.appendChild(h("div", "subtle", `toast ${rt.term(t)}`));
      if (ui.last.returned !== undefined) outCard.appendChild(h("div", "subtle", `return ${fmt(ui.last.returned)}`));
    }
    side.appendChild(outCard);

    main.appendChild(side);
  }

  function render() {
    root.textContent = "";
    const bar = h("header", "topbar");
    const brand = h("div", "brand", machine.meta.app);
    brand.appendChild(h("small", null, `MIRA ${machine.meta.spec}`));
    bar.appendChild(brand);

    const nav = h("nav", "screens");
    const seg = h("div", "seg");
    for (const s of machine.screens) {
      const btn = h("button", null, rt.term(s.title));
      if (s.name === ui.screen) btn.setAttribute("aria-pressed", "true");
      btn.addEventListener("click", () => {
        ui.screen = s.name;
        ui.params = {};
        render();
      });
      seg.appendChild(btn);
    }
    nav.appendChild(seg);
    bar.appendChild(nav);

    const locale = h("div", "seg");
    for (const code of machine.meta.locales) {
      const btn = h("button", null, code);
      if (code === rt.locale) btn.setAttribute("aria-pressed", "true");
      btn.addEventListener("click", () => {
        rt.locale = code;
        render();
      });
      locale.appendChild(btn);
    }
    bar.appendChild(locale);

    const reset = h("button", null, chrome("ui.reset", "Reset"));
    reset.addEventListener("click", () => {
      rt.reset();
      ui.last = null;
      ui.params = {};
      render();
    });
    bar.appendChild(reset);
    root.appendChild(bar);

    const main = h("main");
    const card = h("section", "card");
    const screen = screenByName[ui.screen] || screenByName[machine.meta.entry];
    renderScreen(card, screen);
    main.appendChild(card);
    renderInspector(main);
    root.appendChild(main);

    const note = h("div", "subtle", `${machine.meta.sourceFile} · ${machineDigest()}`);
    note.style.padding = "0 20px 14px";
    root.appendChild(note);
  }

  function machineDigest() {
    return (machine.meta.sourceHash || "").slice(0, 18);
  }

  root.appendChild(h("div", null, ""));
  const toastEl = h("div", null, "");
  toastEl.id = "toast";
  document.body.appendChild(toastEl);
  rt.subscribe(() => render());
  render();
})();
