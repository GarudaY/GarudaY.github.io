const formulaStart = /^[\p{Z}\p{Cc}\p{Cf}]*[=+\-@＝＋－＠]/u;
const controlStart = /^[\p{Cc}\p{Cf}]/u;

export function encodeOperationsCsvCell(value: unknown) {
  let text = value == null ? "" : String(value);
  // Use visible text rather than a quote or whitespace a spreadsheet can strip.
  if (typeof value === "string" && (formulaStart.test(text) || controlStart.test(text))) {
    text = "[text] " + text;
  }
  return '"' + text.replaceAll('"', '""') + '"';
}
