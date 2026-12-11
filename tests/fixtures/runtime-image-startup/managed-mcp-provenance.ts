// Kept self-contained because the installed-image probe serializes this function.
export function verifyManagedMcpProvenance(
  provenance: Record<string, unknown>,
  source: Record<string, unknown>,
) {
  const assert: typeof import("node:assert/strict") =
    process.getBuiltinModule("node:assert/strict");
  const policy = source.requiredMcpPolicy;
  assert.ok(policy && typeof policy === "object" && !Array.isArray(policy));
  assert.deepEqual(provenance.requiredMcpPolicy, policy);
  const patches = provenance.patches;
  assert.ok(patches && typeof patches === "object" && !Array.isArray(patches));
  assert.equal(
    (patches as Record<string, unknown>)["openclaw-required-mcp-policy.patch"],
    (policy as Record<string, unknown>).patchSha256,
  );
}
