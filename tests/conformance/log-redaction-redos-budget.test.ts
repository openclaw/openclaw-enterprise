import assert from "node:assert/strict";
import test from "node:test";

import {
  maskPemBlockLines,
  maskRuntimeEventText,
  redactArgvCredentials,
  redactRuntimeLogText,
  stripRuntimeLogControls,
} from "../../packages/occ/src/runtime-logs/redact.ts";
import { sanitizeRuntimeLogText } from "../../packages/occ/src/runtime-logs/sanitize.ts";
import { syntheticCredentialUrl } from "../fixtures/synthetic-credential-url.mjs";
import { cpuTimeMs } from "../helpers/cpu-time.ts";

const LINE_BYTES = 32 * 1024;
const SINGLE_LINE_BUDGET_MS = 100;
const BURST_COUNT = 20;
const BURST_BUDGET_MS = 250;

function repeatToBytes(unit: string, totalBytes = LINE_BYTES, suffix = ""): string {
  const target = Math.max(0, totalBytes - suffix.length);
  return unit.repeat(Math.ceil(target / unit.length)).slice(0, target) + suffix;
}

function embedInPadding(
  unit: string,
  middleSecret: string,
  tailSecret: string,
  totalBytes = LINE_BYTES,
): string {
  const middleToken = ` ${middleSecret} `;
  const tailToken = ` ${tailSecret}`;
  const available = Math.max(0, totalBytes - middleToken.length - tailToken.length);
  const firstHalf = Math.floor(available / 2);
  const secondHalf = available - firstHalf;
  return repeatToBytes(unit, firstHalf) + middleToken + repeatToBytes(unit, secondHalf) + tailToken;
}

interface AdversarialCase {
  readonly name: string;
  readonly unit: string;
  readonly suffix?: string;
}

const REDACT_ADVERSARIAL_CASES: readonly AdversarialCase[] = [
  { name: "bearer near-miss prefix", unit: "Bearer " },
  { name: "bearer token near-miss", unit: "bearer token " },
  { name: "bearer literal escape", unit: "bearer\\n" },
  { name: "ghp near-miss prefix", unit: "ghp_1234567 " },
  { name: "github_pat near-miss prefix", unit: "github_pat_abc " },
  { name: "sk near-miss prefix", unit: "sk-1234567 " },
  { name: "sk-ant near-miss prefix", unit: "sk-ant-123 " },
  { name: "pem BEGIN near-miss", unit: "-----BEGIN A " },
  { name: "authorization equals near-miss", unit: "authorization=" },
  { name: "authorization colon newline near-miss", unit: "authorization:\n" },
  { name: "authorization percent-encoded", unit: "Authorization%3A%20" },
  { name: "password percent-encoded", unit: "password%3D" },
  { name: "nested JSON token key", unit: '{"token":"a ' },
  { name: "escaped JSON secret key", unit: '{\\"secret\\":\\"a ' },
  { name: "deeply nested JSON braces", unit: '{"a":' },
  { name: "near-JWT hyphenated run", unit: "-eyJa" },
  { name: "near-JWT 8-char segments", unit: "-eyJaaaa" },
  { name: "repeated URL scheme colons", unit: "://a:b" },
  { name: "repeated URL path query", unit: "http://a/b?c=" },
  { name: "repeated bare path separators", unit: "=/", suffix: "?" },
  { name: "repeated percent encodings", unit: "%3D%3A%20" },
  { name: "repeated token keyword run", unit: "token" },
  { name: "repeated lftp argv user flag", unit: "lftp -u x " },
  { name: "repeated smbclient argv user flag", unit: "smbclient -U x " },
  { name: "repeated basic base64 near-miss", unit: "basic aaaaaaaa=== " },
];

const EMBEDDED_SECRETS = [
  {
    label: "bearer",
    raw: "Bearer tok_live_9876543210abcdef",
    leakedNeedle: "tok_live_9876543210abcdef",
  },
  {
    label: "github-pat",
    raw: "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456",
    leakedNeedle: "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456",
  },
  {
    label: "openai-sk",
    raw: "sk-proj-9876543210abcdefghijklmnop",
    leakedNeedle: "sk-proj-9876543210abcdefghijklmnop",
  },
  {
    label: "jwt",
    raw: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzNDUifQ.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
    leakedNeedle: "eyJzdWIiOiJ1c2VyMTIzNDUifQ",
  },
  {
    label: "authorization-header",
    raw: "Authorization=secretValue99887766",
    leakedNeedle: "secretValue99887766",
  },
  {
    label: "url-userinfo",
    raw: syntheticCredentialUrl({
      username: "svcuser",
      password: "superSecretPass42",
      host: "internal.example.test",
      pathname: "/api",
      search: "?k=v",
    }),
    leakedNeedle: "superSecretPass42",
  },
  {
    label: "pem",
    raw: "-----BEGIN PRIVATE KEY-----MIIBVQIBADANBgkqhkiG9w0BAQEFAASC-----END PRIVATE KEY-----",
    leakedNeedle: "MIIBVQIBADANBgkqhkiG9w0BAQEFAASC",
  },
  {
    label: "argv-lftp",
    raw: "lftp -u alice,s3cr3tLftpPass99 ftp.example.test",
    leakedNeedle: "s3cr3tLftpPass99",
  },
] as const;

function runFullRedactionPipeline(input: string): string {
  const stripped = stripRuntimeLogControls(input);
  const argvRedacted = redactArgvCredentials(stripped);
  const textRedacted = redactRuntimeLogText(argvRedacted);
  return maskRuntimeEventText(textRedacted);
}

