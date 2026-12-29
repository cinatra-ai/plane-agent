// The comment, reschedule and close requests of the Plane agent (cinatra#6285): each write
// is a flow step without a model whose arguments are the released card values,
// behind a key check that runs before the card.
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
  ["schedule_create", "plane_work_item_create", { itemJson: "{{ item_json }}" }],
  ["schedule_close", "plane_work_item_close", { naturalKey: "{{ item_key }}", status: "{{ close_as }}" }],
]) {
  test(`${stepId} calls ${tool} without a model, with the released values as its only arguments`, () => {
    const step = nodes[stepId];
    assert.ok(step, "the flow has this step");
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
    // The reschedule card has one row more, which is shown only: the dates now and after.
    const rowInputs = meta.publishRows.map((row) => row.input).sort();
    const argInputs = Object.values(args).map((v) => v.replace(/[{} ]/g, "")).sort();
    const shownOnly = stepId === "reschedule_item" ? ["date_change"] : [];
    assert.deepEqual(rowInputs, [...argInputs, ...shownOnly].sort());
    for (const row of meta.publishRows) assert.equal(row.kind ?? "text", "text");
  });
}

test("no model step lists a Plane write tool in its metadata", () => {
  for (const [id, node] of Object.entries(nodes)) {
    if (!isModelStep(node)) continue;
    const tools = node.metadata?.cinatra?.tools ?? [];
    for (const tool of WRITE_TOOLS) assert.ok(!tools.includes(tool), `${id} lists ${tool}`);
  }
});

for (const [check, gate, write] of [
  ["comment_check", "comment_gate", "comment_item"],
  ["close_check", "close_gate", "close_item"],
  ["reschedule_check", "reschedule_gate", "reschedule_read"],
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

const fed = (from, output, to, input) => flow.data_flow_connections.some(
  (e) => e.source_node.$component_ref === from && e.source_output === output
    && e.destination_node.$component_ref === to && e.destination_input === input,
);

// The data edges into a step, each as "input from step.output".
const feeds = (to) => flow.data_flow_connections
  .filter((e) => e.destination_node.$component_ref === to)
  .map((e) => `${e.destination_input} from ${e.source_node.$component_ref}.${e.source_output}`)
  .sort();

// Breaks if the success of a comment or a close could rest on anything but the write step's own answer.
test("a comment and a close answer from what their write step read", () => {
  assert.deepEqual(nodes.comment_item.outputs.map((o) => o.title), ["naturalKey", "comment", "error"]);
  assert.deepEqual(feeds("comment_outcome"), [
    "added_comment from comment_item.comment",
    "error from comment_item.error",
    "item_key from start.item_key",
    "natural_key from comment_item.naturalKey",
  ]);
  assert.deepEqual(feeds("comment_summary"), ["error from comment_item.error", "item_key from start.item_key", "verdict from comment_outcome.output"]);
  assert.deepEqual(feeds("close_outcome"), [
    "close_as from start.close_as",
    "error from close_item.error",
    "item from close_item.item",
    "item_key from start.item_key",
  ]);
  assert.deepEqual(feeds("close_items"), ["close_as from start.close_as", "item_key from start.item_key", "verdict from close_outcome.output"]);
  assert.deepEqual(feeds("close_summary"), [
    "close_as from start.close_as",
    "error from close_item.error",
    "item_key from start.item_key",
    "verdict from close_outcome.output",
  ]);
});

// Breaks if the set-up could say something from the answer of its create step, which nothing reads.
test("the set-up answers from the report step's own read, not from the create step's answer", () => {
  assert.deepEqual(nodes.create_item.outputs, []);
  assert.deepEqual(feeds("end").filter((e) => e.startsWith("outcome from report.") || e.startsWith("items from report.") || e.startsWith("summary from report.")), [
    "items from report.items",
    "outcome from report.outcome",
    "summary from report.summary",
  ]);
  assert.deepEqual(toStep("create_item"), ["plan_next"]);
});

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
    '{"naturalKey": {{ item_key|tojson }}{% if start_date|trim|length > 0 %}, "startDate": {{ start_date|tojson }}{% endif %}{% if due_date|trim|length > 0 %}, "dueDate": {{ due_date|tojson }}{% endif %}}',
  );
  for (const title of ["item_key", "start_date", "due_date"]) assert.ok(fed("start", title, "reschedule_json", title), title);
  assert.deepEqual(toStep("reschedule_json"), ["reschedule_item"]);
  assert.ok(fed("reschedule_json", "output", "reschedule_item", "item_json"));
  assert.equal(flow.control_flow_connections.filter((e) => e.to_node.$component_ref === "reschedule_item").length, 1);
});

