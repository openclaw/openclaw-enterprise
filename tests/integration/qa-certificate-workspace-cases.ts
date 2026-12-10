import assert from "node:assert/strict";
import test from "node:test";
import { createQaAgent } from "../helpers/qa-installation.mjs";
import {
  captureQaCertificateWorkspace,
  certificateWorkspaceDefaults,
} from "../helpers/qa-certificate-workspace.ts";

export function registerQaCertificateWorkspaceCases() {
  test("certificate QA seeds the initial file through ordinary Agent creation", async (t) => {
    const previous = process.env.OCC_TEST_QA_MODEL_API_KEY;
    process.env.OCC_TEST_QA_MODEL_API_KEY = "source-test-model-key";
    t.after(() => {
      if (previous === undefined) {
        delete process.env.OCC_TEST_QA_MODEL_API_KEY;
      } else {
        process.env.OCC_TEST_QA_MODEL_API_KEY = previous;
      }
    });
    for (const [defaults, presetFiles] of [
      [certificateWorkspaceDefaults, undefined],
      [certificateWorkspaceDefaults, { "AGENTS.md": "", "USER.md": "  original\r\n" }],
      [undefined, undefined],
      [undefined, { "AGENTS.md": "Preset-owned\n" }],
    ] as const) {
      let created: Record<string, unknown> | undefined;
      const f = {
        suffix: "workspace-test",
        namespace: { id: "ns-one" },
        presets: [{ id: "pre-one", namespaceId: "ns-one", name: "Standard Codex" }],
        configuration: { drivers: { plugin: [{ id: "codex-plugin" }] } },
        agents: [] as Record<string, unknown>[],
        useNativeRelay: true,
        retained: false,
        async api(method: string, path: string, body?: Record<string, unknown>) {
          if (method === "GET" && path === "/namespaces/ns-one/presets/pre-one") {
            return {
              template: {
                variables: { name: { type: "string" }, model: { type: "string" } },
                agent: {
                  name: "${name}",
                  ...(presetFiles && { initialWorkspaceFiles: presetFiles }),
                },
                configuration: { values: { gateway: {}, agents: { defaults: {} } } },
              },
            };
          }
          if (method === "POST" && path === "/namespaces/ns-one/credential-sources") {
            return { id: "cred-one" };
          }
          if (method === "POST" && path === "/namespaces/ns-one/configurations") {
            return { id: "cfg-one", values: body?.values };
          }
          if (method === "POST" && path === "/namespaces/ns-one/agents") {
            created = structuredClone(body);
            return { id: "agt-one", namespaceId: "ns-one", name: body?.name };
          }
          assert.equal(path, "/namespaces/ns-one/agents/agt-one/runtime-credentials");
          assert.equal(method, "POST");
          return {};
        },
        async deployAndWait() {},
      };
      await createQaAgent(f, "Codex", undefined, "-private-gateway-certificate", {
        apiKeyAuth: true,
        initialWorkspaceFiles: defaults,
      });
      assert.deepEqual(
        created?.initialWorkspaceFiles,
        defaults === undefined ? presetFiles : { ...defaults, ...presetFiles },
      );
    }
  });

  test("certificate workspace snapshots preserve exact contents and refuse uncertain reads", async () => {
    const agent = { id: "agt-one", namespaceId: "ns-one" };
    for (const original of ["", "  initial\r\nUnicode: λ\n"]) {
      let content = original;
      let failure: Error | undefined;
      let response: unknown;
      const fixture = {
        async api(method: "GET", path: string) {
          assert.equal(method, "GET");
          assert.equal(path, "/namespaces/ns-one/agents/agt-one/workspace/files/AGENTS.md");
          if (failure) {
            throw failure;
          }
          return response ?? { name: "AGENTS.md", content };
        },
      };
      const verify = await captureQaCertificateWorkspace(fixture, agent);
      await verify();
      content = original + "changed";
      await assert.rejects(verify(), /Original workspace file was not preserved/);
      content = original;
      await verify();
      for (const status of [404, 401, 403, 409, 503]) {
        failure = new Error(`OCC GET: HTTP ${status}`);
        await assert.rejects(captureQaCertificateWorkspace(fixture, agent), (e) => e === failure);
        await assert.rejects(verify(), (e) => e === failure);
      }
      failure = new Error("transport interrupted");
      await assert.rejects(verify(), (e) => e === failure);
      failure = undefined;
      for (response of [
        { name: "USER.md", content: original },
        { name: "AGENTS.md", missing: true },
        { name: "AGENTS.md", content: 4 },
      ]) {
        await assert.rejects(verify(), {
          name: "AssertionError",
          message: /Expected the actual AGENTS\.md workspace file/,
        });
      }
      response = { name: "AGENTS.md", content: "bad\0text" };
      await assert.rejects(verify(), {
        name: "TypeError",
        message: /Initial workspace file content must be valid Unicode/,
      });
    }
  });
}
