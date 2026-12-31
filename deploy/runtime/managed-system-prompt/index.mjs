import { existsSync, readFileSync } from "node:fs";

export default {
  id: "oce-system-prompt",
  register(api) {
    // The revision mounts one immutable file, even when the native config is writable.
    const managed = "/etc/openclaw-managed/system-prompt.txt";
    const addition = readFileSync(
      existsSync(managed) ? managed : "/etc/openclaw/system-prompt.txt",
      "utf8",
    );
    if (!addition.trim()) {
      throw new Error("oce-system-prompt requires nonempty revision instructions.");
    }
    api.on("before_prompt_build", () => ({ appendSystemContext: addition }));
  },
};
