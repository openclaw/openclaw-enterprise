"use strict";

const fs = require("node:fs");
const path = require("node:path");

function absolutePath(value) {
  if (
    typeof value !== "string" ||
    !path.isAbsolute(value) ||
    value === "/" ||
    value.includes("\0") ||
    path.normalize(value) !== value
  ) {
    throw new Error("OpenShell bootstrap requires normalized absolute paths.");
  }
  return value;
}

// Bootstrap runs before the Harness, after the previous writer has stopped.
// Refuse retained symlink ancestors rather than following them during mkdir/chmod.
function directory(value, create) {
  let current = "/";
  for (const part of absolutePath(value).slice(1).split("/")) {
    current = path.join(current, part);
    let stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat === undefined && create) {
      fs.mkdirSync(current, { mode: 0o700 });
      stat = fs.lstatSync(current);
    }
    if (!stat?.isDirectory()) {
      throw new Error("OpenShell bootstrap requires directory ancestors: " + current);
    }
  }
}

function privateDirectory(value) {
  directory(value, true);
  if (fs.lstatSync(value).uid !== process.getuid()) {
    throw new Error("OpenShell bootstrap requires a process-owned directory: " + value);
  }
  fs.chmodSync(value, 0o700);
}

/**
 * Establish the Harness home and links to retained data before its loader runs.
 * Inputs describe in-container paths; the image has no Kubernetes/PVC knowledge.
 * Exact state-directory environment paths remain real directories, not links.
 */
function prepare({ home, links, native }) {
  absolutePath(home);
  if (!Array.isArray(links) || typeof native !== "boolean") {
    throw new Error("Invalid OpenShell filesystem bootstrap configuration.");
  }
  const names = new Set();
  for (const link of links) {
    absolutePath(link.path);
    absolutePath(link.target);
    if (
      !link.path.startsWith(home + "/") ||
      link.target === home ||
      link.target.startsWith(home + "/") ||
      names.has(link.path)
    ) {
      throw new Error("OpenShell bootstrap links must connect home paths to retained data.");
    }
    names.add(link.path);
    directory(link.target, false);
  }
  privateDirectory(home);
  for (const link of links) {
    privateDirectory(path.dirname(link.path));
    const existing = fs.lstatSync(link.path, { throwIfNoEntry: false });
    if (existing !== undefined) {
      if (!existing.isSymbolicLink() || fs.readlinkSync(link.path) !== link.target) {
        throw new Error(
          "OpenShell workspace link conflicts with existing runtime state: " + link.path,
        );
      }
    } else {
      fs.symlinkSync(link.target, link.path);
    }
  }
  if (native) {
    const temporary = path.join(home, "tmp");
    privateDirectory(temporary);
    process.env.TMPDIR = temporary;
  }
}

// Linux reports an unmapped owner as overflowuid, even if a mapped workload
// has that same numeric UID. Only a complete identity map rules out that alias.
function ambiguousOwner(uid) {
  if (process.platform !== "linux") {
    return false;
  }
  const mapping = fs.readFileSync("/proc/self/uid_map", "utf8").trim();
  if (/^0\s+0\s+4294967295$/.test(mapping)) {
    return false;
  }
  const overflow = fs.readFileSync("/proc/sys/kernel/overflowuid", "utf8").trim();
  return !/^\d+$/.test(overflow) || uid === Number(overflow);
}

function prepareManaged({ root, runtimeRoot, directories, links, native }) {
  absolutePath(root);
  absolutePath(runtimeRoot);
  const contains = (parent, candidate) =>
    candidate === parent || candidate.startsWith(parent + "/");
  if (
    contains(root, runtimeRoot) ||
    contains(runtimeRoot, root) ||
    !Array.isArray(directories) ||
    !Array.isArray(links)
  ) {
    throw new Error("Managed OpenShell requires separate runtime and retained directories.");
  }
  const data = path.join(root, "oce");
  const home = path.join(runtimeRoot, "home");
  directory(root, false);
  // The native node checks this ancestor before it can host workers. Refuse
  // before creating private state under a replaceable directory entry.
  if (native) {
    const stat = fs.lstatSync(root);
    const mode = stat.mode & 0o7777;
    const uid = process.geteuid();
    if (stat.uid !== 0 && stat.uid !== uid) {
      throw new Error(
        `Managed OpenShell workspace root ${root} (mode ${mode.toString(8)}) has owner UID ${stat.uid}. ` +
          `Use storage that presents the root as owned by UID 0 or the workload UID ${uid}.`,
      );
    }
    if (ambiguousOwner(stat.uid)) {
      throw new Error(
        `Managed OpenShell workspace root ${root} (mode ${mode.toString(8)}) has ambiguous owner UID ${stat.uid}. ` +
          "Use a mount owner distinct from the kernel overflow UID in this user namespace.",
      );
    }
    if ((mode & 0o022) !== 0 && (mode & 0o1000) === 0) {
      throw new Error(
        `Managed OpenShell workspace root ${root} (mode ${mode.toString(8)}) is group- or world-writable without sticky protection. ` +
          "Use a StorageClass that provides a private or sticky workspace root after fsGroup is applied.",
      );
    }
  }
  privateDirectory(data);
  // Older builds placed private Homes on the retained volume. Do not expose those
  // files to a replacement through the new layout or delete them during startup.
  if (
    fs.lstatSync(path.join(data, "revisions"), { throwIfNoEntry: false }) ||
    fs.lstatSync(path.join(root, ".openclaw-runtime"), { throwIfNoEntry: false })
  ) {
    throw new Error("Managed OpenShell found retained runtime Homes from an older layout.");
  }
  privateDirectory(runtimeRoot);
  for (const relative of directories) {
    if (typeof relative !== "string" || !/^[a-z0-9-]+(?:\/[a-z0-9-]+)*$/.test(relative)) {
      throw new Error("Invalid retained OpenShell directory.");
    }
    privateDirectory(path.join(data, relative));
  }
  prepare({
    home,
    native,
    links: links.map(({ path: relative, target }) => {
      if (
        typeof relative !== "string" ||
        path.isAbsolute(relative) ||
        relative.split("/").some((part) => part === ".." || part === "." || part === "") ||
        !directories.includes(target)
      ) {
        throw new Error("Invalid retained OpenShell link.");
      }
      return { path: path.join(home, relative), target: path.join(data, target) };
    }),
  });
}

module.exports = { prepareManaged };