// Breaks if the card can be reached without the check, the read of the present
// dates and the check of the resulting pair. What the templates compute on this
// road is tested in read-request.test.mjs, which renders them.
test("the card is reached only through the check, the read and the date check", () => {
  for (const [from, branch, to] of [
    ["reschedule_check", undefined, "reschedule_gate"],
    ["reschedule_gate", "ok", "reschedule_read"],
    ["reschedule_read", undefined, "reschedule_read_gate"],
    ["reschedule_read_gate", "ok", "reschedule_present"],
    ["reschedule_read_gate", "default", "reschedule_unread"],
    ["reschedule_present", undefined, "reschedule_plan"],
    ["reschedule_plan", undefined, "reschedule_plan_gate"],
    ["reschedule_plan_gate", "ok", "reschedule_dates"],
    ["reschedule_plan_gate", "default", "reschedule_plan_refused"],
    ["reschedule_dates", undefined, "reschedule_json"],
    ["reschedule_json", undefined, "reschedule_item"],
  ]) {
    assert.deepEqual(toStep(from, branch), [to], `${from} ${branch ?? ""}`);
  }
  for (const id of ["reschedule_gate", "reschedule_read", "reschedule_read_gate", "reschedule_present", "reschedule_plan", "reschedule_plan_gate", "reschedule_dates", "reschedule_json", "reschedule_item"]) {
    assert.equal(flow.control_flow_connections.filter((e) => e.to_node.$component_ref === id).length, 1, id);
  }
  assert.deepEqual(nodes.reschedule_read_gate.mapping, { read: "ok" });
  assert.deepEqual(nodes.reschedule_plan_gate.mapping, { ok: "ok" });
  for (const name of ["start_date", "due_date"]) {
    for (const step of ["reschedule_check", "reschedule_plan", "reschedule_dates"]) {
      assert.ok(fed("start", name, step, name), `${step} ${name}`);
    }
  }
  // Nothing else feeds a gate or the date check: each value comes from its one source.
  assert.deepEqual(feeds("reschedule_gate"), ["check from reschedule_check.output"]);
  assert.deepEqual(feeds("reschedule_read_gate"), ["check from reschedule_read.outcome"]);
  assert.deepEqual(feeds("reschedule_present"), [
    "found from reschedule_read.found",
    "item_key from start.item_key",
    "key from reschedule_read.key",
    "present_due from reschedule_read.present_due",
    "present_start from reschedule_read.present_start",
  ]);
  assert.deepEqual(feeds("reschedule_plan"), [
    "due_date from start.due_date",
    "item_key from start.item_key",
    "present from reschedule_present.output",
    "start_date from start.start_date",
  ]);
  assert.deepEqual(feeds("reschedule_plan_gate"), ["check from reschedule_plan.output"]);
  assert.ok(fed("reschedule_present", "output", "reschedule_dates", "present"));
  assert.ok(fed("reschedule_dates", "output", "reschedule_item", "date_change"));
});

