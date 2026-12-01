import assert from "node:assert/strict";
import { cp, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

// Inspect the exact immutable controller already imported into the selected cluster.
// Current images serve in-process HTTP /healthz and /readyz probes; older incumbent
// images rely on the scripts/production-healthcheck.{mjs,ts} exec probe.
export const inspectWorkerProbe = [
  "node",
  "-p",
  "require('node:fs').lstatSync('apps/controller/src/worker/health-listener.ts', { throwIfNoEntry: false })?.isFile() ? 'http' : ['mjs', 'ts'].filter(ext => require('node:fs').lstatSync('scripts/production-healthcheck.' + ext, { throwIfNoEntry: false })?.isFile()).join(',')",
];

export async function initialUpgradeChart(
  harnessRoot: string,
  directory: string,
  probeKind: string,
) {
  if (probeKind === "http") {
    return join(harnessRoot, "deploy/helm/openclaw-enterprise");
  }
  assert.ok(
    probeKind === "mjs" || probeKind === "ts",
    "The incumbent controller must provide exactly one supported worker probe.",
  );
  return stageHistoricalWorkerChart(harnessRoot, directory, probeKind);
}

const reviewedSource = "7e1ac6d88e3893c3d4e6444fb3b9b9776519a3fb";

export async function stageSigninChart({
  harnessRoot,
  directory,
  plan,
}: {
  harnessRoot: string;
  directory: string;
  plan: {
    fixture: string;
    previous: { reviewedSource?: unknown };
    candidate: { reviewedSource?: unknown };
  };
}): Promise<string> {
  assert.equal(plan.fixture, "v3-to-v3");
  // The bound plan identifies the exact reviewed production inputs for both
  // images. That pair contains the historical probe throughout the image cuts.
  assert.equal(plan.previous.reviewedSource, reviewedSource);
  assert.equal(plan.candidate.reviewedSource, reviewedSource);

  return stageHistoricalWorkerChart(harnessRoot, directory, "mjs");
}

function replaceOnce(source: string, pattern: string, replacement: string, label: string): string {
  const first = source.indexOf(pattern);
  assert.notEqual(first, -1, `Expected ${label} in templates/deployments.yaml.`);
  assert.equal(
    source.indexOf(pattern, first + pattern.length),
    -1,
    `Expected a single ${label} in templates/deployments.yaml.`,
  );
  return source.slice(0, first) + replacement + source.slice(first + pattern.length);
}

async function stageHistoricalWorkerChart(
  harnessRoot: string,
  directory: string,
  extension: "mjs" | "ts",
): Promise<string> {
  const source = join(harnessRoot, "deploy/helm/openclaw-enterprise");
  const template = "templates/deployments.yaml";
  const deployments = await readFile(join(source, template), "utf8");
  const script = `scripts/production-healthcheck.${extension}`;

  let historical = replaceOnce(
    deployments,
    `        - name: chatgpt-admin
          secret:
            secretName: {{ $chatgpt.secretName | quote }}
            items:
              - key: {{ $chatgpt.key | quote }}
                path: admin-key
        {{- end }}
        {{- end }}`,
    `        - name: chatgpt-admin
          secret:
            secretName: {{ $chatgpt.secretName | quote }}
            items:
              - key: {{ $chatgpt.key | quote }}
                path: admin-key
        {{- end }}
        {{- else }}
        - name: worker-readiness
          emptyDir:
            sizeLimit: 1Mi
        {{- end }}`,
    "worker volume block",
  );
  historical = replaceOnce(
    historical,
    `            {{- else }}
            - name: OCC_WORKER_HEALTH_HOST
              valueFrom:
                fieldRef:
                  fieldPath: status.podIP
            - name: OCC_WORKER_HEALTH_PORT
              value: {{ $.Values.worker.healthPort | quote }}`,
    `            {{- else }}
            - name: OCC_WORKER_READINESS_PATH
              value: /run/openclaw-worker/ready
            - name: OCC_WORKER_LIVENESS_PATH
              value: /run/openclaw-worker/alive`,
    "worker health environment block",
  );
  historical = replaceOnce(
    historical,
    `            - name: chatgpt-admin
              mountPath: /etc/openclaw/chatgpt
              readOnly: true
            {{- end }}
            {{- end }}`,
    `            - name: chatgpt-admin
              mountPath: /etc/openclaw/chatgpt
              readOnly: true
            {{- end }}
            {{- else }}
            - name: worker-readiness
              mountPath: /run/openclaw-worker
            {{- end }}`,
    "worker volumeMount block",
  );
  historical = replaceOnce(
    historical,
    `          ports:
            {{- if and (eq $component "worker") $.Values.openshellGit.enabled }}
            - name: openshell-git
              containerPort: {{ $.Values.openshellGit.port }}
            {{- end }}
            {{- if $.Values.metrics.enabled }}
            - name: metrics
              containerPort: {{ $.Values.metrics.port }}
            {{- end }}
            {{- if eq $component "api" }}
            - name: http
              containerPort: {{ $.Values.api.port }}
            {{- if $.Values.egressAuthority.enabled }}
            - name: egress-tls
              containerPort: {{ $.Values.egressAuthority.port }}
            {{- end }}
            {{- else }}
            - name: health
              containerPort: {{ $.Values.worker.healthPort }}
            {{- end }}`,
    `          {{- if or (eq $component "api") $.Values.metrics.enabled (and (eq $component "worker") $.Values.openshellGit.enabled) }}
          ports:
            {{- if and (eq $component "worker") $.Values.openshellGit.enabled }}
            - name: openshell-git
              containerPort: {{ $.Values.openshellGit.port }}
            {{- end }}
            {{- if $.Values.metrics.enabled }}
            - name: metrics
              containerPort: {{ $.Values.metrics.port }}
            {{- end }}
            {{- if eq $component "api" }}
            - name: http
              containerPort: {{ $.Values.api.port }}
            {{- if $.Values.egressAuthority.enabled }}
            - name: egress-tls
              containerPort: {{ $.Values.egressAuthority.port }}
            {{- end }}
            {{- end }}
          {{- end }}`,
    "worker ports block",
  );
  historical = replaceOnce(
    historical,
    `          {{- else }}
          # The worker serves /healthz and /readyz in-process on its Pod IP, avoiding
          # cold Node spawns inside its CPU limit. A 2 s readiness period lets the worker
          # report ready promptly after its run loop completes the first queue-health pass.
          readinessProbe:
            httpGet:
              path: /readyz
              port: health
            periodSeconds: 2
          livenessProbe:
            httpGet:
              path: /healthz
              port: health
          # Like the API, a slow boot (module loading, database, Kubernetes preflight)
          # gets 2 min before liveness starts. A 1 s period lets startup settle as soon
          # as the worker starts listening.
          startupProbe:
            httpGet:
              path: /healthz
              port: health
            periodSeconds: 1
            failureThreshold: 120
          {{- end }}`,
    `          {{- else }}
          readinessProbe:
            exec:
              command: [node, ${script}, worker, ready]
            timeoutSeconds: 5
          livenessProbe:
            exec:
              command: [node, ${script}, worker]
            timeoutSeconds: 5
          startupProbe:
            exec:
              command: [node, ${script}, worker]
            timeoutSeconds: 5
            periodSeconds: 5
            failureThreshold: 24
          {{- end }}`,
    "worker probes block",
  );
  assert.ok(!historical.includes("OCC_WORKER_HEALTH_"));

  const staged = join(directory, "historical-worker-chart");
  await mkdir(staged, { mode: 0o700 });
  await cp(source, staged, { recursive: true });
  await writeFile(join(staged, template), historical);
  return staged;
}
