# Repository collaborator access

Build from the repository root with `pnpm storybook:install` and
`pnpm storybook:build`. Serve `scripts/console-storybook/dist/site` on loopback,
for example with `python3 -m http.server 6006 --bind 127.0.0.1 --directory
scripts/console-storybook/dist/site` (on one line).

## GitHub App discovery

These stories simulate GitHub and OCC. Use an inert text file named `sample.pem`.
Never enter a real key. Repeat the account review and repository edit at phone width.

1. In **Pages / Credentials / Connect a GitHub App**, enter App ID `12345` and
   choose the file. Select **Verify App**. Check that nothing is selected and the
   suspended account is unavailable. Cancel and repeat. Approve only `acme`.
2. Register the Client for Engineering. Open `acme/site`. Check that only
   Engineering appears with **Write** selected. Choose **Read** and save.
   Reopen the repository and check that **Read** stays selected. Leave `acme/payroll` unassigned.
3. In **Manage GitHub repositories**, add Operations to `acme/site` on the shared
   Client. Check that Engineering’s saved **Write** excludes PR writes.
   Its description should warn what reselecting **Write** can add. Operations
   starts at **Write** with PR writes. Save without changing either selection.
   Reopen the repository and check that only Operations has PR writes.
   Check the limits on `handbook` and `payroll`.
   Use **All installations → Review installations** to approve `example`. It starts
   without assignments. Check that its approval excludes issue writes.
4. Try **No GitHub installations**, **GitHub preview failed** and **Verifying a
   GitHub App**. Check retry and cancellation. In **OpenShell discovery
   unavailable**, remove saved access. Check that the empty list describes saved
   grants and says GitHub was not checked. Open registration and check its Namespace
   choices and Gateway warning. Verify the App with the sample file. Check that
   the Console explains the limit of 16 installations and the fixed token URLs.
   **Register a configured GitHub App with OpenShell** also limits GitHub Clients
   to Namespaces. It needs no Gateway reveal setting. Switch to OAuth to check its own scopes.
5. In **Pages / Create Agent / Assigned GitHub repositories**, check that
   **Website** selects `acme/site` with **Read/write Git**. Add `acme/docs`.
   Both should describe issue and PR writes, including approvals and merges where permitted.
   Check that one **Git access for all selected repositories** selector controls
   both rows. Choose **Read-only Git** once. Remove `acme/site` and select **Undo**. Uncheck and
   recheck **Website**. Both actions should keep `acme/site` at **Read-only Git**.
   Remove `acme/docs`, choose **Read/write Git**, then **Refresh** and open
   **Repositories**. The shared choice should stay Write. Recheck `acme/docs`:
   its remembered Read choice should narrow the list back to Read.
   Select **No GitHub account** to clear the choices. Selecting `acme` again
   loads its repositories without granting access.
6. In **Assigned GitHub repositories with different PR permissions**, check that
   the shared selector shows Read and disables Write. Its description explains
   the different pull request creation permissions. Remove `acme/docs`: Write
   becomes available but Read stays selected.

## Preserve shared access through Refresh

Open **Pages / Create Agent / Shared Git access after Refresh**
(`createAssignedGitHubRefresh`). Add `acme/docs` and choose Read-only Git.
Remove `acme/docs`, then explicitly choose Read/write Git for `acme/site`.
Select **Refresh** and open **Repositories**. Add `acme/tools`: the shared
choice must remain Write. Recheck `acme/docs`: its remembered Read choice
must narrow all three selections to Read.

## Retry after removing the last GitHub repository

Open **Pages / Create Agent / Retry after removing the last GitHub repository**
(`createAssignedGitHubRecovery`). The simulated API saved the Configuration and
refused the first Agent save. The preview reloaded the choices and removed
`acme/site`, the only selected repository.

1. Check that `acme` is still selected and **Assign this account…** is absent.
   Tab to **Save Agent draft**. Its explanation should tell you to select a
   repository or start a new draft. Press Enter and check that the preview sends
   no new save request.
2. Select **Undo**. Check that `acme/site` returns with **Read-only Git** and
   **Save Agent draft** becomes available.
3. At desktop and phone widths, scroll to the bottom. The recovery card should
   match the width of the Save bar. Check that **Reload repository choices**
   and **Start a new draft** are both visible above the bar. Tab to each button
   and check that you can see its focus ring.
4. Save the draft. In the preview frame, `window.__consoleStory.requests` should
   show one Configuration POST and two Agent POSTs to the collection, including
   the first refusal.
5. Reset the story. Select **Start a new draft** and accept the reminder that
   the original Configuration will remain saved. Choose the **Research assistant**
   Preset, fill in its name and model, then select **Use Preset**.
   In **Repositories**, select `acme` and leave both repositories unchecked.
   **Assign this account…** should now let you save just the account on the draft.

## Reload after a stale Clear

