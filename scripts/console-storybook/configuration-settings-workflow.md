# Edit Configuration in the Settings view

The fixture serves the generated `deploy/runtime/openclaw-config-schema.json`
for the schema route, so these stories show the settings of the pinned runtime.
They do not call OCC, and they do not prove that a runtime accepts a document.

## Agent page

1. Open **Pages → Agent detail → Configuration Settings view**
   (`configurationSettings`). Check the header row: **Settings**, the search,
   and the **Settings | JSON** switch. The form is read-only. Choose another
   section in **Section**, open a row that has a chevron, and select a **?**.
2. Open **Edit Configuration in the Settings view**
   (`configurationSettingsEditing`). Search for `log level`, choose the match,
   and select `debug`. Select **JSON** and check `logging.level`. Return to
   **Settings**, select **Reset to default** on the row, and check that the
   JSON no longer has `logging`. Change the setting again, then select
   **Save Configuration**. Reopen the editor in **JSON**. Add
   `"futureSection":{"amount":9007199254740993}` at the top level.
   Select **Settings** and check the rounding message and unchanged text.
   Replace the number with `9.50e-2` and check that **Settings** opens.
3. Compare **Settings search with matches** and **Settings search with no
   match**. Use Down, Up, Enter, and Escape in the search.
4. Open **Settings view with a key the schema does not have**. Check the line
   that names `security.preset`, select **Open JSON**, and check that the key is
   still in the document after you change another setting.
5. Open **Settings view unavailable** and **Settings view refused**. In each,
   the press of **Settings** fails: a line under the header row says that the
   Console cannot read the runtime schema, and **Configuration JSON** stays.
   Edit the JSON and save.
6. Open **Settings view at 390px**. Check that the page does not scroll
   sideways and that each control stays inside the card.

## Create Agent

1. Open **Pages → Create Agent → Configuration in the Settings view**
   (`createConfigurationSettings`). The **Configuration** tab shows the search
   and the **Settings | JSON** switch without a heading. Search for
   `log level`, choose the match, and select `debug`.
2. Search for `ack reaction emoji`, type a value in its row, and press Enter.
   Check that the value stays and that the page still shows the form.
3. Select **JSON** and check both settings. Select **Settings**, then **Reset
   template**, and confirm. The view stays on **Settings** and neither row has
   a **Reset to default** button.
4. Select **JSON**, type a comma after the opening brace, and select
   **Settings**. Check the error under **Configuration JSON**. Remove the
   comma.
5. Open **Configuration in the Settings view at 390px**. Check that the page
   does not scroll sideways and that the buttons stay under the form.

Capture the read state, the editing state, the Create Agent state, and a phone
state at the final revision. Label them as simulated UI evidence.
