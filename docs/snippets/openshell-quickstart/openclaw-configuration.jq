# Invoke with jq -n --arg model "$MODEL" -f openclaw-configuration.jq.
{
  kind: "agent",
  values: {
    gateway: {
      mode: "local",
      bind: "lan",
      auth: {
        password: {source: "env", provider: "default", id: "OPENCLAW_GATEWAY_PASSWORD"}
      }
    },
    # Run turns in the OpenClaw runtime with this OpenAI model.
    agents: {
      defaults: {
        model: {primary: ("openai/" + $model)},
        models: {("openai/" + $model): {agentRuntime: {id: "openclaw"}}}
      }
    },
    models: {
      providers: {
        openai: {
          api: "openai-responses",
          baseUrl: "https://api.openai.com/v1",
          # Replace the limits and costs with the model's catalog metadata.
          models: [{
            id: $model,
            name: $model,
            contextWindow: 400000,
            maxTokens: 128000,
            cost: {input: 0, output: 0, cacheRead: 0, cacheWrite: 0}
          }]
        }
      }
    }
  }
}