In **Pages / Agent detail / Reload after a stale GitHub account Clear**
(`pages-agent-detail--stale-git-hub-account-clear`), clear **Assign this account
to the Agent**, then select **Save repository access**. On the first refusal,
check that **Reload draft** appears and Save is disabled. Select **Reload draft**
and check that the current account is shown. This preview simulates the refusal.
The controller-backed browser test replaces the account after the Save reread.

## Check a saved GitHub account

Open **Pages / Agent detail / Check a saved GitHub account**
(`pages-agent-detail--saved-git-hub-account-loading`). The preview delays each
simulated read by three seconds. While the account list loads, **GitHub account
and Client** should show **Saved account** and **Save repository access** should
stay disabled. The Console then shows `acme` while its repositories load.
Check that `acme/docs` has **Read-only Git**. Remove it and select **Cancel**.
The same checks run again and restore the selection. Change the access to
**Read/write Git** and save. Check that the account appears again and the
saved access reads **Read/write Git**.

## Reload after a stale selection Save

Open **Pages / Agent detail / Reload after a stale repository selection Save**
(`pages-agent-detail--stale-repository-selection`). Leave the GitHub account
assigned. Remove `acme/docs` and select **Save repository access**. The preview
simulates another editor saving only `acme/docs` after the form rereads the
draft. The Console shows “The GitHub account assignment changed. Reload this
draft before saving.” **Save repository access** is disabled and **Reload
draft** appears.

Select **Reload draft** and confirm that only `acme/docs` is selected. Select
**Website** (`acme/site`) again, choose **Read-only Git** if needed, then
select **Save repository access**. Confirm **Repository access saved.** and both
selections. Check that the single Git access selector changes both rows and that
the Agent PATCH retains an access field for each repository. The preview simulates the API and keeps its state in memory.

## Review GitHub choices after a refused save

Open **Pages / Agent detail / Review GitHub choices after a refused save**
(`pages-agent-detail--repository-approval-conflict`). Select **Website**
(`acme/site`) and **Save repository access**. The preview refuses the first
save without reporting an assignment change. Check that **Website** stays
selected and the message explains that **Cancel** discards your edits. The
message should omit the preview's simulated error text.

Select **Cancel**. The account stays assigned and the **Website** checkbox
clears. In the preview frame, check that `window.__consoleStory.requests`
shows only one Agent PATCH. Select **Website** again and save. Check for
**Repository access saved.** The preview keeps the same choices. The browser
test changes the approval through the Controller.

## Repository profiles

Open these maintained stories under **Pages / Agent detail**:

| Story ID                                                | Fixture scenario                 | Check                                                          |
| ------------------------------------------------------- | -------------------------------- | -------------------------------------------------------------- |
| `pages-agent-detail--repository-collaborator`           | `repositoryCollaborator`         | Select from an empty set and save collaborator access.         |
| `pages-agent-detail--repository-collaborator-saved`     | `repositoryCollaboratorSaved`    | Saved inheritance stays unchanged across delayed discovery.    |
| `pages-agent-detail--repository-collaborator-read-only` | `repositoryCollaboratorReadOnly` | Explicit Read-only requires an explicit collaborator override. |

Use `/?path=/story/<story-id>` for the Storybook wrapper or
`/storybook-fixtures/frame.html?story=<scenario>` for its standalone preview.
The preview replaces its URL with the Console route after loading; reload the
fixture URL, or use **Reset story**, to reset its in-memory state.

The shared catalog offers `example/application` as collaborator-only Git access,
`example/handbook` as Read-only, and an API-only entry that must not appear in
Git repository choices. The existing `RepositoryEditor` and loading/refusal
stories retain their older profile fixtures.

## Leave an unsaved selection

In the standalone Repository Collaborator preview, open **Channels**, then
return to **Repositories**. Select `example/application` and scroll up until
the save actions are out of view. Press Back. The selection stays checked.
The explanation takes focus, with **Save repository access** and **Cancel**
in view. Press Shift+Tab to reach **Cancel**. Cancel the edit, then check
that Back opens **Channels**. Repeat at phone width.

## Positive and negative checks

1. In the empty story, confirm no selected repositories and a Contributor Agent
   default. Open **Configuration** and check that **Repository access** shows
   **None selected**. Return to **Repositories**, select application through
   its checkbox and save repository access. The request must keep
   `defaultProfile: "git-full"` and explicitly select
   `{ repositoryRef: "application", profile: "github-repository" }`. Confirm
   the saved message and selection after visiting Channels and returning.
   API-only must not be selectable.
2. In the saved story, observe the three-second loading interval and **Access
   awaiting verification**. Discovery must not rewrite the inherited selection,
   send a PATCH, or make Channels unavailable. Once discovery completes,
   **Choose approved access** appears and Save remains disabled. Clear **Use
   Agent default** for application and choose **Contributor**. Only this explicit
   edit permits saving collaborator access. Save, then choose **Account → Settings**
   during the ten-second Agent read. Repositories stays open with the edit selected
   and a wait message. After the saved message, open Settings and go back to confirm
   the custom collaborator access remains saved.
