# Check the dialog pattern

Every modal dialog shares one chrome: `--radius-lg` corners, the `--color-border`
edge, `--shadow-2` and one gray backdrop. It opens with a short
`--duration-base` fade and slide. Plugins use the wide variant, channel editors
the drawer, and at 760 px and below every dialog is a bottom sheet. Stories use
simulated data.

1. Open **Components / Dialogs / Stop confirmation**, **Delete confirmation**
   and **Create Credential Source**. Each is a centred box with the same corners, edge,
   shadow and backdrop. Cancel is on the left and the confirming action on the
   right. In the Source dialog, select **OpenAI API key**. In Stop and Delete, check the Agent name and ID before
   confirming.
   In Delete, read what stays in the Namespace, then open **View separate cleanup
   commands**. Each command includes the Namespace ID. Press Enter on **Copy
   Configuration command**, then on **Copy Secret command** if it appears. Only
   the latest row shows feedback. If copying fails, its full command is selected.
   Copying keeps the confirmation open and runs nothing. Choose **Cancel**.
   In **Backdrop at the desktop scrollbar**, choose **Open preview in its own tab**
   to check the window’s scrollbar gutter, rather than the surrounding frame.
   An empty gutter blends into the backdrop; a classic scrollbar remains visible.
   Press Escape: the page keeps its position and original colours.
2. Open **Plugins (wide)**. The same chrome holds the plugin workspace, 72 rem
   wide. Wider than 1100 px the catalog and the selected plugin's detail sit
   side by side.
   Open **Plugins (tablet)** (a 1024 px frame). Up to 1100 px the workspace
   stacks: the catalog shows alone, choosing Calendar replaces it with
   Calendar's detail, and **Back to plugins** returns to the catalog.
   In **Components / Plugins / Available catalog**, add Calendar. Set
   **Destructive tools** to **Disabled**, read its hint, and check that
   **Calendar tools enabled by default** still says **Inherit default policy**.
   The preview exercises the form; it does not submit a policy to a Controller.
   In **Components / Plugins / Install Google Workspace**, turn on Gmail and
   Google Drive under **MCP servers**. Choose **Team Workspace (simulated)**
   for each. Select **Configure** on Gmail and turn off Drive. Gmail should
   keep its account. Turn Drive back on. Check that its switch shows
   **Needs an account** and exposes that text as its accessible description.
   This preview supplies the catalog and account. The saved-Agent browser
   test simulates tool discovery and saves selections through the Controller.
   In **Pages / Agent detail / Choose a Microsoft Graph template**, choose
   **Connect account** after checking the warning about unchecked methods.
   The Template list includes **Tenant inbox** and excludes **Azure Management**.
   Azure Management shares the **Tenant inbox** sign-in URLs but allows no Graph requests.
   **Work or school** has no client. Select **Tenant inbox** to see the simulated
   Microsoft Graph client, required scopes and enabled **Connect and attach** button.
   In **Pages / Create Agent / Short window plugin picker** (1440×480), expand
   and collapse **Access and credential setup**. Scroll the catalog browser:
   plugin names stay readable, Calendar opens its details, and pagination is
   reachable. Repeat at 390×844.
   In **Pages / Create Agent** and **Pages / Agent detail**, compare the five
   Codex picker stories with API-key authentication. In **Imported
   skills with an API key** (**Imported skills with an API key Source** on
   Agent detail), add **weekly-reports** and check that no server or account
   picker appears.
   In **Skills and remote MCP with an API key** on Create Agent, check that
   **Plugin catalog** starts on **Bundled and imported plugins**. Verify Slack
   and reporting-kit appear together. Switch to **Hosted plugins** and back.
   On both pages, add **reporting-kit** and leave
   the account empty to use the skill alone. The Create Agent catalog stays fixed
   while a selection exists. Choose **Team reports (simulated)**,
   load the tools and enable only **read_report**. In **Remote MCP with an API
   key**, add **issue-tracker**, check the connection requirement and choose
   **Team tracker (simulated)**. Load the tools and enable only **search_issues**.
   In **Public MCP without server credentials**, add **docs-search**. Choose
   **Public (no credentials)** for **docs**. Check that **Connect account**
   disappears. Choose **Load tools**. After the simulated delay, check that
   **search_docs** and **read_page** are both off. Enable only **search_docs**.
   Choose **Done** and verify that **Plugin selections JSON** contains
   `"sourceId": null` and only `search_docs`, with no Credential Source. On Agent
   detail, choose **Save plugin selections** and reopen the picker to confirm
   that only **search_docs** is enabled.
   In **Public MCP requires an account**, repeat the public lookup. Check that
   the server refusal prompts you to choose an account. Select **Team docs
   (simulated)** and choose **Load tools** again. Verify that the refusal
   clears and neither tool is enabled until you select one.
   In **OpenClaw public MCP with tool approval**, add **docs-search**, choose
   **Public (no credentials)**, then choose **Load tools**. Enable only
   **search_docs**. Open its **Tool policy** and set **Require approval for**
   to **Every action**. Choose **Done**. Check that **Plugin selections JSON**
   lists only `search_docs` with `"approval": "all_actions"` on the public server.
   On Agent detail, save and reopen the picker to verify the approval setting.
   These previews simulate the catalog, accounts and save. They do not contact
   an MCP server.
