import express from "express";
import http from "node:http";
import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { z } from "zod";

const PORT = Number(process.env.PORT || 3000);
const MCP_API_KEY = process.env.MCP_API_KEY;
const CONNECTOR_SECRET = process.env.CONNECTOR_SECRET;
const PANEL_PASSWORD = process.env.PANEL_PASSWORD;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
if (!MCP_API_KEY || !CONNECTOR_SECRET) {
  throw new Error("MCP_API_KEY and CONNECTOR_SECRET must be configured.");
}

const app = express();
app.use(express.json({ limit: "256kb" }));
app.use(express.urlencoded({ extended: false, limit: "8kb" }));
const httpServer = http.createServer(app);
const wss = new WebSocketServer({ noServer: true, maxPayload: 256 * 1024 });
let connector = null;
const pending = new Map();
const technitiumServers = new Map([["default", { id: "default", name: "Ana Technitium", socket: null, createdAt: new Date().toISOString() }]]);

function safeEqual(a, b) {
  const aa = Buffer.from(String(a || ""));
  const bb = Buffer.from(String(b || ""));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

function authorized(req) {
  const value = req.headers.authorization || "";
  return value.startsWith("Bearer ") && safeEqual(value.slice(7), MCP_API_KEY);
}

function cookieValue(req, name) {
  const part = (req.headers.cookie || "").split(";").map(x => x.trim()).find(x => x.startsWith(name + "="));
  return part ? decodeURIComponent(part.slice(name.length + 1)) : "";
}

function createPanelSession() {
  const expires = Date.now() + 8 * 60 * 60 * 1000;
  const signature = crypto.createHmac("sha256", PANEL_PASSWORD).update(String(expires)).digest("hex");
  return expires + "." + signature;
}

function panelSessionValid(req) {
  if (!PANEL_PASSWORD) return false;
  const token = cookieValue(req, "gcpug_panel");
  const [expiresText, signature] = token.split(".");
  const expires = Number(expiresText);
  if (!Number.isSafeInteger(expires) || expires <= Date.now() || !signature) return false;
  const expected = crypto.createHmac("sha256", PANEL_PASSWORD).update(String(expires)).digest("hex");
  return safeEqual(signature, expected);
}

function requirePanelAuth(req, res, next) {
  if (!PANEL_PASSWORD) {
    return res.status(503).json({ error: "Panel hazır değil. Render ortamına PANEL_PASSWORD eklenmeli." });
  }
  if (!panelSessionValid(req)) return res.status(401).json({ error: "Oturum açılmamış." });
  next();
}

function relay(operation, args = {}, serverId = "default") {
  const entry = technitiumServers.get(serverId);
  const target = entry?.socket;
  if (!entry || !target || target.readyState !== WebSocket.OPEN) {
    throw new Error("Seçilen Technitium sunucusunun connector bağlantısı çevrimdışı.");
  }
  const id = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error("Local connector timed out."));
    }, 20000);
    pending.set(id, { resolve, reject, timer, serverId });
    target.send(JSON.stringify({ id, operation, args }), (err) => {
      if (err) {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error("Could not send request to local connector."));
      }
    });
  });
}

wss.on("connection", (socket, req) => {
  const serverId = String(req.headers["x-connector-server-id"] || "default");
  const entry = technitiumServers.get(serverId);
  if (!entry) { socket.close(4003, "Unknown Technitium server"); return; }
  if (entry.socket && entry.socket.readyState === WebSocket.OPEN) entry.socket.close(4001, "Replaced by a new connector");
  entry.socket = socket;
  if (serverId === "default") connector = socket;
  console.log("Technitium connector connected: " + serverId);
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
    if (entry.socket === socket) entry.socket = null;
    if (connector === socket) connector = null;
    console.log("Technitium connector disconnected: " + serverId);
    for (const [id, item] of pending) {
      if (item.serverId !== serverId) continue;
      clearTimeout(item.timer);
      item.reject(new Error("Technitium connector disconnected: " + serverId));
      pending.delete(id);
    }
  });
  socket.on("error", () => {});
});

