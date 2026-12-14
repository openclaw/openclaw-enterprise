import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { waitFor } from "./wait-for.ts";

type Route = {
  metadata: { uid: string; resourceVersion: string; finalizers?: string[] };
};

type TestOp = { op: "test"; path: string; value: string };
type AddOp = { op: "add"; path: "/metadata/finalizers"; value: string[] };
type RemoveOp = { op: "remove"; path: string };
type Patch = TestOp | AddOp | RemoveOp;

export async function withPreviewRouteHold(
  read: () => Promise<Route>,
  patch: (operations: Patch[]) => Promise<unknown>,
  verify: () => Promise<void>,
) {
  const { metadata: original } = await read();
  assert.ok(original.uid && original.resourceVersion);
  const hold = `tests.openclaw.dev/hold-preview-${randomUUID()}`;
  assert.ok(!original.finalizers?.includes(hold));
  const sameRoute: Patch = { op: "test", path: "/metadata/uid", value: original.uid };
  let acknowledged = false;

  async function release() {
    const index = await waitFor(
      `the preview finalizer add to settle on route ${original.uid}`,
      async () => {
        const { metadata } = await read();
        const position = metadata.finalizers?.indexOf(hold) ?? -1;
        if (metadata.uid === original.uid && position >= 0) {
          return position;
        }
        assert.ok(!acknowledged, "The acknowledged preview hold disappeared");
        // A lost reply can precede the write. Only a new UID or version rules out
        // the original conditional add when our marker is absent.
        assert.ok(metadata.uid && metadata.resourceVersion);
        return metadata.uid !== original.uid ||
          metadata.resourceVersion !== original.resourceVersion
          ? null
          : undefined;
      },
      { intervalMs: 250, timeoutMs: 5_000 },
    );
    if (index !== null) {
      const path = `/metadata/finalizers/${index}`;
      await patch([sameRoute, { op: "test", path, value: hold }, { op: "remove", path }]);
    }
  }

  try {
    await patch([
      sameRoute,
      { op: "test", path: "/metadata/resourceVersion", value: original.resourceVersion },
      { op: "add", path: "/metadata/finalizers", value: [...(original.finalizers ?? []), hold] },
    ]);
    acknowledged = true;
    await verify();
  } catch (error) {
    try {
      await release();
    } catch {
      // Keep the original transport or stop failure visible to the test reporter.
      process.stderr.write(
        `Could not confirm removal of ${hold} from HTTPRoute ${original.uid}.\n`,
      );
    }
    throw error;
  }
  await release();
}
