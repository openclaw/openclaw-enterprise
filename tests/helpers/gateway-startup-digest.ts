// Native images use tini as PID 1. Inspect only the Gateway child and return
// only the digest through kubectl. The test fixture runs its Gateway as PID 1.
export function gatewayStartupDigestCommand(variable: string, mode: "native" | "fixture") {
  const script = String.raw`
    const fs = require("node:fs");
    const crypto = require("node:crypto");
    const pids = process.argv[2] === "fixture" ? ["1"] : fs.readdirSync("/proc").filter((pid) => {
      if (!/^\d+$/.test(pid) || Number(pid) === process.pid) { return false; }
      try {
        // Newer Linux runtimes preserve the foreground invocation instead of retitling it.
        const argv = fs.readFileSync("/proc/" + pid + "/cmdline", "utf8").split("\0");
        return argv[0].trim() === "openclaw-gateway" ||
          (argv[1] === "/app/openclaw.mjs" && argv[2] === "gateway");
      } catch {
        return false;
      }
    });
    if (pids.length !== 1) { throw new Error("Expected one running Gateway process"); }
    const prefix = process.argv[1] + "=";
    const entry = fs.readFileSync("/proc/" + pids[0] + "/environ", "utf8").split("\0").find((item) => item.startsWith(prefix));
    process.stdout.write(entry ? crypto.createHash("sha256").update(entry.slice(prefix.length)).digest("hex") : "missing");
  `;
  return ["node", "-e", script, variable, mode];
}
