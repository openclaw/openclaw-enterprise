---
name: direct-credentials
description: Read this skill first to call an API with one of this Agent's direct credentials. Run the command through the direct credential reader.
---

## Call an API with a direct credential

This Agent has direct credentials. Each one has a variable name, for example
`REPORTS_TOKEN`. Tool commands do not see these variables. Run each command
that needs one through the reader, which sets them for that command only:

```sh
/usr/local/lib/oce/openshell-direct-credentials.cjs sh -c 'curl -fsS -H "Authorization: Bearer $REPORTS_TOKEN" https://api.example.com/v1/reports'
```

Use single quotes so the variable expands inside the command, not before it.
List the variable names without their values:

```sh
node -p 'Object.keys(JSON.parse(JSON.parse(process.env.OPENCLAW_WORKER_TOOL_DATA).directCredentialPlaceholders)).join("\n")'
```

The variable holds a placeholder, not the real credential. The Sandbox
replaces it only when it is sent as `Authorization: Bearer` on a request the
credential's Connection Template allows. Any other request gets HTTP 403.

Never print the variable, write it to a file, or put its value in a tool
argument or message. A placeholder in a model request is refused with HTTP
403. On a 401 or 403, report the result and stop; do not retry with another
header, host or path.
