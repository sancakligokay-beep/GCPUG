# GCPUG Technitium Connector

This small Windows-compatible Node.js agent creates an outbound TLS WebSocket connection to the Render-hosted MCP bridge. It does not expose port 5380 or accept inbound connections.

## Configure

Install Node.js 20 or newer, then from this folder run:

```powershell
npm install
$env:GCPUG_BRIDGE_URL="wss://YOUR-RENDER-SERVICE.onrender.com/connector"
$env:GCPUG_CONNECTOR_SECRET="THE_CONNECTOR_SECRET_FROM_RENDER"
$env:GCPUG_SERVER_ID="default"
$env:TECHNITIUM_URL="http://127.0.0.1:5380"
$env:TECHNITIUM_USER="YOUR_TECHNITIUM_USER"
$env:TECHNITIUM_PASS="YOUR_TECHNITIUM_PASSWORD"
npm start
```

For each additional Technitium server, create its entry in the GCPUG admin panel first, copy its generated ID, then run a separate connector process with that ID in `GCPUG_SERVER_ID`. Set `TECHNITIUM_URL`, `TECHNITIUM_USER`, and `TECHNITIUM_PASS` for that specific Technitium instance. Each server needs its own connector process. Use `default` for the original server.

Keep these values in your local environment only. Never commit them to GitHub or paste passwords into chat. Use a Technitium account with view-only permissions for the initial read-only integration.

The agent only supports status, listing zones, and reading zone records. It does not modify DNS settings or records.
