# GCPUG Technitium Connector

This small Windows-compatible Node.js agent creates an outbound TLS WebSocket connection to the Render-hosted MCP bridge. It does not expose port 5380 or accept inbound connections.

## Configure

Install Node.js 20 or newer, then from this folder run:

```powershell
npm install
$env:GCPUG_BRIDGE_URL="wss://YOUR-RENDER-SERVICE.onrender.com/connector"
$env:GCPUG_CONNECTOR_SECRET="THE_CONNECTOR_SECRET_FROM_RENDER"
$env:TECHNITIUM_URL="http://127.0.0.1:5380"
$env:TECHNITIUM_USER="YOUR_TECHNITIUM_USER"
$env:TECHNITIUM_PASS="YOUR_TECHNITIUM_PASSWORD"
npm start
```

Keep these values in your local environment only. Never commit them to GitHub or paste passwords into chat. Use a Technitium account with view-only permissions for the initial read-only integration.

The agent only supports status, listing zones, and reading zone records. It does not modify DNS settings or records.
