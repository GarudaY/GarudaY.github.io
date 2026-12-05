import assert from "node:assert/strict";
import test from "node:test";
import { encodeOperationsCsvCell } from "../src/server/operations-csv.ts";

test("formula-like and control-prefixed applicant text is exported with a visible text marker", () => {
  for (const value of [
    "=2+2", "+49", "-2", "@label", "  =2", "＝2", "＋2", "－2", "＠label",
    "\u00a0+49", "\ufeffordinary text", "\tordinary text", "\r\nline",
  ]) {
    assert.equal(encodeOperationsCsvCell(value), '"[text] ' + value + '"');
  }
});

test("CSV preserves ordinary names, numeric fields, and punctuation within one quoted cell", () => {
  assert.equal(encodeOperationsCsvCell(-2), '"-2"');
  assert.equal(encodeOperationsCsvCell(null), '""');
  assert.equal(encodeOperationsCsvCell("Олена, Köln"), '"Олена, Köln"');
  assert.equal(encodeOperationsCsvCell('Київ; "Nord"\\West\r\nweiter'), '"Київ; ""Nord""\\West\r\nweiter"');
});
