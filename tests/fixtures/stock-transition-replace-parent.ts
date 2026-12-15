// Pause just after the CLI inspects the real parent directory. Only the
// child process running this CLI case imports the hook.
import { promises as fs, renameSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { dirname, join } from "node:path";

const root = dirname(process.argv[process.argv.indexOf("--input") + 1]!);
const source = join(root, "source");
let swapped = false;
fs.lstat = new Proxy(fs.lstat, {
  apply(target, receiver, args) {
    const pending = Reflect.apply(target, receiver, args) as Promise<unknown>;
    if (swapped || args[0] !== source) {
      return pending;
    }
    return pending.then((stat) => {
      swapped = true;
      renameSync(source, join(root, "displaced"));
      renameSync(join(root, "substitute"), source);
      return stat;
    });
  },
});
syncBuiltinESMExports();
