// The project binding and the claimed items (cinatra#6285). A project stays on
// the template item, the tool agent and the project manager it was set up
// with. The binding is ONE work item of the project, keyed
// `<project_ref>/:binding` (a key no task can have: a task id never holds a
// colon), whose body is exactly one binding line. The set-up creates it before
// any task item; the connector's create is per key once (an existing key is
// returned unchanged, created false), so of two set-ups racing on one project
// the first create wins and the other finds that binding and stops. A read that
// names the template item refuses a project bound to another one. An item is
// claimed when a person other than the assignees its set-up gave it has taken
// it; the set-up records those assignees as the last line of each task item.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const flow = JSON.parse(readFileSync(new URL("../cinatra/oas.json", import.meta.url), "utf8"));
const nodes = flow.$referenced_components;
const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const BINDING_KEY = "`<project_ref>/:binding`";
const LINE = "Cinatra project: template item <template_artifact_id>; tool agent @cinatra-ai/plane-agent; project manager <project manager>.";
const ASSIGNEES_LINE = "Cinatra set-up assignees: <ids>.";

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

test("an omitted project manager is written as words no package name can be", () => {
  for (const step of ["plan_next", "read_items"]) {
    const system = nodes[step].data.system;
    assert.match(system, /`<project manager>` is `project_manager`, or the words `not named` when it is blank; a package name holds no space, so it is never these words/, step);
    assert.ok(!/`none` when it is blank/.test(system), `${step} writes an omitted project manager as none`);
  }
});

test("the binding is one work item with a key no task can have, and its body is exactly the binding line", () => {
  const system = nodes.plan_next.data.system;
  assert.ok(system.includes(BINDING_KEY), "the binding item's key is stated");
  assert.ok(system.includes(LINE), "the binding line is stated");
  assert.match(system, /its `body` is exactly the binding line and nothing else/);
  // A task id starts with a letter or a digit, so it can never be ":binding".
  assert.match(system, /A task id never starts with `:`/);
});

test("the set-up creates the binding item before any task item, and stops when the binding is another one", () => {
  const system = nodes.plan_next.data.system;
  const bindingStep = system.indexOf("## Step 3: the binding");
  const pickStep = system.indexOf("## Step 4: pick the next task");
  assert.ok(bindingStep > 0 && pickStep > bindingStep, "the binding comes before the next task");
  assert.match(system, /There is no item with the key `<project_ref>\/:binding`: when another item of the project exists, return the stop envelope/);
  assert.match(system, /otherwise the next item is the binding item: return the create envelope with it/);
  assert.match(system, /its `body` is not exactly this request's binding line, return the stop envelope/);
  assert.match(system, /a project never moves to another template item, tool or project manager/);
});

test("of two set-ups racing on one project, the first create of the binding item wins", () => {
  const system = nodes.plan_next.data.system;
  assert.match(system, /The create of a key that exists writes nothing and answers the existing item/);
  assert.match(system, /the run comes back to this step, finds the binding of the set-up that won, and stops/);
  // The connector serializes creates of one key inside one process only: the stated limit.
  assert.match(nodes.create_item.metadata.cinatra.description, /two Cinatra processes that create the same binding key at the same moment can both write it/);
  assert.match(readme, /two Cinatra processes that create the same binding key at the same moment can both write it/);
});

test("a template that carries a binding or an assignees line in a task is refused, so no copied line can exist", () => {
  const system = nodes.plan_next.data.system;
  assert.match(system, /a task's `title` or `body` holds the text `Cinatra project:` or `Cinatra set-up assignees:`/);
});

test("every task item ends with its set-up assignees line, in that one place", () => {
  const system = nodes.plan_next.data.system;
  assert.ok(system.includes(ASSIGNEES_LINE), "the assignees line is stated");
  assert.match(system, /always, as the last paragraph, the line `Cinatra set-up assignees: <ids>\.`/);
});

test("the set-up check holds the whole project template contract", () => {
  const system = nodes.plan_next.data.system;
  for (const rule of [
    /whose `formatVersion` is exactly `cinatra\.ai\/project-template@1`/,
    /whose `tasks` list is not empty/,
    /`id` is a stable token/,
    /`name` is a text that is not blank/,
    /`anchor\.id` is a stable token/,
    /`dependsOn` is a list, `schedule` is an object, `worker` is an object, `approval` is an object and `acceptance` is a list/,
    /no task names itself or one task twice, and the dependencies form no cycle/,
    /`dueOffsetDays` is not less than `startOffsetDays`/,
    /two workers with the same `role` name the same `packageName` and the same `versionConstraint`/,
    /no two tasks share an approval id/,
    /no two entries of one task share an id/,
    /`template_artifact_id` is blank/,
  ]) assert.match(system, rule);
});

test("a read that names the template item refuses a project bound to another one, and never reports the binding item", () => {
  const system = nodes.read_items.data.system;
  assert.match(system, /## Step 2: check the binding/);
  assert.match(system, /When `template_artifact_id` is not blank, the project must have the item `<project_ref>\/:binding` and its `body` must be exactly the line/);
  assert.match(system, /the outcome is `refused`, `items` is `\[\]`/);
  assert.match(system, /<read \| refused \| failed>/);
  for (const step of ["read_items", "report"]) {
    assert.match(nodes[step].data.system, /Leave the item `<project_ref>\/:binding` out of `items`/, step);
  }
});

test("the read and the set-up report say for each item whether a person claimed it, from the item's last line only", () => {
  for (const step of ["read_items", "report"]) {
    const system = nodes[step].data.system;
    assert.match(system, /An item is claimed when a person has taken it/, step);
    assert.match(system, /the last line of its `body`/, step);
    assert.match(system, /and claimed from step \d>/, step);
  }
  assert.match(nodes.read_items.data.system, /The assignees the set-up gave the item never claim it/);
});
