// The pinned runtime renders the template texts of cinatra/oas.json in a
// restricted sandbox: wayflowcore 26.1.2 (the version core pins in
// docker/wayflow/Dockerfile), file wayflowcore/_utils/_templating_helpers.py,
// class RestrictedSandboxedEnvironment. A test that evaluates the templates
// itself does not see it.
//
// What this reads, in the template texts of the flow's nodes. The sandbox
// refuses each of these every time, so no judgement is needed:
//   - a call of a Jinja global: the sandbox holds none (`self.globals = {}`),
//     so `namespace(...)` also stops the flow from mounting;
//   - a method call on a value: `is_safe_callable` is False for everything;
//   - an index on an input that its node declares as text: a text has no
//     readable item (`check_is_safe_object_access`). Slices pass.
//
// What this does NOT read: a key that may be missing, a filter that reads a key,
// an index on any other value, an undeclared name, and types. The sandbox
// refuses some of these too. The full reading is tracked in
// cinatra-ai/cinatra#6979; the proof for a change is the mount and the render in
// the pinned runtime.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const flow = JSON.parse(readFileSync(new URL("../cinatra/oas.json", import.meta.url), "utf8"));

const TAG = /\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}/g;
const COMMENT = /\{#[\s\S]*?#\}/g;
// A text in either quote style: its content is never code.
const TEXT = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g;

function refusals(source, textInputs = []) {
  const found = [];
  for (const [tag] of source.replace(COMMENT, "").matchAll(TAG)) {
    const code = tag.replace(TEXT, '""');
    for (const [, name] of code.matchAll(/(?<![\w.|])(namespace|range|dict|lipsum|cycler|joiner)\s*\(/g)) {
      found.push(`call of a global: ${name}`);
    }
    for (const [, name] of code.matchAll(/(?<!\d)\.\s*([A-Za-z_]\w*)\s*\(/g)) found.push(`method call: ${name}`);
    for (const [, name, inside] of code.matchAll(/(?<![\w.])([A-Za-z_]\w*)\[([^[\]]*)\]/g)) {
      if (textInputs.includes(name) && !inside.includes(":")) found.push(`index on a text input: ${name}`);
    }
  }
  return found;
}

// Every text below a node that holds a template tag.
function templateTexts(value, out = []) {
  if (typeof value === "string") {
    if (/\{\{|\{%/.test(value)) out.push(value);
  } else if (value && typeof value === "object") {
    for (const inner of Object.values(value)) templateTexts(inner, out);
  }
  return out;
}

test("the reader refuses a global, a method call and an index on a text input", () => {
  for (const [source, reason] of [
    ["{% set ns = namespace(a=false) %}", "call of a global: namespace"],
    ["{% for i in range(3) %}{% endfor %}", "call of a global: range"],
    ['{{ key.startswith("a") }}', "method call: startswith"],
    ["{% set parts = key.split('|') %}", "method call: split"],
    ['{{ "a".join(parts) }}', "method call: join"],
    ["{{ key[0] }}", "index on a text input: key"],
    ['{% if key[4] != "-" %}{% endif %}', "index on a text input: key"],
  ]) {
    assert.ok(refusals(source, ["key"]).includes(reason), `${source} -> ${reason}, got ${refusals(source, ["key"])}`);
  }
});

test("the reader passes what the sandbox allows, in both quote styles", () => {
  for (const source of [
    "{{ key[prefix|length:] }}{{ key[:4]|int }}{{ key[5:7] }}",
    "{% set parts = [key] %}{{ parts[0] }}",
    "{{ error.code if error is mapping and 'code' in error else 'unknown' }}",
    '{% if key|reject("in", chars)|list|length > 0 %}{% endif %}',
    '{{ "call split( and namespace( here" }}{{ \'key.strip()\' }}',
    "{# namespace() and key.split() in a comment #}{{ key }}",
  ]) {
    assert.deepEqual(refusals(source, ["key"]), [], source);
  }
});

test("no template of a node holds a thing that the reader refuses", () => {
  const nodes = Object.entries(flow.$referenced_components);
  let read = 0;
  const refused = [];
  for (const [id, node] of nodes) {
    const textInputs = (node.inputs ?? []).filter((input) => input.type === "string").map((input) => input.title);
    const texts = templateTexts(node);
    if (node.component_type === "PluginTemplateNode" && /\{\{|\{%/.test(node.template)) assert.ok(texts.includes(node.template), `${id} is read`);
    read += texts.length;
    refused.push(...texts.flatMap((text) => refusals(text, textInputs).map((reason) => `${id}: ${reason}`)));
  }
  assert.ok(read > 0);
  assert.deepEqual(refused, []);
});
