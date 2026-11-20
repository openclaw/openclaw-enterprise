# Edit Configuration in the Settings view

The fixture serves the generated `deploy/runtime/openclaw-config-schema.json`
for the schema route, so these stories show the settings of the pinned runtime.
They do not call OCC, and they do not prove that a runtime accepts a document.

1. Open **Pages → Agent detail → Configuration Settings view**
   (`configurationSettings`). Check the header row: **Settings**, the search,
   and the **Settings | JSON** switch. The form is read-only. Choose another
   section in **Section**, open a row that has a chevron, and select a **?**.
2. Open **Edit Configuration in the Settings view**
   (`configurationSettingsEditing`). Search for `log level`, choose the match,
   and select `debug`. Select **JSON** and check `logging.level`. Return to
   **Settings**, select **Reset to default** on the row, and check that the
   JSON no longer has `logging`. Change the setting again, then select
   **Save Configuration**.
3. Compare **Settings search with matches** and **Settings search with no
   match**. Use Down, Up, Enter, and Escape in the search.
4. Open **Settings view with a key the schema does not have**. Check the line
   that names `security.preset`, select **Open JSON**, and check that the key is
   still in the document after you change another setting.
5. Open **Settings view unavailable** and **Settings view refused**. Each shows
   **Configuration JSON** without a search or a switch. Edit the JSON and save.
6. Open **Settings view at 390px**. Check that the page does not scroll
   sideways and that each control stays inside the card.

Capture the read state, the editing state, and the phone state at the final
revision. Label them as simulated UI evidence.
