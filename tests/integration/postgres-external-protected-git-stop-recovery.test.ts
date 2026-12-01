import test from "node:test";
import { externalGitJourney, journeyOptions } from "./postgres-external-protected-git-support.ts";

test(
  "a capable external Driver observes an earlier source reduction before finite removal after denied Stop",
  journeyOptions,
  externalGitJourney(import.meta.url, "reducible-installation", false, true, false, "stopped"),
);

test(
  "finite removal preserves maintenance when running intent returns during stopped binding",
  journeyOptions,
  externalGitJourney(
    import.meta.url,
    "reducible-installation",
    false,
    true,
    false,
    "restore-during-bind",
  ),
);
