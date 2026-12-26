# Review service API key management

Open **Pages / Settings / Service API keys**. Engineering has one
ServicePrincipal, which the Console selects automatically. Verify the list shows the name,
ID, and expiration for the selected Namespace ServicePrincipal. Issue a
one-day key named `CI reader`. Download the JSON file, then close the dialog.
Confirm the new row appears and the download button disappears. Revoke the
new key and confirm that its row disappears. Repeat at phone width.

Open **Search ServicePrincipals by role** and search for Reporting. Select the
match and load its keys. In **Enter a ServicePrincipal ID manually**, verify that
an unavailable IAM list leaves the manual ID field available. Select
**Installation** and confirm that the form asks only for the ServicePrincipal ID.

Open **Load more service API keys** and select **Load more keys**. Confirm
that Automation key 51 appears below key 50.

Open **Service API keys empty**, **Service API keys loading**, **Service API
keys unavailable**, and **Service API keys permission denied**. Check that
only a successful key read enables key actions. In the unavailable story,
select **Load keys** to retry. In **No Installation admin access: no Driver
query**, confirm that Settings omits the key card.

This preview uses simulated API results. The browser integration test verifies
the permission checks, download format, and Agent API access through the controller.
