import type { PreviewState } from "./preview-build.ts";

const script = document.querySelector("script[data-docs-preview]");
const loaded = script instanceof HTMLScriptElement ? script.dataset.docsPreview : undefined;
if (loaded === undefined) {
  throw new Error("Missing docs preview revision");
}
const notice = document.createElement("aside");
notice.setAttribute("role", "alert");
notice.dataset.docsPreviewError = "";
notice.style.cssText =
  "position:fixed;bottom:16px;left:16px;right:16px;z-index:10000;padding:16px;background:#301516;color:#fff;border:2px solid #f88;border-radius:8px;max-height:40vh;overflow:auto;font:14px/1.5 monospace;white-space:pre-wrap";
notice.hidden = true;
document.body.append(notice);

function parsePreviewState(data: string): PreviewState {
  const state: unknown = JSON.parse(data);
  if (
    typeof state !== "object" ||
    state === null ||
    !("revision" in state) ||
    typeof state.revision !== "string" ||
    !("error" in state) ||
    typeof state.error !== "string"
  ) {
    throw new Error("Invalid docs preview state");
  }
  return { revision: state.revision, error: state.error };
}

function updateNotice(message: string) {
  if (notice.textContent !== message) {
    notice.textContent = message;
    notice.hidden = !message;
  }
}

// A reload can be canceled before it replaces this document. Keep polling for
// later builds without restarting a slow reload for the same revision.
let requestedRevision = loaded;

// A stream per tab can occupy every HTTP/1.1 connection to the preview. Finish
// each state read before scheduling another so slow requests cannot pile up.
async function poll() {
  try {
    const response = await fetch("/__docs_preview/state", {
      cache: "no-store",
      signal: AbortSignal.timeout(5_000),
    });
    const data = await response.text();
    if (!response.ok) {
      throw new Error(`Docs preview returned ${response.status}`);
    }
    const state = parsePreviewState(data);
    // A restarted watcher has no revision until its first successful build.
    if (state.revision && state.revision !== requestedRevision) {
      requestedRevision = state.revision;
      location.reload();
    }
    updateNotice(state.error);
  } catch {
    updateNotice(
      "Docs preview disconnected. Reconnecting automatically. Check the preview terminal if this continues.",
    );
  }
  setTimeout(poll, 1_000);
}

void poll();
