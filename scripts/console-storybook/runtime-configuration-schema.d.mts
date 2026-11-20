// Type binding for the JavaScript module emitted by prepare-assets.ts from
// deploy/runtime/openclaw-config-schema.json.
declare const file: {
  openclaw: { commit: string };
  schema: Readonly<Record<string, unknown>>;
  uiHints: Readonly<Record<string, unknown>>;
};
export default file;
