// The comment and close requests of the Plane agent (cinatra#6285): each write
// is a flow step without a model whose arguments are the released card values,
// behind a key check that runs before the card; no model step is offered a
// write tool.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const flow = JSON.parse(readFileSync(new URL("../cinatra/oas.json", import.meta.url), "utf8"));
const nodes = flow.$referenced_components;
const WRITE_TOOLS = ["plane_work_item_create", "plane_work_item_comment_add", "plane_work_item_close"];

const isModelStep = (node) => typeof node.url === "string" && node.url.endsWith("/api/llm-bridge");
const toStep = (from, branch) =>
  flow.control_flow_connections
    .filter((e) => e.from_node.$component_ref === from && (branch === undefined || e.from_branch === branch))
    .map((e) => e.to_node.$component_ref);

for (const [stepId, tool, args] of [
  ["comment_item", "plane_work_item_comment_add", { naturalKey: "{{ item_key }}", body: "{{ comment }}" }],
  ["close_item", "plane_work_item_close", { naturalKey: "{{ item_key }}", status: "{{ close_as }}" }],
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
    assert.match(template, /item_key\[:prefix\|length\] == prefix/);
    assert.match(template, /set id_chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789\._-"/);
    assert.match(template, /task_id\|reject\("in", id_chars\)\|list\|length > 0/);
  });
}
