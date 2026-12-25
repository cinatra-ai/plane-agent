// The comment, reschedule and close requests of the Plane agent (cinatra#6285): each write
// is a flow step without a model whose arguments are the released card values,
// behind a key check that runs before the card; no model step is offered a
// write tool.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const flow = JSON.parse(readFileSync(new URL("../cinatra/oas.json", import.meta.url), "utf8"));
const nodes = flow.$referenced_components;
const WRITE_TOOLS = ["plane_work_item_create", "plane_work_item_update", "plane_work_item_comment_add", "plane_work_item_close"];

const isModelStep = (node) => typeof node.url === "string" && node.url.endsWith("/api/llm-bridge");
const toStep = (from, branch) =>
  flow.control_flow_connections
    .filter((e) => e.from_node.$component_ref === from && (branch === undefined || e.from_branch === branch))
    .map((e) => e.to_node.$component_ref);

for (const [stepId, tool, args] of [
  ["comment_item", "plane_work_item_comment_add", { naturalKey: "{{ item_key }}", body: "{{ comment }}" }],
  ["close_item", "plane_work_item_close", { naturalKey: "{{ item_key }}", status: "{{ close_as }}" }],
  ["reschedule_item", "plane_work_item_update", { itemJson: "{{ item_json }}" }],
]) {
  test(`${stepId} calls ${tool} without a model, with the released values as its only arguments`, () => {
    const step = nodes[stepId];
    assert.equal(step.component_type, "ApiNode");
    assert.equal(step.url, "{{CINATRA_BASE_URL}}/api/agents/passthrough");
    assert.equal(step.data.tool, tool);
    assert.deepEqual(step.data.input, args);
    assert.equal(step.data.agent_run_id, "{{ cinatra_run_id }}");
    const meta = step.metadata.cinatra;
    assert.equal(meta.publishes, true);
    assert.equal(meta.riskClass, "write");
    assert.equal(meta.tools, undefined);
    // Every argument is a text row of the card, so the host builds it from the released value.
    const rowInputs = meta.publishRows.map((row) => row.input).sort();
    const argInputs = Object.values(args).map((v) => v.replace(/[{} ]/g, "")).sort();
    assert.deepEqual(rowInputs, argInputs);
    for (const row of meta.publishRows) assert.equal(row.kind ?? "text", "text");
  });
}

test("no model step is offered a Plane write tool", () => {
  for (const [id, node] of Object.entries(nodes)) {
    if (!isModelStep(node)) continue;
    const tools = node.metadata?.cinatra?.tools ?? [];
    for (const tool of WRITE_TOOLS) assert.ok(!tools.includes(tool), `${id} offers ${tool}`);
  }
});

for (const [check, gate, write] of [
  ["comment_check", "comment_gate", "comment_item"],
  ["close_check", "close_gate", "close_item"],
  ["reschedule_check", "reschedule_gate", "reschedule_json"],
]) {
  test(`${write} is reached only through ${check} answering ok`, () => {
    const request = check.split("_")[0];
    assert.deepEqual(toStep("request_branch", request), [check]);
    assert.equal(nodes[check].component_type, "PluginTemplateNode");
    assert.deepEqual(toStep(check), [gate]);
    assert.equal(nodes[gate].component_type, "BranchingNode");
    assert.deepEqual(nodes[gate].mapping, { ok: "ok" });
    assert.deepEqual(toStep(gate, "ok"), [write]);
    assert.notDeepEqual(toStep(gate, "default"), [write]);
    const into = flow.control_flow_connections.filter((e) => e.to_node.$component_ref === write);
    assert.equal(into.length, 1);
  });

  test(`${check} reads the whole task id after the project prefix, in the set-up grammar`, () => {
    const template = nodes[check].template;
    // The suffix after "<project_ref>/" is read character by character against
    // letters, digits and . _ - (no "/" and no ":"), the set-up step's task-id rule.
    assert.match(template, /item_key\.startswith\(prefix\)/);
    assert.match(template, /set id_chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789\._-"/);
    assert.match(template, /for ch in task_id/);
  });
}

const fed = (from, output, to, input) => flow.data_flow_connections.some(
  (e) => e.source_node.$component_ref === from && e.source_output === output
    && e.destination_node.$component_ref === to && e.destination_input === input,
);

test("reschedule is a request with its two dates, at the start and in the flow's inputs", () => {
  for (const inputs of [flow.inputs, nodes.start.inputs]) {
    assert.ok(inputs.find((i) => i.title === "request").json_schema.enum.includes("reschedule"));
    for (const title of ["start_date", "due_date"]) {
      const input = inputs.find((i) => i.title === title);
      assert.equal(input?.type, "string", title);
      assert.equal(input.default, "", title);
    }
  }
  assert.equal(nodes.request_branch.mapping.reschedule, "reschedule");
});

// Breaks if the card could show another change than the one asked for, or if a
// field other than the two dates could be written.
test("the card holds the key and only the dates that are given, built without a model", () => {
  const step = nodes.reschedule_json;
  assert.equal(step.component_type, "PluginTemplateNode");
  assert.equal(
    step.template.replace(/\{#[\s\S]*?-#\}/, ""),
    '{"naturalKey": {{ item_key|tojson }}{% if start_date %}, "startDate": {{ start_date|tojson }}{% endif %}{% if due_date %}, "dueDate": {{ due_date|tojson }}{% endif %}}',
  );
  for (const title of ["item_key", "start_date", "due_date"]) assert.ok(fed("start", title, "reschedule_json", title), title);
  assert.deepEqual(toStep("reschedule_json"), ["reschedule_item"]);
  assert.ok(fed("reschedule_json", "output", "reschedule_item", "item_json"));
  assert.equal(flow.control_flow_connections.filter((e) => e.to_node.$component_ref === "reschedule_item").length, 1);
});

// Breaks if an empty change, a malformed date or a due date before the start
// date could reach the publish card.
test("the reschedule check refuses no date, a malformed date and a due date before the start date", () => {
  const template = nodes.reschedule_check.template;
  assert.match(template, /start_date\|length == 0 and due_date\|length == 0 -%\}neither start_date nor due_date is given/);
  for (const name of ["start_date", "due_date"]) {
    assert.ok(template.includes(`${name}|length != 10 or ${name}[4] != "-" or ${name}[7] != "-"`), name);
    assert.ok(template.includes(`${name} {{ ${name}|tojson }} is not a date in the form YYYY-MM-DD`), name);
    assert.ok(fed("start", name, "reschedule_check", name), name);
  }
  assert.match(template, /due_date < start_date -%\}the due date/);
});

test("the reschedule answers rescheduled, the changed item and a summary, or refused with the reason", () => {
  for (const [from, output] of [["reschedule_outcome", "outcome"], ["reschedule_items", "items"], ["reschedule_summary", "summary"]]) {
    assert.ok(fed(from, "output", "end", output), `${from} -> ${output}`);
  }
  assert.match(nodes.reschedule_outcome.template, /\{% if error %\}failed\{% else %\}rescheduled\{% endif %\}/);
  assert.deepEqual(toStep("reschedule_refused"), ["refuse_outcome"]);
  assert.ok(fed("reschedule_refused", "output", "end", "summary"));
});
