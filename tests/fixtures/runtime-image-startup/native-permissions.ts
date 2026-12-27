import type { loadCodexClient } from "./bundled-codex.ts";
import type { parseJson, record, text } from "./wire.ts";

// Shared by historical image qualification and the current provider-policy probe.
// Named permissions and legacy sandbox mode are alternative selectors on the wire.
export async function probeNativeCodexPermissions(
  historicalCodex: boolean,
  startClient: Awaited<ReturnType<typeof loadCodexClient>>,
  parse: typeof parseJson,
  read: typeof record,
  asText: typeof text,
  peerScript: typeof probeNativeCodexPeer,
) {
  const assert: typeof import("node:assert/strict") = (await import("node:assert/strict")).default;
  const profile = ":danger-full-access";
  // A real Codex can accept thread/start yet constrain its effective sandbox. The bundled
  // Gateway client must surface that refusal before the caller can use the thread for a turn.
  const client = await startClient({
    transport: "stdio",
    commandSource: "config",
    command: "codex",
    args: ["app-server", "--listen", "stdio://"],
  });
  try {
    await client.initialize();
    const request = {
      cwd: "/tmp",
      ephemeral: true,
      approvalPolicy: "on-request",
      approvalsReviewer: "user",
    };
    const control = read(
      await client.request("thread/start", { ...request, sandbox: "read-only" }),
    );
    assert.equal(read(control.sandbox).type, "readOnly");
    await assert.rejects(
      client.request("thread/start", { ...request, permissions: profile }),
      (error) => {
        const message =
          "thread/start: Codex did not grant the requested :danger-full-access profile";
        assert.ok(error instanceof Error);
        assert.equal(
          error.message,
          historicalCodex
            ? message
            : message +
                " (comparison=sandbox-readOnly). Check native permission requirements and runtime compatibility.",
        );
        return true;
      },
    );
    if (!historicalCodex) {
      // Managed read-only requirements also refuse a workspace profile. Check the native
      // response before exposing that silently substituted thread to the Gateway caller.
      for (const [selection, source, selectors] of [
        [{ permissions: ":workspace" }, "permissions", "single"],
        [{ config: { default_permissions: ":workspace" } }, "configDefault", "single"],
        [
          { permissions: ":workspace", config: { default_permissions: ":workspace" } },
          "permissions",
          "both-equal",
        ],
        [
          { permissions: ":workspace", config: { default_permissions: ":read-only" } },
          "permissions",
          "both-different",
        ],
      ] as const) {
        await assert.rejects(
          client.request("thread/start", { ...request, ...selection }),
          (error) => {
            // The real managed read-only response has activePermissionProfile: null.
            // Exact text also excludes arbitrary profile values from the diagnostic.
            assert.ok(error instanceof Error);
            assert.equal(
              error.message,
              "thread/start: Codex did not grant the requested permission profile (requestSource=" +
                source +
                ", selectors=" +
                selectors +
                ", comparison=field-null). " +
                "Ask your workspace administrator to verify profile availability and runtime compatibility before retrying.",
            );
            return true;
          },
        );
      }
      // Malformed-peer metadata coverage through the actual bundled client, not native
      // Codex proof: preserve the real control response except for the omitted field.
      const peerSource =
        "(" +
        peerScript.toString() +
        ")(" +
        parse.toString() +
        "," +
        read.toString() +
        "," +
        asText.toString() +
        ");";
      const { activePermissionProfile: _profile, ...withoutProfile } = control;
      const startPeer = (result: unknown) =>
        startClient({
          transport: "stdio",
          commandSource: "config",
          command: process.execPath,
          args: ["-e", peerSource, JSON.stringify(result), asText(client.getServerVersion())],
        });
      const peer = await startPeer(withoutProfile);
      try {
        await peer.initialize();
        await assert.rejects(
          peer.request(
            "thread/start",
            { ...request, permissions: ":workspace" },
            { timeoutMs: 5000 },
          ),
          (error) => {
            assert.ok(error instanceof Error);
            assert.equal(
              error.message,
              "thread/start: Codex did not grant the requested permission profile " +
                "(requestSource=permissions, selectors=single, comparison=field-absent). " +
                "Ask your workspace administrator to verify profile availability and runtime compatibility before retrying.",
            );
            return true;
          },
        );
      } finally {
        await peer.closeAndWait({ exitTimeoutMs: 2000, forceKillDelayMs: 500 });
      }
      // Protocol peers exercise the real client's guard, not native permission grants.
      // Unknown peer values must never appear in diagnostics; valid grants still pass.
      const { sandbox: _sandbox, ...withoutSandbox } = control;
      for (const [result, comparison] of [
        [null, "nonobject-result"],
        [withoutSandbox, "field-absent"],
        [{ ...control, sandbox: null }, "field-null"],
        [{ ...control, sandbox: [] }, "field-not-object"],
        [{ ...control, sandbox: {} }, "type-not-string"],
        [{ ...control, sandbox: { type: "private-peer-value" } }, "type-unrecognized"],
        [{ ...control, sandbox: { type: "workspaceWrite" } }, "sandbox-workspaceWrite"],
        [{ ...control, sandbox: { type: "externalSandbox" } }, "sandbox-externalSandbox"],
        [{ ...control, sandbox: { type: "dangerFullAccess" } }, null],
      ] as const) {
        const peer = await startPeer(result);
        try {
          await peer.initialize();
          for (const method of ["thread/start", "thread/resume", "thread/fork"]) {
            const response = peer.request(
              method,
              { ...request, permissions: profile },
              { timeoutMs: 5000 },
            );
            if (comparison === null) {
              assert.deepEqual(await response, result);
            } else {
              await assert.rejects(response, (error) => {
                assert.ok(error instanceof Error);
                assert.equal(
                  error.message,
                  method +
                    ": Codex did not grant the requested :danger-full-access profile (comparison=" +
                    comparison +
                    "). Check native permission requirements and runtime compatibility.",
                );
                return true;
              });
            }
          }
        } finally {
          await peer.closeAndWait({ exitTimeoutMs: 2000, forceKillDelayMs: 500 });
        }
      }
    }
    return { control, version: asText(client.getServerVersion()) };
  } finally {
    await client.closeAndWait({ exitTimeoutMs: 2000, forceKillDelayMs: 500 });
  }
}

// The peer preserves the native control response except for the fields each
// test changes. It shares stdin/stdout framing with the packaged client.
export function probeNativeCodexPeer(
  parse: typeof parseJson,
  read: typeof record,
  asText: typeof text,
) {
  const { createInterface } = process.getBuiltinModule("node:readline");
  const result = parse(asText(process.argv[1]));
  setTimeout(() => process.exit(1), 10000).unref();
  createInterface({ input: process.stdin }).on("line", (line) => {
    const request = read(parse(line));
    if (request.id === undefined) {
      return;
    }
    if (
      !["initialize", "thread/start", "thread/resume", "thread/fork"].includes(
        asText(request.method),
      )
    ) {
      process.exit(1);
    }
    const response =
      request.method === "initialize"
        ? { userAgent: "codex-cli/" + process.argv[2], codexHome: "/home/node/.codex" }
        : result;
    process.stdout.write(JSON.stringify({ id: request.id, result: response }) + "\n");
  });
}
