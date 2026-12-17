---
published: false
---

Open **Agents**, select the **default** Namespace, and click **Create Agent**.

<Frame caption="Create Agent starts a new Agent in the selected Namespace.">

![Agents page with the default Namespace selected and the Create Agent button above the empty list](../../assets/openshell-quickstart/agents-list.jpg)

</Frame>

The form opens on **Basics** with **No Preset**. Enter `fred` for **Agent name**. Choose **OpenAI** as the provider and **Codex** as the harness. Under **Authentication method**, choose one:

- **OpenAI API key** — Use your API key for chat.
- **Service Accounts** — For workspace plugins such as Linear, [get a service account access token](https://learn.chatgpt.com/docs/enterprise/service-accounts#create-an-access-token).

Under **Model credential**, choose a compatible, ready Credential Source in your Namespace. To add one, select **Add new credential…** and enter the **API key** or **Service account token** for your authentication method. For hosted plugin discovery, select **Save service account token**.

Choose a **Model** your credential can access. If it’s missing from the list, click **Enter model ID manually** and enter its ID. Select **Enable browser chat** to open `fred`’s chat after deployment.

<Frame caption="This earlier Console shows a Secret for the model credential and labels browser chat Enable Native admin UI.">

![Create Agent form for fred with Service Accounts selected, the fred-linear Secret and Model ID filled in, and Enable Native admin UI checked](../../assets/openshell-quickstart/create-agent-settings.jpg)

</Frame>

Click **Create Agent** once and check the status. If the Console saves a draft, open it and select **Deploy new version**.
