import { Type } from "typebox";
import { oauthScopeTokenPattern } from "../connections.ts";

export const HttpsUrl = Type.String({ maxLength: 2048, pattern: "^https://[^\\s/]" });
export const OAuthScope = Type.String({
  minLength: 1,
  maxLength: 512,
  pattern: oauthScopeTokenPattern.source,
});
