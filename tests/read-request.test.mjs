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

test("the check reads the project reference in the set-up grammar", () => {
  const template = nodes.read_check.template;
  assert.match(template, /set ref_chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789\._:-"/);
  assert.match(template, /for ch in project_ref/);
  assert.match(template, /nothing was read from Plane/);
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

test("the read step asks for the list once, keeps the project's items and says read or failed", () => {
  const system = nodes.read_items.data.system;
  assert.match(system, /Call `plane_work_items_list` exactly once, with no arguments/);
  assert.match(system, /starts with `<project_ref>\/`/);
  assert.match(system, /<read \| failed>/);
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

test("a refused read answers refused and writes nothing", () => {
  assert.deepEqual(toStep("read_refused"), ["refuse_outcome"]);
  assert.equal(nodes.read_refused.template, "{{ reason }}");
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

test("every ApiNode names exactly the placeholders it declares as inputs", () => {
  const step = nodes.read_items;
  const used = new Set([...JSON.stringify({ url: step.url, data: step.data }).matchAll(/\{\{\s*(\w+)\s*\}\}/g)]
    .map((m) => m[1]).filter((name) => !/^[A-Z_][A-Z0-9_]*$/.test(name)));
  assert.deepEqual([...used].sort(), step.inputs.map((i) => i.title).sort());
});
