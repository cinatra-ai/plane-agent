// The pinned runtime renders the template texts of cinatra/oas.json in a
// restricted sandbox, and it refuses to mount a flow whose template names a
// global. A test that evaluates the templates itself does not see either, so
// this one reads every template text and refuses what the sandbox refuses.
//
// The list comes from the sandbox's code: wayflowcore 26.1.2 (the version core
// pins in docker/wayflow/Dockerfile), file
// wayflowcore/_utils/_templating_helpers.py, class RestrictedSandboxedEnvironment.
//   self.globals = {}          no global name exists (namespace, range, dict, ...)
//   is_safe_callable is False  nothing is called, so no method of a text, list or dict
//   check_is_safe_object_access, which getattr and getitem both use:
//     loop variable            index0, index, first, last, length
//     list                     an integer index in brackets
//     dict                     a key that the dict holds
//     anything else            refused, so a character index of a text is refused
// A missing key is refused before `or` or `|default` is reached, so a key is read
// only in a template that asks `"key" in x` of a value that `is mapping`.
// Slices (x[1:], x[:2]) do not go through the sandbox and pass.
//
// This reads the text only and knows no types, so it refuses every single index,
// also the one a list allows. It does not prove that a guard runs before its
// read. The proof for a release is the mount and the render in the pinned runtime.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const flow = JSON.parse(readFileSync(new URL("../cinatra/oas.json", import.meta.url), "utf8"));

const TAG = /\{#[\s\S]*?#\}|\{\{[\s\S]*?\}\}|\{%[\s\S]*?%\}/g;
const TOKEN = /"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|\d+(?:\.\d+)?|[A-Za-z_]\w*|==|!=|<=|>=|\/\/|\*\*|\S/g;
const KEYWORDS = new Set(["and", "or", "not", "in", "is", "if", "elif", "else", "for", "set"]);
const LOOP_MEMBERS = new Set(["index0", "index", "first", "last", "length"]);
const ATTRIBUTE_FILTERS = new Set(["attr", "selectattr", "rejectattr", "groupby"]);

const isName = (token) => /^[A-Za-z_]\w*$/.test(token ?? "");
const isString = (token) => /^["']/.test(token ?? "");
// A name after `|` is a filter and a name after `is` or `is not` is a test:
// their brackets hold arguments and call nothing through the sandbox.
const isFilterOrTest = (tokens, at) =>
  tokens[at - 1] === "|" || tokens[at - 1] === "is" || (tokens[at - 1] === "not" && tokens[at - 2] === "is");

function isSlice(tokens, open) {
  for (let i = open + 1, depth = 0; i < tokens.length; i += 1) {
    if (tokens[i] === "[" || tokens[i] === "(") depth += 1;
    else if (tokens[i] === ")") depth -= 1;
    else if (tokens[i] === "]") {
      if (depth === 0) return false;
      depth -= 1;
    } else if (tokens[i] === ":" && depth === 0) return true;
  }
  return false;
}

function refusals(source) {
  const found = [];
  for (const [tag] of source.matchAll(TAG)) {
    if (tag[1] === "#") continue;
    const tokens = tag.slice(2, -2).replace(/^-|-$/g, "").match(TOKEN) ?? [];
    tokens.forEach((token, i) => {
      const before = tokens[i - 1];
      const value = (isName(before) && !KEYWORDS.has(before)) || before === ")" || before === "]";
      if (token === "(" && value && !isFilterOrTest(tokens, i - 1)) found.push(`call: ${before}(`);
      if (token === "[" && (value || isString(before)) && !isSlice(tokens, i)) found.push(`index: ${before}[`);
      if (token === "." && value && isName(tokens[i + 1])) {
        const key = tokens[i + 1];
        const loop = before === "loop" && LOOP_MEMBERS.has(key);
        const guarded = source.includes(`${before} is mapping`) && source.includes(`"${key}" in ${before}`);
        if (!loop && !guarded) found.push(`key read without a guard: ${before}.${key}`);
      }
      if (token === "|" && ATTRIBUTE_FILTERS.has(tokens[i + 1])) found.push(`filter that reads a key: ${tokens[i + 1]}`);
      if (token === "attribute" && tokens[i + 1] === "=") found.push("filter that reads a key: attribute=");
    });
  }
  return found;
}

// Every text of the flow that holds a template tag, with where it stands.
function templateTexts(value, path = "flow", out = []) {
  if (typeof value === "string") {
    if (/\{\{|\{%/.test(value)) out.push([path, value]);
  } else if (value && typeof value === "object") {
    for (const [key, inner] of Object.entries(value)) templateTexts(inner, `${path}.${key}`, out);
  }
  return out;
}

test("the reader refuses each thing the sandbox refuses", () => {
  for (const [source, reason] of [
    ["{% set ns = namespace(a=false) %}", "call: namespace("],
    ["{% for i in range(3) %}{% endfor %}", "call: range("],
    ['{{ key.startswith("a") }}', "call: startswith("],
    ['{% set parts = line.split("|") %}', "call: split("],
    ["{{ line.strip() }}", "call: strip("],
    ['{{ "a".join(parts) }}', "call: join("],
    ["{{ date[0] }}", "index: date["],
    ["{% if parts[1] == key %}{% endif %}", "index: parts["],
    ["{{ error.code }}", "key read without a guard: error.code"],
    ['{{ item.startDate or "none" }}', "key read without a guard: item.startDate"],
    ['{{ item.startDate|default("none") }}', "key read without a guard: item.startDate"],
    ['{{ item["startDate"] }}', "index: item["],
    ['{{ items|selectattr("claimed")|list }}', "filter that reads a key: selectattr"],
    ['{{ items|map(attribute="title")|list }}', "filter that reads a key: attribute="],
  ]) {
    assert.ok(refusals(source).includes(reason), `${source} -> ${reason}, got ${refusals(source)}`);
  }
});

test("the reader passes what the sandbox allows", () => {
  for (const source of [
    "{{ key[prefix|length:] }}{{ key[:4]|int }}{{ key[5:7] }}",
    '{% if key|reject("in", chars)|list|length > 0 or (a and b) %}{% endif %}',
    '{% if state not in ["done", "cancelled"] %}{{ state|tojson }}{% endif %}',
    '{{ error.code if error is mapping and "code" in error else "unknown" }}',
    "{% for c in word %}{{ loop.index }}{% endfor %}",
    "{% if x is divisibleby(3) or x is not sameas(false) %}{% endif %}",
    "{{ [item]|tojson }}",
    "{# namespace() and x.split() in a comment #}{{ name }}",
  ]) {
    assert.deepEqual(refusals(source), [], source);
  }
});

test("no template of the flow holds a thing that the runtime's sandbox refuses", () => {
  const texts = templateTexts(flow);
  const nodes = Object.values(flow.$referenced_components).filter((n) => n.component_type === "PluginTemplateNode");
  assert.ok(nodes.length > 0);
  for (const node of nodes.filter((n) => /\{\{|\{%/.test(n.template))) {
    assert.ok(texts.some(([, text]) => text === node.template), `${node.id} is read`);
  }
  const refused = texts.flatMap(([path, text]) => refusals(text).map((reason) => `${path}: ${reason}`));
  assert.deepEqual(refused, []);
});