3. The Read-only story operates the default radio and repository checkbox through
   the real UI. Confirm Read-only remains selected and Save is disabled. Choose
   an explicit collaborator override: Save succeeds while the default stays
   `git-read`. Reset; remove application and select handbook instead. Saving
   must preserve inherited Read-only, without a collaborator override.

Inspect requests in browser developer tools when available, or use
`window.__consoleStory.requests` for method/path evidence. The in-memory fetch
fixture is not a network backend. These stories prove rendered UI behavior with
simulated API data, not Controller persistence, authorization, or runtime Git
access. Existing `tests/browser/console-agent-repositories.test.ts` cases cover
explicit Read-only, fresh collaborator selection, and saved inheritance through
the Controller fixture.

## Missing repositories

Open **Pages / Create Agent** in Storybook:

| Story ID                                    | Fixture scenario              | Check                                                      |
| ------------------------------------------- | ----------------------------- | ---------------------------------------------------------- |
| `pages-create-agent--repository-empty`      | `createRepositoriesEmpty`     | An empty catalog offers help and allows an ordinary draft. |
| `pages-create-agent--repository-no-matches` | `createRepositoriesNoMatches` | A search with no matches offers help.                      |

Both states direct you to your Namespace operator. In the search story, replace
the query with `application`. Matching repository choices return and the help
disappears. Compare with **Repository discovery pending** and **Repository
discovery denied**, which display their own status instead.

## Repository search keyboard

Open **Pages / Create Agent / Repository Exact Search**
(`pages-create-agent--repository-exact-search`). Search for `application` with
both exact matches unchecked. Press Down Arrow to focus `omega/application`,
then press Enter. The checkbox stays unchecked and focused, and the form stays
open. Press Space to select it. Reset the story and repeat the search.
The cue names `omega/application` as the next selection.
Press and hold Enter. Only `omega/application` becomes selected while the key
repeats, and the cue changes to `zeta/application`.

Release Enter and press Escape. Press Enter once to reopen the results. The cue
again names `zeta/application`. Release Enter and press it again to select that
repository. Search for `application-api`. Only `alpha/application-api` matches.
The search hint shows **2 selected in total** and names that repository as the
next selection. Return to `application` and check at phone width that you can
read the next name below the search field even when its row is out of view.
Select the last two matches. The field now reports **4 selected**.

Reset the story and search for `application` at phone width. The hint starts
with **In search, Enter selects**. Use Down Arrow and Up Arrow to move through
the results. Check that you can read the full name of each focused repository
above the Create Agent buttons.

Reset the story and use Enter to commit text with an input method in the search
field. Committing text must neither select a repository nor submit the form.
These checks change the unsaved selection. They do not save the form, create an
Agent, or grant runtime repository access.

Reset the story. Choose **Service Accounts** under **Authentication method**
and leave **Model credential** empty. Enter `gpt-4.1` as the model ID.
Under **Default repository access**, tab to **Contributor** and press Enter.
Focus and selection stay on **Contributor**. Use the arrow keys to select
**Read-only** and then **Contributor** again. Press Enter on **Customize access**
to open it. Tab to **Create and manage issues** and press Enter. The checkbox
stays checked and focused. Press Space to uncheck it. Press Enter on
**Create Agent** and check that focus moves to the missing token field.

## First-deployment warning

Open **GitHub repository access** under **Pages / Create Agent**
(`createGitHubRepositoryGrants`). The **Research assistant** Preset supplies
the model credential. Leave the form open while you compare these choices.

1. Choose **Repository automation** as the **GitHub App Client**. Check that
   **Save Agent draft** becomes available. Verify that the hint explains which
   processes can read public metadata without credentials at both access levels.
   Check that pull requests require separate approval.
   Only **Read-only Git** is available for `example/application`.
   Give `example/tooling` **Read-only Git**, remove it and select **Undo**.
   Check that it returns with the narrower access.
2. Uncheck both repositories. **Create Agent** now requests deployment. Check
   the reminder to select repositories before deploying. Switch to **Access
   profiles** and read how the default permissions work. Return to
   **Per-repository access** and check that the reminder returns. Select
   `example/application` again. The reminder disappears and **Save Agent
   draft** returns.

To try the simulated save, reset the story, repeat step 1 and save the draft.
The Agent request carries the Client and repository grants. In the preview
frame, check `window.__consoleStory.requests` for the Agent creation request
and no Credential Source creation request.

Open **GitHub repository access with a registered App** (`createGitHubClient`)
to inspect the selected application repository. The **GitHub App Client** list
offers the Installation-wide Client and the Client registered in Engineering.
Select **Engineering repository App** and save the draft. This story simulates
the Console. It does not mint a token or deploy a Source.

Open **Edit inherited and custom repository access** under **Pages / Agent
detail** (`repositoryEditor`). In **Repositories**, check the default access
and the override for `example/handbook`. Change a selection and choose
**Cancel**. Check that the saved choices return.
