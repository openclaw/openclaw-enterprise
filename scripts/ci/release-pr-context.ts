import { github } from "./container-release/admission.ts";
import { field, integerPattern, repository, shaPattern } from "./container-release/metadata.ts";

type PullContext = {
  sha: string;
  title: string;
  impact: string;
  description: string;
  author: string;
};

// Only take prose from an explicit release section. Keep emphasis and inline code
// as text, and leave links, mentions, HTML and other active markup out.
function sentence(paragraph: string) {
  const text = paragraph
    .replace(/^\s*(?:[-+*]|\d+[.)])\s+/u, "")
    .replace(/\*\*([^*]+)\*\*/gu, "$1")
    .replace(/`([^`]+)`/gu, "$1")
    .replace(/[ \t\n]+/gu, " ")
    .trim()
    .split(/(?<=[.!?]) /u, 1)[0]!;
  if (
    text.length > 240 ||
    !/\p{L}/u.test(text) ||
    /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>@#&[\]`*|~\\]|:\/\/|www\.|(?:javascript|data|mailto):/iu.test(
      text,
    ) ||
    /^(?:todo|tbd|none|n\/a|no (?:direct |user[- ](?:visible|facing) )?(?:impact|changes?))\b/iu.test(
      text,
    )
  ) {
    return "";
  }
  return text;
}

function summaries(body: unknown) {
  if (typeof body !== "string" || body.length > 65_536) {
    return { impact: "", description: "" };
  }
  const prose: string[] = [];
  let fence = "";
  for (const line of body.replace(/<!--.*?(?:-->|$)/gsu, "\n").split(/\r?\n/u)) {
    const marker = /^ {0,3}(`{3,}|~{3,})/u.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence) && marker === line.trim()) {
        fence = "";
      }
    } else if (marker) {
      fence = marker;
      prose.push("");
    } else if (!/^(?: {4}|\t)/u.test(line)) {
      prose.push(line);
    }
  }

  let release = "";
  let fallback = "";
  const details: string[] = [];
  for (const section of prose.join("\n").split(/(?=^#{1,6}[ \t])/mu)) {
    const heading = /^##[ \t]+(release notes|user impact)[ \t]*\n/iu.exec(section);
    if (!heading) {
      continue;
    }
    details.push(section.trim());
    const paragraphs = section
      .slice(heading[0].length)
      .split(/\n[ \t]*\n|\n(?=(?:[-+*]|\d+[.)])\s)/u);
    const first = paragraphs.map(sentence).find(Boolean);
    if (first && heading[1]!.toLowerCase() === "release notes") {
      release ||= first;
    }
    fallback ||= first ?? "";
  }
  return { impact: release || fallback, description: details.join("\n").slice(0, 2000) };
}

export async function pullContexts(numbers: Set<string>) {
  const contexts = new Map<string, PullContext | null>();
  if (!process.env.GH_TOKEN) {
    return contexts;
  }
  // A missing lookup falls back to Git. A confirmed mismatch must not assign
  // a commit to an unrelated PR, even if its subject ends with that number.
  const signal = AbortSignal.timeout(15_000);
  const pending = numbers.values();
  async function worker() {
    for (const pr of pending) {
      if (signal.aborted) {
        return;
      }
      if (!integerPattern.test(pr) || !Number.isSafeInteger(Number(pr))) {
        contexts.set(pr, null);
        continue;
      }
      try {
        const pull = await github(`repos/${repository}/pulls/${pr}`, {
          signal,
          allowNotFound: true,
        });
        const sha = field(pull, "merge_commit_sha");
        if (
          field(pull, "number") !== Number(pr) ||
          field(pull, "merged") !== true ||
          field(field(field(pull, "base"), "repo"), "full_name") !== repository ||
          typeof sha !== "string" ||
          !shaPattern.test(sha)
        ) {
          contexts.set(pr, null);
          continue;
        }
        const login = field(field(pull, "user"), "login");
        const author =
          typeof login === "string" &&
          /^[a-zA-Z\d](?:[a-zA-Z\d]|-(?=[a-zA-Z\d])){0,38}$/u.test(login)
            ? login
            : "";
        const title = field(pull, "title");
        contexts.set(pr, {
          sha,
          title: typeof title === "string" ? title.trim() : "",
          ...summaries(field(pull, "body")),
          author,
        });
      } catch {
        // Optional enrichment must not block recording an already published release.
      }
    }
  }
  await Promise.all(Array.from({ length: 4 }, worker));
  return contexts;
}
