import test from "node:test";
import { externalGitJourney, journeyOptions } from "./postgres-external-protected-git-support.ts";

test(
  "an online sender uses the admitted GitHub installation for real Git and API requests until withdrawal",
  journeyOptions,
  externalGitJourney(import.meta.url, "online-installation"),
);

test(
  "an installed external Driver pushes only the granted ref and opens one draft pull request under git-write until withdrawal",
  journeyOptions,
  externalGitJourney(import.meta.url, "git-write"),
);

test(
  "a capable registered Driver observes only the original lost rotation across worker replacement and withdrawal",
  journeyOptions,
  externalGitJourney(import.meta.url, "lost-rotation"),
);
