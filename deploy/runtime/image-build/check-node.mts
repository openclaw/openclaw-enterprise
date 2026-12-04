const [major, minor = 0, patch = 0] = process.versions.node.split(".").map(Number);
if (major !== 24 || minor < 22 || (minor === 22 && patch < 1)) {
  throw new Error(
    `Select a Node.js 24.22.1+ base image in the 24 series; found ${process.version}.`,
  );
}
