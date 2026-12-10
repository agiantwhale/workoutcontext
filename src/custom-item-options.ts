// Normalize select-field options in a custom item body.
//
// Intervals' ActivityInputField options are objects
// {text: string, value: number} (value is a float; verified live
// Dec 10, 2026 — label/name keys are silently dropped). Assistants
// naturally send plain strings (["Powerfin", "Barefoot"]) or
// {value: "Powerfin"} / {label: "Powerfin"}, all of which Intervals
// rejects with a raw Jackson deserialization 422. The intent is
// unambiguous, so rewrite those forms to {text, value} with value
// defaulting to the 1-based position. Already-correct options pass
// through untouched. Pure module: no imports.

type Rec = Record<string, unknown>;

function isRec(v: unknown): v is Rec {
  return v !== null && typeof v === "object" && !Array.isArray(v);
}

export function normalizeSelectOptions(options: unknown): unknown {
  if (!Array.isArray(options)) return options;
  return options.map((opt, i) => {
    const position = i + 1;
    if (typeof opt === "string") return { text: opt, value: position };
    if (!isRec(opt)) return opt;
    const out: Rec = { ...opt };
    // label/name are dropped by Intervals; text is the display string.
    if (out.text === undefined) {
      if (typeof out.label === "string") out.text = out.label;
      else if (typeof out.name === "string") out.text = out.name;
    }
    delete out.label;
    delete out.name;
    // A string value with no text is the display string, not a value.
    if (typeof out.value === "string") {
      if (out.text === undefined) out.text = out.value;
      delete out.value;
    }
    if (out.value === undefined && out.text !== undefined) {
      out.value = position;
    }
    return out;
  });
}

export function normalizeCustomItemBody<T>(body: T): T {
  if (!isRec(body)) return body;
  const content = body.content;
  if (!isRec(content) || !Array.isArray(content.options)) return body;
  return {
    ...body,
    content: { ...content, options: normalizeSelectOptions(content.options) },
  };
}
