// The read request of the Plane agent (cinatra#6285): it reports the work items
// of one project as Plane holds them now. It writes nothing and shows no card:
// the model step names the list tool in its metadata and no step publishes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const flow = JSON.parse(readFileSync(new URL("../cinatra/oas.json", import.meta.url), "utf8"));
const nodes = flow.$referenced_components;
const start = nodes.start;
const WRITE_TOOLS = ["plane_work_item_create", "plane_work_item_update", "plane_work_item_comment_add", "plane_work_item_close"];

const toStep = (from, branch) =>
  flow.control_flow_connections
    .filter((e) => e.from_node.$component_ref === from && (branch === undefined || e.from_branch === branch))
    .map((e) => e.to_node.$component_ref);

// Every step reachable from the first step of the read road.
function reachableFrom(first) {
  const seen = new Set();
  const queue = [first];
  while (queue.length > 0) {
    const id = queue.shift();
    if (seen.has(id)) continue;
    seen.add(id);
    queue.push(...toStep(id));
  }
  return seen;
}

// --- an evaluator for the template nodes of this flow -----------------------
// The check and the refusal are template nodes, so what they do is what the
// template text computes. This evaluates the constructs these templates use
// (set, for, if/elif/else, inline if, `|length`, `|tojson`, `|int` on a slice,
// `|reject("in", x)|list|length`, `~`, `not`, `and`, `or`, `in`, `not in`,
// `|trim`, `is mapping`, `is string`, `is boolean`) and fails on any other filter or test.
const isIn = (needle, hay) => (Array.isArray(hay) || typeof hay === "string" ? hay.includes(needle) : Object.hasOwn(hay, needle));
const isMapping = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const isString = (value) => typeof value === "string";
const isBoolean = (value) => typeof value === "boolean";

