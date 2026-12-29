import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { request } from "node:http";
import test from "node:test";

import { createFastifyApp } from "../../apps/controller/src/index.ts";
import { responseError } from "../conformance/occ-api-security-fixture.ts";
import { authenticatedHeaders } from "../helpers/auth-session.ts";
import {
  createInjectedControllerFixture,
  createProvisioningCapableComputeDriver,
  enrollStaticSource,
  injectedRequest,
  readyNamespaceFixture,
  type FixtureRequest,
} from "./occ-api-injected-fixture.ts";

test(
  "Gateway import admits its gzip ceiling to the authorized pre-upload check",
  { timeout: 30_000 },
  async (t) => {
    const fixture = await createInjectedControllerFixture(
      { computeDriver: createProvisioningCapableComputeDriver() },
      {
        wrapPlatformState: (state) => state,
        invokeApplication(factory, { backendSummaries, ...options }) {
          return factory(
            backendSummaries === undefined ? options : { ...options, backendSummaries },
          );
        },
      },
    );
    const api: FixtureRequest = (method, path, options) =>
      injectedRequest(fixture.app, method, path, options);
    const { namespace } = await readyNamespaceFixture({ fixture, request: api }, "gzip-limit");
    const { source } = await enrollStaticSource(
      fixture,
      namespace.id,
      "model",
      randomUUID(),
      "openai",
    );
    const session = fixture.session;
    const route = `/namespaces/${namespace.id}/agents/import-preview`;
    async function listener(maxBodyBytes?: number) {
      const app = fixture.createApp(undefined, (options) =>
        createFastifyApp({
          ...options,
          ...(maxBodyBytes === undefined ? {} : { maxBodyBytes }),
        }),
      );
      t.after(() => app.close());
      return app.listen({ host: "127.0.0.1", port: 0 });
    }
    // Leave the body open and unwritten. A reserved hint or a wait for payload
    // fails the case; neither transport refusal nor unsupported staging needs bytes.
    function headersOnly(address: string, path: string, size: number) {
      return new Promise<{ status: number | undefined; body: unknown }>((resolve, reject) => {
        const req = request(
          new URL(path, address),
          {
            method: "POST",
            agent: false,
            signal: AbortSignal.any([t.signal, AbortSignal.timeout(5000)]),
            headers: {
              ...authenticatedHeaders(session),
              host: new URL(session.origin).host,
              expect: "100-continue",
              "content-length": String(size),
              "content-type": path === route ? "application/gzip" : "application/json",
              "x-occ-import-metadata": Buffer.from(
                JSON.stringify({
                  name: "Reviewed Gateway",
                  model: "openai/gpt-5.1",
                  sourceId: source.id,
                }),
              ).toString("base64url"),
            },
          },
          async (res) => {
            try {
              let text = "";
              for await (const chunk of res) {
                text += String(chunk);
              }
              resolve({ status: res.statusCode, body: JSON.parse(text) as unknown });
            } catch (error) {
              reject(error);
            } finally {
              req.destroy();
            }
          },
        );
        req.once("error", reject);
        req.on("information", (info) => {
          if (info.statusCode === 103) {
            req.destroy(new Error("Unexpected upload acceptance"));
          }
        });
        req.flushHeaders();
      });
    }

    const limit = 64 * 1024 * 1024;
    const address = await listener();
    const atLimit = await headersOnly(address, route, limit);
    assert.equal(atLimit.status, 409);
    assert.equal(responseError(atLimit.body).details?.[0]?.message, "unavailable");
    const over = await headersOnly(address, route, limit + 1);
    assert.equal(over.status, 413);
    assert.equal(responseError(over.body).code, "PAYLOAD_TOO_LARGE");
    const ordinary = await headersOnly(address, "/namespaces", 64 * 1024 + 1);
    assert.equal(ordinary.status, 413);
    assert.equal(responseError(ordinary.body).code, "PAYLOAD_TOO_LARGE");

    // An explicit operator ceiling replaces, rather than clamps to, the route default.
    const override = await listener(limit + 1);
    const withinOverride = await headersOnly(override, route, limit + 1);
    assert.equal(withinOverride.status, 409);
    assert.equal(responseError(withinOverride.body).details?.[0]?.message, "unavailable");
    const aboveOverride = await headersOnly(override, route, limit + 2);
    assert.equal(aboveOverride.status, 413);
    assert.equal(responseError(aboveOverride.body).code, "PAYLOAD_TOO_LARGE");
  },
);
