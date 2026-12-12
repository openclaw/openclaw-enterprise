import assert from "node:assert/strict";
import { waitFor } from "./wait-for.ts";

// The queue can be empty before the worker enqueues its batch. Once a matching
// event is visible, drain the rest so an exact count includes any duplicates.
export async function waitForAuditRows<T>(
  drain: () => Promise<void>,
  description: string,
  read: () => Promise<T | undefined>,
): Promise<T> {
  await waitFor(description, read);
  await drain();
  const result = await read();
  assert.ok(result !== undefined, `Missing ${description} after audit delivery`);
  return result;
}
