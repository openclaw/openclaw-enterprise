import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { temporaryDirectory } from "../helpers/temporary-directory.ts";
import {
  clientAddressConfiguration,
  humanLoginConfiguration,
  oidcLoginConfigurations,
  resolveClientAddress,
} from "../../apps/controller/src/auth/index.ts";
import {
  assertSecretMount,
  chartRefusal,
  deploymentEnv,
  signInSettings,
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
  type ExpectedOidc,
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
    "SCIM operator selection requires a signed subject or tenant object ID",
    tooling,
    async (context) => {
      const select = (values: Parameters<typeof render>[0]) =>
        render(values).then((objects) => signInSettings(deploymentEnv(objects, "api")));
      assert.equal((await select({})).OCC_SCIM_SOURCE, undefined);
      assert.equal((await select({})).OCC_SCIM_ANCHOR, undefined);
      // Helm upgrades can reuse values saved before these settings existed.
      const previous = await select({
        ...oidcUpgradeValues(recoveryUserId),
        "auth.scim": "null",
        "auth.oidc.scopes": "null",
      });
      assert.equal(previous.OCC_SCIM_SOURCE, undefined);
      assert.equal(previous.OCC_AUTH_OIDC_SCOPES, undefined);
      const values = {
        ...oidcUpgradeValues(recoveryUserId),
        "auth.scim.enabled": true,
        "auth.scim.source": "directory",
        "auth.passwordSignIn": "recovery-only",
      };
      const reserved = await select(values);
      assert.equal(reserved.OCC_SCIM_SOURCE, "directory");
      assert.equal(reserved.OCC_SCIM_ANCHOR, "sub");
      assert.equal(reserved.OCC_SCIM_GROUP_ALLOWLIST, undefined);
      assert.equal(reserved.OCC_AUTH_OIDC_SCOPES, undefined);

      // A values file represents an explicit empty list, which --set cannot express.
      const withGroups = async (groupAllowlist: readonly unknown[]) => {
        const path = join(await temporaryDirectory(context, "occ-scim-"), "values.json");
        await writeFile(path, JSON.stringify({ auth: { scim: { groupAllowlist } } }));
        return render(values, [path]);
      };
      const closed = signInSettings(deploymentEnv(await withGroups([]), "api"));
      assert.equal(closed.OCC_SCIM_GROUP_ALLOWLIST, "[]");
      // Kubernetes expands $(NAME) in environment values unless the dollar is escaped.
      const pinned = {
        displayName: "Senior Editors",
        externalId: "directory-editors",
        allowRemovalsWithoutExternalId: true,
      };
      const restricted = await withGroups(["Editors", "dir-$(OCC_SCIM_SOURCE)", pinned]);
      const api = resolveSecrets(signInSettings(deploymentEnv(restricted, "api")));
      assert.deepEqual(JSON.parse(api.OCC_SCIM_GROUP_ALLOWLIST!), [
        "Editors",
        "dir-$$(OCC_SCIM_SOURCE)",
        pinned,
      ]);
      assert.equal(
        signInSettings(deploymentEnv(restricted, "worker")).OCC_SCIM_GROUP_ALLOWLIST,
        undefined,
      );
      await startsUp(api);
      assert.equal(
        await startupCode({ ...resolveSecrets(await select({})), OCC_SCIM_GROUP_ALLOWLIST: "[]" }),
        "SCIM_GROUP_ALLOWLIST_INVALID",
      );
      for (const setting of [
        "invalid",
        "null",
        JSON.stringify([" "]),
        JSON.stringify(["x".repeat(201)]),
        JSON.stringify(["bad\ud800"]),
        JSON.stringify([{ displayName: "Editors" }]),
        JSON.stringify([{ ...pinned, externalId: "" }]),
        JSON.stringify([{ ...pinned, unknown: "extra" }]),
        JSON.stringify([{ ...pinned, allowRemovalsWithoutExternalId: "true" }]),
        JSON.stringify([{ displayName: "Editors", allowRemovalsWithoutExternalId: true }]),
        JSON.stringify([pinned, " Senior Editors "]),
      ]) {
        assert.equal(
          await startupCode({ ...api, OCC_SCIM_GROUP_ALLOWLIST: setting }),
          "SCIM_GROUP_ALLOWLIST_INVALID",
        );
      }

      const tenant = "https://login.microsoftonline.com/11111111-1111-4111-8111-111111111111";
      const objectId = await select({
        ...values,
        "auth.scim.anchor": "oid",
        "auth.oidc.issuer": tenant + "/v2.0",
        "auth.oidc.authorizationUrl": tenant + "/oauth2/v2.0/authorize",
        "auth.oidc.tokenUrl": tenant + "/oauth2/v2.0/token",
        "auth.oidc.jwksUrl": tenant + "/discovery/v2.0/keys",
      });
      assert.equal(objectId.OCC_SCIM_ANCHOR, "oid");

      const signedSubjectValues = {
        ...values,
        "auth.scim.anchor": "sub",
        "auth.oidc.scopes": "openid email",
      };
      const signedSubject = await select(signedSubjectValues);
      assert.equal(signedSubject.OCC_SCIM_ANCHOR, "sub");
      assert.equal(signedSubject.OCC_AUTH_OIDC_SCOPES, "openid email");
      assert.equal(
        (await select({ ...signedSubjectValues, "auth.oidc.scopes": "  openid  email openid  " }))
          .OCC_AUTH_OIDC_SCOPES,
        "  openid  email openid  ",
      );

      for (const overrides of [
        { "auth.oidc.enabled": false },
        { "auth.passwordSignIn": "all" },
        { "auth.scim.source": "unsafe!" },
        { "auth.scim.anchor": "email" },
        { "auth.scim.anchor": "verified-email" },
        { "auth.scim.anchor": "oid" },
        { "auth.scim.bearer": "forbidden" },
        { "auth.scim.groupAllowlist[0].externalId": "unpaired" },
        {
          "auth.scim.groupAllowlist[0].displayName": "Editors",
          "auth.scim.groupAllowlist[0].externalId": "source",
          "auth.scim.groupAllowlist[0].allowRemovalsWithoutExternalId": "yes",
        },
      ]) {
        assert.match(await chartRefusal({ ...values, ...overrides }), /scim|auth\.recoveryUserId/i);
      }
      for (const scopes of ["email", "openid\temail"]) {
        assert.match(
          await chartRefusal({ ...signedSubjectValues, "auth.oidc.scopes": scopes }),
          /scim|scopes/i,
        );
      }
    },
  );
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
      assert.ok(parsed.google);
      assert.deepEqual(parsed.google.allowedDomains, ["example.com"]);
      assert.equal(parsed.oidcProviders?.[0]?.config.displayName, "Continue");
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
      const { oidcProviders } = humanLoginConfiguration(environment);
      assert.equal(oidcProviders?.[0]?.config.displayName, "single sign-on");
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
      const oidc: ExpectedOidc = {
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
        parsed: ExpectedOidc,
        issuer: Parameters<typeof oidcUpgradeSettings>[1] = fixtureOidcIssuer,
        extra?: Parameters<typeof oidcUpgradeSettings>[2],
      ): AcceptedSignInCase => ({
        label,
        values: oidcUpgradeValues(recoveryUserId, issuer, extra),
        settings: oidcUpgradeSettings(recoveryUserId, issuer, extra),
        parsed: { oidcProviders: [{ route: "oidc", config: parsed }] },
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
              oidcProviders: [{ route: "oidc", config: oidc }],
              passwordSignIn: "recovery-only",
            },
          },
        ]),
      ]);

      const multiSecrets = {
        ...secrets,
        "occ-oidc-corp/corp-client-id": "chart-parity-corp-client-id",
        "occ-oidc-corp/corp-client-secret": "chart-parity-corp-client-secret",
        "occ-oidc-partner/client-id": "chart-parity-partner-client-id",
        "occ-oidc-partner/client-secret": "chart-parity-partner-client-secret",
      };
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
            OCC_AGENT_NATIVE_ADMIN_GIT_COAUTHOR_ENABLED: "false",
            OCC_AGENT_NATIVE_ADMIN_DOMAIN: defaultInstallSettings.OCC_AGENT_NATIVE_ADMIN_DOMAIN,
            OCC_GATEWAY_API_KEY_PATH: defaultInstallSettings.OCC_GATEWAY_API_KEY_PATH,
          });
          assert.ok(
            !deploymentEnv(objects, "worker").some(({ name }) => name.startsWith("OCC_AUTH_OIDC_")),
          );
          const environment = resolveSecrets(rendered, multiSecrets);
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
          assert.equal(human.oidcProviders?.length, 2);
          await startsUp(environment, "multi-provider OIDC");
          assert.match(
            await refusal(
              multiProviderValues({
                "auth.passwordSignIn": "recovery-only",
                "auth.scim.enabled": "true",
                "auth.scim.source": "directory",
              }),
            ),
            /auth.scim requires flat OIDC/,
          );
          assert.match(
            await refusal(multiProviderValues({ "auth.oidc.scopes": "openid" })),
            /auth.oidc.scopes cannot be combined/,
          );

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
          const hostOnly = resolveSecrets(hostOnlySettings, multiSecrets);
          await startsUp(hostOnly, "named-only OIDC host-only");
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
              ...hostOnly,
              OCC_AUTH_GOOGLE_CLIENT_ID: secrets["occ-google-login/client-id"],
              OCC_AUTH_GOOGLE_CLIENT_SECRET: secrets["occ-google-login/client-secret"],
            }),
            "EXTERNAL_SIGN_IN_NATIVE_ADMIN_UNSUPPORTED",
          );

          // Each provider keeps its own admission policy. With Google disabled, a named
          // provider may use that button label.
          const enrolled = await render(
            multiProviderValues({
              "auth.oidc.providers.corp.enrollment.admission.groupsClaim": "groups",
              "auth.oidc.providers.corp.enrollment.admission.anyOf[0]": "staff",
              "auth.oidc.providers.partner.enrollment.admission.groupsClaim": "teams",
              "auth.oidc.providers.partner.enrollment.admission.anyOf[0]": "partners",
              "auth.oidc.providers.partner.displayName": "Google",
            }),
          );
          const settings = signInSettings(deploymentEnv(enrolled, "api"));
          const { oidcProviders } = humanLoginConfiguration(resolveSecrets(settings, multiSecrets));
          assert.equal(oidcProviders?.[1]?.config.displayName, "Google");
          assert.deepEqual(
            oidcProviders?.map(({ key, config }) => [key, config.enrollment?.admission]),
            [
              ["corp", { groupsClaim: "groups", anyOf: ["staff"] }],
              ["partner", { groupsClaim: "teams", anyOf: ["partners"] }],
            ],
          );
        },
      );

      await t.test("Helm escapes literal OIDC settings for Pod environment expansion", async () => {
        const literal = "$(OCC_AUTH_OIDC_CORP_CLIENT_SECRET)/$$";
        const escaped = "$$(OCC_AUTH_OIDC_CORP_CLIENT_SECRET)/$$$$";
        const flat = await render(
          oidcUpgradeValues(recoveryUserId, fixtureOidcIssuer, {
            displayName: "$(OCC_AUTH_OIDC_CLIENT_ID) $$",
          }),
        );
        assert.equal(
          signInSettings(deploymentEnv(flat, "api")).OCC_AUTH_OIDC_DISPLAY_NAME,
          "$$(OCC_AUTH_OIDC_CLIENT_ID) $$$$",
        );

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
            const env = resolveSecrets(signInSettings(deploymentEnv(objects, "api")), multiSecrets);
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
            /OCC_AUTH_OIDC_PARTNER_ISSUER must be an https URL/,
          );
          assert.equal(await startupCode(unassigned), "OIDC_PROVIDER_SETTINGS_INVALID");
        },
      );

      await t.test(
        "quoted YAML 1.1 boolean-like provider keys preserve their spelling through Helm",
        async (context) => {
          const directory = await temporaryDirectory(context, "occ-oidc-yaml-key-");
          const valuesPath = join(directory, "values.yaml");
          const provider = { ...partnerIssuer, secretName: "occ-oidc-partner" };
          await writeFile(
            valuesPath,
            [
              "auth:",
              "  oidc:",
              "    enabled: true",
              "    providers:",
              `      "on": ${JSON.stringify(provider)}`,
              "",
            ].join("\n"),
          );
          const objects = await render(
            { "auth.recoveryUserId": recoveryUserId, "agentNativeAdmin.enabled": "false" },
            [valuesPath],
          );
          const rendered = signInSettings(deploymentEnv(objects, "api"));
          assert.equal(rendered.OCC_AUTH_OIDC_PROVIDERS, "on");
          assert.deepEqual(rendered.OCC_AUTH_OIDC_ON_CLIENT_ID, {
            secretKeyRef: { name: "occ-oidc-partner", key: "client-id" },
          });
          assert.deepEqual(rendered.OCC_AUTH_OIDC_ON_CLIENT_SECRET, {
            secretKeyRef: { name: "occ-oidc-partner", key: "client-secret" },
          });
          const environment = resolveSecrets(rendered, multiSecrets);
          assert.deepEqual(oidcLoginConfigurations(environment), [
            {
              key: "on",
              route: "oidc/on",
              config: {
                ...partnerIssuer,
                clientId: multiSecrets["occ-oidc-partner/client-id"],
                clientSecret: multiSecrets["occ-oidc-partner/client-secret"],
                tokenAuth: "client_secret_post",
                displayName: "on",
              },
            },
          ]);
          await startsUp(environment, "quoted boolean-like OIDC provider key");
        },
      );

      // Installation profiles omit disabled providers. Only direct Helm values can
      // leave a misplaced callback flag on a disabled OIDC configuration.
      await t.test("disabled OIDC rejects a top-level legacyCallback", async () => {
        assert.match(
          await refusal({ "auth.oidc.enabled": "false", "auth.oidc.legacyCallback": "true" }),
          /auth\.oidc\.legacyCallback is only supported on named providers under auth\.oidc\.providers\.<key>\.legacyCallback/,
        );
      });
    },
  );
}
