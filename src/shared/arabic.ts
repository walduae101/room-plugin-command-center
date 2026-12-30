// Cloudroom's build writes every Arabic letter of a normal string as \uXXXX, which makes the app bundle about a
// sixth larger. It copies the text of a tagged template as it is, so Arabic texts of the app are written as
// arabic`...`. The result is the same string.
export function arabic(parts: TemplateStringsArray, ...values: unknown[]): string {
  let text = parts[0] ?? "";
  for (let i = 0; i < values.length; i += 1) text += String(values[i]) + (parts[i + 1] ?? "");
  return text;
}