httpServer.on("upgrade", (req, socket, head) => {
  const requestUrl = new URL(req.url, "http://localhost");
  const serverId = String(req.headers["x-connector-server-id"] || "default");
  if (requestUrl.pathname !== "/connector" || !safeEqual(req.headers["x-connector-secret"], CONNECTOR_SECRET) || !technitiumServers.has(serverId)) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit("connection", ws, req));
});

app.get("/healthz", (_req, res) => {
  res.json({ status: "ok", connector: connector?.readyState === WebSocket.OPEN ? "online" : "offline", technitiumServers: technitiumServers.size, onlineTechnitiumServers: [...technitiumServers.values()].filter(x => x.socket?.readyState === WebSocket.OPEN).length });
});

// GCPUG Cloud Core: central, authenticated service registry and live state.
app.get("/api/cloud/core", requirePanelAuth, (_req, res) => {
  const connectorOnline = [...technitiumServers.values()].some(x => x.socket?.readyState === WebSocket.OPEN);
  res.setHeader("Cache-Control", "no-store");
  res.json({
    name: "GCPUG Cloud Core",
    version: "1.0.0",
    status: "online",
    platform: "Render",
    region: "Frankfurt",
    uptimeSeconds: Math.floor(process.uptime()),
    checkedAt: new Date().toISOString(),
    modules: [
      { id: "control-plane", name: "Cloud Control Plane", status: "online", detail: "Central API and service registry are running." },
      { id: "cloud-bridge", name: "Cloud Bridge", status: "online", detail: "Secure connector gateway is available." },
      { id: "technitium", name: "Technitium DNS", status: connectorOnline ? "online" : "offline", detail: connectorOnline ? "Local connector is connected." : "Waiting for the local connector." },
      { id: "compute", name: "Virtual Compute", status: "planned", detail: "No virtual machines have been provisioned." },
      { id: "storage", name: "Cloud Storage", status: "planned", detail: "Persistent storage backend is not configured; the current free web service has ephemeral local storage." }
    ]
  });
});

// GCPUG Internet monitor: outbound connectivity check from the Render cloud service.
app.get("/api/cloud/internet", requirePanelAuth, async (_req, res) => {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4500);
  try {
    const response = await fetch("https://www.cloudflare.com/cdn-cgi/trace", {
      method: "GET",
      signal: controller.signal,
      headers: { "User-Agent": "GCPUG-Cloud-Monitor/1.0" }
    });
    res.setHeader("Cache-Control", "no-store");
    res.json({
      status: response.ok ? "online" : "degraded",
      reachable: response.ok,
      httpStatus: response.status,
      latencyMs: Date.now() - started,
      checkedAt: new Date().toISOString(),
      source: "Cloudflare connectivity endpoint"
    });
  } catch (err) {
    res.setHeader("Cache-Control", "no-store");
    res.json({
      status: "offline",
      reachable: false,
      latencyMs: Date.now() - started,
      checkedAt: new Date().toISOString(),
      error: err.name === "AbortError" ? "Bağlantı zaman aşımına uğradı." : "İnternet uç noktasına erişilemedi."
    });
  } finally {
    clearTimeout(timer);
  }
});

// GCPUG Cloud Runtime diagnostics: live process and memory metrics (no host-level claims).
app.get("/api/cloud/runtime", requirePanelAuth, (_req, res) => {
  const memory = process.memoryUsage();
  const connectorOnline = connector?.readyState === WebSocket.OPEN;
  res.setHeader("Cache-Control", "no-store");
  res.json({
    status: "online",
    nodeVersion: process.version,
    platform: process.platform,
    architecture: process.arch,
    uptimeSeconds: Math.floor(process.uptime()),
    memory: {
      rssBytes: memory.rss,
      heapUsedBytes: memory.heapUsed,
      heapTotalBytes: memory.heapTotal,
      externalBytes: memory.external
    },
    connector: connectorOnline ? "online" : "offline",
    checkedAt: new Date().toISOString()
  });
});

