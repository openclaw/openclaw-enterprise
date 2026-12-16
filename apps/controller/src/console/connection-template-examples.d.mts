import type { TemplateDraft } from "./connection-template-draft.mjs";

// Generated from the bundled plugin packages by console-assets.ts.
declare const examples: readonly {
  pluginId: string;
  draft: TemplateDraft;
  setupLink?: {
    label: string;
    hint: string;
    url: string;
    parameter: string;
    valuesByServer: Readonly<Record<string, readonly string[]>>;
  };
}[];
export default examples;
