// The QA fixture runs the unchanged packaged command in a checkout. Resolve
// its image-only import locally and route both fetches to the loopback fixture.
import { registerHooks } from "node:module";

registerHooks({
  resolve(name, context, next) {
    return name === "/usr/local/lib/oce/skills/github-repository-rest/actions-storage.ts"
      ? {
          url: new URL(
            "../../apps/controller/src/drivers/repo/github/actions-storage.ts",
            import.meta.url,
          ).href,
          shortCircuit: true,
        }
      : next(name, context);
  },
});
const send = globalThis.fetch;
globalThis.fetch = (input, init) => {
  const url = new URL(String(input));
  const origin = new URL(process.env.QA_LOOPBACK!);
  if (
    origin.hostname !== "127.0.0.1" ||
    url.protocol !== "https:" ||
    !["api.github.com", "results-receiver.actions.githubusercontent.com"].includes(url.hostname)
  ) {
    throw Error();
  }
  // Only substitute the origin. Preserve the API's manual 302 and the
  // storage hop's redirect refusal. Neither request may follow a redirect.
  if (init?.redirect !== (url.hostname === "api.github.com" ? "manual" : "error")) {
    throw Error();
  }
  return send(new URL("/" + url.hostname + url.pathname + url.search, origin), init);
};
