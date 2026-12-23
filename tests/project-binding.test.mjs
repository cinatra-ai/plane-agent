// The project binding and the claimed items (cinatra#6285). A project stays on
// the template item, the tool agent and the project manager it was set up
// with: the set-up writes one binding line on every work item it creates, and
// a later set-up or read refuses a project whose items name another one. An
// item is claimed when a person other than the assignees its set-up gave it
// has taken it; the read reports that for each item.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const flow = JSON.parse(readFileSync(new URL("../cinatra/oas.json", import.meta.url), "utf8"));
const nodes = flow.$referenced_components;
const BINDING = "Cinatra project: template item <template_artifact_id>; tool agent @cinatra-ai/plane-agent;";

const fed = (from, output, to, input) => flow.data_flow_connections.some(
  (e) => e.source_node.$component_ref === from && e.source_output === output
    && e.destination_node.$component_ref === to && e.destination_input === input,
);

test("the project manager is an optional input of the flow and of its start", () => {
  for (const inputs of [flow.inputs, nodes.start.inputs]) {
    const input = inputs.find((i) => i.title === "project_manager");
    assert.ok(input, "project_manager is declared");
    assert.equal(input.type, "string");
    assert.equal(input.default, "");
  }
});

test("the set-up step and the read step are given the template item and the project manager", () => {
  for (const step of ["plan_next", "read_items"]) {
    for (const input of ["template_artifact_id", "project_manager"]) {
      assert.ok(nodes[step].inputs.some((i) => i.title === input), `${step} declares ${input}`);
      assert.ok(fed("start", input, step, input), `start ${input} -> ${step}`);
    }
  }
});

test("the set-up writes the binding line on every work item it creates", () => {
  const system = nodes.plan_next.data.system;
  assert.ok(system.includes(BINDING), "the binding line is stated");
  assert.match(system, /project manager <project_manager>; set-up assignees <ids>\./);
  assert.match(system, /always, as the last paragraph, the binding line of this project/);
});

test("the set-up refuses a project bound to another template item, tool agent or project manager", () => {
  const system = nodes.plan_next.data.system;
  assert.match(system, /Then check the binding/);
  assert.match(system, /another template item, another tool agent or another project manager, return the stop envelope/);
  assert.match(system, /a project never moves to another template item, tool or project manager/);
  // The binding is checked after the list and before a next task is picked.
  assert.ok(system.indexOf("Then check the binding") < system.indexOf("## Step 3: pick the next task"));
});

test("the set-up check holds the whole project template contract", () => {
  const system = nodes.plan_next.data.system;
  for (const rule of [
    /`id` is a stable token/,
    /`name` is a text that is not blank/,
    /`anchor.id` is a stable token/,
    /no task names itself or one task twice, and the dependencies form no cycle/,
    /`dueOffsetDays` is not less than `startOffsetDays`/,
    /two workers with the same `role` name the same `packageName` and the same `versionConstraint`/,
    /an `approval` has an `id` that is a stable token/,
    /no two entries of one task share an id/,
    /`template_artifact_id` is blank/,
  ]) assert.match(system, rule);
});

test("a read that names the template item refuses a project bound to another one", () => {
  const system = nodes.read_items.data.system;
  assert.match(system, /## Step 2: check the binding/);
  assert.match(system, /When `template_artifact_id` is not blank, every kept item must have/);
  assert.match(system, /the outcome is `refused`, `items` is `\[\]`/);
  assert.match(system, /<read \| refused \| failed>/);
});

test("the read and the set-up report say for each item whether a person claimed it", () => {
  for (const step of ["read_items", "report"]) {
    const system = nodes[step].data.system;
    assert.match(system, /An item is claimed when a person has taken it/, step);
    assert.match(system, /does not list after `set-up assignees`/, step);
    assert.match(system, /and claimed from step \d>/, step);
  }
  assert.match(nodes.read_items.data.system, /The assignees the set-up gave the item never claim it/);
});
