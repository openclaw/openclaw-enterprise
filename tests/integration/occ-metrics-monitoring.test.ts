import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual, promisify } from "node:util";
import test from "node:test";
import { createOccMetrics } from "../../apps/controller/src/metrics/index.ts";
import { startMetricsListener } from "../../apps/controller/src/metrics/listener.ts";
import { asRecord } from "../../packages/utils/src/index.ts";
import { failureSecrets, redactOutputLines } from "../../scripts/ci/failure-redaction.ts";
import { metricsMonitoringImages } from "../../scripts/ci/metrics-monitoring-images.ts";
import { availablePort } from "../helpers/available-port.ts";
import { createConsoleAppFixture } from "../helpers/console-app.mjs";
import {
  checkGrafanaDatasource,
  containerLogTail,
  distinctPorts,
  portClash,
  queryPrometheus,
  waitForMonitoring,
  type ContainerRole,
  type PrometheusStage,
} from "../helpers/metrics-monitoring-readiness.ts";

const run = promisify(execFile);
const engine = process.env.OCC_METRICS_TEST_ENGINE ?? "docker";
const { prometheus: prometheusImage, grafana: grafanaImage } = metricsMonitoringImages;

type Container = [role: ContainerRole, name: string];

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

async function containerState(name: string) {
  const { stdout } = await run(engine, ["inspect", "--format", "{{json .State}}", name], {
    timeout: 30_000,
  });
  const parsed: unknown = JSON.parse(stdout);
  const state = asRecord(parsed);
  assert(state !== undefined, "Container inspect must return a state object");
  const { Running, ExitCode } = state;
  assert(typeof Running === "boolean", "Container state must have a boolean Running field");
  assert(
    typeof ExitCode === "number" && Number.isInteger(ExitCode) && ExitCode >= 0 && ExitCode <= 255,
    "Container state must have a valid ExitCode",
  );
  return { Running, ExitCode };
}

async function readContainerLogTail(name: string, tail = 15) {
  const logs = await run(engine, ["logs", `--tail=${tail}`, name], { timeout: 30_000 }).catch(
    () => ({
      stdout: "",
      stderr: "",
    }),
  );
  const lines: unknown = containerLogTail(`${logs.stdout}${logs.stderr}`, tail);
  assert(
    isUnknownArray(lines) && lines.every((line) => typeof line === "string"),
    "Container log tail must contain only strings",
  );
  return lines;
}

function dashboardPanels(value: unknown, uid: string) {
  const dashboard = asRecord(value);
  assert(dashboard?.uid === uid, `Expected dashboard ${uid}`);
  assert(isUnknownArray(dashboard.panels), `Expected an array of panels in dashboard ${uid}`);
  return dashboard.panels;
}

function dashboardQueries(panels: readonly unknown[]) {
  return panels.flatMap((value, panelIndex) => {
    const targets = asRecord(value)?.targets;
    assert(
      isUnknownArray(targets) && targets.length > 0,
      `Expected targets in panel ${panelIndex + 1}`,
    );
    return targets.map((target, targetIndex) => {
      const expr = asRecord(target)?.expr;
      assert(
        typeof expr === "string" && expr.trim() !== "",
        `Expected PromQL in panel ${panelIndex + 1}, target ${targetIndex + 1}`,
      );
      return expr;
    });
  });
}

function httpPanelQueries(panels: readonly unknown[]) {
  const query = (id: number) => {
    const panel = asRecord(panels.find((value) => asRecord(value)?.id === id));
    assert.equal(asRecord(panel?.datasource)?.uid, "occ-prometheus");
    const [expr] = dashboardQueries([panel]);
    assert(expr, `Expected a query for panel ${id}`);
    return expr;
  };
  return { requests: query(3), percentage: query(14), health: query(1) };
}

