import assert from "node:assert/strict";
import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

type WatchRecord = { type: string; object: object };

type Watch = {
  kind: "watch";
  pods: WatchRecord[];
  events: WatchRecord[];
  transientDirectory?: string;
  unavailable?: "pods" | "events";
};

type Stop = {
  kind: "stop";
  pod: object;
  events: object[];
  logLines: string[];
};

type Startup = {
  kind: "startup";
  root: string;
  calls: string;
  deleted: string;
  earlyLogExit: boolean;
  pod: object;
  event: object;
};

export type K3dKubectlScenario =
  Watch | Stop | Startup | { kind: "late-bookmark"; directory: string; ignoreTerm?: boolean };

export function runK3dKubectl(scenario: K3dKubectlScenario) {
  const args = process.argv.slice(2);
  switch (scenario.kind) {
    case "late-bookmark": {
      if (scenario.ignoreTerm) {
        process.on("SIGTERM", () => {});
      }
      const kind = args.at(-1)?.startsWith("/api/v1/pods?") ? "pods" : "events";
      if (kind === "pods") {
        process.stdout.write(
          JSON.stringify({
            type: "ADDED",
            object: { metadata: { namespace: "before-deadline", name: "observed" } },
          }) + "\n",
        );
      }
      writeFileSync(join(scenario.directory, kind + ".started"), "ready");
      setTimeout(() => {
        writeFileSync(join(scenario.directory, kind + ".bookmark"), "late");
        process.stdout.write(initialBookmark);
      }, 4_000);
      setTimeout(() => process.exit(0), 60_000);
      break;
    }
    case "watch":
      watchAgentNamespace(args, scenario);
      break;
    case "stop":
      followGatewayStop(args, scenario);
      break;
    case "startup":
      watchControllerStartup(args, scenario);
      break;
  }
}

const initialBookmark =
  JSON.stringify({
    type: "BOOKMARK",
    object: { metadata: { annotations: { "k8s.io/initial-events-end": "true" } } },
  }) + "\n";

function watchAgentNamespace(
  args: string[],
  { pods, events, transientDirectory, unavailable }: Watch,
) {
  const query = args.at(-1);
  assert.ok(query);
  const url = new URL(query, "https://kubernetes.invalid");
  const kind = url.pathname.endsWith("/pods") ? "pods" : "events";
  if (kind === unavailable) {
    process.exit(1);
  }
  const initial =
    url.searchParams.get("sendInitialEvents") === "true" &&
    url.searchParams.get("allowWatchBookmarks") === "true" &&
    url.searchParams.get("resourceVersionMatch") === "NotOlderThan";
  const publish = () => {
    for (const record of kind === "pods" ? pods : events) {
      process.stdout.write(`${JSON.stringify(record)}\n`);
    }
    process.stdout.write('{"type":"MODIFIED","object":');
  };
  // A live watch runs until stopped; a stranded one exits on its own after a minute.
  setTimeout(() => process.exit(0), 60_000);
  if (!transientDirectory) {
    if (initial) {
      process.stdout.write(initialBookmark);
    }
    publish();
    return;
  }
  // An ordinary bookmark does not mean that the watch has delivered its initial state.
  process.stdout.write('{"type":"BOOKMARK","object":{"metadata":{"resourceVersion":"1"}}}\n');
  const lifecycle = join(transientDirectory, "created-and-deleted");
  // Split the annotated bookmark across two writes, with Events arriving last.
  if (initial) {
    process.stdout.write(initialBookmark.slice(0, -2));
  }
  setTimeout(
    () => {
      const missed = existsSync(lifecycle);
      if (initial) {
        process.stdout.write(initialBookmark.slice(-2));
      }
      const observe = () => {
        if (!existsSync(lifecycle)) {
          setTimeout(observe, 10);
          return;
        }
        if (!missed) {
          publish();
        }
        writeFileSync(join(transientDirectory, `${kind}.observed`), "done");
      };
      observe();
    },
    kind === "pods" ? 50 : 500,
  );
}

function followGatewayStop(args: string[], { pod, events, logLines }: Stop) {
  if (args.includes("logs")) {
    process.stdout.write(`${logLines.join("\n")}\n`);
    process.stdout.write(`2026-10-08T07:43:53.6Z child value ${process.env.OCC_TEST_CHILD_ONLY}\n`);
    // Split one structured record across actual pipe writes; neither fragment may persist.
    process.stdout.write('2026-10-08T07:43:53.7Z OCSF-JSON {"detail":"private-structured-split');
    setTimeout(() => process.stdout.write('-tail"}\n'), 100);
    process.stderr.write(
      "follow note\nGET https://api Authorization: Bearer do-not-publish-verbose",
    );
    setTimeout(() => process.stdout.write("2026-10-08T07:44:22.0Z [gateway] exit 0"), 300);
  } else if (args.includes("--raw")) {
    // An unavailable Event watch must not discard the working Pod capture or failed-wait logs.
    if (args.at(-1)?.startsWith("/api/v1/events?")) {
      process.exit(1);
    }
    process.stdout.write(initialBookmark);
    process.stdout.write(JSON.stringify({ type: "ADDED", object: pod }) + "\n");
    setTimeout(() => {}, 60_000);
  } else if (args.includes("get") && args.includes("pods")) {
    process.stdout.write(JSON.stringify({ items: [pod] }));
  } else if (args.includes("get") && args.includes("events")) {
    process.stdout.write(JSON.stringify({ items: events }));
  } else {
    setTimeout(() => {}, 60_000);
  }
}

function watchControllerStartup(
  args: string[],
  { root, calls, deleted, earlyLogExit, pod, event }: Startup,
) {
  appendFileSync(calls, `${JSON.stringify(args)}\n`);
  if (args.includes("logs") || args.includes("wait")) {
    const deployment = args.find((arg) => arg.startsWith("deployment/"));
    assert.ok(deployment);
    const ready = join(root, `${deployment.replace("/", "-")}.ready`);
    if (args.includes("logs")) {
      const follow = args.includes("--follow=true");
      if (earlyLogExit && follow) {
        writeFileSync(ready, "ready");
        process.stderr.write("container is waiting to start: ContainerCreating");
        process.exit(1);
      }
      process.stdout.write(
        "startup: configured role still has bindings\nAuthorization: Bearer private-header\n",
      );
      writeFileSync(ready, "ready");
      if (follow) {
        setTimeout(() => {}, 60_000);
      }
    } else {
      const deadline = Date.now() + 5_000;
      const check = () => {
        if (!existsSync(ready) && Date.now() < deadline) {
          setTimeout(check, 10);
          return;
        }
        if (deployment === "deployment/healthy") {
          process.exit(0);
        }
        process.stderr.write(
          "error: timed out waiting for the condition on deployments/openclaw-enterprise-api\n",
        );
        process.exit(1);
      };
      check();
    }
  } else if (args.includes("--raw")) {
    process.stdout.write(initialBookmark);
    setTimeout(() => {}, 60_000);
  } else {
    if (existsSync(deleted) || (earlyLogExit && args.includes("events"))) {
      process.exit(1);
    }
    const items = args.includes("pods") ? [pod] : [event];
    process.stdout.write(JSON.stringify({ items }));
  }
}
