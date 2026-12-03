// Match the original wire path. Only spaces and non-ASCII UTF-8 bytes may be escaped.
export function validRequestPath(path: unknown, allowSubtree: boolean): path is string {
  if (typeof path !== "string" || !path.startsWith("/") || path.includes("//")) {
    return false;
  }
  const base = allowSubtree && path.endsWith("/**") ? path.slice(0, -3) : path;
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

const numberSegment = "{number}";
const positiveDecimal = /^[1-9][0-9]{0,18}$/;

/** Only compiled HTTP rules can have one whole numbered segment. Templates stay literal. */
export function numberedRequestPath(path: string): boolean {
  // A second placeholder, partial segment, wildcard or escape of ASCII syntax
  // remains invalid under the ordinary literal path validator.
  return (
    typeof path === "string" &&
    path.includes(numberSegment) &&
    path.split("/").includes(numberSegment) &&
    validRequestPath(path.replace(numberSegment, "1"), false)
  );
}

function segmentCovers(allowed: string, actual: string): boolean {
  return allowed === actual || (allowed === numberSegment && positiveDecimal.test(actual));
}

function pathSegments(path: string) {
  const subtree = path.endsWith("/**");
  const base = subtree ? path.slice(0, -3) : path;
  return { subtree, segments: base === "" ? [] : base.slice(1).split("/") };
}

export function compiledPathCovered(path: string, allowedPath: string): boolean {
  if (
    (!validRequestPath(path, true) && !numberedRequestPath(path)) ||
    (!validRequestPath(allowedPath, true) && !numberedRequestPath(allowedPath))
  ) {
    return false;
  }
  const actual = pathSegments(path);
  const allowed = pathSegments(allowedPath);
  if (!allowed.subtree && (actual.subtree || actual.segments.length !== allowed.segments.length)) {
    return false;
  }
  return (
    actual.segments.length >= allowed.segments.length &&
    allowed.segments.every((s, i) => segmentCovers(s, actual.segments[i]!))
  );
}

/** A numeric rule and a subtree can intersect without either containing the other. */
export function compiledPathsOverlap(left: string, right: string): boolean {
  if (typeof left !== "string" || typeof right !== "string") {
    return true;
  }
  const a = pathSegments(left);
  const b = pathSegments(right);
  if (a.segments.length < b.segments.length && !a.subtree) {
    return false;
  }
  if (b.segments.length < a.segments.length && !b.subtree) {
    return false;
  }
  return a.segments.every(
    (s, i) =>
      i >= b.segments.length ||
      segmentCovers(s, b.segments[i]!) ||
      segmentCovers(b.segments[i]!, s),
  );
}