test("the read before a change of dates names the list tool in its metadata and shows no card", () => {
  const step = nodes.reschedule_read;
  assert.ok(isModelStep(step));
  assert.deepEqual(step.metadata.cinatra.tools, ["plane_work_items_list"]);
  assert.equal(step.metadata.cinatra.riskClass, "read_only");
  assert.equal(step.metadata.cinatra.publishes, false);
  assert.ok(step.data.cinatra_llm?.preferredProvider);
  assert.match(step.data.system, /Call `plane_work_items_list` exactly once, with no arguments/);
  assert.match(step.data.system, /the number of items whose `naturalKey` is exactly `item_key`/);
  assert.match(step.data.user, /\{\{ project_ref \}\}/);
  assert.match(step.data.user, /\{\{ item_key \}\}/);
  assert.deepEqual(step.inputs.map((i) => i.title), ["project_ref", "item_key"]);
  assert.deepEqual(step.outputs.map((o) => o.title), ["outcome", "found", "key", "present_start", "present_due", "note"]);
  assert.deepEqual(feeds("reschedule_read"), ["item_key from start.item_key", "project_ref from start.project_ref"]);
});

test("the reschedule answers rescheduled, the changed item and a summary, refused or failed with the reason", () => {
  assert.deepEqual(feeds("reschedule_outcome"), [
    "due_date from start.due_date",
    "error from reschedule_item.error",
    "item from reschedule_item.item",
    "item_key from start.item_key",
    "start_date from start.start_date",
  ]);
  assert.deepEqual(feeds("reschedule_items"), ["item_json from reschedule_json.output", "verdict from reschedule_outcome.output"]);
  assert.deepEqual(feeds("reschedule_summary"), [
    "due_date from start.due_date",
    "error from reschedule_item.error",
    "item_key from start.item_key",
    "start_date from start.start_date",
    "verdict from reschedule_outcome.output",
  ]);
  for (const [from, output] of [["reschedule_outcome", "outcome"], ["reschedule_items", "items"], ["reschedule_summary", "summary"]]) {
    assert.ok(fed(from, "output", "end", output), `${from} -> ${output}`);
  }
  for (const step of ["reschedule_refused", "reschedule_plan_refused"]) {
    assert.deepEqual(toStep(step), ["refuse_outcome"]);
    assert.ok(fed(step, "output", "end", "summary"), step);
  }
  assert.deepEqual(toStep("reschedule_unread"), ["reschedule_unread_outcome"]);
  assert.deepEqual(toStep("reschedule_unread_outcome"), ["end"]);
  assert.ok(fed("reschedule_unread", "output", "end", "summary"));
  assert.ok(fed("reschedule_unread_outcome", "output", "end", "outcome"));
});

test("schedule is a request with the fields of one schedule, at the start and in the flow's inputs", () => {
  for (const inputs of [flow.inputs, nodes.start.inputs]) {
    assert.ok(inputs.find((i) => i.title === "request").json_schema.enum.includes("schedule"));
    for (const title of ["schedule_id", "agent", "start_at", "repetition", "time_zone"]) {
      const input = inputs.find((i) => i.title === title);
      assert.deepEqual([input?.type, input?.default], ["string", ""], title);
    }
    assert.deepEqual(inputs.find((i) => i.title === "state").json_schema.enum, ["active", "paused", "ended"]);
    for (const title of ["agent", "start_at", "repetition", "time_zone"]) {
      assert.match(inputs.find((i) => i.title === title).description, / Not needed when state is ended\.$/, title);
    }
  }
});

