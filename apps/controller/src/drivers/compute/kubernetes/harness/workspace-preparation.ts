/**
 * Init script that makes each Harness claim subdirectory a process-owned 0700
 * directory. The 2026-09-28 release had no Harness init, so the kubelet created
 * `workspace` and `generated-images` for their subPath mounts: root-owned and
 * group- and world-writable, which uid 1000 cannot chmod (EPERM, finding 752).
 * The claim root is writable without a sticky bit, so such a directory is
 * renamed aside, recreated by uid 1000, and its entries are renamed back. Every
 * step is a rename on one filesystem, and a retried init resumes an interrupted
 * move. An entry already present in the new directory stays aside, and is logged.
 * A directory the tenant made read-only (chmod 0555) moves too (finding 884).
 * The move assumes no other Pod writes the claim (dedicated Harnesses with node
 * enrollment roll with Recreate).
 */
export function harnessWorkspacePreparationScript(paths: readonly string[]): string {
  return `{
  const fs = require("node:fs");
  const { isUtf8 } = require("node:buffer");
  const uid = process.getuid();
  const describe = (name) => {
    const text = name.toString();
    return isUtf8(name) && !/[\\p{Cc}\\p{Bidi_Control}\\p{Zl}\\p{Zp}]/u.test(text)
      ? text : { hex: name.toString("hex") };
  };
  // Node embeds decoded paths in both the message and fields of filesystem errors.
  const onPath = (operation, path, ...args) => {
    try {
      return operation(path, ...args);
    } catch (error) {
      if (!Buffer.isBuffer(path)) throw error;
      const start = path.lastIndexOf("/") + 1;
      const name = describe(path.subarray(start));
      if (typeof name === "string") throw error;
      throw new Error(error.code + ": " + error.syscall + " in " +
        path.toString("utf8", 0, start) + " for " + JSON.stringify(name));
    }
  };
  // Only real directories at the two claim-root entries belong to this recovery.
  // Links inside those directories are moved as entries, never traversed.
  const directoryExists = (path) => {
    const stat = fs.lstatSync(path, { throwIfNoEntry: false });
    if (stat === undefined) return false;
    if (!stat.isDirectory()) throw new Error("Expected a Harness claim directory at " + path);
    return true;
  };
  const move = (from, to) => {
    // Moving a directory to a new parent needs write on the directory itself, so an owned
    // directory the tenant made read-only gets u+w for the rename and its mode back after
    // (an init stopped in between leaves it owner-writable).
    const stat = onPath(fs.lstatSync, from);
    const locked = stat.isDirectory() && stat.uid === uid && (stat.mode & 0o200) === 0;
    if (locked) onPath(fs.chmodSync, from, (stat.mode & 0o7777) | 0o200);
    try {
      onPath(fs.renameSync, from, to);
    } catch (error) {
      if (locked) {
        try {
          onPath(fs.chmodSync, from, stat.mode & 0o7777);
        } catch {}
      }
      error.message += "; uid " + uid + " cannot move " + (error.path ?? "this entry") + (stat.uid === uid
        ? " (owned by uid " + uid + "): make its parent directory writable by uid " + uid
        : " (owner uid " + stat.uid + "): chown it to uid " + uid) + " on the node";
      throw error;
    }
    if (locked) onPath(fs.chmodSync, to, stat.mode & 0o7777);
  };
  for (const path of ${JSON.stringify(paths)}) {
    const aside = path.replace(/\\/([^/]+)$/u, "/.$1.kubelet-created");
    const present = directoryExists(path);
    if (!directoryExists(aside) && present) {
      try {
        fs.chmodSync(path, 0o700);
      } catch (error) {
        if (error.code !== "EPERM") throw error;
        move(path, aside);
      }
    }
    fs.mkdirSync(path, { recursive: true, mode: 0o700 });
    if (directoryExists(aside)) {
      // Linux names can decode to the same text. Only decode names for diagnostics.
      const oldRoot = Buffer.from(aside + "/");
      const newRoot = Buffer.from(path + "/");
      const kept = [];
      let more = 0;
      for (const entry of fs.readdirSync(aside, { encoding: "buffer" })) {
        const target = Buffer.concat([newRoot, entry]);
        if (onPath(fs.lstatSync, target, { throwIfNoEntry: false }) === undefined) {
          move(Buffer.concat([oldRoot, entry]), target);
        } else if (kept.length < 20) {
          kept.push(describe(entry));
        } else {
          more++;
        }
      }
      if (kept.length === 0) {
        fs.rmdirSync(aside);
      } else {
        console.error("kept in " + aside + ", already in " + path + ": " +
          JSON.stringify(kept) + (more ? " and " + more + " more" : ""));
      }
    }
    fs.chmodSync(path, 0o700);
  }
}`;
}
