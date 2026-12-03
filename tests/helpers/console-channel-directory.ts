import assert from "node:assert/strict";
import type { Static } from "typebox";
import { Check } from "typebox/value";
import {
  ChannelDirectoryLookupBody,
  ChannelDirectoryLookupResponse,
} from "../../packages/contracts/src/index.ts";

type Hydration = Extract<ChannelDirectoryLookupBody, { ids: string[] }>;
// Let callers read either search or hydration fields without adding keys to the captured body.
export type LookupBody =
  | (Hydration & { query?: never; cursor?: never })
  | (Exclude<ChannelDirectoryLookupBody, Hydration> & { ids?: never });
export type DirectoryData = Static<typeof ChannelDirectoryLookupResponse>["data"];

export function lookupBody(value: unknown): LookupBody {
  assert.ok(Check(ChannelDirectoryLookupBody, value), "Invalid channel directory lookup request");
  return value;
}

export const directoryMeta = () => ({ requestId: `req_${crypto.randomUUID()}` });

export function directoryResponse(data: DirectoryData, meta = directoryMeta()) {
  const json = { data, meta };
  assert.ok(
    Check(ChannelDirectoryLookupResponse, json),
    "Invalid channel directory lookup response",
  );
  return { status: 200, json };
}
