import { templateDraftProblem, type TemplateDraft } from "./connection-template-draft.mjs";
import {
  button,
  element,
  field,
  jsonObjectDiagnostic,
  revealEditorError,
  setFieldError,
} from "./dom.mjs";

export function templateImport(
  onUse: (draft: TemplateDraft) => string | undefined,
  onCancel: () => void,
): HTMLElement {
  const file = element("input", { type: "file", accept: ".json,application/json" });
  const editor = element("textarea", {
    id: "template-json",
    rows: 10,
    spellcheck: false,
    autocomplete: "off",
  });
  const use = button(
    "Use JSON",
    () => {
      const parsed = jsonObjectDiagnostic(editor.value);
      let error = parsed.kind === "valid" ? templateDraftProblem(parsed.value) : parsed.message;
      if (parsed.kind === "valid" && !error) {
        error = onUse(parsed.value as TemplateDraft);
        if (!error) {
          return;
        }
      }
      setFieldError(editor, error);
      editor.focus();
      if (parsed.kind === "invalid-json" && parsed.offset !== undefined) {
        editor.setSelectionRange(parsed.offset, parsed.offset);
      }
      revealEditorError(editor);
    },
    { tone: "primary" },
  );
  editor.addEventListener("input", () => {
    file.value = "";
    setFieldError(editor, "");
    setFieldError(file, "");
  });
  file.addEventListener("change", async () => {
    const selected = file.files?.[0];
    if (!selected) {
      return;
    }
    setFieldError(file, "");
    use.disabled = editor.disabled = file.disabled = true;
    try {
      editor.value = await selected.text();
      setFieldError(editor, "");
    } catch {
      editor.value = "";
      setFieldError(file, "Could not read this file. Choose another file or paste the JSON.");
    } finally {
      use.disabled = editor.disabled = file.disabled = false;
    }
  });
  return element(
    "div",
    { className: "stack" },
    field({
      label: "JSON file",
      control: file,
      help: "Choose a file or paste a template below. Leave out secrets and namespaceId.",
    }),
    field({
      label: "Template JSON",
      control: editor,
      help: "Review the settings and choose availability before saving.",
    }),
    element("div", { className: "form-actions" }, button("Cancel", onCancel), use),
  );
}