// Public status panel remains separate from the authenticated admin panel.
app.get("/panel", (_req, res) => res.sendFile(path.join(__dirname, "panel.html")));
app.get("/admin", (_req, res) => res.sendFile(path.join(__dirname, "admin.html")));

app.post("/panel/login", (req, res) => {
  if (!PANEL_PASSWORD) return res.status(503).send("Panel hazır değil: Render ortamına PANEL_PASSWORD ekleyin.");
  const next = req.body.next === "/admin" ? "/admin" : "/panel";
  if (!safeEqual(req.body.password, PANEL_PASSWORD)) return res.redirect(303, next + "?error=1");
  res.setHeader("Set-Cookie", "gcpug_panel=" + encodeURIComponent(createPanelSession()) + "; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=28800");
  res.redirect(303, next);
});

app.get("/api/panel/technitium-servers", requirePanelAuth, (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ servers: [...technitiumServers.values()].map(({id,name,createdAt,socket}) => ({ id, name, createdAt, status: socket?.readyState === WebSocket.OPEN ? "online" : "offline" })) });
});
app.post("/api/panel/technitium-servers", requirePanelAuth, (req, res) => {
  const name = String(req.body.name || "").trim();
  if (!name || name.length > 60) return res.status(400).json({ error: "Sunucu adı 1-60 karakter olmalı." });
  const id = crypto.randomUUID();
  technitiumServers.set(id, { id, name, socket: null, createdAt: new Date().toISOString() });
  res.status(201).json({ server: { id, name, status: "offline" } });
});
app.delete("/api/panel/technitium-servers/:id", requirePanelAuth, (req, res) => {
  const id = String(req.params.id || "");
  if (id === "default") return res.status(400).json({ error: "Ana Technitium sunucusu silinemez." });
  const entry = technitiumServers.get(id);
  if (!entry) return res.status(404).json({ error: "Sunucu bulunamadı." });
  if (entry.socket?.readyState === WebSocket.OPEN) entry.socket.close(4004, "Server removed from GCPUG");
  for (const [requestId, item] of pending) if (item.serverId === id) { clearTimeout(item.timer); pending.delete(requestId); item.reject(new Error("Technitium sunucusu silindi.")); }
  technitiumServers.delete(id);
  res.json({ deleted: true, id });
});

app.get("/api/panel/session", requirePanelAuth, (_req, res) => {
  res.setHeader("Cache-Control", "no-store");
  res.json({ authenticated: true });
});

app.get("/panel/logout", (_req, res) => {
  res.setHeader("Set-Cookie", "gcpug_panel=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0");
  res.redirect("/panel");
});

app.get("/api/panel/status", requirePanelAuth, async (_req, res) => {
  try {
    const result = await relay("status", {}, String(_req.query.serverId || "default"));
    res.json({ connector: "online", technitium: result });
  } catch (err) { res.status(502).json({ error: err.message }); }
});

app.get("/api/panel/zones", requirePanelAuth, async (req, res) => {
  const pageNumber = Number(req.query.pageNumber || 1);
  const zonesPerPage = Number(req.query.zonesPerPage || 50);
  if (!Number.isInteger(pageNumber) || pageNumber < 1 || !Number.isInteger(zonesPerPage) || zonesPerPage < 1 || zonesPerPage > 100) {
    return res.status(400).json({ error: "Geçersiz sayfalama değerleri." });
  }
  try { res.json(await relay("list_zones", { pageNumber, zonesPerPage }, String(req.query.serverId || "default"))); }
  catch (err) { res.status(502).json({ error: err.message }); }
});

app.get("/api/panel/records", requirePanelAuth, async (req, res) => {
  const zone = String(req.query.zone || "").trim();
  const domain = String(req.query.domain || "").trim();
  if (!zone || zone.length > 253 || domain.length > 253) {
    return res.status(400).json({ error: "Geçerli bir DNS bölgesi girin." });
  }
  try { res.json(await relay("get_zone_records", { zone, domain: domain || zone }, String(req.query.serverId || "default"))); }
  catch (err) { res.status(502).json({ error: err.message }); }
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
