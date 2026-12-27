import type { bundledExport, loadCodexClient, loadCodexConfig } from "./bundled-codex.ts";
import type { probeNativeCodexPermissions, probeNativeCodexPeer } from "./native-permissions.ts";
import type { list, parseJson, record, text } from "./wire.ts";

export async function probeOpenShellPolicy(
  historicalCodex: boolean,
  load: typeof bundledExport,
  loadClient: typeof loadCodexClient,
  loadConfig: typeof loadCodexConfig,
  asList: typeof list,
  parse: typeof parseJson,
  read: typeof record,
  asText: typeof text,
  peerScript: typeof probeOpenShellPeer,
  nativeProbe: typeof probeNativeCodexPermissions,
  nativePeer: typeof probeNativeCodexPeer,
) {
  const assert: typeof import("node:assert/strict") = (await import("node:assert/strict")).default;
  const { mkdtempSync, readFileSync, rmSync } = await import("node:fs");
  const resolve = await loadConfig(load, read);
  const threadPermissions = await load("thread-requests", "codexThreadSandboxOrPermissions");
  const startKey = historicalCodex
    ? undefined
    : await load("config-options", "codexAppServerStartOptionsKey");
  const buildTurn = await load("dynamic-tools", "buildTurnStartParams");
  const startClient = await loadClient(load, read);
  const external = { type: "externalSandbox", networkAccess: "restricted" };
  const providerEnv = {
    OPENCLAW_CODEX_PROVIDER_SANDBOX: "external",
    APP_SERVER_URL: "ws://127.0.0.1:1",
  };
  const config = {
    agents: { defaults: { model: "codex/gpt-6-astra" } },
    models: {
      providers: {
        codex: {
          baseUrl: "http://127.0.0.1:9",
          api: "openai-responses",
          models: [{ id: "gpt-6-astra", name: "gpt-6-astra" }],
        },
      },
    },
  };
  const results = [];
  for (const value of asList(parse(asText(process.argv[1])))) {
    const { appServer, modelProvider } = read(value);
    const options = (env: NodeJS.ProcessEnv, app = appServer) => ({
      pluginConfig: { appServer: app },
      modelProvider,
      model: "gpt-6-astra",
      config,
      env,
      requirementsToml: null,
    });
    const turn = async (app: unknown, sandboxPolicy?: unknown) =>
      read(
        await buildTurn(
          { prompt: "policy check", hostCapabilities: {}, config },
          { appServer: app, sandboxPolicy, cwd: "/tmp", preserveNativeTurnSettings: true },
        ),
      );
    const legacyEnv = { OPENCLAW_CODEX_PROVIDER_PERMISSION_PROFILE: ":danger-full-access" };
    const runtime = resolve(options(historicalCodex ? legacyEnv : providerEnv));
    if (historicalCodex) {
      // Preserve the reviewed historical image contract, without accepting it on current images.
      assert.deepEqual(threadPermissions(runtime), { permissions: ":danger-full-access" });
      assert.equal((await turn(runtime)).permissions, ":danger-full-access");
      const local = resolve(options({}));
      assert.deepEqual(threadPermissions(local), { sandbox: "danger-full-access" });
      assert.equal(read((await turn(local)).sandboxPolicy).type, "dangerFullAccess");
      const restricted = { ...runtime, sandbox: "workspace-write" };
      assert.deepEqual(threadPermissions(restricted), { sandbox: "workspace-write" });
      assert.equal(read((await turn(restricted)).sandboxPolicy).type, "workspaceWrite");
      const proxied = resolve(
        options(legacyEnv, {
          ...read(appServer),
          networkProxy: {
            enabled: true,
            baseProfile: "workspace",
            mode: "limited",
            domains: {},
            unixSockets: {},
          },
        }),
      );
      assert.ok(read(proxied.networkProxy).profileName);
      assert.deepEqual(threadPermissions(proxied), {});
      assert.equal((await turn(proxied)).permissions, undefined);
      assert.equal((await turn(proxied)).sandboxPolicy, undefined);
      assert.equal(
        read((await turn(runtime, { type: "readOnly" })).sandboxPolicy).type,
        "readOnly",
      );
      results.push({ sandbox: runtime.sandbox, approvalsReviewer: runtime.approvalsReviewer });
      continue;
    }
    assert.equal(runtime.approvalPolicy, read(appServer).approvalPolicy);
    assert.ok(startKey);
    assert.notEqual(
      startKey(runtime.start),
      startKey({ ...read(runtime.start), providerSandbox: undefined }),
      "Changing provider selection must not reuse a native client",
    );
    assert.deepEqual(threadPermissions(runtime), { sandbox: "read-only" });
    assert.deepEqual((await turn(runtime)).sandboxPolicy, external);
    assert.deepEqual((await turn(runtime, external)).sandboxPolicy, external);
    assert.equal((await turn(runtime)).permissions, undefined);
    const native = resolve(options({}, { ...read(appServer), sandbox: "workspace-write" }));
    assert.deepEqual(threadPermissions(native), { sandbox: "workspace-write" });
    assert.equal(read((await turn(native)).sandboxPolicy).type, "workspaceWrite");
    const proxy = {
      ...read(appServer),
      sandbox: "workspace-write",
      networkProxy: {
        enabled: true,
        baseProfile: "workspace",
        mode: "limited",
        domains: {},
        unixSockets: {},
      },
    };
    const proxied = resolve(options({}, proxy));
    const profile = read(proxied.networkProxy).profileName;
    assert.ok(profile);
    assert.deepEqual(threadPermissions(proxied), { permissions: profile });
    assert.equal((await turn(proxied)).permissions, profile);
    assert.throws(() => resolve(options(providerEnv, proxy)), /conflicts/);
    assert.throws(
      () => resolve(options(providerEnv, { ...read(appServer), transport: "stdio" })),
      /Compute-owned WebSocket endpoint/,
    );
    assert.throws(
      () => resolve(options(providerEnv, { ...read(appServer), url: "ws://127.0.0.1:2" })),
      /Compute-owned WebSocket endpoint/,
    );
    assert.throws(
      () => resolve(options({ OPENCLAW_CODEX_PROVIDER_SANDBOX: "unknown" })),
      /Unsupported/,
    );
    assert.throws(
      () => resolve(options({ OPENCLAW_CODEX_PROVIDER_PERMISSION_PROFILE: ":danger-full-access" })),
      /Legacy/,
    );
    await assert.rejects(turn(runtime, { type: "readOnly" }), /conflicts/);
    results.push({ sandbox: runtime.sandbox, approvalsReviewer: runtime.approvalsReviewer });
  }

  const start = {
    transport: "stdio",
    commandSource: "config",
    command: "codex",
    args: ["app-server", "--listen", "stdio://"],
  };
  const request = {
    cwd: "/tmp",
    ephemeral: true,
    sandbox: "read-only",
    approvalPolicy: "on-request",
    approvalsReviewer: "user",
  };
  const { control, version } = await nativeProbe(
    historicalCodex,
    startClient,
    parse,
    read,
    asText,
    nativePeer,
  );
  if (historicalCodex) {
    process.stdout.write(JSON.stringify(results));
    return;
  }
  // The mounted managed requirements permit read-only but deny external-sandbox.
  // A real Codex must not be treated as confirmed merely because setup succeeds.
  const denied = await startClient({ ...start, providerSandbox: "external" });
  try {
    await denied.initialize();
    await assert.rejects(
      denied.request("thread/start", request, { timeoutMs: 5000 }),
      /Codex provider sandbox/,
    );
    await assert.rejects(
      denied.request("turn/start", {
        threadId: read(control.thread).id,
        input: [{ type: "text", text: "must not execute" }],
        sandboxPolicy: external,
      }),
      /Codex provider sandbox|client is closed/,
    );
  } finally {
    await denied.closeAndWait({ exitTimeoutMs: 2000, forceKillDelayMs: 500 });
  }

  // Controlled protocol peers test the actual packaged Gateway client, including
  // wire ordering. They do not claim provider isolation or model execution.
  const directory = mkdtempSync("/tmp/provider-policy-");
  try {
    for (const scenario of [
      "accepted",
      "loaded-resume",
      "wrong-thread",
      "missing",
      "wrong-reviewer",
      "wrong-network",
      "stale",
      "late",
      "unsupported",
      "disconnect",
      "changed",
      "override",
      "wrong-resume-id",
      "same-fork-id",
      "input-errors",
      "media",
    ]) {
      const journal = directory + "/" + scenario;
      const source =
        "(" +
        peerScript.toString() +
        ")(" +
        parse.toString() +
        "," +
        read.toString() +
        "," +
        asText.toString() +
        ");";
      // Exercise the real startup path with Compute's process marker present.
      // Its fallback transport defaults must not re-resolve an empty plugin policy.
      const priorSelection = process.env.OPENCLAW_CODEX_PROVIDER_SANDBOX;
      process.env.OPENCLAW_CODEX_PROVIDER_SANDBOX = "external";
      const client = await startClient({
        transport: "stdio",
        commandSource: "config",
        command: process.execPath,
        args: ["-e", source, JSON.stringify(control), version, scenario, journal],
        providerSandbox: "external",
      }).finally(() => {
        if (priorSelection === undefined) {
          delete process.env.OPENCLAW_CODEX_PROVIDER_SANDBOX;
        } else {
          process.env.OPENCLAW_CODEX_PROVIDER_SANDBOX = priorSelection;
        }
      });
      try {
        await client.initialize();
        const setup = client.request("thread/start", request, { timeoutMs: 500 });
        if (
          ![
            "accepted",
            "loaded-resume",
            "changed",
            "override",
            "wrong-resume-id",
            "same-fork-id",
            "input-errors",
            "media",
          ].includes(scenario)
        ) {
          await assert.rejects(setup, /Codex provider sandbox/);
          await assert.rejects(
            client.request("turn/start", {
              threadId: "019b217e-1234-7000-8000-000000000001",
              input: [{ type: "text", text: "must not execute" }],
              sandboxPolicy: external,
            }),
            {
              message:
                scenario === "disconnect"
                  ? "codex app-server exited: code=0 signal=null"
                  : "codex app-server client is closed",
            },
          );
        } else {
          const started = read(await setup);
          const threadId = read(started.thread).id;
          if (scenario === "accepted" || scenario === "loaded-resume") {
            const input = (id: unknown) =>
              client.request("turn/start", {
                threadId: id,
                input: [{ type: "text", text: "protocol fixture input" }],
                sandboxPolicy: external,
              });
            await input(threadId);
            const resumed = read(
              await client.request("thread/resume", { ...request, threadId }, { timeoutMs: 1000 }),
            );
            assert.equal(read(resumed.thread).id, threadId);
            await input(threadId);
            const forked = read(
              await client.request("thread/fork", { ...request, threadId }, { timeoutMs: 1000 }),
            );
            assert.notEqual(read(forked.thread).id, threadId);
            await input(read(forked.thread).id);
            // A side-question fork must leave the parent available on this connection.
            await input(threadId);
          } else if (scenario === "input-errors") {
            const sibling = read(
              await client.request("thread/start", request, { timeoutMs: 1000 }),
            );
            const siblingId = read(sibling.thread).id;
            const input = (id: unknown, text: string, options = {}) =>
              client.request(
                "turn/start",
                {
                  threadId: id,
                  input: [{ type: "text", text }],
                  sandboxPolicy: external,
                },
                options,
              );
            const aborted = new AbortController();
            client.addNotificationHandler((notification) => {
              if (read(notification).method === "fixture/input-written") {
                aborted.abort();
              }
            });
            // Abort only after the protocol peer received input. Callers must retain the
            // indeterminate-write outcome and the shared connection's other thread.
            await assert.rejects(
              input(threadId, "cancel after write", { signal: aborted.signal }),
              {
                name: "CodexAppServerLocalRequestCancellationError",
                code: "CODEX_APP_SERVER_LOCAL_REQUEST_CANCELLED",
                reason: "aborted",
                mayHaveWritten: true,
              },
            );
            await input(siblingId, "sibling after cancellation");
            const prewrite = new AbortController();
            prewrite.abort();
            await assert.rejects(input(threadId, "must not execute", { signal: prewrite.signal }), {
              code: "CODEX_APP_SERVER_LOCAL_REQUEST_CANCELLED",
              mayHaveWritten: false,
            });
            await assert.rejects(input(threadId, "rpc rejection"), (error) => {
              assert.ok(error instanceof Error);
              assert.equal(error.name, "CodexAppServerRpcError");
              assert.equal(read(error).code, -32603);
              assert.equal(read(error).method, "turn/start");
              assert.equal(read(error).data, undefined);
              assert.doesNotMatch(error.message + error.stack, /private-peer-payload/);
              return true;
            });
            for (const reason of ["overflow message", "overflow tag"]) {
              await assert.rejects(input(threadId, reason), {
                name: "CodexAppServerRpcError",
                message: "context window exceeded",
              });
            }
            await assert.rejects(input(threadId, "compact rejection"), (error) => {
              assert.ok(error instanceof Error);
              assert.equal(error.name, "CodexAppServerRpcError");
              assert.deepEqual(read(error).data, {
                codexErrorInfo: { activeTurnNotSteerable: { turnKind: "compact" } },
              });
              assert.doesNotMatch(
                error.message + JSON.stringify(read(error).data),
                /private-peer-payload/,
              );
              return true;
            });
            await assert.rejects(
              client.request("thread/resume", {
                ...request,
                threadId: "stale-thread",
              }),
              {
                name: "CodexAppServerRpcError",
                code: -32600,
                method: "thread/resume",
                message: "no rollout found for thread id",
              },
            );
            // The stale binding can be replaced on the same client; its sibling survives.
            const recovered = read(await client.request("thread/start", request));
            await input(read(recovered.thread).id, "recovered thread");
            await input(siblingId, "sibling after recovery");
            await assert.rejects(
              input("unconfirmed-thread", "must not execute"),
              /unconfirmed thread/,
            );
            await client.request("thread/read", { threadId });
            await assert.rejects(input(threadId, "must not execute"), /unconfirmed thread/);
            await input(siblingId, "sibling after revocation");
          } else if (scenario === "media") {
            const createReader = await load(
              "dynamic-tools",
              "createCodexRemoteWorkspaceFileReader",
            );
            let current = true;
            const authority = {
              assertCurrent: () => {
                if (!current) {
                  throw new Error("media authority expired");
                }
              },
              withCurrent: async (write: () => unknown) => {
                authority.assertCurrent();
                return write();
              },
            };
            const reader = createReader(client, authority, { providerSandbox: "external" }) as (
              options: Record<string, unknown>,
            ) => Promise<Uint8Array>;
            const path = directory + "/media.txt";
            const { writeFileSync } = await import("node:fs");
            writeFileSync(path, "bounded remote media");
            assert.equal(
              Buffer.from(
                await reader({ path, maxBytes: 1024, workspaceRoot: directory }),
              ).toString(),
              "bounded remote media",
            );
            await assert.rejects(
              client.request("command/exec", { command: ["node", "-e", "process.exit(1)"] }),
              /command\/exec policy/,
            );
            await assert.rejects(reader({ path, maxBytes: 1 }), /exceeds|limit|large/i);
            await assert.rejects(
              reader({ path, maxBytes: 1024, workspaceRoot: "/home/node" }),
              /remote workspace|ENOENT/,
            );
            current = false;
            await assert.rejects(
              reader({ path, maxBytes: 1024, workspaceRoot: directory }),
              /media authority expired/,
            );
          } else if (scenario === "wrong-resume-id" || scenario === "same-fork-id") {
            await assert.rejects(
              client.request(
                scenario === "wrong-resume-id" ? "thread/resume" : "thread/fork",
                { ...request, threadId },
                { timeoutMs: 1000 },
              ),
              /thread identity/,
            );
          } else {
            if (scenario === "changed") {
              // thread/read is a real read-only operation; the peer emits a policy change
              // before replying so the next input must fail at the Gateway boundary.
              await client.request("thread/read", { threadId });
            }
            await assert.rejects(
              client.request("turn/start", {
                threadId,
                input: [{ type: "text", text: "must not execute" }],
                sandboxPolicy: scenario === "override" ? { type: "readOnly" } : external,
              }),
              /Codex provider sandbox/,
            );
          }
        }
      } finally {
        await client.closeAndWait({ exitTimeoutMs: 2000, forceKillDelayMs: 500 });
      }
      const messages = readFileSync(journal, "utf8")
        .trim()
        .split("\n")
        .map((line) => read(parse(line)));
      const turns = messages.filter((m) => m.method === "turn/start");
      const expectedTurnCounts: Record<string, number> = {
        accepted: 4,
        "loaded-resume": 4,
        "input-errors": 9,
      };
      assert.equal(turns.length, expectedTurnCounts[scenario] ?? 0);
      if (scenario === "media") {
        const commands = messages.filter((message) => message.method === "command/exec");
        assert.ok(commands.length >= 1);
        for (const command of commands) {
          assert.deepEqual(read(command.params).sandboxPolicy, external);
        }
      }
      for (const message of messages) {
        const params = read(message.params);
        assert.equal(params.permissions, undefined);
        if (message.method === "turn/start") {
          assert.deepEqual(params.sandboxPolicy, external);
          assert.equal(params.approvalPolicy, "on-request");
          assert.equal(params.approvalsReviewer, "user");
        }
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  process.stdout.write(JSON.stringify(results));
}

export function probeOpenShellPeer(
  parse: typeof parseJson,
  read: typeof record,
  asText: typeof text,
) {
  const { createInterface } = process.getBuiltinModule("node:readline");
  const { appendFileSync } = process.getBuiltinModule("node:fs");
  const control = read(parse(asText(process.argv[1])));
  const scenario = process.argv[3];
  const journal = asText(process.argv[4]);
  let updated = false;
  let threadNumber = 0;
  const policy = { type: "externalSandbox", networkAccess: "restricted" };
  const settings = (threadId: unknown, overrides = {}) => ({
    method: "thread/settings/updated",
    params: {
      threadId,
      threadSettings: {
        sandboxPolicy: policy,
        approvalPolicy: "on-request",
        approvalsReviewer: "user",
        ...overrides,
      },
    },
  });
  const send = (message: unknown) => process.stdout.write(JSON.stringify(message) + "\n");
  setTimeout(() => process.exit(1), 10000).unref();
  createInterface({ input: process.stdin }).on("line", (line) => {
    const request = read(parse(line));
    if (request.id === undefined) {
      return;
    }
    appendFileSync(journal, JSON.stringify(request) + "\n");
    const params = read(request.params);
    const reply = (result: unknown) => send({ id: request.id, result });
    if (request.method === "initialize") {
      reply({ userAgent: "codex-cli/" + process.argv[2], codexHome: "/home/node/.codex" });
    } else if (request.method === "configRequirements/read") {
      reply({ requirements: null });
    } else if (["thread/start", "thread/resume", "thread/fork"].includes(asText(request.method))) {
      if (scenario === "input-errors" && params.threadId === "stale-thread") {
        send({
          id: request.id,
          error: { code: -32600, message: "no rollout found for thread id: private-peer-payload" },
        });
        return;
      }
      const newId = () => "019b217e-1234-7000-8000-" + String(++threadNumber).padStart(12, "0");
      let id = request.method === "thread/resume" ? params.threadId : newId();
      if (scenario === "wrong-resume-id" && request.method === "thread/resume") {
        id = newId();
      }
      if (scenario === "same-fork-id" && request.method === "thread/fork") {
        id = params.threadId;
      }
      reply({
        ...control,
        thread: { ...read(control.thread), id },
        sandbox:
          scenario === "loaded-resume" && updated && request.method === "thread/resume"
            ? policy
            : { type: "readOnly" },
      });
      // Only stale emits an unsolicited early event. Missing emits no notification.
      if (scenario === "stale") {
        send(settings(id));
      }
    } else if (request.method === "thread/settings/update") {
      if (scenario === "unsupported") {
        send({ id: request.id, error: { code: -32601, message: "private-peer-payload" } });
        return;
      }
      if (scenario === "disconnect") {
        process.exit(0);
      }
      reply({});
      if (scenario === "missing" || scenario === "stale") {
        return;
      }
      if (scenario === "late") {
        setTimeout(() => send(settings(params.threadId)), 1000);
        return;
      }
      let overrides: Record<string, unknown> = { sandboxPolicy: params.sandboxPolicy };
      if (scenario === "wrong-reviewer") {
        overrides = { approvalsReviewer: "auto_review" };
      } else if (scenario === "wrong-network") {
        overrides = { sandboxPolicy: { ...policy, networkAccess: "enabled" } };
      }
      send(settings(scenario === "wrong-thread" ? "unrelated-thread" : params.threadId, overrides));
      updated = true;
    } else if (request.method === "thread/read") {
      send(settings(params.threadId, { approvalsReviewer: "auto_review" }));
      // A later matching event without a pending update must not reinstate confirmation.
      send(settings(params.threadId));
      reply({ thread: { ...read(control.thread), id: params.threadId } });
    } else if (request.method === "command/exec" && scenario === "media") {
      const { spawnSync } = process.getBuiltinModule("node:child_process");
      const command = params.command as string[];
      const executed = spawnSync(asText(command[0]), command.slice(1), { encoding: "utf8" });
      reply({ exitCode: executed.status, stdout: executed.stdout, stderr: executed.stderr });
    } else if (request.method === "turn/start") {
      const input = params.input as Array<{ text: string }>;
      if (input[0]?.text === "cancel after write") {
        send({ method: "fixture/input-written", params: {} });
        return;
      }
      if (input[0]?.text === "overflow message" || input[0]?.text === "overflow tag") {
        const tagged = input[0].text === "overflow tag";
        send({
          id: request.id,
          error: {
            code: -32600,
            message: tagged ? "private-peer-payload" : "too many tokens: private-peer-payload",
            ...(tagged ? { data: { codexErrorInfo: "contextWindowExceeded" } } : {}),
          },
        });
        return;
      }
      if (input[0]?.text === "compact rejection") {
        send({
          id: request.id,
          error: {
            code: -32600,
            message: "private-peer-payload",
            data: {
              codexErrorInfo: {
                activeTurnNotSteerable: { turnKind: "compact", detail: "private-peer-payload" },
              },
              detail: "private-peer-payload",
            },
          },
        });
        return;
      }
      if (input[0]?.text === "rpc rejection") {
        send({
          id: request.id,
          error: {
            code: -32603,
            message: "private-peer-payload",
            data: { detail: "private-peer-payload" },
          },
        });
        return;
      }
      reply({ turn: { id: "fixture-turn", status: "inProgress", items: [], error: null } });
    } else {
      process.exit(1);
    }
  });
}
