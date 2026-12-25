// The read request of the Plane agent (cinatra#6285): it reports the work items
// of one project as Plane holds them now. It writes nothing and shows no card:
// the only model step on its road is offered the list tool and no other, and no
// step on its road publishes. The project manager agent asks for it on every
// run, so a read can never create or change a work item.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const flow = JSON.parse(readFileSync(new URL("../cinatra/oas.json", import.meta.url), "utf8"));
const nodes = flow.$referenced_components;
const start = nodes.start;
const WRITE_TOOLS = ["plane_work_item_create", "plane_work_item_comment_add", "plane_work_item_close"];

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
// (set, for, if/elif/else, `|length`, `|tojson`, `|reject("in", x)|list|length`,
// `not in`, `==`, `or`) and refuses any other construct, so a template that
// grows one fails loudly here.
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
    js = js.replace(/(\w+)\|reject\("in", (\w+)\)\|list\|length/g, "[...$1].filter((c) => !$2.includes(c)).length");
    js = js.replace(/(\w+)\|length/g, "$1.length").replace(/(\w+)\|tojson/g, "JSON.stringify($1)");
    js = js.replace(/(\w+)\s+not in\s+(\w+)/g, "!$2.includes($1)").replace(/==/g, "===");
    js = js.replace(/\bor\b/g, "||");
    // `||` is the translated `or`; a single `|` is a filter this evaluator does not know.
    if (/[|~]/.test(js.replace(/"[^"]*"/g, '""').replace(/\|\|/g, ""))) throw new Error(`unsupported template construct: ${expr}`);
    return js;
  };
  const scope = { ...vars };
  const evaluate = (expr) => new Function("scope", `with (scope) { return (${toJs(expr)}); }`)(scope);
  let out = "";
  // run the token list, with if/for blocks handled by recursion over matching tags
  function run(from, to) {
    let i = from;
    while (i < to) {
      const t = tokens[i];
      if (t.kind === "text") { out += t.value; i += 1; continue; }
      if (t.kind === "comment") { i += 1; continue; }
      if (t.kind === "output") { out += String(evaluate(inner(t.raw))); i += 1; continue; }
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
          const m = /^for\s+(\w+)\s+in\s+(\w+)$/.exec(tag);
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
    assert.deepEqual(input.json_schema.enum, ["set_up", "read", "comment", "close"]);
    assert.equal(input.default, "set_up");
    assert.match(input.description, /read \(/);
  }
});

test("the request branch takes the read road, and only a request that is named", () => {
  const branch = nodes.request_branch;
  assert.deepEqual(branch.branches, ["default", "set_up", "read", "comment", "close"]);
  assert.deepEqual(branch.mapping, { set_up: "set_up", read: "read", comment: "comment", close: "close" });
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
    ["", /is empty or holds/],
    [" ", /is empty or holds/],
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
    assert.match(route.checked, /^the project reference /);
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

test("the read step is a model step that is offered the list tool and no other tool", () => {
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
    for (const tool of node.metadata?.cinatra?.tools ?? []) assert.ok(!WRITE_TOOLS.includes(tool), `${id} offers ${tool}`);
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
  assert.match(nodes.refuse_summary.template, /not one of set_up, read, comment or close/);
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