// Breaks if a schedule could be written without its check, or if a step is fed from a wrong output.
test("a schedule is written only behind its check, one write per run, and every step has its own sources", () => {
  const steps = [
    ["request_branch", "schedule", "schedule_start"],
    ["schedule_start", undefined, "schedule_check"],
    ["schedule_check", undefined, "schedule_key"],
    ["schedule_key", undefined, "schedule_title"],
    ["schedule_title", undefined, "schedule_text"],
    ["schedule_text", undefined, "schedule_json"],
    ["schedule_json", undefined, "schedule_gate"],
    ["schedule_gate", "default", "schedule_refused"],
    ["schedule_refused", undefined, "refuse_outcome"],
    ["schedule_gate", "create", "schedule_create"],
    ["schedule_create", undefined, "schedule_outcome"],
    ["schedule_gate", "close", "schedule_close"],
    ["schedule_close", undefined, "schedule_outcome"],
    ["schedule_outcome", undefined, "schedule_items"],
    ["schedule_items", undefined, "schedule_summary"],
    ["schedule_summary", undefined, "end"],
  ];
  for (const [from, branch, to] of steps) assert.deepEqual(toStep(from, branch), [to], `${from} ${branch ?? ""}`);
  // No other way leads into a step of this road or out of it.
  const ofRoad = (id) => id.startsWith("schedule_");
  assert.deepEqual(
    flow.control_flow_connections
      .map((e) => [e.from_node.$component_ref, e.to_node.$component_ref])
      .filter(([from, to]) => ofRoad(from) || ofRoad(to)).map(String).sort(),
    steps.map(([from, , to]) => String([from, to])).sort(),
  );
  const run = "cinatra_run_id from start.cinatra_run_id";
  const key = "item_key from schedule_key.output";
  const day = "start_at from schedule_start.output";
  const own = (...names) => names.map((name) => `${name} from start.${name}`);
  const written = (name) => ["schedule_close", "schedule_create"].map((step) => `${name} from ${step}.${name}`);
  const sources = {
    schedule_start: own("start_at"),
    schedule_check: [...own("project_ref", "schedule_id", "agent", "repetition", "time_zone", "state", "close_as"), day],
    schedule_gate: ["check from schedule_check.output"],
    schedule_key: own("project_ref", "schedule_id"),
    schedule_title: own("agent"),
    schedule_text: [...own("repetition", "time_zone"), day],
    schedule_json: [key, day, "wanted_title from schedule_title.output", "wanted_text from schedule_text.output"],
    schedule_create: [run, "item_json from schedule_json.output"],
    schedule_close: [run, key, ...own("close_as")],
    schedule_outcome: [
      "plan from schedule_check.output", "created from schedule_create.created", ...written("item"), ...written("error"),
      key, day, "wanted_title from schedule_title.output", "wanted_text from schedule_text.output", ...own("close_as"),
    ],
    schedule_items: ["verdict from schedule_outcome.output", "item_json from schedule_json.output", key, ...own("close_as")],
    schedule_summary: ["plan from schedule_check.output", "created from schedule_create.created", "verdict from schedule_outcome.output", ...written("item"), ...written("error"), key, ...own("close_as")],
    schedule_refused: ["reason from schedule_check.output"],
  };
  assert.deepEqual(Object.keys(nodes).filter(ofRoad).sort(), Object.keys(sources).sort());
  for (const [id, expected] of Object.entries(sources)) {
    assert.deepEqual(feeds(id), expected.sort(), id);
    assert.deepEqual([...new Set(expected.map((f) => f.split(" ")[0]))].sort(), nodes[id].inputs.map((i) => i.title).sort(), `${id}: every input has a source`);
  }
  for (const [from, output] of [["schedule_outcome", "outcome"], ["schedule_items", "items"], ["schedule_summary", "summary"], ["schedule_refused", "summary"]]) {
    assert.ok(fed(from, "output", "end", output), `${from} -> ${output}`);
  }
});

// Breaks if this request could change an item that is there, or rest on what a model read.
test("the schedule request has no model step and no change of an item", () => {
  const road = Object.keys(nodes).filter((id) => id.startsWith("schedule_"));
  assert.ok(road.length > 0);
  assert.deepEqual(road.filter((id) => isModelStep(nodes[id])), []);
  assert.deepEqual(road.map((id) => nodes[id].data?.tool).filter(Boolean).sort(), ["plane_work_item_close", "plane_work_item_create"]);
});

test("a schedule's work item is no task: it is not reported and does not count as an earlier set-up", () => {
  for (const step of ["read_items", "report"]) {
    assert.match(nodes[step].data.system, /Leave every item whose key starts with `<project_ref>\/schedule:` out of `items` too: it shows a schedule, not a task\./, step);
  }
  assert.match(nodes.plan_next.data.system, /an item whose key starts with `<project_ref>\/schedule:` shows a schedule and does not count here/);
});
