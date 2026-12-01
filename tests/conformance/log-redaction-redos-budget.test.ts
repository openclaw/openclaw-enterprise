import assert from "node:assert/strict";
import test from "node:test";

import {
  loggedErrorText,
  resemblesCredential,
  WITHHELD_ERROR_TEXT,
} from "../../apps/controller/src/logging.ts";
import {
  maskPemBlockLines,
  maskRuntimeEventText,
  redactArgvCredentials,
  redactRuntimeLogText,
  stripRuntimeLogControls,
} from "../../packages/occ/src/runtime-logs/redact.ts";
import { sanitizeRuntimeLogText } from "../../packages/occ/src/runtime-logs/sanitize.ts";
import { cpuTimeMs } from "../helpers/cpu-time.ts";

const LINE_BYTES = 32 * 1024;
const SINGLE_LINE_BUDGET_MS = 50;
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
    raw: "https://svcuser:superSecretPass42@internal.example.test/api?k=v",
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

test("controller logging.ts resemblesCredential and loggedErrorText stay linear on 32 KiB adversarial lines", () => {
  const loggingHostileCases: readonly {
    readonly name: string;
    readonly padding: string;
    readonly benignExpected: boolean;
  }[] = [
    { name: "near-JWT -eyJa", padding: repeatToBytes("-eyJa"), benignExpected: false },
    { name: "near-JWT -eyJaaaa", padding: repeatToBytes("-eyJaaaa"), benignExpected: false },
    {
      name: "near-JWT -eyJaaaaaaaa",
      padding: repeatToBytes("-eyJaaaaaaaa"),
      benignExpected: false,
    },
    { name: "URL scheme ://:", padding: repeatToBytes("://:"), benignExpected: false },
    { name: "URL scheme ://a:", padding: repeatToBytes("://a:"), benignExpected: false },
    { name: "URL scheme ://a:b", padding: repeatToBytes("://a:b"), benignExpected: false },
    { name: "leading @ then ://:", padding: "@ " + repeatToBytes("://:"), benignExpected: false },
    {
      name: "URL paths ://a/ then @",
      padding: repeatToBytes("://a/", LINE_BYTES, "@"),
      benignExpected: false,
    },
    { name: "PEM BEGIN near-miss", padding: repeatToBytes("-----BEGIN A "), benignExpected: false },
    {
      name: "Basic prose near-miss",
      padding: "Basic " + "a".repeat(LINE_BYTES - 6),
      benignExpected: false,
    },
    {
      name: "authorization header near-miss",
      padding: repeatToBytes("authorization: a "),
      benignExpected: false,
    },
    { name: "nested JSON string", padding: repeatToBytes('{"a":"b",'), benignExpected: false },
    {
      name: "repeated percent-encodings",
      padding: repeatToBytes("%3D%3A%2F"),
      benignExpected: false,
    },
    { name: "Bearer near-miss no token", padding: repeatToBytes("Bearer "), benignExpected: true },
  ];

  // Warm up JIT.
  resemblesCredential(repeatToBytes("warm-up "));
  loggedErrorText(repeatToBytes("warm-up "));

  for (const entry of loggingHostileCases) {
    let benignResult = false;
    const elapsedBenign = cpuTimeMs(
      () => {
        benignResult = resemblesCredential(entry.padding);
      },
      { budgetMs: SINGLE_LINE_BUDGET_MS },
    );
    assert.ok(
      elapsedBenign < SINGLE_LINE_BUDGET_MS,
      `resemblesCredential(${entry.name}) took ${elapsedBenign.toFixed(2)} ms CPU (budget ${SINGLE_LINE_BUDGET_MS} ms)`,
    );
    assert.equal(
      benignResult,
      entry.benignExpected,
      `${entry.name} benign classification mismatch`,
    );

    if (!entry.benignExpected) {
      // Embed real credentials at the end of the 32 KiB adversarial padding and confirm detection.
      for (const secret of [
        "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.sig",
        "https://user:pa/ss@host.example",
        "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456",
        "sk-proj-9876543210abcdefghijklmnop",
        "Bearer tokenValue123456",
        "-----BEGIN PRIVATE KEY-----",
      ]) {
        const line = entry.padding.slice(0, LINE_BYTES - secret.length - 1) + " " + secret;
        let detected = false;
        const elapsedDetected = cpuTimeMs(
          () => {
            detected = resemblesCredential(line);
          },
          { budgetMs: SINGLE_LINE_BUDGET_MS },
        );
        assert.ok(
          elapsedDetected < SINGLE_LINE_BUDGET_MS,
          `resemblesCredential(${entry.name} + secret) took ${elapsedDetected.toFixed(2)} ms CPU`,
        );
        assert.equal(detected, true, `${entry.name} failed to detect trailing secret`);
      }
    }
  }

  // Burst of 20 adversarial 32 KiB lines through resemblesCredential + loggedErrorText.
  const burst = Array.from({ length: BURST_COUNT }, (_, i) => {
    const entry = loggingHostileCases[i % loggingHostileCases.length]!;
    return entry.padding;
  });
  const elapsedBurst = cpuTimeMs(
    () => {
      for (const line of burst) {
        resemblesCredential(line);
        loggedErrorText(line);
      }
    },
    { budgetMs: BURST_BUDGET_MS },
  );
  assert.ok(
    elapsedBurst < BURST_BUDGET_MS,
    `logging.ts burst of ${BURST_COUNT} adversarial 32 KiB lines took ${elapsedBurst.toFixed(2)} ms CPU (budget ${BURST_BUDGET_MS} ms)`,
  );

  // Whitespace/control padding cannot push a credential past loggedErrorText's check window.
  const paddedSecret = "\t \r\n\u200b".repeat(4000) + "ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ123456";
  assert.equal(loggedErrorText(paddedSecret), WITHHELD_ERROR_TEXT);
});

test("controller logging.ts linear JWT and URL userinfo matchers agree with reference semantics", () => {
  // Deterministic PRNG verifying exact boundary equivalence against reference regexes on short inputs.
  let state = 0x9e3779b9;
  const nextInt = (max: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state % max;
  };
  const referenceJwt = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\./;
  const referenceUserinfo = /:\/\/[^\s/?#@:]*(?::[^\s?#@]*)?@/;
  const jwtPieces = ["eyJ", "aaaaaaaa", "12345678", "a", "-", "_", ".", " ", "Z", "/"];
  const urlPieces = ["://", ":", "/", "@", "?", "#", " ", "a", "user", "pass", "\t"];

  for (let i = 0; i < 600; i += 1) {
    let jwtCandidate = "";
    const jwtLen = 2 + nextInt(8);
    for (let j = 0; j < jwtLen; j += 1) {
      jwtCandidate += jwtPieces[nextInt(jwtPieces.length)]!;
    }
    assert.equal(
      resemblesCredential(jwtCandidate),
      referenceJwt.test(jwtCandidate),
      `JWT parity mismatch for ${JSON.stringify(jwtCandidate)}`,
    );

    let urlCandidate = "";
    const urlLen = 2 + nextInt(8);
    for (let j = 0; j < urlLen; j += 1) {
      urlCandidate += urlPieces[nextInt(urlPieces.length)]!;
    }
    assert.equal(
      resemblesCredential(urlCandidate),
      referenceUserinfo.test(urlCandidate),
      `URL userinfo parity mismatch for ${JSON.stringify(urlCandidate)}`,
    );
  }
});
