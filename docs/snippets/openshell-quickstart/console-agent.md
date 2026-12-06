---
published: false
---

Open **Agents**, select the **default** Namespace, and click **Create Agent**.

<Frame caption="Create Agent starts a new Agent in the selected Namespace.">

![Agents page with the default Namespace selected and the Create Agent button above the empty list](../../assets/openshell-quickstart/agents-list.jpg)

</Frame>

The form opens on **Basics** with **No Preset**. Enter `fred` for **Agent name**. Choose **OpenAI** as the provider and **Codex** as the harness. Under **Authentication method**, choose one:

- **OpenAI API key** — For chat, select the Secret that holds your API key.
- **Service Accounts** — For workspace plugins such as Linear, select a separate Secret that holds your ChatGPT workspace service account’s Codex access token. [Get a service account access token](https://learn.chatgpt.com/docs/enterprise/service-accounts#create-an-access-token).

To save a new credential, choose **Create new Secret...**, paste the key or token into **Value**, and click **Create Secret**.

Choose a **Model** your credential can access. If it’s missing from the list, click **Enter model ID manually** and enter its ID. Select **Enable browser chat** to open `fred`’s chat after deployment. The screenshot shows the earlier label, **Enable Native admin UI**.

<Frame caption="In this example, fred uses the fred-linear service account Secret. Use the Secret and model for your own account.">

![Create Agent form for fred with Service Accounts selected, the fred-linear Secret and Model ID filled in, and Enable Native admin UI checked](../../assets/openshell-quickstart/create-agent-settings.jpg)

</Frame>

Click **Create Agent** once. OCE saves `fred` and starts its first deployment.