test("runtime log redaction stays within CPU budget and masks embedded secrets in 32 KiB adversarial lines", () => {
  // Warm up JIT before enforcing CPU budgets.
  runFullRedactionPipeline(repeatToBytes("warm-up "));
  sanitizeRuntimeLogText(repeatToBytes("warm-up "));

  for (let index = 0; index < REDACT_ADVERSARIAL_CASES.length; index += 1) {
    const entry = REDACT_ADVERSARIAL_CASES[index]!;
    const purePadding = repeatToBytes(entry.unit, LINE_BYTES, entry.suffix ?? "");
    const elapsedPure = cpuTimeMs(
      () => {
        runFullRedactionPipeline(purePadding);
      },
      { budgetMs: SINGLE_LINE_BUDGET_MS },
    );
    assert.ok(
      elapsedPure < SINGLE_LINE_BUDGET_MS,
      `${entry.name} (pure 32 KiB padding) took ${elapsedPure.toFixed(2)} ms CPU (budget ${SINGLE_LINE_BUDGET_MS} ms)`,
    );

    // Pair every adversarial shape with two distinct real secrets embedded inside and at the tail.
    const middleSecret = EMBEDDED_SECRETS[index % EMBEDDED_SECRETS.length]!;
    const tailSecret = EMBEDDED_SECRETS[(index + 3) % EMBEDDED_SECRETS.length]!;
    const withSecrets = embedInPadding(entry.unit, middleSecret.raw, tailSecret.raw);
    let output = "";
    const elapsedWithSecrets = cpuTimeMs(
      () => {
        output = runFullRedactionPipeline(withSecrets);
      },
      { budgetMs: SINGLE_LINE_BUDGET_MS },
    );
    assert.ok(
      elapsedWithSecrets < SINGLE_LINE_BUDGET_MS,
      `${entry.name} (with embedded secrets) took ${elapsedWithSecrets.toFixed(2)} ms CPU (budget ${SINGLE_LINE_BUDGET_MS} ms)`,
    );
    assert.equal(
      output.includes(middleSecret.leakedNeedle),
      false,
      `${entry.name} leaked middle ${middleSecret.label} secret`,
    );
    assert.equal(
      output.includes(tailSecret.leakedNeedle),
      false,
      `${entry.name} leaked tail ${tailSecret.label} secret`,
    );
    assert.equal(
      output.includes("[redacted:"),
      true,
      `${entry.name} expected redaction markers in output`,
    );
  }
});

test("runtime log redaction burst of 20 adversarial 32 KiB lines stays within event-loop budget", () => {
  const burst: string[] = [];
  for (let i = 0; i < BURST_COUNT; i += 1) {
    const entry = REDACT_ADVERSARIAL_CASES[i % REDACT_ADVERSARIAL_CASES.length]!;
    const secret = EMBEDDED_SECRETS[i % EMBEDDED_SECRETS.length]!;
    burst.push(embedInPadding(entry.unit, secret.raw, `ghp_${"Z".repeat(24)}${i}`));
  }
  // Warm up.
  runFullRedactionPipeline(burst[0]!);

  const outputs: string[] = [];
  const elapsedBurst = cpuTimeMs(
    () => {
      outputs.length = 0;
      for (const line of burst) {
        outputs.push(runFullRedactionPipeline(line));
      }
    },
    { budgetMs: BURST_BUDGET_MS },
  );
  assert.ok(
    elapsedBurst < BURST_BUDGET_MS,
    `burst of ${BURST_COUNT} adversarial 32 KiB lines took ${elapsedBurst.toFixed(2)} ms CPU (budget ${BURST_BUDGET_MS} ms)`,
  );
  for (let i = 0; i < BURST_COUNT; i += 1) {
    const secret = EMBEDDED_SECRETS[i % EMBEDDED_SECRETS.length]!;
    assert.equal(outputs[i]!.includes(secret.leakedNeedle), false);
    assert.equal(outputs[i]!.includes(`ghp_${"Z".repeat(24)}${i}`), false);
  }
});

test("maskPemBlockLines stays linear on 32 KiB adversarial PEM-shaped lines", () => {
  const hostilePages: readonly (readonly string[])[] = [
    [
      "-----BEGIN RSA PRIVATE KEY-----",
      " ".repeat(16 * 1024) + "DEK-Info: AES-128-CBC," + "A".repeat(16 * 1024),
      "-----END RSA PRIVATE KEY-----",
    ],
    [repeatToBytes("-----BEGIN "), repeatToBytes("A"), repeatToBytes("-----END ")],
    [
      "-----BEGIN PRIVATE KEY-----",
      repeatToBytes("ABCD"),
      repeatToBytes("EFGH"),
      "-----END PRIVATE KEY----- trailing ghp_1234567890abcdefghijklmnop",
    ],
  ];
  for (const page of hostilePages) {
    let masked: ReadonlyMap<number, string> = new Map();
    const elapsed = cpuTimeMs(
      () => {
        masked = maskPemBlockLines(page);
      },
      { budgetMs: SINGLE_LINE_BUDGET_MS },
    );
    assert.ok(
      elapsed < SINGLE_LINE_BUDGET_MS,
      `maskPemBlockLines took ${elapsed.toFixed(2)} ms CPU`,
    );
    assert.ok(masked.size >= 0);
  }
  const endMasked = maskPemBlockLines(hostilePages[2]!);
  assert.equal(endMasked.get(1), "[redacted:pem]");
  assert.equal(endMasked.get(2), "[redacted:pem]");
  assert.equal(redactRuntimeLogText(endMasked.get(3)!), "[redacted:pem] trailing [redacted:token]");
});
