# Verify the Dedicated Pi Create Agent flow

Use [Console Storybook](../../docs/contributing/console-storybook.md) to check the
Create Agent controls for Pi. Storybook simulates the Installation and the API; it
does not deploy Pi or run a model turn.

1. Open **Pages/Create Agent → OpenAI with dedicated Pi**. Confirm the Harness is
   **Pi (Experimental)** and the hint says the Agent will run Pi with Dedicated execution.
2. Open **Runtime details**. Confirm Execution mode is Dedicated and cannot change.
3. Open **Model credential**. Confirm only API key authentication is offered.
4. Open **Configuration**. Confirm `agentRuntime.id` is `pi` and no `acpx` entry exists.
5. Open **Pages/Create Agent → OpenAI with dedicated OpenClaw**. Confirm Pi is not
   offered, because that installation uses a Credential Proxy.

Capture the Harness and Runtime details states. The Dedicated Pi case in
`tests/integration/harness-topology-k3d-real.test.mjs` proves deployment and a real turn.
