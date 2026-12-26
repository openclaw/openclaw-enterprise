import type { TemplateDraft } from "./connection-template-draft.mjs";

export type SetupLink = {
  label: string;
  hint: string;
  url: string;
  copyScopes?: boolean;
  serverParameter?: {
    name: string;
    valuesByServer: Readonly<Record<string, readonly string[]>>;
  };
};

// Generated from the bundled plugin packages by console-assets.ts.
declare const examples: readonly {
  pluginId: string;
  draft: TemplateDraft;
  setupLinks?: readonly SetupLink[];
}[];
export default examples;