function httpPanelTests(panels: readonly unknown[]) {
  const { requests, percentage, health } = httpPanelQueries(panels);
  const check = (eval_time: string, value?: number) => ({
    expr: percentage,
    eval_time,
    exp_samples: value === undefined ? [] : [{ labels: "{}", value }],
  });
  const rates = (eval_time: string, expected: Record<string, number>) => ({
    expr: requests,
    eval_time,
    exp_samples: Object.entries(expected).map(([status, value]) => ({
      labels: `{status_class="${status}"}`,
      value,
    })),
  });
  const target = (instance: string) => `job="occ-api",instance="${instance}"`;
  const scrape = (eval_time: string, instance: string, value?: number) => ({
    expr: health,
    eval_time,
    exp_samples: value === undefined ? [] : [{ labels: `up{${target(instance)}}`, value }],
  });
  const seriesFor = (...extraLabels: string[]) => {
    const podLabels = (pod: string) => [...extraLabels, target(pod)].join(",");
    const http = (pod: string, status: string) =>
      `${podLabels(pod)},service="api",status_class="${status}"`;
    return {
      up: (pod: string, values: string) => ({ series: `up{${podLabels(pod)}}`, values }),
      responses: (pod: string, status: string, values: string, run = `run-${pod}`) => ({
        series: `occ_http_responses_total{${http(pod, status)},process_run_id="${run}"}`,
        values,
      }),
      detail: (pod: string, status: string, values: string) => ({
        series: `occ_http_requests_total{${http(pod, status)},route="/installation",method="GET"}`,
        values,
      }),
    };
  };
  const { up, responses, detail } = seriesFor();

  // A stale marker does not split a rate window. Two processes serve the
  // same version at the same address, each with its own counter history.
  const nextRun = [
    responses("same", "2xx", "_ _ _ 0 2", "second"),
    responses("same", "5xx", "_ _ _ 0 0", "second"),
  ];
  const sameAddress = [
    up("same", "1 1 stale 1 1"),
    responses("same", "2xx", "0 3 stale _ _", "first"),
    responses("same", "5xx", "0 1 stale _ _", "first"),
    ...nextRun,
  ];
  // A stopped remote-write agent leaves the old run visible. Its samples
  // must neither count toward the next run nor hide a legacy replacement.
  const stoppedAgent = [
    up("same", "1 1 _ 1 1"),
    responses("same", "2xx", "0 3 _ _ _", "first"),
    responses("same", "5xx", "0 1 _ _ _", "first"),
  ];
  const afterReplacement = [
    scrape("15s", "same", 1),
    check("15s"),
    rates("15s", {}),
    scrape("20s", "same", 1),
    check("20s", 0),
    rates("20s", { "2xx": 2 / 60 }),
  ];

  // Pod discovery assigns a new instance in the same deployment. If Prometheus
  // was down during replacement, the old address has no stale marker.
  const demo = seriesFor('cluster="demonstration"', 'installation="oce"');
  const retiredPod = [
    demo.up("retired", "1 1 _ _ _ _"),
    demo.responses("retired", "2xx", "0 3 _ _ _ _"),
    demo.responses("retired", "5xx", "0 1 _ _ _ _"),
  ];
  const replacementUp = demo.up("replacement", "_ _ _ 1 1 1");
  const replacementPod = [
    replacementUp,
    demo.responses("replacement", "2xx", "_ _ _ 0 2 3"),
    demo.responses("replacement", "5xx", "_ _ _ 0 0 0"),
  ];
  const failedUp = demo.up("retired", "1 1 0 _ _ _");
  const podExpiry = [
    // At 15s the last scrape of the retired Pod is 10s old. Prometheus extends
    // its rates by half a scrape interval. At 20s only the new Pod counts.
    check("15s", 25),
    rates("15s", { "2xx": 4.5 / 60, "5xx": 1.5 / 60 }),
    check("20s", 0),
    rates("20s", { "2xx": 2 / 60 }),
    check("25s", 0),
    rates("25s", { "2xx": 3 / 60 }),
  ];

  return [
    {
      // A disappears, fails a scrape, then stops reporting without a stale marker.
      // B keeps serving. Only current targets determine scrape health.
      interval: "5s",
      input_series: [
        up("a", "1 1 1 stale 0 1 _ _ _ 1 1 1 1"),
        up("b", "1+0x12"),
        responses("a", "2xx", "0 0 1 stale _ 2 _ _ _ 2 3 4 0"),
        responses("a", "5xx", "0 0 0 stale _ 0 _ _ _ 0 1 1 0"),
        responses("b", "2xx", "0 0 1 2 2 2 2 2 2 2 2 3 9"),
        responses("b", "4xx", "0 0 0 0 0 0 0 0 0 0 1 1 1"),
        responses("b", "5xx", "0 0 0 0 0 0 0 0 0 0 1 1 1"),
      ],
      promql_expr_test: [
        check("0s"),
        check("5s"),
        rates("5s", {}),
        check("10s", 0),
        check("15s", 0),
        check("20s"),
        check("25s", 0),
        // A's last scrape at 25s expires now. B still has two successes and no errors.
        check("40s", 0),
        check("45s", 0),
        // Each replica serves one 5xx. A resets within the same run while B adds six successes.
        check("50s", 25),
        check("55s", 20),
        rates("55s", { "2xx": 7 / 60, "4xx": 1 / 60, "5xx": 2 / 60 }),
        check("60s", 12.5),
        check("6m"),
      ],
    },
    {
      // A legacy route starts at one. Prometheus extrapolates 1 → 3 back to zero
      // over half a scrape interval, giving 3/60 per second without a 5xx series.
      interval: "5s",
      input_series: [up("old", "1 1 0"), detail("old", "2xx", "1 3 stale")],
      promql_expr_test: [
        rates("5s", { "2xx": 3 / 60 }),
        check("5s", 0),
        check("10s"),
        rates("10s", {}),
        scrape("10s", "old", 0),
      ],
    },
    {
      // Use the new target's first error and the old target's measurable errors.
      // Counting both views of the new target would also inflate the success rate.
      interval: "5s",
      input_series: [
        up("new", "1 1 1 1"),
        responses("new", "2xx", "1 3 stale _"),
        responses("new", "5xx", "0 1 stale _"),
        detail("new", "2xx", "1 3 1 3"),
        detail("new", "5xx", "_ 1 stale _"),
        up("old", "1 1 stale _"),
        detail("old", "2xx", "1 3 stale _"),
        detail("old", "5xx", "1 3 stale _"),
      ],
      promql_expr_test: [
        rates("5s", { "2xx": 6 / 60, "5xx": 4 / 60 }),
        check("5s", 40),
        // The same address now serves only the old family. A stale aggregate
        // still has a historical rate but must not shadow current traffic.
        check("15s", 0),
      ],
    },
    {
      // A replacement running the same version needs its own baseline. Retired
      // errors must neither count toward its traffic nor veto its healthy result.
      interval: "5s",
      input_series: [
        up("retired", "1 1 stale _"),
        responses("retired", "2xx", "0 3 stale _"),
        responses("retired", "5xx", "0 1 stale _"),
        up("replacement", "_ _ 1 1"),
        responses("replacement", "2xx", "_ _ 0 2"),
        responses("replacement", "5xx", "_ _ 0 0"),
      ],
      promql_expr_test: [
        check("5s", 25),
        check("10s"),
        rates("10s", {}),
        check("15s", 0),
        rates("15s", { "2xx": 2 / 60 }),
      ],
    },
    {
      // A new API reuses a legacy address. Scrapes stay healthy, but the first
      // aggregate sample is only a baseline, not traffic from the old routes.
      interval: "5s",
      input_series: [
        up("reused", "1 1 1 1"),
        detail("reused", "2xx", "1 3 stale 2"),
        detail("reused", "5xx", "1 3 stale _"),
        responses("reused", "2xx", "_ _ 0 2"),
        responses("reused", "5xx", "_ _ 0 0"),
      ],
      promql_expr_test: [
        check("5s", 50),
        rates("5s", { "2xx": 3 / 60, "5xx": 3 / 60 }),
        scrape("10s", "reused", 1),
        check("10s"),
        rates("10s", {}),
        check("15s", 0),
        rates("15s", { "2xx": 2 / 60 }),
      ],
    },
    {
      // Both status classes already match on the replacement's first scrape. The aggregate
      // exists but has no rate yet, so even present route counters must not win.
      interval: "5s",
      input_series: [
        up("busy", "1 1 1 1"),
        detail("busy", "2xx", "1 3 1 3"),
        detail("busy", "5xx", "1 3 1 1"),
        responses("busy", "2xx", "_ _ 1 3"),
        responses("busy", "5xx", "_ _ 1 1"),
      ],
      promql_expr_test: [
        check("10s"),
        rates("10s", {}),
        check("15s", 0),
        rates("15s", { "2xx": 3 / 60 }),
      ],
    },
    {
      // An idle legacy replacement has no aggregate. Its retired route samples
      // must not change another replica's measured error percentage.
      interval: "5s",
      input_series: [
        up("idle", "1 1 1"),
        detail("idle", "2xx", "1 3 stale"),
        detail("idle", "5xx", "1 3 stale"),
        up("active", "1 1 1"),
        responses("active", "2xx", "0 1 3"),
        responses("active", "5xx", "0 0 1"),
      ],
      promql_expr_test: [check("10s", 25), rates("10s", { "2xx": 3 / 60, "5xx": 1 / 60 })],
    },
    {
      interval: "5s",
      input_series: sameAddress,
      promql_expr_test: [
        scrape("5s", "same", 1),
        check("5s", 25),
        rates("5s", { "2xx": 3 / 60, "5xx": 1 / 60 }),
        scrape("10s", "same"),
        check("10s"),
        rates("10s", {}),
        ...afterReplacement,
      ],
    },
    {
      // A steady replica still contributes while the replacement has only a baseline.
      interval: "5s",
      input_series: [
        ...sameAddress,
        up("steady", "1+0x4"),
        responses("steady", "2xx", "0 1 2 3 4"),
        responses("steady", "5xx", "0 0 0 0 0"),
      ],
      promql_expr_test: [
        check("15s", 0),
        rates("15s", { "2xx": 3 / 60 }),
        check("20s", 0),
        rates("20s", { "2xx": 6 / 60 }),
      ],
    },
    {
      interval: "5s",
      input_series: [...stoppedAgent, ...nextRun],
      promql_expr_test: [scrape("10s", "same", 1), ...afterReplacement],
    },
    {
      interval: "5s",
      input_series: [...stoppedAgent, detail("same", "2xx", "_ _ _ 0 2")],
      promql_expr_test: [scrape("10s", "same", 1), ...afterReplacement],
    },
    {
      // The legacy target stopped reporting its error route. The steady target's
      // own latest scrape is at 5s, so its rate extrapolates through another 5s.
      interval: "5s",
      input_series: [
        up("legacy", "1 1 1"),
        detail("legacy", "5xx", "1 3 _"),
        up("steady", "1 1 _"),
        responses("steady", "2xx", "0 1 _"),
        responses("steady", "5xx", "0 0 _"),
      ],
      promql_expr_test: [check("10s", 0), rates("10s", { "2xx": 2 / 60 })],
    },
    {
      interval: "5s",
      input_series: [...retiredPod, ...replacementPod],
      promql_expr_test: podExpiry,
    },
    {
      interval: "5s",
      input_series: [
        ...retiredPod,
        replacementUp,
        demo.detail("replacement", "2xx", "_ _ _ 0 2 3"),
      ],
      promql_expr_test: podExpiry,
    },
    {
      // An idle legacy Pod must not inherit the expired Pod's denominator.
      interval: "5s",
      input_series: [...retiredPod, replacementUp],
      promql_expr_test: [check("20s"), rates("20s", {})],
    },
    {
      // The failure at 10s blocks the percentage until 25s, not the healthy rate.
      interval: "5s",
      input_series: [failedUp, ...replacementPod],
      promql_expr_test: [
        {
          expr: health,
          eval_time: "20s",
          exp_samples: [
            { labels: failedUp.series, value: 0 },
            { labels: replacementUp.series, value: 1 },
          ],
        },
        check("20s"),
        rates("20s", { "2xx": 2 / 60 }),
        check("25s", 0),
      ],
    },
    {
      // A stale marker removes that failure before the age limit.
      interval: "5s",
      input_series: [demo.up("retired", "1 1 0 stale _ _"), ...replacementPod],
      promql_expr_test: [check("20s", 0)],
    },
  ];
}

