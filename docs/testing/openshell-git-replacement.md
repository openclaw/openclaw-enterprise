# Verify Git access across managed Sandbox revisions

The QA matrix no longer runs this scenario. It used the retired Worker signer
and Gateway-owned Credential Sources. See the
[historical verification guide](https://github.com/openclaw/openclaw-enterprise/blob/a0d583bb7bdb4c2dd5ae43897926c037acfbf0be/docs/testing/openshell-git-replacement.md).
For current Source-backed Git, use the
[CredentialService Git verification lane](../../scripts/ci/test-suites/openshell-credential-service-git-agent.json).

<a id="prepare-the-installation"></a>
<a id="existing-cluster-selection"></a>
<a id="run-and-inspect-the-result"></a>
