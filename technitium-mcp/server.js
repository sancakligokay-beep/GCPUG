import express from "express";
import http from "node:http";
import crypto from "node:crypto";
import { WebSocketServer, WebSocket } from "ws";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const PORT = Number(process.env.PORT || 3000);
const MCP_API_KEY = process.env.MCP_API_KEY;
const CONNECTOR_SECRET = process.env.CONNECTOR_SECRET;
if (!MCP_API_KEY || !CONNECTOR_SECRET) {
  throw new Error("MCP_API_KEY and CONNECTOR_SECRET must be configured.");
}

const app = express();
app.use(express.json({ limit: "256kb" }));
const httpServer = http.createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
let connector = null;
const pending = new Map();

function safeEqual(a, b) {
  const aa = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

function authorized(req) {
  const value = req.headers.authorization || "";
  return value.startsWith("Bearer ") && safeEqual(value.slice(7), MCP_API_KEY);
}

function relay(operation, args = {}) {
  if (!connector || connector.readyState !== WebSocket.OPEN) {
    throw new Error("Technitium connector is offline. Start the local connector first.");
  }
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("Local connector timed out."));
    }, 20000);
    pending.set(id, { resolve, reject, timer });
    connector.send(JSON.stringify({ id, operation, args }), (err) => {
      if (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error("Could not send request to local connector."));
      }
    });
  });
}

wss.on("connection", (socket) => {
  if (connector && connector.readyState === WebSocket.OPEN) connector.close(4001, "Replaced by a new connector");
  connector = socket;
  socket.on("message", (raw) => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    const item = pending.get(msg.id);
    if (!item) return;
    clearTimeout(item.timer);
    pending.delete(msg.id);
    if (msg.ok) item.resolve(msg.result);
    else item.reject(new Error(msg.error || "Technitium request failed."));
  });
  socket.on("close", () => {
    if (connector === socket) connector = null;
    for (const [id, item] of pending) {
      clearTimeout(item.timer);
      item.reject(new Error("Local connector disconnected."));
      pending.delete(id);
    }
  });
  socket.on("error", () => {});
});

httpServer.on("upgrade", (req, socket, head) => {
  if (req.url !== "/connector" || !safeEqual(req.headers["x-connector-secret"], CONNECTOR_SECRET)) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
});

app.get("/healthz", (_req, res) => {
  res.json({ status: "ok", connector: connector?.readyState === WebSocket.OPEN ? "online" : "offline" });
});

function makeMcpServer() {
  const server = new McpServer({ name: "gcpug-technitium", version: "0.1.0" });

  server.tool(
    "technitium_status",
    "Read the Technitium DNS Server status. This tool does not change settings.",
    {},
    async () => {
      const result = await relay("status");
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "technitium_list_zones",
    "List authoritative DNS zones visible to the configured Technitium account.",
    {
      pageNumber: z.number().int().positive().optional(),
      zonesPerPage: z.number().int().min(1).max(100).optional()
    },
    async (args) => {
      const result = await relay("list_zones", args);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  server.tool(
    "technitium_get_zone_records",
    "Read records in an authoritative DNS zone. This tool is read-only.",
    {
      zone: z.string().min(1).max(253),
      domain: z.string().min(1).max(253).optional()
    },
    async (args) => {
      const result = await relay("get_zone_records", args);
      return { content: [{ type: "text", text: JSON.stringify(result, null, 2) }] };
    }
  );

  return server;
}

app.post("/mcp", async (req, res) => {
  if (!authorized(req)) return res.status(401).json({ error: "Unauthorized" });
  const mcp = makeMcpServer();
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  res.on("close", () => { transport.close(); mcp.close(); });
  try {
    await mcp.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err) {
    if (!res.headersSent) res.status(500).json({ error: "MCP request failed" });
  }
});

app.get("/mcp", (_req, res) => res.status(405).send("Use Streamable HTTP POST."));
app.delete("/mcp", (_req, res) => res.status(405).send("Stateless MCP sessions are not used."));

httpServer.listen(PORT, "0.0.0.0", () => {
  console.log(`GCPUG Technitium MCP bridge listening on port ${PORT}`);
});