async function readGrafanaDashboard(origin: string, uid: string) {
  const response = await fetch(`${origin}/api/dashboards/uid/${uid}`, {
    signal: AbortSignal.timeout(3_000),
  });
  assert(response.ok, `Grafana dashboard ${uid} returned HTTP ${response.status}`);
  const body: unknown = await response.json();
  return dashboardPanels(asRecord(body)?.dashboard, uid);
}

async function querySamples(origin: string, stage: PrometheusStage, expression: string) {
  const result = await queryPrometheus(origin, stage, expression);
  return result.map((series) => {
    const row = asRecord(series);
    const sample = row?.value;
    assert(isUnknownArray(sample) && sample.length === 2, "Expected a Prometheus sample pair");
    const [timestamp, value] = sample;
    assert(
      typeof timestamp === "number" && Number.isFinite(timestamp) && typeof value === "string",
      "Expected a numeric timestamp and a string value in the Prometheus sample",
    );
    return { labels: asRecord(row?.metric), value: Number(value) };
  });
}

// A host-network Prometheus whose port was taken exits at once; a new pair of
// ports is retried this many times in all.
const prometheusStartAttempts = 3;

test(
  "Prometheus remote write records real OCC traffic and Grafana provisions its dashboard",
  {
    skip:
      process.env.OCC_TEST_METRICS_MONITORING !== "1"
        ? "Set OCC_TEST_METRICS_MONITORING=1 with a Linux container runtime."
        : false,
    timeout: 180_000,
  },
  async (t) => {
    const directory = await mkdtemp(join(tmpdir(), "occ-metrics-monitoring-"));
    const names = new Map<string, ContainerRole>();
    async function removeContainer(name: string) {
      await run(engine, ["rm", "-f", "-v", name], { timeout: 60_000 });
      names.delete(name);
    }

    t.after(async () => {
      const failures: Error[] = [];
      const secrets = failureSecrets([process.env]);
      for (const [name, role] of [...names].reverse()) {
        if (!t.passed) {
          // Keep each recent line separate so the reporter retains the exit reason.
          const tail = await readContainerLogTail(name);
          for (const line of redactOutputLines(tail, secrets, process.cwd(), 1_000)) {
            if (line !== "") {
              t.diagnostic(`${role}: ${line}`);
            }
          }
        }
        try {
          await removeContainer(name);
        } catch {
          failures.push(new Error(`Could not remove ${role} container ${name}`));
        }
      }
      try {
        await rm(directory, { recursive: true, force: true });
      } catch {
        failures.push(new Error("Could not remove the monitoring configuration directory"));
      }
      if (failures.length > 0) {
        // A test body error can hide the after hook error in the reporter.
        for (const failure of failures) {
          t.diagnostic(failure.message);
        }
        throw new AggregateError(failures, "Monitoring cleanup failed");
      }
    });
    const metrics = createOccMetrics("api");
    let fixture = await createConsoleAppFixture(t, { metrics });
    // All API registries share this scrape socket, even across an agent restart.
    let scrapeSource = metrics;
    const listener = await startMetricsListener(
      { ...metrics, exposition: () => scrapeSource.exposition() },
      { host: "127.0.0.1", port: 0 },
    );
    t.after(() => listener.close());
    await fixture.bootstrap();
    await writeFile(
      join(directory, "prometheus.yaml"),
      await readFile("deploy/metrics/development/prometheus.yaml"),
    );
    await mkdir(join(directory, "provisioning", "datasources"), { recursive: true });
    await mkdir(join(directory, "provisioning", "dashboards"), { recursive: true });
    await mkdir(join(directory, "dashboards"));
    // The agent and Grafana configs name the server's port; each start attempt writes them.
    async function writePrometheusConfigs(promURL: string) {
      const agentConfig = (await readFile("deploy/metrics/development/api.yaml", "utf8"))
        .replace("127.0.0.1:9464", listener.url.slice(7))
        .replace("http://prometheus:9090", promURL);
      await writeFile(join(directory, "agent.yaml"), agentConfig);
      await writeFile(
        join(directory, "provisioning", "datasources", "occ.yaml"),
        (await readFile("deploy/metrics/development/grafana/datasources/occ.yaml", "utf8")).replace(
          "http://prometheus:9090",
          promURL,
        ),
      );
    }
    await writeFile(
      join(directory, "provisioning", "dashboards", "occ.yaml"),
      (await readFile("deploy/metrics/development/grafana/dashboards/occ.yaml", "utf8")).replace(
        "/etc/occ-dashboard",
        "/etc/occ-test/dashboards",
      ),
    );
    const dashboardBytes = await readFile(
      "deploy/helm/openclaw-observability-demo/files/dashboard.json",
    );
    const dashboard: unknown = JSON.parse(dashboardBytes.toString("utf8"));
    const packagedPanels = dashboardPanels(dashboard, "occ-development");
    const expressions = dashboardQueries(packagedPanels);
    await writeFile(join(directory, "dashboards", "occ.json"), dashboardBytes);
    await writeFile(
      join(directory, "dashboards", "overview.json"),
      await readFile("deploy/metrics/development/grafana/overview-dashboard.json"),
    );

    const uid = process.getuid?.();
    const gid = process.getgid?.();
    assert(uid !== undefined && gid !== undefined, "Monitoring containers require a Unix host");
    async function container(
      role: ContainerRole,
      image: string,
      args: string[],
      extra: string[] = [],
    ) {
      const name = `occ-metrics-${role}-${randomUUID().slice(0, 8)}`;
      names.set(name, role);
      await run(
        engine,
        [
          "run",
          "-d",
          "--name",
          name,
          "--network",
          "host",
          ...(engine === "podman" ? ["--userns=keep-id"] : []),
          "--user",
          `${uid}:${gid}`,
          "--security-opt",
          "label=disable",
          "-v",
          `${directory}:/etc/occ-test:ro`,
          ...extra,
          image,
          ...args,
        ],
        { timeout: 60_000 },
      );
      return name;
    }
    // Containers use host networking solely to reach this test's real loopback
    // listener. The checked-in Compose overlay instead shares OCC namespaces.
    // Both ports are picked before either container starts, so the agent's cannot
    // be one the server has not bound yet. Docker still owns the final bind, and
    // another process can take a port before then (finding 1667); the retry
    // handles that: a container that exits on "address already in use" is
    // restarted with new ports, bounded.
    async function startPrometheus() {
      for (let attempt = 1; ; attempt += 1) {
        const [promPort, agentPort] = await distinctPorts(2, availablePort);
        assert(
          typeof promPort === "number" && typeof agentPort === "number",
          "Expected two Prometheus ports",
        );
        const promURL = `http://127.0.0.1:${promPort}`;
        await writePrometheusConfigs(promURL);
        const server = await container(
          "server",
          prometheusImage,
          [
            "--config.file=/etc/occ-test/prometheus.yaml",
            "--web.enable-remote-write-receiver",
            `--web.listen-address=127.0.0.1:${promPort}`,
            "--storage.tsdb.path=/tmp/prometheus",
          ],
          ["--tmpfs", "/tmp:rw,mode=1777"],
        );
        const agent = await container(
          "agent",
          prometheusImage,
          [
            "--agent",
            "--config.file=/etc/occ-test/agent.yaml",
            `--web.listen-address=127.0.0.1:${agentPort}`,
            "--storage.agent.path=/tmp/agent",
          ],
          ["--tmpfs", "/tmp:rw,mode=1777"],
        );
        const containers: [Container, Container] = [
          ["server", server],
          ["agent", agent],
        ];
        try {
          await waitForMonitoring(
            "prometheus-up",
            async () =>
              (await querySamples(promURL, "prometheus-up", 'up{job="occ-api"}')).some(
                ({ value }) => value === 1,
              ),
            containers,
            containerState,
          );
          return { promURL, containers };
        } catch (error) {
          const diagnostic = asRecord(asRecord(error)?.openclawCiDiagnostic);
          const role = diagnostic?.container;
          if (
            attempt >= prometheusStartAttempts ||
            diagnostic?.kind !== "metrics-monitoring" ||
            diagnostic.stage !== "prometheus-up" ||
            diagnostic.reason !== "container-exited" ||
            (role !== "server" && role !== "agent")
          ) {
            throw error;
          }
          const exited = role === "server" ? server : agent;
          if (!(await readContainerLogTail(exited, 50)).some(portClash)) {
            throw error;
          }
          t.diagnostic(
            `${role} could not bind its port (attempt ${attempt}): address already in use`,
          );
          await removeContainer(agent);
          await removeContainer(server);
        }
      }
    }
    const { promURL, containers } = await startPrometheus();
    // The group interval sets sample spacing, not promtool's one-minute evaluation step.
    const rules = {
      evaluation_interval: "5s",
      fuzzy_compare: true,
      tests: httpPanelTests(packagedPanels),
    };
    await writeFile(join(directory, "http.test.yml"), JSON.stringify(rules));
    await run(engine, [
      "exec",
      containers[0][1],
      "/bin/promtool",
      "test",
      "rules",
      "/etc/occ-test/http.test.yml",
    ]);
    // Prometheus validates every target, including expressions that return
    // scalars, range vectors, or histogram samples.
    for (const expression of expressions) {
      await queryPrometheus(promURL, "occ-request", expression);
    }

    const grafanaPort = await availablePort();
    const grafana = await container(
      "grafana",
      grafanaImage,
      [],
      [
        "--tmpfs",
        "/var/lib/grafana:rw,noexec,mode=1777",
        "--tmpfs",
        "/var/log/grafana:rw,mode=1777",
        "-e",
        "GF_PATHS_PROVISIONING=/etc/occ-test/provisioning",
        "-e",
        "GF_SERVER_HTTP_ADDR=127.0.0.1",
        "-e",
        `GF_SERVER_HTTP_PORT=${grafanaPort}`,
        "-e",
        "GF_AUTH_ANONYMOUS_ENABLED=true",
        "-e",
        "GF_AUTH_ANONYMOUS_ORG_ROLE=Viewer",
        "-e",
        "GF_ANALYTICS_REPORTING_ENABLED=false",
        "-e",
        "GF_ANALYTICS_CHECK_FOR_UPDATES=false",
        // Keep the image's bundled plugins. Background updates replace running
        // backends with downloads that cannot execute from the data tmpfs.
        "-e",
        "GF_PLUGINS_PREINSTALL_DISABLED=true",
      ],
    );
    const grafanaURL = `http://127.0.0.1:${grafanaPort}`;
    await waitForMonitoring(
      "grafana-health",
      async () => {
        const response = await fetch(`${grafanaURL}/api/health`, {
          signal: AbortSignal.timeout(3_000),
        });
        if (!response.ok) {
          throw Object.assign(new Error(`Grafana health returned HTTP ${response.status}`), {
            httpStatus: response.status,
          });
        }
        const body: unknown = await response.json();
        const database = asRecord(body)?.database;
        assert(typeof database === "string", "Expected Grafana health to report database status");
        return database === "ok";
      },
      [["grafana", grafana]],
      containerState,
    );
    const provisionedPanels = await readGrafanaDashboard(grafanaURL, "occ-development");
    assert(
      isDeepStrictEqual(provisionedPanels, packagedPanels),
      "Grafana must provision the packaged metrics panels",
    );
    const overviewPanels = await readGrafanaDashboard(grafanaURL, "occ-observability");
    const overview = asRecord(overviewPanels[0]);
    assert(overview?.type === "text", "Expected the Grafana overview to start with a text panel");
    const content = asRecord(overview.options)?.content;
    assert(typeof content === "string", "Expected text in the Grafana overview panel");
    assert(
      /\[Metrics\]\(\.\/d\/occ-development\)/.test(content),
      "Expected an overview link to metrics",
    );
    assert(!/occ-logs/.test(content), "The development overview must omit the logs dashboard link");
    // Grafana's HTTP listener can be ready before its datasource backend. Wait
    // for the actual Grafana-to-Prometheus query to succeed within the same bound.
    await waitForMonitoring(
      "grafana-datasource",
      () => checkGrafanaDatasource(grafanaURL),
      [["grafana", grafana], containers[0]],
      containerState,
    );

    // Query the expressions Grafana actually provisioned through its datasource proxy.
    const panels = httpPanelQueries(provisionedPanels);
    const proxy = `${grafanaURL}/api/datasources/proxy/uid/occ-prometheus`;
    const samples = (expr: string) => querySamples(proxy, "occ-request", expr);
    const waitForTraffic = async (successes: number, errors: number, retainedRun?: string) => {
      let observed: Record<string, number> | undefined;
      let runId: string | undefined;
      await waitForMonitoring(
        "occ-request",
        async () => {
          const [reads, failures, health, rates, percentages] = await Promise.all([
            samples(
              'occ_http_requests_total{route="/installation",method="GET",status_class="2xx"}',
            ),
            samples('occ_http_responses_total{status_class="5xx"}'),
            samples(panels.health),
            samples(panels.requests),
            samples(panels.percentage),
          ]);
          const rate = (status: string) =>
            rates.find(({ labels }) => labels?.status_class === status)?.value;
          const reads2xx = reads[0]?.value;
          const active = failures.filter(({ labels }) => labels?.process_run_id !== retainedRun);
          const id = active[0]?.labels?.process_run_id;
          const responses5xx = active[0]?.value;
          const up = health.find(({ labels }) => labels?.job === "occ-api")?.value;
          const rps2xx = rate("2xx");
          const rps5xx = rate("5xx");
          const pct5xx = percentages[0]?.value;
          if (
            failures.length === (retainedRun === undefined ? 1 : 2) &&
            active.length === 1 &&
            typeof id === "string" &&
            reads2xx === successes &&
            responses5xx === errors &&
            up === 1 &&
            rps2xx !== undefined &&
            rps2xx > 0 &&
            pct5xx !== undefined &&
            (errors === 0
              ? pct5xx === 0 && rps5xx === undefined
              : pct5xx > 0 && pct5xx < 100 && rps5xx !== undefined && rps5xx > 0)
          ) {
            // The panel filters zero rates. Distinguish an absent series from a measured zero.
            runId = id;
            observed = {
              visibleRuns: failures.length,
              reads2xx,
              responses5xx,
              rps2xx,
              rps5xx: rps5xx ?? 0,
              rps5xxPresent: Number(rps5xx !== undefined),
              pct5xx,
              up,
            };
            return true;
          }
          return false;
        },
        [["grafana", grafana], ...containers],
        containerState,
      );
      assert(runId && observed && Object.values(observed).every(Number.isFinite));
      t.diagnostic(JSON.stringify(observed));
      return runId;
    };

    // Observe a successful scrape before the first failure on each API. The
    // second completed read proves the later scrape also covers recovery.
    const getInstallation = () => fixture.request("GET", "/installation");
    assert.equal((await getInstallation()).status, 200);
    await waitForTraffic(1, 0);
    for (const restartAgent of [false, true]) {
      const outage = await fixture.withIamOutage(() => true, getInstallation);
      assert.equal(outage.status, 503);
      assert.equal((await getInstallation()).status, 200);
      const oldRun = await waitForTraffic(2, 1);

      // First let the agent mark the old series stale. Then repeat with an
      // abrupt stop: the receiver keeps the error, but the agent loses its
      // scrape cache and cannot send a stale marker for that run.
      const agent = containers[1][1];
      if (restartAgent) {
        await run(engine, ["kill", agent], { timeout: 30_000 });
        await run(engine, ["wait", agent], { timeout: 30_000 });
      }
      const fresh = createOccMetrics("api");
      scrapeSource = fresh;
      if (restartAgent) {
        await run(engine, ["start", agent], { timeout: 30_000 });
      }

      // Establish the new baseline from raw samples, not the panel results.
      // After a restart both sets of six must still be visible at the receiver.
      await waitForMonitoring(
        "occ-request",
        async () => {
          const [counters, health, times, scrape] = await Promise.all([
            samples("occ_http_responses_total"),
            samples(panels.health),
            samples('timestamp(occ_http_responses_total{status_class="5xx"})'),
            samples('timestamp(up{job="occ-api"})'),
          ]);
          const current = counters.filter(({ labels }) => labels?.process_run_id !== oldRun);
          const id = current[0]?.labels?.process_run_id;
          return (
            typeof id === "string" &&
            counters.length === (restartAgent ? 12 : 6) &&
            current.length === 6 &&
            current.every(({ labels, value }) => labels?.process_run_id === id && value === 0) &&
            times.some(
              ({ labels, value }) => labels?.process_run_id === id && value === scrape[0]?.value,
            ) &&
            health.some(({ labels, value }) => labels?.job === "occ-api" && value === 1)
          );
        },
        [["grafana", grafana], ...containers],
        containerState,
      );
      assert.equal((await samples(panels.requests)).length, 0);
      assert.equal((await samples(panels.percentage)).length, 0);

      fixture = await createConsoleAppFixture(t, { metrics: fresh });
      await fixture.bootstrap();
      assert.equal((await getInstallation()).status, 200);
      await waitForTraffic(1, 0, restartAgent ? oldRun : undefined);
    }
  },
);
