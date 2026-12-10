export const POSITIVE_DECIMAL_SEGMENT = /^[1-9][0-9]{0,18}$/u;

export interface NumberPathTemplate {
  readonly before: string;
  readonly after: string;
}

// Match the original wire path. Only spaces and non-ASCII UTF-8 bytes may be escaped.
// When allowSubtree is true, paths may end in /** or contain a single {number} segment,
// never both.
export function validRequestPath(path: unknown, allowSubtree: boolean): path is string {
  if (typeof path !== "string" || !path.startsWith("/") || path.includes("//")) {
    return false;
  }
  let base: string;
  if (allowSubtree && path.endsWith("/**")) {
    base = path.slice(0, -3);
  } else if (allowSubtree && path.includes("{")) {
    const segments = path.split("/");
    let numberIndex = -1;
    for (let index = 1; index < segments.length; index += 1) {
      if (segments[index] === "{number}") {
        if (numberIndex !== -1) {
          return false;
        }
        numberIndex = index;
      }
    }
    if (numberIndex === -1) {
      return false;
    }
    segments[numberIndex] = "1";
    base = segments.join("/");
  } else {
    base = path;
  }
  if (!/^(?:[A-Za-z0-9._~!$&'()+,:=@/-]|%20|%[89A-F][0-9A-F])*$/.test(base)) {
    return false;
  }
  try {
    return decodeURIComponent(base)
      .split("/")
      .every((segment) => {
        // A segment must remain one ordinary segment even if the origin normalizes Unicode.
        const normalized = segment.normalize("NFKC");
        return normalized !== "." && normalized !== ".." && !/[/%\\?#;*\p{Cc}]/u.test(normalized);
      });
  } catch {
    return false;
  }
}

export function parseNumberPathTemplate(path: string): NumberPathTemplate | undefined {
  if (!validRequestPath(path, true) || !path.includes("{number}")) {
    return undefined;
  }
  const segments = path.split("/");
  const index = segments.indexOf("{number}");
  if (index <= 0) {
    return undefined;
  }
  const before = segments.slice(0, index).join("/");
  const rest = segments.slice(index + 1);
  return { before, after: rest.length === 0 ? "" : `/${rest.join("/")}` };
}
