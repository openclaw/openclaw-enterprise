# Console Secrets walkthrough

## Register a client from a saved template

Open **Pages/Credentials → Connection templates**. Choose **Register client**
on the Support MCP row. Check the issuer, token URL and callback. Cancel and
check that focus returns to the same button. Repeat at phone width.
Open registration on the Google OAuth starter. Check the issuer, token URL
and setup instructions. Cancel, save the template and reopen registration.
The form now shows the callback URL.
Reporting API uses static credentials and has no registration action.

## Manage Secrets

Rebuild Storybook from current source. Open **Pages/Credentials/Secrets → Populated**.
These fixtures demonstrate UI behavior; they do not prove backend persistence,
Kubernetes storage, credential delivery, or runtime consumption.

1. Search by name or ID. Press Tab from **Search Secrets** to **Create Secret**.
   At phone width, Create wraps below search and keeps that tab order. Open
   **No search matches**, then clear the search to recover the list. Switch Namespace and back.
   In **Populated** at `/?path=/story/pages-secrets--populated`, search for
   `sec_demo_`. Tab to the last result and press Enter to open it. Narrow the
   window from desktop to phone width and press Escape. Check that the same
   Secret row is visible and focused, the filter remains, and Enter reopens
   that Secret. If the filtered rows stay in view during resizing, use a longer list of
   wrapping names to check offscreen reflow.
2. Create **Walkthrough key** with a synthetic value. Inspect masking, reveal and
   hide it, then submit. Close the success message. Search for **Walkthrough key**
   and select part of the query. Switch to another window and back. Check that
   the search keeps focus and the selection when the list reloads. Open the result.
3. Replace the value. After success, reopen replacement and check that its input
   is empty.
4. Delete the unreferenced Secret after reviewing the confirmation. Verify that
   it leaves the list.
5. Open **Read only for this caller**. The standalone Secret has no current
   consumers. Tab to **Replace value** and **Delete Secret**. Each remains
   unavailable and describes the caller's missing permission.
6. Inspect **Missing value**, **Create denied**, **Replace denied**, and
   **Unknown save outcome**. Uncertain submissions must remain disabled.
   Close, then refresh or inspect current state as instructed.
7. Inspect **Empty**, **Loading**, **Read unavailable**, **No readable Namespace**,
   and **Namespace provisioning**. In **Create not permitted**, Create Secret is
   disabled and the access note under the toolbar is its description.
8. In **Mobile** (390 × 844), open the single search result, then **Replace value**.
   The header and sheet reach the right edge without an empty strip. Press Escape,
   clear **Search Secrets**, scroll to the last Secret, and open it. A classic
   scrollbar takes its usual space; an overlay scrollbar takes no extra width.
   Escape returns focus to the Secret you opened. Repeat creation and deletion
   in this phone layout.

Capture desktop and phone screenshots, the read-only and failure states, and a
short create/replace/delete recording outside the checkout. Record the tested
revision and identify these fixture checks as simulated UI evidence.
