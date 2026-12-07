import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  clientAddressConfiguration,
  humanLoginConfiguration,
  oidcLoginConfigurations,
  resolveClientAddress,
} from "../../apps/controller/src/auth/index.ts";
import {
  assertSecretMount,
  deploymentEnv,
  signInSettings,
  type SignInSettings,
} from "../helpers/sign-in-chart.ts";
import {
  defaultInstallSettings,
  fixtureOidcIssuer,
  googleUpgradeSettings,
  googleUpgradeValues,
  oidcUpgradeSettings,
  oidcUpgradeValues,
} from "../helpers/production-sign-in.mjs";
import {
  type AcceptedSignInCase,
  acceptsEach,
  googleParsed,
  recoveryUserId,
  refusal,
  render,
  renders,
  resolveSecrets,
  secrets,
  settle,
  startsUp,
  startupCode,
  tooling,
} from "./sign-in-chart-parity-fixture.ts";
import { presets } from "./sign-in-chart-proxy-egress-cases.ts";

export function registerProviderCases() {
  test(
    "the API accepts exactly the sign-in settings the chart renders for every proxy preset, with and without Google",
    tooling,
    async () => {
      const cases = Object.entries(presets).flatMap(([preset, proxy]) =>
        [false, true].map((googleEnabled) => ({ preset, proxy, googleEnabled })),
      );
      await settle(
        cases.map(async ({ preset, proxy, googleEnabled }) => {
          const label = `${preset}, Google ${googleEnabled ? "on" : "off"}`;
          // Reuse these renders to cover the example install's Secret
          // placement: only the API receives sign-in and trusted-proxy settings.
          const environment = await renders(
            label,
            { ...proxy.values, ...(googleEnabled ? googleUpgradeValues(recoveryUserId) : {}) },
            {
              ...(googleEnabled ? googleUpgradeSettings(recoveryUserId) : defaultInstallSettings),
              ...proxy.env,
            },
          );
          assert.deepEqual(
            humanLoginConfiguration(environment).google,
            googleEnabled ? googleParsed : undefined,
            label,
          );
          const clientAddress = clientAddressConfiguration(environment);
          if (proxy.parsed === undefined) {
            assert.equal(clientAddress, undefined, label);
          } else {
            assert.ok(clientAddress, label);
            assert.equal(clientAddress.preset, preset, label);
            assert.equal(clientAddress.header, proxy.parsed.header, label);
            // The header the chart names is the one read, and only from a listed proxy.
            assert.equal(
              resolveClientAddress(clientAddress, proxy.parsed.proxy, "203.0.113.7"),
              "203.0.113.7",
              label,
            );
            assert.equal(
              resolveClientAddress(clientAddress, "198.51.100.3", "203.0.113.7"),
              "198.51.100.3",
              label,
            );
          }
          await startsUp(environment, label);
        }),
      );
    },
  );

  test(
    "the API accepts sign-in values padded by U+FEFF, which Go trim keeps",
    tooling,
    async () => {
      // Go's TrimSpace keeps U+FEFF, so the chart used to refuse these. JavaScript's trim drops
      // it, and the chart now uses that trim. The rendered env keeps the character.
      const domain = "\uFEFFexample.com";
      const displayName = "\uFEFFContinue";
      const objects = await render({
        ...googleUpgradeValues(recoveryUserId),
        ...oidcUpgradeValues(recoveryUserId, fixtureOidcIssuer, { displayName }),
        "auth.google.allowedDomains[0]": domain,
      });
      const rendered = signInSettings(deploymentEnv(objects, "api"));
      assert.equal(rendered.OCC_AUTH_GOOGLE_ALLOWED_DOMAINS, domain);
      assert.equal(rendered.OCC_AUTH_OIDC_DISPLAY_NAME, displayName);
      const environment = resolveSecrets(rendered);
      const parsed = humanLoginConfiguration(environment);
      assert.ok(parsed.google && parsed.oidc);
      assert.deepEqual(parsed.google.allowedDomains, ["example.com"]);
      assert.equal(parsed.oidc.displayName, "Continue");
      await startsUp(environment);
    },
  );

  // The API trims the OIDC display name and uses its default label when nothing is left, so the
  // chart renders a blank one instead of refusing it.
  test(
    "a blank OIDC display name renders and the API uses its default label",
    tooling,
    async () => {
      const displayName = "\u3000\u00a0";
      const objects = await render(
        oidcUpgradeValues(recoveryUserId, fixtureOidcIssuer, { displayName }),
      );
      const rendered = signInSettings(deploymentEnv(objects, "api"));
      assert.equal(rendered.OCC_AUTH_OIDC_DISPLAY_NAME, displayName);
      const environment = resolveSecrets(rendered);
      const { oidc } = humanLoginConfiguration(environment);
      assert.ok(oidc);
      assert.equal(oidc.displayName, "single sign-on");
      await startsUp(environment);
    },
  );

  test(
    "the API accepts exactly the Google sign-in settings the chart renders, with hosted domains",
    tooling,
    async () => {
      const domains = ["example.com", "corp.example.org"];
      await acceptsEach([
        {
          label: "Google only",
          values: googleUpgradeValues(recoveryUserId),
          settings: googleUpgradeSettings(recoveryUserId),
          parsed: { google: googleParsed },
        },
        {
          label: "Google only, hosted domains",
          values: googleUpgradeValues(recoveryUserId, domains),
          settings: googleUpgradeSettings(recoveryUserId, domains),
          parsed: { google: { ...googleParsed, allowedDomains: domains } },
        },
        {
          // The default is not rendered: the API reads an absent setting as "all".
          label: "Google, password sign-in for every account",
          values: { ...googleUpgradeValues(recoveryUserId), "auth.passwordSignIn": "all" },
          settings: googleUpgradeSettings(recoveryUserId),
          parsed: { google: googleParsed },
        },
      ]);
    },
  );

  test(
    "the API accepts exactly the OIDC sign-in settings the chart renders, alone and with Google",
    tooling,
    async (t) => {
      const oidc: NonNullable<AcceptedSignInCase["parsed"]["oidc"]> = {
        ...fixtureOidcIssuer,
        clientId: secrets["occ-oidc-login/client-id"],
        clientSecret: secrets["occ-oidc-login/client-secret"],
        tokenAuth: "client_secret_post",
        displayName: "single sign-on",
        recoveryUserId,
      };
      const keycloak = {
        issuer: "https://sso.example.com/realms/acme",
        authorizationUrl: "https://sso.example.com/realms/acme/protocol/openid-connect/auth",
        tokenUrl: "https://sso.example.com/realms/acme/protocol/openid-connect/token",
        jwksUrl: "https://sso.example.com/realms/acme/protocol/openid-connect/certs",
      };
      const split = {
        issuer: "https://accounts.idp.example.test",
        authorizationUrl: "https://accounts.idp.example.test/o/oauth2/v2/auth",
        tokenUrl: "https://oauth2.idp.example.test/token",
        jwksUrl: "https://www.idp.example.test/oauth2/v3/certs",
      };
      const extra = { tokenAuth: "client_secret_basic", displayName: "Acme SSO" } as const;
      // The API trims each URL with JavaScript's trim (ASCII whitespace, Unicode spaces, U+2028,
      // U+2029 and U+FEFF) before its checks, and so does the chart. The env keeps the value as
      // written, and the API reads the trimmed one.
      const padded = {
        issuer: ` \u000b${fixtureOidcIssuer.issuer}\f `,
        authorizationUrl: `\t${fixtureOidcIssuer.authorizationUrl}\u00a0`,
        tokenUrl: `\u3000${fixtureOidcIssuer.tokenUrl}\uFEFF`,
        jwksUrl: `\u2028${fixtureOidcIssuer.jwksUrl}\u2003 `,
      };
      // An issuer without a path ends at its host, so trailing padding there must be trimmed too.
      const bare = {
        issuer: "https://sso.example.com",
        authorizationUrl: "https://sso.example.com/authorize",
        tokenUrl: "https://sso.example.com/token",
        jwksUrl: "https://sso.example.com/jwks",
      };
      const paddedBare = { ...bare, issuer: `${bare.issuer}\uFEFF\u2029` };
      const oidcOnly = (
        label: string,
        parsed: NonNullable<AcceptedSignInCase["parsed"]["oidc"]>,
        issuer: Parameters<typeof oidcUpgradeSettings>[1] = fixtureOidcIssuer,
        extra?: Parameters<typeof oidcUpgradeSettings>[2],
      ): AcceptedSignInCase => ({
        label,
        values: oidcUpgradeValues(recoveryUserId, issuer, extra),
        settings: oidcUpgradeSettings(recoveryUserId, issuer, extra),
        parsed: { oidc: parsed },
      });
      // The mounted file path must match the value the selected container reads.
      const placement = render({
        ...oidcUpgradeValues(recoveryUserId),
        "installation.secretName": "parity-installation",
        "installation.key": "parity-startup.yaml",
        "gatewayRouting.private.apiKeySecretName": "parity-gateway",
        "auth.oidc.secretName": "parity-oidc",
        "auth.oidc.clientIdKey": "parity-client-id",
        "auth.oidc.clientSecretKey": "parity-client-secret",
      }).then((objects) => {
        for (const component of ["api", "worker"] as const) {
          assertSecretMount(objects, component, {
            volume: "installation-startup",
            secret: "parity-installation",
            key: "parity-startup.yaml",
            itemPath: "installation.yaml",
            mountPath: "/etc/openclaw/installation",
            variable: "OCC_CONFIG_PATH",
          });
          assertSecretMount(objects, component, {
            volume: "gateway-api-key",
            secret: "parity-gateway",
            key: "occ",
            itemPath: "key",
            mountPath: "/etc/openclaw/gateway-api-key",
            variable: "OCC_GATEWAY_API_KEY_PATH",
          });
        }
        const credentials = deploymentEnv(objects, "api").filter(({ name }) =>
          /^OCC_AUTH_OIDC_CLIENT_(ID|SECRET)$/.test(name),
        );
        assert.deepEqual(credentials, [
          {
            name: "OCC_AUTH_OIDC_CLIENT_ID",
            valueFrom: { secretKeyRef: { name: "parity-oidc", key: "parity-client-id" } },
          },
          {
            name: "OCC_AUTH_OIDC_CLIENT_SECRET",
            valueFrom: { secretKeyRef: { name: "parity-oidc", key: "parity-client-secret" } },
          },
        ]);
        assert.ok(
          !deploymentEnv(objects, "worker").some(({ name }) => name.startsWith("OCC_AUTH_OIDC_")),
        );
      });
      await settle([
        placement,
        acceptsEach([
          oidcOnly("OIDC, URLs padded with whitespace the API trims", oidc, padded),
          oidcOnly(
            "OIDC, an issuer without a path, padded with whitespace the API trims",
            { ...oidc, ...bare },
            paddedBare,
          ),
          oidcOnly("OIDC only", oidc),
          oidcOnly(
            "OIDC with independently configured endpoint hosts",
            { ...oidc, ...split },
            split,
          ),
          oidcOnly(
            "OIDC only, basic token auth and a label",
            { ...oidc, ...keycloak, ...extra },
            keycloak,
            extra,
          ),
          {
            // The default token method is not rendered: the API reads its absence as post.
            ...oidcOnly("OIDC, explicit default token auth", oidc, fixtureOidcIssuer, {
              tokenAuth: "client_secret_post",
            }),
            settings: oidcUpgradeSettings(recoveryUserId),
          },
          {
            label: "Google and OIDC, recovery-only password sign-in",
            values: {
              ...googleUpgradeValues(recoveryUserId),
              ...oidcUpgradeValues(recoveryUserId),
              "auth.passwordSignIn": "recovery-only",
            },
            settings: {
              ...googleUpgradeSettings(recoveryUserId),
              ...oidcUpgradeSettings(recoveryUserId),
              OCC_AUTH_PASSWORD_SIGN_IN: "recovery-only",
            },
            parsed: {
              google: googleParsed,
              oidc,
              passwordSignIn: "recovery-only",
            },
          },
        ]),
      ]);

      const multiSecrets: Readonly<Record<string, string>> = {
        ...secrets,
        "occ-oidc-corp/corp-client-id": "chart-parity-corp-client-id",
        "occ-oidc-corp/corp-client-secret": "chart-parity-corp-client-secret",
        "occ-oidc-partner/client-id": "chart-parity-partner-client-id",
        "occ-oidc-partner/client-secret": "chart-parity-partner-client-secret",
        "occ-oidc-on/client-id": "chart-parity-on-client-id",
        "occ-oidc-on/client-secret": "chart-parity-on-client-secret",
      };
      const resolveMultiSecrets = (settings: SignInSettings): Record<string, string> =>
        Object.fromEntries(
          Object.entries(settings).map(([name, value]) => {
            if (typeof value === "string") {
              return [name, value];
            }
            const { name: secret, key } = value.secretKeyRef;
            const resolved = multiSecrets[`${secret}/${key}`];
            assert.ok(resolved !== undefined, `Missing fixture Secret ${secret}/${key}.`);
            return [name, resolved];
          }),
        );
      const corpIssuer = {
        issuer: "https://corp.idp.example.test/",
        authorizationUrl: "https://corp.idp.example.test/authorize",
        tokenUrl: "https://corp.idp.example.test/oauth/token",
        jwksUrl: "https://corp.idp.example.test/.well-known/jwks.json",
      };
      const partnerIssuer = {
        issuer: "https://partner.idp.example.test",
        authorizationUrl: "https://partner.idp.example.test/authorize",
        tokenUrl: "https://partner.idp.example.test/token",
        jwksUrl: "https://partner.idp.example.test/jwks",
      };
      const multiProviderValues = (
        overrides: Record<string, string | boolean | number> = {},
      ): Record<string, string | boolean | number> => ({
        "auth.recoveryUserId": recoveryUserId,
        "agentNativeAdmin.enabled": "false",
        "auth.oidc.enabled": "true",
        "auth.oidc.providers.corp.issuer": corpIssuer.issuer,
        "auth.oidc.providers.corp.authorizationUrl": corpIssuer.authorizationUrl,
        "auth.oidc.providers.corp.tokenUrl": corpIssuer.tokenUrl,
        "auth.oidc.providers.corp.jwksUrl": corpIssuer.jwksUrl,
        "auth.oidc.providers.corp.secretName": "occ-oidc-corp",
        "auth.oidc.providers.corp.clientIdKey": "corp-client-id",
        "auth.oidc.providers.corp.clientSecretKey": "corp-client-secret",
        "auth.oidc.providers.corp.tokenAuth": "client_secret_basic",
        "auth.oidc.providers.corp.displayName": "Corp SSO",
        "auth.oidc.providers.corp.legacyCallback": "true",
        "auth.oidc.providers.partner.issuer": partnerIssuer.issuer,
        "auth.oidc.providers.partner.authorizationUrl": partnerIssuer.authorizationUrl,
        "auth.oidc.providers.partner.tokenUrl": partnerIssuer.tokenUrl,
        "auth.oidc.providers.partner.jwksUrl": partnerIssuer.jwksUrl,
        "auth.oidc.providers.partner.secretName": "occ-oidc-partner",
        ...overrides,
      });

      await t.test(
        "multi-provider OIDC renders exact env vars, dedicated secretKeyRefs, and parses cleanly",
        async () => {
          const objects = await render(multiProviderValues());
          const rendered = signInSettings(deploymentEnv(objects, "api"));
          assert.deepEqual(rendered, {
            OCC_AUTH_SECRET: { secretKeyRef: { name: "occ-auth", key: "secret" } },
            OCC_AUTH_BASE_URL: defaultInstallSettings.OCC_AUTH_BASE_URL,
            OCC_AUTH_OIDC_PROVIDERS: "corp,partner",
            OCC_AUTH_OIDC_CORP_ISSUER: corpIssuer.issuer,
            OCC_AUTH_OIDC_CORP_AUTHORIZATION_URL: corpIssuer.authorizationUrl,
            OCC_AUTH_OIDC_CORP_TOKEN_URL: corpIssuer.tokenUrl,
            OCC_AUTH_OIDC_CORP_JWKS_URL: corpIssuer.jwksUrl,
            OCC_AUTH_OIDC_CORP_CLIENT_ID: {
              secretKeyRef: { name: "occ-oidc-corp", key: "corp-client-id" },
            },
            OCC_AUTH_OIDC_CORP_CLIENT_SECRET: {
              secretKeyRef: { name: "occ-oidc-corp", key: "corp-client-secret" },
            },
            OCC_AUTH_OIDC_CORP_TOKEN_AUTH: "client_secret_basic",
            OCC_AUTH_OIDC_CORP_DISPLAY_NAME: "Corp SSO",
            OCC_AUTH_OIDC_CORP_LEGACY_CALLBACK: "true",
            OCC_AUTH_OIDC_PARTNER_ISSUER: partnerIssuer.issuer,
            OCC_AUTH_OIDC_PARTNER_AUTHORIZATION_URL: partnerIssuer.authorizationUrl,
            OCC_AUTH_OIDC_PARTNER_TOKEN_URL: partnerIssuer.tokenUrl,
            OCC_AUTH_OIDC_PARTNER_JWKS_URL: partnerIssuer.jwksUrl,
            OCC_AUTH_OIDC_PARTNER_CLIENT_ID: {
              secretKeyRef: { name: "occ-oidc-partner", key: "client-id" },
            },
            OCC_AUTH_OIDC_PARTNER_CLIENT_SECRET: {
              secretKeyRef: { name: "occ-oidc-partner", key: "client-secret" },
            },
            OCC_AUTH_RECOVERY_USER_ID: recoveryUserId,
            OCC_AGENT_NATIVE_ADMIN_ENABLED: "false",
            OCC_AGENT_NATIVE_ADMIN_DOMAIN: defaultInstallSettings.OCC_AGENT_NATIVE_ADMIN_DOMAIN,
            OCC_GATEWAY_API_KEY_PATH: defaultInstallSettings.OCC_GATEWAY_API_KEY_PATH,
          });
          assert.ok(
            !deploymentEnv(objects, "worker").some(({ name }) => name.startsWith("OCC_AUTH_OIDC_")),
          );
          const environment = resolveMultiSecrets(rendered);
          assert.deepEqual(oidcLoginConfigurations(environment), [
            {
              key: "corp",
              route: "oidc",
              config: {
                ...corpIssuer,
                clientId: multiSecrets["occ-oidc-corp/corp-client-id"],
                clientSecret: multiSecrets["occ-oidc-corp/corp-client-secret"],
                tokenAuth: "client_secret_basic",
                displayName: "Corp SSO",
              },
            },
            {
              key: "partner",
              route: "oidc/partner",
              config: {
                ...partnerIssuer,
                clientId: multiSecrets["occ-oidc-partner/client-id"],
                clientSecret: multiSecrets["occ-oidc-partner/client-secret"],
                tokenAuth: "client_secret_post",
                displayName: "partner",
              },
            },
          ]);
          const human = humanLoginConfiguration(environment);
          assert.equal(human.oidc, undefined);
          assert.equal(human.oidcProviders?.length, 2);
          await startsUp(environment, "multi-provider OIDC");

          // Named-only OIDC accepts host-only-exchange when Google is disabled, and refuses it with Google.
          const hostOnlyValues = multiProviderValues({
            "auth.oidc.providers.corp.legacyCallback": "false",
            "agentNativeAdmin.enabled": "true",
            "agentNativeAdmin.sessionMode": "host-only-exchange",
            "agentNativeAdmin.domain": "agents.oce.example.internal",
            "gatewayRouting.enabled": "true",
          });
          const hostOnlyObjects = await render(hostOnlyValues);
          const hostOnlySettings = signInSettings(deploymentEnv(hostOnlyObjects, "api"));
          assert.equal(hostOnlySettings.OCC_AGENT_NATIVE_ADMIN_SESSION_MODE, "host-only-exchange");
          assert.equal(hostOnlySettings.OCC_AUTH_OIDC_PROVIDERS, "corp,partner");
          assert.equal(hostOnlySettings.OCC_AUTH_OIDC_CORP_LEGACY_CALLBACK, undefined);
          await startsUp(resolveMultiSecrets(hostOnlySettings), "named-only OIDC host-only");
          assert.match(
            await refusal({
              ...hostOnlyValues,
              "auth.google.enabled": "true",
              "agentNativeAdmin.enabled": "false",
            }),
            /host-only-exchange requires guarded OIDC sign-in without Google/,
          );
          assert.equal(
            await startupCode({
              ...resolveMultiSecrets(hostOnlySettings),
              OCC_AUTH_GOOGLE_CLIENT_ID: secrets["occ-google-login/client-id"],
              OCC_AUTH_GOOGLE_CLIENT_SECRET: secrets["occ-google-login/client-secret"],
            }),
            "EXTERNAL_SIGN_IN_NATIVE_ADMIN_UNSUPPORTED",
          );

          // "Google" display label is allowed on named OIDC when Google is disabled.
          const googleNamedAllowed = await render(
            multiProviderValues({ "auth.oidc.providers.partner.displayName": "Google" }),
          );
          assert.equal(
            humanLoginConfiguration(
              resolveMultiSecrets(signInSettings(deploymentEnv(googleNamedAllowed, "api"))),
            ).oidcProviders?.[1]?.config.displayName,
            "Google",
          );
        },
      );

      await t.test("Helm escapes literal OIDC settings for Pod environment expansion", async () => {
        const literal = "$(OCC_AUTH_OIDC_CORP_CLIENT_SECRET)/$$";
        const escaped = "$$(OCC_AUTH_OIDC_CORP_CLIENT_SECRET)/$$$$";
        const base = "https://partner.idp.example.test/";
        const objects = await render(
          multiProviderValues({
            "auth.oidc.providers.partner.issuer": base + literal,
            "auth.oidc.providers.partner.authorizationUrl": base + literal,
            "auth.oidc.providers.partner.tokenUrl": base + literal,
            "auth.oidc.providers.partner.jwksUrl": base + literal,
            "auth.oidc.providers.partner.displayName": literal,
            "auth.oidc.providers.partner.enrollment.admission.groupsClaim": "groups",
            "auth.oidc.providers.partner.enrollment.admission.anyOf[0]": literal,
          }),
        );
        const env = signInSettings(deploymentEnv(objects, "api"));
        assert.equal(env.OCC_AUTH_OIDC_PARTNER_ISSUER, base + escaped);
        assert.equal(env.OCC_AUTH_OIDC_PARTNER_AUTHORIZATION_URL, base + escaped);
        assert.equal(env.OCC_AUTH_OIDC_PARTNER_TOKEN_URL, base + escaped);
        assert.equal(env.OCC_AUTH_OIDC_PARTNER_JWKS_URL, base + escaped);
        assert.equal(env.OCC_AUTH_OIDC_PARTNER_DISPLAY_NAME, escaped);
        const enrollment = env.OCC_AUTH_OIDC_PARTNER_ENROLLMENT;
        assert.ok(typeof enrollment === "string");
        assert.deepEqual(JSON.parse(enrollment), {
          admission: { anyOf: [escaped], groupsClaim: "groups" },
        });
      });

      await t.test(
        "the API checks the exact issuer rendered by Helm against its Unicode version",
        async () => {
          const issuerEnvironment = async (issuer: string) => {
            const objects = await render(
              multiProviderValues({ "auth.oidc.providers.partner.issuer": issuer }),
            );
            const env = resolveMultiSecrets(signInSettings(deploymentEnv(objects, "api")));
            assert.equal(env.OCC_AUTH_OIDC_PARTNER_ISSUER, issuer);
            return env;
          };
          // U+2EBF0 is printable in Unicode 15.1, even when Helm's Go version predates it.
          const printable = "https://sso.example.com/tenant/\u{2EBF0}";
          assert.equal(
            oidcLoginConfigurations(await issuerEnvironment(printable))[1]?.config.issuer,
            printable,
          );
          // Helm leaves unassigned code points to Node, which rejects them before sign-in.
          const unassigned = await issuerEnvironment("https://sso.example.com/re\u0378alm");
          assert.throws(
            () => oidcLoginConfigurations(unassigned),
            /OCC_AUTH_OIDC_ISSUER must be an https URL/,
          );
          assert.equal(await startupCode(unassigned), "STARTUP_FAILED");
        },
      );

      await t.test(
        "quoted YAML 1.1 boolean-like provider keys preserve their spelling through Helm",
        async () => {
          const onIssuer = {
            issuer: "https://on.idp.example.test",
            authorizationUrl: "https://on.idp.example.test/authorize",
            tokenUrl: "https://on.idp.example.test/token",
            jwksUrl: "https://on.idp.example.test/jwks",
          };
          const yamlDir = await mkdtemp(join(tmpdir(), "occ-oidc-yaml-key-"));
          try {
            const valuesPath = join(yamlDir, "values.yaml");
            await writeFile(
              valuesPath,
              [
                "auth:",
                `  recoveryUserId: ${JSON.stringify(recoveryUserId)}`,
                "  oidc:",
                "    enabled: true",
                "    providers:",
                '      "on":',
                `        issuer: ${onIssuer.issuer}`,
                `        authorizationUrl: ${onIssuer.authorizationUrl}`,
                `        tokenUrl: ${onIssuer.tokenUrl}`,
                `        jwksUrl: ${onIssuer.jwksUrl}`,
                "        secretName: occ-oidc-on",
                "agentNativeAdmin:",
                "  enabled: false",
                "",
              ].join("\n"),
            );
            const objects = await render({}, [valuesPath]);
            const rendered = signInSettings(deploymentEnv(objects, "api"));
            assert.equal(rendered.OCC_AUTH_OIDC_PROVIDERS, "on");
            assert.equal(rendered.OCC_AUTH_OIDC_ON_ISSUER, onIssuer.issuer);
            assert.equal(rendered.OCC_AUTH_OIDC_ON_AUTHORIZATION_URL, onIssuer.authorizationUrl);
            assert.equal(rendered.OCC_AUTH_OIDC_ON_TOKEN_URL, onIssuer.tokenUrl);
            assert.equal(rendered.OCC_AUTH_OIDC_ON_JWKS_URL, onIssuer.jwksUrl);
            assert.deepEqual(rendered.OCC_AUTH_OIDC_ON_CLIENT_ID, {
              secretKeyRef: { name: "occ-oidc-on", key: "client-id" },
            });
            assert.deepEqual(rendered.OCC_AUTH_OIDC_ON_CLIENT_SECRET, {
              secretKeyRef: { name: "occ-oidc-on", key: "client-secret" },
            });
            assert.ok(
              !Object.keys(rendered).some((name) => name.startsWith("OCC_AUTH_OIDC_TRUE_")),
            );
            const environment = resolveMultiSecrets(rendered);
            assert.deepEqual(oidcLoginConfigurations(environment), [
              {
                key: "on",
                route: "oidc/on",
                config: {
                  ...onIssuer,
                  clientId: multiSecrets["occ-oidc-on/client-id"],
                  clientSecret: multiSecrets["occ-oidc-on/client-secret"],
                  tokenAuth: "client_secret_post",
                  displayName: "on",
                },
              },
            ]);
            await startsUp(environment, "quoted boolean-like OIDC provider key");
          } finally {
            await rm(yamlDir, { recursive: true, force: true });
          }
        },
      );

      await t.test("multi-provider OIDC chart refuses invalid configurations", async () => {
        const nineProviders: Record<string, string> = {
          "auth.recoveryUserId": recoveryUserId,
          "agentNativeAdmin.enabled": "false",
          "auth.oidc.enabled": "true",
        };
        for (let i = 1; i <= 9; i += 1) {
          const key = `p${i}`;
          nineProviders[`auth.oidc.providers.${key}.issuer`] = `https://${key}.idp.example.test`;
          nineProviders[`auth.oidc.providers.${key}.authorizationUrl`] =
            `https://${key}.idp.example.test/authorize`;
          nineProviders[`auth.oidc.providers.${key}.tokenUrl`] =
            `https://${key}.idp.example.test/token`;
          nineProviders[`auth.oidc.providers.${key}.jwksUrl`] =
            `https://${key}.idp.example.test/jwks`;
          nineProviders[`auth.oidc.providers.${key}.secretName`] = `occ-oidc-${key}`;
        }
        const chartCases: readonly [
          label: string,
          values: Record<string, string | boolean | number>,
          pattern: RegExp,
        ][] = [
          [
            "format character in a named provider's authorization path",
            multiProviderValues({
              "auth.oidc.providers.partner.authorizationUrl": "https://sso.example.com/au\u200bth",
            }),
            /auth\.oidc\.providers\.partner\.authorizationUrl must be an https URL/,
          ],
          [
            "mixing top-level issuer with providers",
            multiProviderValues({ "auth.oidc.issuer": fixtureOidcIssuer.issuer }),
            /auth\.oidc\.issuer cannot be combined with auth\.oidc\.providers/,
          ],
          [
            "mixing top-level enrollment with providers",
            multiProviderValues({ "auth.oidc.enrollment.admission.groupsClaim": "groups" }),
            /auth\.oidc\.enrollment cannot be combined with auth\.oidc\.providers/,
          ],
          [
            "more than 8 providers",
            nineProviders,
            /auth\.oidc\.providers supports at most 8 providers/,
          ],
          [
            "flat auth.oidc.legacyCallback set to true",
            { ...oidcUpgradeValues(recoveryUserId), "auth.oidc.legacyCallback": "true" },
            /auth\.oidc\.legacyCallback is only supported on named providers under auth\.oidc\.providers\.<key>\.legacyCallback/,
          ],
          [
            "flat auth.oidc.legacyCallback set to false",
            { ...oidcUpgradeValues(recoveryUserId), "auth.oidc.legacyCallback": "false" },
            /auth\.oidc\.legacyCallback is only supported on named providers under auth\.oidc\.providers\.<key>\.legacyCallback/,
          ],
          [
            "flat auth.oidc.legacyCallback set to a non-boolean",
            { ...oidcUpgradeValues(recoveryUserId), "auth.oidc.legacyCallback": "yes" },
            /auth\.oidc\.legacyCallback is only supported on named providers under auth\.oidc\.providers\.<key>\.legacyCallback/,
          ],
          [
            "top-level auth.oidc.legacyCallback combined with providers",
            multiProviderValues({ "auth.oidc.legacyCallback": "true" }),
            /auth\.oidc\.legacyCallback is only supported on named providers under auth\.oidc\.providers\.<key>\.legacyCallback/,
          ],
          [
            "flat auth.oidc.legacyCallback when OIDC is disabled",
            { "auth.oidc.enabled": "false", "auth.oidc.legacyCallback": "true" },
            /auth\.oidc\.legacyCallback is only supported on named providers under auth\.oidc\.providers\.<key>\.legacyCallback/,
          ],
          [
            "two legacyCallback providers",
            multiProviderValues({ "auth.oidc.providers.partner.legacyCallback": "true" }),
            /at most one provider in auth\.oidc\.providers may set legacyCallback: true/,
          ],
          [
            "missing named provider secretName",
            multiProviderValues({ "auth.oidc.providers.partner.secretName": "" }),
            /auth\.oidc\.providers\.partner requires a dedicated operator-created Secret name/,
          ],
          [
            "duplicate secretName across providers",
            multiProviderValues({ "auth.oidc.providers.partner.secretName": "occ-oidc-corp" }),
            /auth\.oidc\.providers\.partner\.secretName must name a dedicated Secret/,
          ],
          [
            "secretName colliding with auth.oidc.caSecretName",
            multiProviderValues({
              "database.caSecretName": "database-ca",
              "auth.oidc.caSecretName": "occ-oidc-corp",
              "auth.oidc.caSecretKey": "roots.pem",
            }),
            /auth\.oidc\.caSecretName must name a dedicated Secret/,
          ],
          [
            "secretName colliding with Google secretName",
            multiProviderValues({
              "auth.google.enabled": "true",
              "auth.oidc.providers.partner.secretName": "occ-google-login",
            }),
            /auth\.oidc\.providers\.partner\.secretName must name a dedicated Secret/,
          ],
          [
            "whitespace-only named displayName",
            multiProviderValues({ "auth.oidc.providers.partner.displayName": "\u3000\u00a0" }),
            /auth\.oidc\.providers\.partner\.displayName must be 1 to 40 printable characters/,
          ],
          [
            "Unicode case-folded duplicate labels",
            multiProviderValues({
              "auth.oidc.providers.corp.displayName": "Équipe",
              "auth.oidc.providers.partner.displayName": "équipe",
            }),
            /display label "équipe" conflicts with another configured sign-in provider label "Équipe"/,
          ],
          [
            "Google label collision on named provider when Google enabled",
            multiProviderValues({
              "auth.google.enabled": "true",
              "auth.oidc.providers.partner.displayName": "google",
            }),
            /display label "google" conflicts with another configured sign-in provider label "Google"/,
          ],
          [
            "Google label collision on single OIDC when Google enabled",
            {
              ...googleUpgradeValues(recoveryUserId),
              ...oidcUpgradeValues(recoveryUserId, fixtureOidcIssuer, { displayName: "Google" }),
            },
            /display label "Google" conflicts with another configured sign-in provider label "Google"/,
          ],
          [
            "duplicate button labels after collapsing spaces",
            multiProviderValues({ "auth.oidc.providers.partner.displayName": "corp  sso" }),
            /display label "corp sso" conflicts with another configured sign-in provider label "Corp SSO"/,
          ],
          [
            "unknown per-provider field",
            multiProviderValues({ "auth.oidc.providers.corp.extraField": "unexpected" }),
            /auth\.oidc\.providers\.corp\.extraField is not a supported OIDC provider setting/,
          ],
        ];
        await settle(
          chartCases.map(async ([label, values, pattern]) => {
            assert.match(await refusal(values), pattern, label);
          }),
        );
      });
    },
  );
}