3. Open **Slack editor (drawer)**. The drawer floats 16 px from the right, top
   and bottom edges with the same corners, and slides in from the right.
4. Press Escape in each dialog. It closes and focus returns to the button that
   opened it (Stop Agent, Delete Agent, Configure plugins, Edit Slack, or
   Create Credential Source). Escape and backdrop clicks behave as before: Stop and Delete
   ignore the backdrop, and a pending save keeps a dialog open.
5. Open each **(phone)** story. The dialog is a full-width sheet on the bottom
   edge with rounded top corners. Stop, Delete and Create Credential Source are only as tall
   as their content. The drawer header keeps Close beside its title.
   At short desktop and phone heights, open **Pages / Credentials / Create Static Credential** and
   **Replace Static Source Value** and use Tab and Shift+Tab to check that the focused control
   and its outline are fully visible.
6. Turn on reduced motion (browser developer tools, Rendering, "Emulate CSS media
   feature prefers-reduced-motion: reduce") and reopen a dialog: it appears
   without the fade or slide.
7. On a phone, open the replacement dialog in its own tab at
   `/storybook-fixtures/frame.html?story=credentialsSourceReplaceValue`. An iframe does not follow the phone keyboard. Tap **New
   credential value**. The sheet rises with the keyboard. On a short screen,
   scroll within the sheet to reach **Cancel** and **Replace value**.

## Change several tool permissions

At desktop and phone widths, open **Components / Plugins / Write approval
and tool overrides**. Choose **Disable all**. Filter by `create`, choose
**Enable matching** and clear the filter. Only **Create event** should be on.
Check that it still requires approval for **Every action**. Calendar’s defaults
should still show **Write actions** and **Automatic review**.

Under **Pages / Agent detail**, try these simulated MCP accounts.

- In **Load tools with the Agent's existing account grant**, choose **Load
  tools**. Turn on `slack_search_public`, then `Slack_search_public`. Choose
  **Enable all**, filter by `send` and choose **Disable matching**. Clear
  the filter. Both search tools should be on.
- In **Revoke a saved MCP tool when discovery fails**, open **Slack** and
  choose **Load tools**. After the error, choose **Disable all**. Both saved
  tools should disappear. Choose **Done** and verify that **Plugin selections
  JSON** keeps the account and removes the tool approval.

## Return after deferred plugin prefetch

Open **Pages / Agent detail / Return before plugin prefetch starts**. The initial
actions leave Plugins before its catalog read starts. Wait on Configuration,
return to Plugins, and open Configure plugins. The catalog must load instead of
staying on Loading plugins. Calendar's saved selection and policy stay unchanged.
Close and reopen the picker, then Reset story and repeat. This scenario simulates
catalog responses; it does not establish plugin installation or runtime access.

In **Pages / Agent detail / Plugins Search While Loading**, select **Plugins**.
Open **Configure plugins** and type `Workspace` while the catalog check is pending.
While **Checking plugin catalog availability…** is visible, **Load plugins** is
disabled, and neither an unsupported-policy warning nor directions to edit
**Plugin selections JSON** appear. Actual access failures remain visible.
Choose **Done**, stay on the Plugins tab, and reopen the picker after the check
finishes. The search should still say `Workspace` and show Google Workspace without
Slack. Reset the story and repeat with the picker open. Both paths should show
the same results.

In **Pages / Agent detail / Plugins Configured While Loading**, select **Plugins**
and open **Configure plugins** before the catalog check finishes. Type `goo` in
**Filter configured plugins**. When Google Workspace appears, type `gle`. The
field should contain `google`, retain focus, and stay on **Configured**. Reset the
story and open `occ-plugin:google@2.0.0` without typing. Its details should stay
open when the heading changes to **Google Workspace**. Repeat either action, close
the picker, and reopen it before the check finishes. The configured filter or
details should remain visible. Reset again to check that an untouched picker
switches to **Available** and that choosing **Available** explicitly still works.
Reset, choose **Configured**, and open `occ-plugin:google@2.0.0` before the check
finishes. **Enable plugin** stays disabled until the heading changes to **Google Workspace**.
Check it and verify that **Plugin selections JSON** contains `releaseSha256`.
Do not save plugin selections.

In **Pages / Agent detail / Plugins Available While Loading**, select **Plugins**
and open **Configure plugins**. Calendar is saved and disabled. Choose **Available**
before the 10-second check finishes. Leave the search empty. The first page should
list Calendar without another click. Reset the story and repeat without choosing a
tab. The same page should appear. The catalog is simulated. Do not save selections.

## Create a template while configuring an Agent

Open **Pages / Agent detail / Use a Google service account for a Plugin**.
Choose **Reports automation** (JWT Bearer), then **Reports reader** (Google
workload identity). Neither saved account requires sign-in.
Open **Create connection template** and check that only OAuth is available.
Cancel and confirm that the Reports Plugin still uses **Reports reader**.

In **Components / Credentials / Direct API credentials, editor and active
withdrawal**, switch the draft to **Reports automation · JWT Bearer** and save. Check that
the active revision keeps the original Reports API key.

Open **Pages / Agent detail / Create a Google template from a plugin**.
Check that all three server URLs and their six scopes are checked.
Clear Calendar and inspect **Enable required Google APIs**. The link should list
only Gmail and Drive. Keep only the read-only scopes. Under **Configure OAuth
scopes**, choose **Copy**. Paste into a text editor and check for two full
scope URLs, one per line. Check that the links point to Google Auth Platform’s
**Data Access** and **Clients** pages. Do not change a Google project.
Clear both servers and check that the setup steps disappear. Select Gmail and
Drive again, then save the template. The account dialog should show the missing
OAuth client.

In **Choose a Microsoft Graph template**, select **Connect account**.
Check that **Create from plugin** lists the three Graph examples. Choose
**Microsoft Graph — Personal** and inspect the inbox permissions. Cancel
and check that the existing Templates remain available.

In **Connect an account from a saved Plugin slot**, choose **Discover from MCP**.
Check that **Authentication method** is fixed to **OAuth**. Existing service
accounts belong in the Plugin's credential picker, not the sign-in dialog.
Check the server URL and select **Discover OAuth settings**. The preview
simulates the metadata response.

Open **Connect a plugin account without template permissions**. Check that
an Agent editor sees who can create the missing Template. Cancel and check
that the Plugin has **Connect account** without a creation button.

## Recover an unconfirmed template save

Open **Pages / Credentials / Unconfirmed template save**. The preview edits Google OAuth and saves version 2, then omits the version from the response. Check that the warning and focused **Close** action are visible together, including at phone width. **Save new version** should be disabled. Press Enter to close the editor and confirm that the catalog shows one Google OAuth row at version 2.
