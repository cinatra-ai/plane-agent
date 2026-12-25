// A narrow check: the text of the flow holds neither of the two calls that
// stopped this agent from starting. The pinned runtime's template sandbox holds
// no `namespace` and allows no call.
//
// A template can break the start in other ways, and this does not see them. That
// belongs to the shared start check, cinatra issue 6979.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

test("the text of cinatra/oas.json contains neither `namespace(` nor `.startswith(`", () => {
  const text = readFileSync(new URL("../cinatra/oas.json", import.meta.url), "utf8");
  for (const call of ["namespace(", ".startswith("]) assert.ok(!text.includes(call), call);
});