function renderTemplate(source, vars) {
  const tokens = [];
  const re = /\{#[\s\S]*?#\}|\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}/g;
  let last = 0;
  for (const m of source.matchAll(re)) {
    if (m.index > last) tokens.push({ kind: "text", value: source.slice(last, m.index) });
    tokens.push({ kind: m[0][1] === "#" ? "comment" : m[0][1] === "{" ? "output" : "tag", raw: m[0] });
    last = m.index + m[0].length;
  }
  if (last < source.length) tokens.push({ kind: "text", value: source.slice(last) });
  // whitespace control: `{%-`, `{{-`, `{#-` strip before; `-%}`, `-}}`, `-#}` strip after
  for (let i = 0; i < tokens.length; i += 1) {
    const t = tokens[i];
    if (t.kind === "text") continue;
    const stripBefore = /^\{[%{#]-/.test(t.raw);
    const stripAfter = /-[%}#]\}$/.test(t.raw);
    if (stripBefore && tokens[i - 1]?.kind === "text") tokens[i - 1].value = tokens[i - 1].value.trimEnd();
    if (stripAfter && tokens[i + 1]?.kind === "text") tokens[i + 1].value = tokens[i + 1].value.trimStart();
  }
  const inner = (raw) => raw.slice(2, -2).replace(/^-/, "").replace(/-$/, "").trim();
  const toJs = (expr) => {
    let js = expr.trim();
    const inline = /^([\s\S]+?)\s+if\s+([\s\S]+?)\s+else\s+([\s\S]+)$/.exec(js);
    if (inline) return `((${toJs(inline[2])}) ? (${toJs(inline[1])}) : (${toJs(inline[3])}))`;
    js = js.replace(/(\([^()]*\)|\w+)\|reject\("in", (\w+|"[^"]*")\)\|list\|length/g, "[...$1].filter((c) => !$2.includes(c)).length");
    js = js.replace(/\[(\w+)\]\|tojson/g, "JSON.stringify([$1])");
    js = js.replace(/(\w+(?:\["\w+"\])?)\|trim\|length/g, "$1.trim().length").replace(/(\w+)\|trim\b/g, "$1.trim()");
    js = js.replace(/(\w+(?:\["\w+"\])?) is string\b/g, "isString($1)").replace(/(\w+) is boolean\b/g, "isBoolean($1)");
    js = js.replace(/([\w.]+)\|length/g, "$1.length").replace(/([\w.]+)\|tojson/g, "JSON.stringify($1)");
    js = js.replace(/([\w.]+)\[([\w.]*):([\w.]*)\]/g, (_, name, a, b) => `${name}.slice(${a || 0}${b ? `, ${b}` : ""})`);
    js = js.replace(/([\w.]+\.slice\([^()]*\))\|int/g, "(Number($1) || 0)");
    js = js.replace(/("[^"]*"|\w+)\s+(not\s+)?in\s+(\[[^\]]*\]|"[^"]*"|\w+)/g, (_, needle, negated, hay) => `${negated ? "!" : ""}isIn(${needle}, ${hay})`);
    js = js.replace(/(\w+)\s+is mapping\b/g, "isMapping($1)");
    // operators, outside the string literals only
    js = js.split(/("(?:[^"\\]|\\.)*")/).map((part, index) => (index % 2 === 1 ? part : part
      .replace(/\bnot\s+/g, "!").replace(/\band\b/g, "&&").replace(/\bor\b/g, "||")
      .replace(/~/g, "+").replace(/==/g, "===").replace(/!=/g, "!=="))).join("");
    if (/(?<!\|)\|(?!\|)/.test(js.replace(/"(?:[^"\\]|\\.)*"/g, '""'))) throw new Error(`unsupported template construct: ${expr}`);
    return js;
  };
  const scope = { isIn, isMapping, isString, isBoolean, ...vars };
  const evaluate = (expr) => new Function("scope", `with (scope) { return (${toJs(expr)}); }`)(scope);
  let out = "";
  // run the token list, with if/for blocks handled by recursion over matching tags
  function run(from, to) {
    let i = from;
    while (i < to) {
      const t = tokens[i];
      if (t.kind === "text") { out += t.value; i += 1; continue; }
      if (t.kind === "comment") { i += 1; continue; }
      if (t.kind === "output") { const value = evaluate(inner(t.raw)); out += value === null || value === undefined ? "None" : String(value); i += 1; continue; }
      const tag = inner(t.raw);
      const open = tag.split(/\s+/)[0];
      if (open === "set") {
        const m = /^set\s+([\w.]+)\s*=\s*([\s\S]+)$/.exec(tag);
        if (!m) throw new Error(`unsupported set: ${tag}`);
        const value = evaluate(m[2]);
        const path = m[1].split(".");
        const target = path.slice(0, -1).reduce((obj, key) => obj[key], scope);
        target[path.at(-1)] = value;
        i += 1;
      } else if (open === "if" || open === "for") {
        const end = matching(i);
        const closer = open === "if" ? "endif" : "endfor";
        assert.equal(inner(tokens[end].raw).split(/\s+/)[0], closer);
        if (open === "for") {
          const m = /^for\s+(\w+)\s+in\s+([\s\S]+)$/.exec(tag);
          if (!m) throw new Error(`unsupported for: ${tag}`);
          for (const item of evaluate(m[2])) { scope[m[1]] = item; run(i + 1, end); }
        } else {
          // branches: if / elif / else at this nesting level
          const parts = [{ cond: tag.slice(2).trim(), from: i + 1 }];
          for (let j = i + 1, depth = 0; j < end; j += 1) {
            if (tokens[j].kind !== "tag") continue;
            const word = inner(tokens[j].raw).split(/\s+/)[0];
            if (word === "if" || word === "for") depth += 1;
            else if (word === "endif" || word === "endfor") depth -= 1;
            else if (depth === 0 && word === "elif") { parts[parts.length - 1].to = j; parts.push({ cond: inner(tokens[j].raw).slice(4).trim(), from: j + 1 }); }
            else if (depth === 0 && word === "else") { parts[parts.length - 1].to = j; parts.push({ cond: null, from: j + 1 }); }
          }
          parts[parts.length - 1].to = end;
          const taken = parts.find((part) => part.cond === null || evaluate(part.cond));
          if (taken) run(taken.from, taken.to);
        }
        i = end + 1;
      } else {
        throw new Error(`unsupported tag: ${tag}`);
      }
    }
  }
  function matching(start) {
    for (let j = start + 1, depth = 0; j < tokens.length; j += 1) {
      if (tokens[j].kind !== "tag") continue;
      const word = inner(tokens[j].raw).split(/\s+/)[0];
      if (word === "if" || word === "for") depth += 1;
      else if (word === "endif" || word === "endfor") { if (depth === 0) return j; depth -= 1; }
    }
    throw new Error("a block is not closed");
  }
  run(0, tokens.length);
  return out;
}

// What the flow does with one project reference: the check's text, the gate's branch, the step reached.
function routeOf(projectRef) {
  const checked = renderTemplate(nodes.read_check.template, { project_ref: projectRef });
  const branch = nodes.read_gate.mapping[checked] ?? "default";
  const reached = toStep("read_gate", branch)[0];
  return { checked, branch, reached };
}

test("read is a request of the flow, at the start and in the flow's inputs", () => {
  for (const input of [flow.inputs.find((i) => i.title === "request"), start.inputs.find((i) => i.title === "request")]) {
    assert.deepEqual(input.json_schema.enum, ["set_up", "read", "workspace", "comment", "reschedule", "schedule", "close"]);
    assert.equal(input.default, "set_up");
    assert.match(input.description, /read \(/);
  }
});

test("the request branch takes the read road, and only a request that is named", () => {
  const branch = nodes.request_branch;
  assert.deepEqual(branch.branches, ["default", "set_up", "read", "workspace", "comment", "reschedule", "schedule", "close"]);
  assert.deepEqual(branch.mapping, { set_up: "set_up", read: "read", workspace: "workspace", comment: "comment", reschedule: "reschedule", schedule: "schedule", close: "close" });
  assert.deepEqual(toStep("request_branch", "read"), ["read_check"]);
});

test("the read road is the check, the gate and then the read step, and the read step has no other way in", () => {
  assert.equal(nodes.read_check.component_type, "PluginTemplateNode");
  assert.deepEqual(toStep("read_check"), ["read_gate"]);
  assert.equal(nodes.read_gate.component_type, "BranchingNode");
  assert.deepEqual(nodes.read_gate.mapping, { ok: "ok" });
  assert.deepEqual(toStep("read_gate", "ok"), ["read_items"]);
  assert.deepEqual(toStep("read_gate", "default"), ["read_refused"]);
  const into = flow.control_flow_connections.filter((e) => e.to_node.$component_ref === "read_items");
  assert.equal(into.length, 1);
  assert.deepEqual(toStep("read_items"), ["end"]);
});

test("the check lets a valid project reference through to the read step", () => {
  for (const ref of ["acme", "acme-launch.v1:eu", "A_b.c-d:e9", "0", "p".repeat(200)]) {
    const route = routeOf(ref);
    assert.equal(route.checked, "ok", `${ref} passes the check`);
    assert.equal(route.branch, "ok");
    assert.equal(route.reached, "read_items");
  }
});

test("the check refuses an empty or invalid project reference before anything is read", () => {
  const invalid = [
    ["", /^no project reference is named;/],
    [" ", /^no project reference is named;/],
    ["a b", /is empty or holds/],
    ["a/b", /is empty or holds/],
    ["a!", /is empty or holds/],
    ["ünï", /is empty or holds/],
    ["a\nb", /is empty or holds/],
    ["project@x", /is empty or holds/],
  ];
  for (const [ref, reason] of invalid) {
    const route = routeOf(ref);
    assert.notEqual(route.checked, "ok", `${JSON.stringify(ref)} must not pass the check`);
    assert.match(route.checked, /^(the|no) project reference /);
    assert.match(route.checked, reason);
    assert.match(route.checked, /nothing was read from Plane/);
    assert.equal(route.branch, "default");
    assert.equal(route.reached, "read_refused", `${JSON.stringify(ref)} goes to the refusal`);
  }
  // The refused road never reaches the read step.
  assert.ok(!reachableFrom("read_refused").has("read_items"));
});

test("the gate lets only the exact answer ok through", () => {
  assert.deepEqual(nodes.read_gate.mapping, { ok: "ok" });
  for (const answer of ["OK", "ok ", "okay", "", "the project reference \"\" is empty"]) {
    assert.notEqual(nodes.read_gate.mapping[answer], "ok", `${JSON.stringify(answer)} is no ok`);
  }
});

test("the read step is a model step that names the list tool in its metadata", () => {
  const step = nodes.read_items;
  assert.equal(step.component_type, "ApiNode");
  assert.equal(step.url, "{{CINATRA_BASE_URL}}/api/llm-bridge");
  assert.deepEqual(step.metadata.cinatra.tools, ["plane_work_items_list"]);
  assert.equal(step.metadata.cinatra.riskClass, "read_only");
  assert.equal(step.metadata.cinatra.publishes, false);
  assert.equal(step.metadata.cinatra.publishRows, undefined);
  assert.ok(step.data.cinatra_llm?.preferredProvider);
  assert.deepEqual(step.outputs.map((o) => o.title), ["outcome", "items", "summary"]);
});

test("the read step asks for the list once, keeps the project's items and says read, refused or failed", () => {
  const system = nodes.read_items.data.system;
  assert.match(system, /Call `plane_work_items_list` exactly once, with no arguments/);
  assert.match(system, /starts with `<project_ref>\/`/);
  assert.match(system, /<read \| refused \| failed>/);
  for (const field of ["naturalKey", "title", "status", "startDate", "dueDate", "assigneeIds", "dependsOn"]) {
    assert.ok(system.includes(field), `the report carries ${field}`);
  }
  for (const tool of WRITE_TOOLS) assert.ok(!system.includes(tool), `the read step never names ${tool}`);
});

test("nothing on the read road writes: no publishing step, no write tool, no card", () => {
  const road = reachableFrom("read_check");
  for (const id of road) {
    const node = nodes[id];
    if (!node) continue;
    assert.notEqual(node.metadata?.cinatra?.publishes, true, `${id} publishes`);
    assert.equal(node.metadata?.cinatra?.publishRows, undefined, `${id} has a card`);
    if (node.data?.tool !== undefined) assert.ok(!WRITE_TOOLS.includes(node.data.tool), `${id} calls a write tool`);
    for (const tool of node.metadata?.cinatra?.tools ?? []) assert.ok(!WRITE_TOOLS.includes(tool), `${id} lists ${tool}`);
  }
  assert.ok(road.has("read_items") && road.has("end"));
});

test("a refused read answers the outcome refused, with the reason as its summary, and writes nothing", () => {
  assert.deepEqual(toStep("read_refused"), ["refuse_outcome"]);
  assert.deepEqual(toStep("refuse_outcome"), ["end"]);
  // The outcome is the literal word, not a word that the read step may answer.
  assert.equal(renderTemplate(nodes.refuse_outcome.template, {}), "refused");
  assert.notEqual(renderTemplate(nodes.refuse_outcome.template, {}), "read");
  // The summary is the reason the check gave.
  const reason = routeOf("a b").checked;
  assert.equal(renderTemplate(nodes.read_refused.template, { reason }), reason);
  const wired = (from, output, input) => flow.data_flow_connections.some(
    (e) => e.source_node.$component_ref === from && e.source_output === output
      && e.destination_node.$component_ref === "end" && e.destination_input === input,
  );
  assert.ok(wired("refuse_outcome", "output", "outcome"), "refuse_outcome reaches the end node's outcome");
  assert.ok(wired("read_refused", "output", "summary"), "the reason reaches the end node's summary");
  assert.ok(flow.data_flow_connections.some(
    (e) => e.source_node.$component_ref === "read_check" && e.source_output === "output"
      && e.destination_node.$component_ref === "read_refused" && e.destination_input === "reason",
  ), "the check's answer is the reason");
  assert.match(nodes.refuse_summary.template, /not one of set_up, read, workspace, comment, reschedule, schedule or close/);
});

test("the read step's answer reaches the end of the flow, and the refusal's summary too", () => {
  const into = (output, from) => flow.data_flow_connections.some(
    (e) => e.source_node.$component_ref === from && e.source_output === output
      && e.destination_node.$component_ref === "end" && e.destination_input === output,
  );
  for (const output of ["outcome", "items", "summary"]) assert.ok(into(output, "read_items"), `read_items ${output} -> end`);
  assert.ok(flow.data_flow_connections.some(
    (e) => e.source_node.$component_ref === "read_refused" && e.source_output === "output"
      && e.destination_node.$component_ref === "end" && e.destination_input === "summary",
  ));
  assert.ok(flow.data_flow_connections.some(
    (e) => e.source_node.$component_ref === "start" && e.source_output === "project_ref"
      && e.destination_node.$component_ref === "read_items" && e.destination_input === "project_ref",
  ));
});

test("the read step names exactly the placeholders it declares as inputs", () => {
  const step = nodes.read_items;
  const used = new Set([...JSON.stringify({ url: step.url, data: step.data }).matchAll(/\{\{\s*(\w+)\s*\}\}/g)]
    .map((m) => m[1]).filter((name) => !/^[A-Z_][A-Z0-9_]*$/.test(name)));
  assert.deepEqual([...used].sort(), step.inputs.map((i) => i.title).sort());
});

// --- the reschedule road: the check, the read and the date check before the card ----

// What the read step answers for one item that was found once.
const FOUND = { outcome: "read", found: "1", key: "acme/build", present_start: "2026-05-01", present_due: "2026-05-10", note: "" };

// What the flow does with one reschedule request. The members of FOUND stand for
// the answer of the model step; every other step is rendered from the flow's own
// template. A member the answer lacks is null, as the pinned runtime hands it on.
function reschedule({ item_key = "acme/build", start_date = "", due_date = "", ...read }) {
  const { outcome, found, key, present_start, present_due, note } = { ...FOUND, ...read };
  const project_ref = "acme";
  const checked = renderTemplate(nodes.reschedule_check.template, { project_ref, item_key, start_date, due_date });
  if ((nodes.reschedule_gate.mapping[checked] ?? "default") !== "ok") {
    return { road: "check", summary: renderTemplate(nodes.reschedule_refused.template, { reason: checked }) };
  }
  if ((nodes.reschedule_read_gate.mapping[outcome] ?? "default") !== "ok") {
    return {
      road: "read",
      outcome: renderTemplate(nodes.reschedule_unread_outcome.template, {}),
      summary: renderTemplate(nodes.reschedule_unread.template, { item_key, note }),
    };
  }
  const present = renderTemplate(nodes.reschedule_present.template, { item_key, found, key, present_start, present_due });
  const planned = renderTemplate(nodes.reschedule_plan.template, { item_key, start_date, due_date, present });
  if ((nodes.reschedule_plan_gate.mapping[planned] ?? "default") !== "ok") {
    return { road: "dates", summary: renderTemplate(nodes.reschedule_plan_refused.template, { reason: planned }) };
  }
  return {
    road: "card",
    dates: renderTemplate(nodes.reschedule_dates.template, { start_date, due_date, present }),
    item: JSON.parse(renderTemplate(nodes.reschedule_json.template, { item_key, start_date, due_date })),
  };
}

const notADate = (name, value) => `${name} "${value}" is not a date in the form YYYY-MM-DD; nothing was written to Plane`;
const unreadable = {
  road: "dates",
  summary: 'the present dates of the work item "acme/build" could not be read as dates; nothing was written to Plane',
};
const NO_DAY = ["2027-02-29", "2100-02-29", "2026-02-30", "2026-13-40", "2026-00-10", "2026-01-00", "2026-01-32", "2026-04-31", "0000-01-01", "2026-5-01", "2026-05-1x"];

test("a day that is not in the calendar is refused before the read, for each of the two dates", () => {
  for (const day of NO_DAY) {
    for (const name of ["start_date", "due_date"]) {
      const result = reschedule({ [name]: day });
      assert.equal(result.road, "check", `${name} ${day}`);
      assert.equal(result.summary, notADate(name, day));
    }
  }
});

test("a leap day and the last day of a month pass as dates, given and present", () => {
  for (const day of ["2028-02-29", "2000-02-29", "2027-02-28", "2026-04-30", "2026-12-31"]) {
    const result = reschedule({ start_date: day, due_date: day, present_start: "-", present_due: "-" });
    assert.equal(result.road, "card", day);
    assert.deepEqual(result.item, { naturalKey: "acme/build", startDate: day, dueDate: day });
    assert.equal(reschedule({ due_date: "2099-01-01", present_start: day, present_due: day }).road, "card", day);
  }
});

test("a present date that is no calendar date ends refused before the card", () => {
  for (const value of [...NO_DAY, "2026-05-01T00:00:00Z", "none", "", null]) {
    for (const name of ["present_start", "present_due"]) {
      assert.deepEqual(reschedule({ due_date: "2099-01-01", [name]: value }), unreadable, `${name} ${value}`);
    }
  }
});

test("no date, and two given dates in the wrong order, are refused before the read", () => {
  assert.deepEqual(reschedule({}), { road: "check", summary: "neither start_date nor due_date is given; nothing was written to Plane" });
  assert.deepEqual(reschedule({ start_date: "2026-05-02", due_date: "2026-05-01" }), {
    road: "check",
    summary: "the due date 2026-05-01 is before the start date 2026-05-02; nothing was written to Plane",
  });
});

test("one new date that turns the order round against the date that stays is refused before the card", () => {
  assert.deepEqual(reschedule({ start_date: "2026-05-11" }), {
    road: "dates",
    summary: "the due date 2026-05-10 would be before the start date 2026-05-11; nothing was written to Plane",
  });
  assert.deepEqual(reschedule({ due_date: "2026-04-30" }), {
    road: "dates",
    summary: "the due date 2026-04-30 would be before the start date 2026-05-01; nothing was written to Plane",
  });
});

test("the card shows each date as it is and as it will be, and holds only the given dates", () => {
  assert.deepEqual(reschedule({ start_date: "2026-05-10" }), {
    road: "card",
    dates: "start date: 2026-05-01 now, 2026-05-10 after the change; due date: 2026-05-10 now, 2026-05-10 after the change",
    item: { naturalKey: "acme/build", startDate: "2026-05-10" },
  });
  assert.deepEqual(reschedule({ due_date: "2026-05-20" }), {
    road: "card",
    dates: "start date: 2026-05-01 now, 2026-05-01 after the change; due date: 2026-05-10 now, 2026-05-20 after the change",
    item: { naturalKey: "acme/build", dueDate: "2026-05-20" },
  });
  assert.deepEqual(reschedule({ start_date: "2026-06-01", due_date: "2026-06-09" }), {
    road: "card",
    dates: "start date: 2026-05-01 now, 2026-06-01 after the change; due date: 2026-05-10 now, 2026-06-09 after the change",
    item: { naturalKey: "acme/build", startDate: "2026-06-01", dueDate: "2026-06-09" },
  });
  assert.equal(
    reschedule({ start_date: "2026-06-01", present_start: "-", present_due: "-" }).dates,
    "start date: none now, 2026-06-01 after the change; due date: none now, none after the change",
  );
});

test("an answer for another key than the asked one ends refused before the card", () => {
  for (const key of ["acme/build-2", "acme/buil", "", null]) {
    assert.deepEqual(reschedule({ due_date: "2026-05-20", key }), unreadable, `${key}`);
  }
});

test("an item that is not found, found twice or without a readable count ends refused before the card", () => {
  const given = { due_date: "2026-05-20" };
  assert.deepEqual(reschedule({ ...given, found: "0", key: "", present_start: "", present_due: "" }), {
    road: "dates",
    summary: 'no work item with the key "acme/build" was found in the Plane project; nothing was written to Plane',
  });
  for (const found of ["2", "12"]) {
    assert.deepEqual(reschedule({ ...given, found }), {
      road: "dates",
      summary: 'more than one work item with the key "acme/build" was found in the Plane project; nothing was written to Plane',
    });
  }
  for (const found of ["", "one", "1 ", null]) assert.deepEqual(reschedule({ ...given, found }), unreadable, `${found}`);
});

test("a read that failed ends failed before the card, with the read's error", () => {
  for (const outcome of ["failed", "", "Read", null]) {
    assert.deepEqual(reschedule({ due_date: "2026-05-20", outcome, note: "transport: Plane is down" }), {
      road: "read",
      outcome: "failed",
      summary: 'the work item "acme/build" could not be read, so nothing was written to Plane: transport: Plane is down',
    });
  }
  assert.equal(
    reschedule({ due_date: "2026-05-20", outcome: null, note: null }).summary,
    'the work item "acme/build" could not be read, so nothing was written to Plane: no reason was given',
  );
});

// What the flow answers after the update step, from what that step read.
function moved({ item = null, error = null, start_date = "", due_date = "2026-05-20" }) {
  const item_key = "acme/build";
  const verdict = renderTemplate(nodes.reschedule_outcome.template, { item, error, item_key, start_date, due_date });
  const item_json = renderTemplate(nodes.reschedule_json.template, { item_key, start_date, due_date });
  return {
    verdict,
    items: renderTemplate(nodes.reschedule_items.template, { verdict, item_json }),
    summary: renderTemplate(nodes.reschedule_summary.template, { verdict, error, item_key, start_date, due_date }),
  };
}

const ITEM = { naturalKey: "acme/build", startDate: "2026-05-01", dueDate: "2026-05-20" };
const UNKNOWN = 'the result of moving the dates of the work item "acme/build" is unknown; look at it in Plane';

// The run names only the dates that were asked and that the answer confirms.
test("a move names only the asked dates, whatever else the answer holds or leaves out", () => {
  const due = { naturalKey: "acme/build", dueDate: "2026-05-20" };
  for (const item of [due, { ...due, startDate: null }, ITEM, { ...ITEM, title: "Build" }]) {
    assert.deepEqual(moved({ item }), {
      verdict: "rescheduled",
      items: '[{"naturalKey": "acme/build", "dueDate": "2026-05-20"}]',
      summary: 'the work item "acme/build" now has the due date 2026-05-20',
    }, JSON.stringify(item));
  }
  assert.deepEqual(moved({ item: { naturalKey: "acme/build", startDate: "2026-05-01" }, start_date: "2026-05-01", due_date: "" }), {
    verdict: "rescheduled",
    items: '[{"naturalKey": "acme/build", "startDate": "2026-05-01"}]',
    summary: 'the work item "acme/build" now has the start date 2026-05-01',
  });
  const both = moved({ item: ITEM, start_date: "2026-05-01" });
  assert.equal(both.summary, 'the work item "acme/build" now has the start date 2026-05-01 and the due date 2026-05-20');
  assert.deepEqual(JSON.parse(both.items), [{ naturalKey: "acme/build", startDate: "2026-05-01", dueDate: "2026-05-20" }]);
  for (const answer of [{}, { item: null }, { item: { naturalKey: null, dueDate: "2026-05-20" } }, { item: { ...due, naturalKey: "acme/build-2" } }, { item: { ...due, dueDate: null } }]) {
    assert.deepEqual(moved(answer), { verdict: "failed", items: "[]", summary: UNKNOWN }, JSON.stringify(answer));
  }
});

test("an answer without that item is a failure whose result is unknown", () => {
  for (const item of [null, "done", [ITEM], {}, { ...ITEM, naturalKey: "acme/build-2" }, { ...ITEM, dueDate: "2026-05-10" }, { naturalKey: "acme/build" }]) {
    assert.deepEqual(moved({ item }), { verdict: "failed", items: "[]", summary: UNKNOWN }, JSON.stringify(item));
  }
  assert.equal(moved({ item: ITEM, start_date: "2026-05-02" }).verdict, "failed");
});

test("an error is a failure whose result is unknown, with the error's code and message", () => {
  assert.deepEqual(moved({ error: {} }), { verdict: "failed", items: "[]", summary: UNKNOWN });
  assert.deepEqual(moved({ item: ITEM, error: { code: "conflict", message: "changed meanwhile" } }), {
    verdict: "failed",
    items: "[]",
    summary: `${UNKNOWN}: conflict: changed meanwhile`,
  });
  assert.equal(moved({ error: { code: "write_verification" } }).summary, `${UNKNOWN}: write_verification: no reason was given`);
  assert.equal(moved({ item: ITEM, error: "boom" }).verdict, "failed");
});

// What the flow answers after the comment step and after the close step, from what each read.
function commented({ naturalKey = null, comment = null, error = null }) {
  const item_key = "acme/build";
  const verdict = renderTemplate(nodes.comment_outcome.template, { natural_key: naturalKey, added_comment: comment, error, item_key });
  return { verdict, summary: renderTemplate(nodes.comment_summary.template, { verdict, error, item_key }) };
}

function closed({ item = null, error = null, close_as = "done" }) {
  const item_key = "acme/build";
  const verdict = renderTemplate(nodes.close_outcome.template, { item, error, item_key, close_as });
  return {
    verdict,
    items: renderTemplate(nodes.close_items.template, { verdict, item_key, close_as }),
    summary: renderTemplate(nodes.close_summary.template, { verdict, error, item_key, close_as }),
  };
}

const COMMENT = { naturalKey: "acme/build", comment: { id: "c-1", body: "started" } };
const CLOSED = { naturalKey: "acme/build", status: "done" };
const NOT_COMMENTED = 'the result of adding the comment to "acme/build" is unknown; look at it in Plane';
const NOT_CLOSED = 'the result of closing the work item "acme/build" is unknown; look at it in Plane';

test("a comment counts only when the tool answers the added comment for that key", () => {
  assert.deepEqual(commented(COMMENT), { verdict: "commented", summary: 'the comment was added to the work item "acme/build"' });
  for (const answer of [{}, { naturalKey: "acme/build", comment: null }, { ...COMMENT, naturalKey: null }, { naturalKey: "acme/build" }, { comment: COMMENT.comment }, { ...COMMENT, naturalKey: "acme/build-2" }, { ...COMMENT, comment: "c-1" }, { ...COMMENT, comment: {} }, { ...COMMENT, error: {} }]) {
    assert.deepEqual(commented(answer), { verdict: "failed", summary: NOT_COMMENTED }, JSON.stringify(answer));
  }
  assert.equal(
    commented({ error: { code: "write_verification", message: "text differs" } }).summary,
    `${NOT_COMMENTED}: write_verification: text differs`,
  );
});

test("a close counts only when the tool answers that item with that status", () => {
  for (const close_as of ["done", "cancelled"]) {
    // The answer holds no date; the run says nothing about one.
    const item = { ...CLOSED, status: close_as };
    const result = closed({ item: { ...item, startDate: null, title: "Build" }, close_as });
    assert.equal(result.verdict, "closed");
    assert.deepEqual(JSON.parse(result.items), [item]);
    assert.equal(result.summary, `the work item "acme/build" was closed as ${close_as}`);
  }
  for (const answer of [{}, { item: "done" }, { item: {} }, { item: { naturalKey: "acme/build" } }, { item: { ...CLOSED, naturalKey: "acme/build-2" } }, { item: { ...CLOSED, status: "todo" } }, { item: null }, { item: { ...CLOSED, naturalKey: null } }, { item: { ...CLOSED, status: null } }, { item: CLOSED, close_as: "cancelled" }, { item: CLOSED, error: {} }]) {
    assert.deepEqual(closed(answer), { verdict: "failed", items: "[]", summary: NOT_CLOSED }, JSON.stringify(answer));
  }
  assert.equal(closed({ error: { code: "conflict" } }).summary, `${NOT_CLOSED}: conflict: no reason was given`);
});

test("the publish step names exactly the values it declares as inputs", () => {
  const step = nodes.reschedule_item;
  const used = new Set([...JSON.stringify({ url: step.url, data: step.data }).matchAll(/\{\{\s*(\w+)\s*\}\}/g)]
    .map((m) => m[1]).filter((name) => !/^[A-Z_][A-Z0-9_]*$/.test(name)));
  assert.deepEqual([...used].sort(), step.inputs.map((i) => i.title).sort());
});

// One rule for "there is a value": not absent, not null, not blank, of the expected kind.
const NO_TEXT = [undefined, null, "", "  "];
const without = (object, key, value) => {
  const copy = { ...object, [key]: value };
  if (value === undefined) delete copy[key];
  return copy;
};

test("a comment counts only on an id that is a text", () => {
  for (const id of [...NO_TEXT, 7, false]) {
    const answer = { naturalKey: "acme/build", comment: without({ id: "c-1" }, "id", id) };
    assert.deepEqual(commented(answer), { verdict: "failed", summary: NOT_COMMENTED }, JSON.stringify(id));
  }
  for (const comment of NO_TEXT) assert.equal(commented({ naturalKey: "acme/build", comment }).verdict, "failed", JSON.stringify(comment));
});

test("an answer value that is absent, null or blank never confirms a write", () => {
  for (const value of NO_TEXT) {
    const label = JSON.stringify(value);
    assert.equal(commented(without(COMMENT, "naturalKey", value)).verdict, "failed", label);
    assert.equal(closed({ item: without(CLOSED, "naturalKey", value) }).verdict, "failed", label);
    assert.equal(closed({ item: without(CLOSED, "status", value) }).verdict, "failed", label);
    assert.equal(moved({ item: without(ITEM, "naturalKey", value) }).verdict, "failed", label);
    assert.equal(moved({ item: without(ITEM, "dueDate", value) }).verdict, "failed", label);
    assert.equal(moved({ item: without(ITEM, "startDate", value), start_date: "2026-05-01", due_date: "" }).verdict, "failed", label);
  }
});

test("an error field that is null or empty is no error", () => {
  for (const error of [null, ""]) {
    assert.equal(commented({ ...COMMENT, error }).verdict, "commented", JSON.stringify(error));
    assert.equal(closed({ item: CLOSED, error }).verdict, "closed", JSON.stringify(error));
    assert.equal(moved({ item: ITEM, error }).verdict, "rescheduled", JSON.stringify(error));
  }
});

test("a failed write never prints an error code or message that is not there", () => {
  for (const value of NO_TEXT) {
    const noMessage = without({ code: "conflict" }, "message", value);
    const noCode = without({ message: "busy" }, "code", value);
    for (const [run, plain] of [[commented, NOT_COMMENTED], [closed, NOT_CLOSED], [moved, UNKNOWN]]) {
      assert.equal(run({ error: noMessage }).summary, `${plain}: conflict: no reason was given`, JSON.stringify(value));
      assert.equal(run({ error: noCode }).summary, plain, JSON.stringify(value));
    }
  }
});

test("a failed read without a note says that no reason was given", () => {
  for (const note of NO_TEXT) {
    assert.equal(
      renderTemplate(nodes.reschedule_unread.template, { item_key: "acme/build", note: note ?? null }),
      'the work item "acme/build" could not be read, so nothing was written to Plane: no reason was given',
      JSON.stringify(note),
    );
  }
});

test("a count, key or present date that is not there is refused before the card", () => {
  const read = { item_key: "acme/build", found: "1", key: "acme/build", present_start: "2026-05-01", present_due: "-" };
  for (const value of NO_TEXT) {
    for (const name of ["found", "key", "present_start", "present_due"]) {
      const present = renderTemplate(nodes.reschedule_present.template, { ...read, [name]: value ?? null });
      assert.equal(present, "unreadable", `${name} ${JSON.stringify(value)}`);
    }
  }
});

test("a blank date is not given: nothing is sent, shown or said for it", () => {
  for (const blank of ["", "  "]) {
    const present = "2026-05-01 2026-05-10";
    const dates = { start_date: blank, due_date: "2026-05-20" };
    assert.equal(renderTemplate(nodes.reschedule_check.template, { project_ref: "acme", item_key: "acme/build", ...dates }), "ok");
    assert.equal(renderTemplate(nodes.reschedule_plan.template, { item_key: "acme/build", present, ...dates }), "ok");
    assert.equal(renderTemplate(nodes.reschedule_json.template, { item_key: "acme/build", ...dates }), '{"naturalKey": "acme/build", "dueDate": "2026-05-20"}');
    assert.equal(
      renderTemplate(nodes.reschedule_dates.template, { present, ...dates }),
      "start date: 2026-05-01 now, 2026-05-01 after the change; due date: 2026-05-10 now, 2026-05-20 after the change",
    );
    assert.equal(moved({ item: { naturalKey: "acme/build", dueDate: "2026-05-20" }, ...dates }).summary, 'the work item "acme/build" now has the due date 2026-05-20');
  }
});

test("a blank input is named as not named and never quoted", () => {
  const good = { project_ref: "acme", item_key: "acme/build", comment: "x", close_as: "done", start_date: "2026-05-01", due_date: "" };
  const render = (node, vars) => renderTemplate(nodes[node].template, { ...good, ...vars });
  for (const blank of ["", "  "]) {
    for (const node of ["comment_check", "close_check", "reschedule_check"]) {
      assert.equal(render(node, { project_ref: blank }), "no project reference is named; nothing was written to Plane", node);
      assert.equal(render(node, { item_key: blank }), "no work item key is named; nothing was written to Plane", node);
    }
    assert.equal(render("read_check", { project_ref: blank }), "no project reference is named; nothing was read from Plane");
    assert.equal(render("comment_check", { comment: blank }), "the comment is empty; nothing was written to Plane");
    assert.equal(render("close_check", { close_as: blank }), "close_as is not named; it is done or cancelled; nothing was written to Plane");
    assert.equal(render("reschedule_check", { start_date: blank, due_date: blank }), "neither start_date nor due_date is given; nothing was written to Plane");
    assert.equal(render("refuse_summary", { request: blank }), "the request is not named; it is one of set_up, read, workspace, comment, reschedule, schedule or close; nothing was written to Plane");
  }
});

test("a set-up prompt names a missing value of another step as not named", () => {
  for (const value of NO_TEXT) {
    const report = renderTemplate(nodes.report.data.user, { project_ref: "acme", status: value ?? null, note: value ?? null });
    assert.ok(report.endsWith("- status: not named\n- note: not named"), report);
    const plan = renderTemplate(nodes.plan_next.data.user, {
      template_text: value ?? null, truncated: value ?? null, project_ref: "acme", anchor_date: "2026-05-01",
      assignees: "", template_artifact_id: "t1", project_manager: "",
    });
    assert.ok(plan.includes("- template_text: not named\n- truncated: not named\n"), plan);
  }
  assert.ok(renderTemplate(nodes.report.data.user, { project_ref: "acme", status: "stop", note: "n" }).endsWith("- status: stop\n- note: n"));
});

test("a create step's answer without an item reaches neither the card nor the create call", () => {
  const route = (next, item_json) => nodes.next_branch.mapping[renderTemplate(nodes.next_check.template, { next, item_json })] ?? "default";
  for (const value of NO_TEXT) assert.equal(route("create", value ?? null), "default", JSON.stringify(value));
  assert.equal(route("create", '{"naturalKey":"acme/build"}'), "create");
  for (const next of ["done", "stop", "failed", ...NO_TEXT]) assert.equal(route(next ?? null, "{}"), "default", JSON.stringify(next));
  assert.deepEqual(toStep("plan_next"), ["next_check"]);
  assert.deepEqual(toStep("next_check"), ["next_branch"]);
  const feeds = flow.data_flow_connections.filter((e) => ["next_check", "next_branch"].includes(e.destination_node.$component_ref))
    .map((e) => `${e.destination_node.$component_ref}.${e.destination_input} from ${e.source_node.$component_ref}.${e.source_output}`).sort();
  assert.deepEqual(feeds, ["next_branch.next from next_check.output", "next_check.item_json from plan_next.item_json", "next_check.next from plan_next.next"]);
});

const STATUS = { reachable: true, instanceId: "server", workspaceSlug: "acme", projectId: "p1", message: "offline" };
const FAILED_WORKSPACE = { workspace: "", outcome: "failed", summary: "The workspace of the tool could not be read." };

function workspaceResult({ reachable, workspaceSlug, projectId, message }) {
  const workspace = renderTemplate(nodes.workspace_value.template, { reachable, workspaceSlug, projectId });
  return {
    workspace,
    outcome: renderTemplate(nodes.workspace_outcome.template, { workspace }),
    summary: renderTemplate(nodes.workspace_summary.template, { workspace, message }),
  };
}

test("workspace reports the reachable workspace and project", () => {
  assert.deepEqual(workspaceResult(STATUS), {
    workspace: "acme/p1", outcome: "read", summary: "The tool points to acme/p1.",
  });
});

test("workspace requires true and two nonblank texts", () => {
  for (const key of ["reachable", "workspaceSlug", "projectId"]) {
    for (const value of [...NO_TEXT, false, 1, {}]) {
      assert.deepEqual(workspaceResult(without(STATUS, key, value)), {
        ...FAILED_WORKSPACE, summary: FAILED_WORKSPACE.summary + " offline",
      });
    }
  }
  assert.equal(workspaceResult({ ...STATUS, reachable: "true" }).outcome, "failed");
});

test("workspace omits an absent, blank or non-text failure message", () => {
  for (const value of [...NO_TEXT, 42, {}]) {
    assert.deepEqual(workspaceResult(without({ ...STATUS, reachable: false }, "message", value)), FAILED_WORKSPACE);
  }
});

test("workspace checks the project reference before calling only plane_status without a card", () => {
  assert.deepEqual(toStep("request_branch", "workspace"), ["workspace_check"]);
  for (const project_ref of ["acme-1", "", "  ", "a/b", "a b"]) {
    const checked = renderTemplate(nodes.workspace_check.template, { project_ref });
    assert.equal(checked, routeOf(project_ref).checked);
    if (checked !== "ok") assert.equal(renderTemplate(nodes.workspace_refused.template, { reason: checked }), checked);
  }
  assert.deepEqual(toStep("workspace_check"), ["workspace_gate"]);
  assert.deepEqual(nodes.workspace_gate.mapping, { ok: "ok" });
  assert.deepEqual(toStep("workspace_gate", "default"), ["workspace_refused"]);
  assert.deepEqual(toStep("workspace_refused"), ["refuse_outcome"]);
  assert.deepEqual(toStep("workspace_gate", "ok"), ["workspace_status"]);
  assert.deepEqual(toStep("workspace_status"), ["workspace_value"]);
  assert.deepEqual(toStep("workspace_value"), ["workspace_outcome"]);
  assert.deepEqual(toStep("workspace_outcome"), ["workspace_summary"]);
  assert.deepEqual(toStep("workspace_summary"), ["end"]);
  const step = nodes.workspace_status;
  assert.equal(step.component_type, "ApiNode");
  assert.equal(step.url, nodes.comment_item.url);
  assert.equal(step.http_method, "POST");
  assert.deepEqual(step.data, { tool: "plane_status", input: {}, agent_run_id: "{{ cinatra_run_id }}" });
  assert.deepEqual(step.outputs.map(o => o.title).sort(), Object.keys(STATUS).sort());
  assert.equal(step.metadata.cinatra.riskClass, "read");
  assert.equal(step.metadata.cinatra.publishes, false);
  assert.equal(step.metadata.cinatra.requiresApproval, false);
  for (const id of reachableFrom("workspace_check")) {
    const node = nodes[id];
    if (node.component_type === "ApiNode") assert.equal(id, "workspace_status");
    assert.ok(!node.metadata?.cinatra?.publishes);
    assert.equal(node.metadata?.cinatra?.publishRows, undefined);
  }
});

test("workspace wires the status fields and leaves the output empty on other roads", () => {
  for (const outputs of [flow.outputs, nodes.end.outputs]) {
    assert.deepEqual(outputs.find(o => o.title === "workspace"), { title: "workspace", type: "string", default: "" });
  }
  const edges = flow.data_flow_connections.map(e =>
    e.source_node.$component_ref + "." + e.source_output + " -> " + e.destination_node.$component_ref + "." + e.destination_input);
  assert.deepEqual(edges.filter(edge => edge.includes("workspace_") || edge.endsWith("end.workspace")).sort(), [
    "start.project_ref -> workspace_check.project_ref",
    "workspace_check.output -> workspace_gate.check",
    "workspace_check.output -> workspace_refused.reason",
    "workspace_refused.output -> end.summary",
    "start.cinatra_run_id -> workspace_status.cinatra_run_id",
    "workspace_status.reachable -> workspace_value.reachable",
    "workspace_status.workspaceSlug -> workspace_value.workspaceSlug",
    "workspace_status.projectId -> workspace_value.projectId",
    "workspace_status.message -> workspace_summary.message",
    "workspace_value.output -> workspace_outcome.workspace",
    "workspace_value.output -> workspace_summary.workspace",
    "workspace_value.output -> end.workspace",
    "workspace_outcome.output -> end.outcome",
    "workspace_summary.output -> end.summary",
  ].sort());
});

// --- the schedule road: one work item shows one schedule (cinatra#7957) ------

const SCHEDULE = {
  project_ref: "acme", schedule_id: "run-1", agent: "Blog writer (@cinatra-ai/blog-agent)",
  start_at: "", repetition: "0 9 * * 1", time_zone: "Europe/Berlin", state: "active", close_as: "done",
};
const ONCE = { repetition: "", start_at: "2026-05-04 09:30" };

// What the flow does with one schedule request. `held` stands for what the read
// step (a model step) answered; without it the item is the one the request wants.
function schedule(given = {}, held = {}) {
  assert.ok(nodes.schedule_check, "the flow has a road for the schedule request");
  const asked = { ...SCHEDULE, ...given };
  // Every later step gets the trimmed start (the wiring is tested in requests.test.mjs).
  if (nodes.schedule_start) asked.start_at = renderTemplate(nodes.schedule_start.template, { start_at: asked.start_at });
  const render = (id, vars) => renderTemplate(nodes[id].template, { ...asked, ...vars });
  const checked = render("schedule_check", {});
  if ((nodes.schedule_gate.mapping[checked] ?? "default") !== "ok") return { road: "refused", summary: render("schedule_refused", { reason: checked }) };
  const item_key = render("schedule_key", {});
  const wanted_title = render("schedule_title", {});
  const wanted_text = render("schedule_text", {});
  const day = asked.start_at.slice(0, 10) || "-";
  const read = { outcome: "read", found: "1", key: item_key, status: "todo", title: wanted_title, text: wanted_text, present_start: day, present_due: day, note: "", ...held };
  if ((nodes.schedule_read_gate.mapping[read.outcome] ?? "default") !== "ok") return { road: "unread", summary: render("schedule_unread", { item_key, note: read.note }) };
  const plan = render("schedule_plan", { item_key, wanted_title, wanted_text, ...read });
  const road = nodes.schedule_branch.mapping[plan] ?? "default";
  if (road === "default") return { road, summary: render("schedule_plan_refused", { reason: plan }) };
  const item_json = render("schedule_json", { item_key, wanted_title, wanted_text, plan, status: read.status });
  const answer = (item, error = null) => {
    const verdict = render("schedule_outcome", { plan, status: read.status, item, error, item_key, wanted_title, wanted_text });
    return {
      verdict,
      items: JSON.parse(render("schedule_items", { verdict, item_json, item_key })),
      summary: render("schedule_summary", { verdict, item, error, item_key }),
    };
  };
  return { road, item: JSON.parse(item_json), present: render("schedule_now", read), answer };
}
const NONE = { found: "0", key: "", status: "", title: "", text: "", present_start: "", present_due: "" };

test("a schedule without a work item gets one, under its fixed key", () => {
  const repeated = schedule({}, NONE);
  assert.equal(repeated.road, "create");
  assert.deepEqual(repeated.item, {
    naturalKey: "acme/schedule:run-1",
    title: "Schedule of Blog writer (@cinatra-ai/blog-agent) in Cinatra",
    body: "Repeats: 0 9 * * 1 (time zone Europe/Berlin). State: active. This work item only shows the schedule. Change, pause or end the schedule in Cinatra.",
  });
  const once = schedule(ONCE, NONE);
  assert.equal(once.road, "create");
  assert.match(once.item.body, /^Starts once: 2026-05-04 09:30 \(time zone Europe\/Berlin\)\. State: active\./);
  assert.deepEqual([once.item.startDate, once.item.dueDate], ["2026-05-04", "2026-05-04"]);
});

test("a work item that already shows the schedule is left alone, without a card", () => {
  for (const status of ["backlog", "todo", "in_progress", "blocked"]) assert.equal(schedule({}, { status }).road, "unchanged", status);
  const same = schedule(ONCE);
  assert.equal(same.road, "unchanged");
  assert.deepEqual(same.answer(null), {
    verdict: "unchanged", items: [], summary: 'the work item "acme/schedule:run-1" needed no change; nothing was written to Plane',
  });
});

test("a changed schedule changes its work item: hour, repetition, zone, state or agent", () => {
  const before = schedule({}, NONE).item;
  for (const change of [{ repetition: "0 10 * * 1" }, { time_zone: "UTC" }, { state: "paused" }, { agent: "Another" }, ONCE]) {
    const result = schedule(change, { title: before.title, text: before.body, present_start: "-", present_due: "-" });
    assert.equal(result.road, "update", JSON.stringify(change));
    assert.equal(result.item.naturalKey, "acme/schedule:run-1");
    assert.ok(!("status" in result.item), "an open item keeps its status");
    assert.equal(result.present, `title: ${before.title}; text: ${before.body}; status: todo; start date: -; due date: -`);
  }
  // One thing of a one-time schedule moved, on the same day.
  const one = schedule(ONCE, NONE).item;
  for (const change of [{ start_at: "2026-05-04 10:30" }, { time_zone: "UTC" }, { state: "paused" }]) {
    const result = schedule({ ...ONCE, ...change }, { title: one.title, text: one.body });
    assert.equal(result.road, "update", JSON.stringify(change));
    assert.notEqual(result.item.body, one.body);
    assert.deepEqual([result.item.startDate, result.item.dueDate], [one.startDate, one.dueDate]);
  }
  // Only the day moved, or only one of the two dates is the old one.
  for (const held of [{ present_start: "2026-05-03" }, { present_due: "2026-05-05" }, { present_start: "-", present_due: "-" }]) {
    assert.equal(schedule(ONCE, held).road, "update", JSON.stringify(held));
  }
});

test("a schedule that goes on opens its closed work item again", () => {
  for (const status of ["done", "cancelled"]) {
    const result = schedule({}, { status });
    assert.equal(result.road, "update", status);
    assert.equal(result.item.status, "todo");
    // It counts as open again only with the status that was asked for.
    assert.deepEqual([result.answer(result.item).verdict, result.answer(result.item).items], ["updated", [result.item]]);
    for (const other of ["backlog", "in_progress", "blocked", "done", "cancelled"]) {
      const answered = result.answer({ ...result.item, status: other });
      assert.deepEqual([answered.verdict, answered.items], ["failed", []], `${status} ${other}`);
      assert.match(answered.summary, /does not hold what was asked/);
    }
  }
  // No status is asked for an item that is open: any open one is right.
  for (const status of ["backlog", "todo", "in_progress", "blocked"]) {
    const result = schedule({}, { title: "old", status });
    assert.equal(result.answer({ ...result.item, status }).verdict, "updated", status);
  }
});

test("an ended schedule closes its work item once, and makes none", () => {
  // The time and the agent are not needed to close.
  const ended = { state: "ended", agent: "", repetition: "", time_zone: "", close_as: "cancelled" };
  const closing = schedule(ended);
  assert.equal(closing.road, "close");
  assert.deepEqual(closing.answer({ naturalKey: "acme/schedule:run-1", status: "cancelled" }), {
    verdict: "closed", items: [{ naturalKey: "acme/schedule:run-1", status: "cancelled" }],
    summary: 'the schedule has ended; the work item "acme/schedule:run-1" was closed as cancelled',
  });
  assert.equal(closing.answer({ naturalKey: "acme/schedule:run-1", status: "todo" }).verdict, "failed");
  for (const status of ["done", "cancelled"]) assert.equal(schedule(ended, { status }).road, "unchanged", status);
  assert.equal(schedule(ended, NONE).road, "unchanged");
});

test("a schedule request with a wrong value is refused before Plane is read", () => {
  for (const [change, reason] of [
    [{ project_ref: " " }, /^no project reference is named/],
    [{ project_ref: "a/b" }, /^the project reference "a\/b" holds a character/],
    [{ schedule_id: "" }, /^schedule_id "" is not 1 to 64/],
    [{ schedule_id: "run:1" }, /^schedule_id "run:1" is not 1 to 64/],
    [{ schedule_id: "a".repeat(65) }, /is not 1 to 64/],
    [{ state: "stopped" }, /^state "stopped" is not active, paused or ended/],
    [{ close_as: "gone" }, /^close_as "gone" is neither done nor cancelled/],
    [{ agent: " " }, /^agent is not one line/],
    [{ agent: "a\nb" }, /^agent is not one line/],
    [{ agent: "a".repeat(201) }, /^agent is not one line/],
    [{ repetition: "" }, /^neither start_at nor repetition is given/],
    [{ start_at: ONCE.start_at }, /^start_at and repetition are both given/],
    [{ repetition: "0 9\n* * 1" }, /^repetition is not one line/],
    [{ time_zone: "" }, /^time_zone is not one line/],
    ...["2026-05-04", "2026-05-04T09:30", "2026-02-29 09:30", "2026-05-04 24:00", "2026-05-04 09:60", "2026-05-04 9:30", "2026-05-04 09:30Z"]
      .map((start_at) => [{ repetition: "", start_at }, /is not a date and time in the form YYYY-MM-DD HH:MM/]),
  ]) {
    const result = schedule(change);
    assert.equal(result.road, "refused", JSON.stringify(change));
    assert.match(result.summary, reason);
    assert.match(result.summary, /; nothing was written to Plane$/);
  }
  assert.equal(schedule({ repetition: "", start_at: "2028-02-29 00:00" }).road, "unchanged");
});

test("a read that failed or that names another item writes nothing", () => {
  assert.deepEqual(schedule({}, { outcome: "failed", note: "transport: Plane is down" }), {
    road: "unread", summary: 'the work item "acme/schedule:run-1" could not be read, so nothing was written to Plane: transport: Plane is down',
  });
  assert.deepEqual(schedule({}, { found: "2" }), {
    road: "default", summary: 'more than one work item with the key "acme/schedule:run-1" was found in the Plane project; nothing was written to Plane',
  });
  for (const held of [{ found: "" }, { found: null }, { found: "one" }, { key: "acme/schedule:run-10" }, { status: "" }, { status: "open" }]) {
    for (const state of ["active", "ended"]) {
      assert.deepEqual(schedule({ state }, held), {
        road: "default", summary: 'the work item "acme/schedule:run-1" could not be read; nothing was written to Plane',
      }, JSON.stringify(held));
    }
  }
});

// Breaks if white space around start_at counts as a date in one step and not in another.
test("white space around start_at is no part of it", () => {
  for (const start_at of [" ", "\n", "\t "]) {
    assert.equal(schedule({ start_at }, { present_start: "-", present_due: "-" }).road, "unchanged", JSON.stringify(start_at));
    assert.deepEqual(Object.keys(schedule({ start_at }, NONE).item), ["naturalKey", "title", "body"]);
    assert.match(schedule({ start_at, repetition: "" }).summary, /^neither start_at nor repetition is given/);
  }
  assert.deepEqual(schedule({ ...ONCE, start_at: " 2026-05-04 09:30\n" }, NONE).item, schedule(ONCE, NONE).item);
});

// Breaks if a card asks for a change without showing all that the change replaces.
test("an item read without its title, text or dates is not written over", () => {
  for (const field of ["title", "text", "present_start", "present_due"]) {
    for (const value of ["", " ", null]) {
      for (const status of ["todo", "done"]) {
        const { road, summary } = schedule({}, { [field]: value, status });
        assert.deepEqual([road, summary], [
          "default", 'the work item "acme/schedule:run-1" could not be read in full; nothing was written to Plane',
        ], `${field} ${JSON.stringify(value)} ${status}`);
      }
    }
  }
  // An item without a text, a title or a date says so with a dash.
  const bare = schedule({}, { title: "-", text: "-", present_start: "-", present_due: "-" });
  assert.equal(bare.road, "update");
  assert.equal(bare.present, "title: -; text: -; status: todo; start date: -; due date: -");
  // Closing replaces none of them.
  assert.equal(schedule({ state: "ended" }, { title: "", text: "" }).road, "close");
});

test("a schedule's write counts only when Plane answers the item as asked", () => {
  for (const [held, verdict] of [[NONE, "created"], [{ title: "old" }, "updated"]]) {
    const asked = schedule(ONCE, held);
    const landed = { ...asked.item, status: "todo" };
    assert.equal(asked.answer(landed).verdict, verdict);
    assert.deepEqual(asked.answer(landed).items, [asked.item]);
    const { body, ...noBody } = landed;
    // The last three: a run at the same time made the item with another text,
    // or Plane answered no text.
    for (const wrong of [null, {}, { ...landed, naturalKey: "acme/build" }, { ...landed, body: body.replace("09:30", "10:30") }, { ...landed, body: null }, noBody, { ...landed, title: "old" }, { ...landed, dueDate: "2026-05-05" }, { ...landed, status: "done" }]) {
      assert.deepEqual([asked.answer(wrong).verdict, asked.answer(wrong).items], ["failed", []], JSON.stringify(wrong));
    }
    assert.equal(
      asked.answer({ ...landed, body: "Repeats: 0 9 * * 1" }).summary,
      'the work item "acme/schedule:run-1" in Plane does not hold what was asked; look at it there and run the request again',
    );
    assert.equal(asked.answer(null).summary, 'the result of writing the work item "acme/schedule:run-1" is unknown; look at it in Plane');
    assert.equal(asked.answer(landed, {}).verdict, "failed");
    assert.equal(
      asked.answer(null, { code: "conflict", message: "changed meanwhile" }).summary,
      'the result of writing the work item "acme/schedule:run-1" is unknown; look at it in Plane: conflict: changed meanwhile',
    );
  }
});
