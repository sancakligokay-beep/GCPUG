import WebSocket from "ws";

const BRIDGE_URL = process.env.GCPUG_BRIDGE_URL;
const CONNECTOR_SECRET = process.env.GCPUG_CONNECTOR_SECRET;
const GCPUG_SERVER_ID = process.env.GCPUG_SERVER_ID || "default";
const TECHNITIUM_URL = (process.env.TECHNITIUM_URL || "http://127.0.0.1:5380").replace(/\/$/, "");
const TECHNITIUM_USER = process.env.TECHNITIUM_USER;
const TECHNITIUM_PASS = process.env.TECHNITIUM_PASS;

if (!BRIDGE_URL || !CONNECTOR_SECRET || !TECHNITIUM_USER || !TECHNITIUM_PASS) {
  throw new Error("Set GCPUG_BRIDGE_URL, GCPUG_CONNECTOR_SECRET, TECHNITIUM_USER and TECHNITIUM_PASS.");
}
if (!/^wss:\/\//i.test(BRIDGE_URL)) {
  throw new Error("GCPUG_BRIDGE_URL must use wss://.");
}

let token = null;
let tokenAt = 0;

async function login(force = false) {
  if (!force && token && Date.now() - tokenAt < 20 * 60 * 1000) return token;
  const url = new URL("/api/user/login", TECHNITIUM_URL);
  url.searchParams.set("user", TECHNITIUM_USER);
  url.searchParams.set("pass", TECHNITIUM_PASS);
  url.searchParams.set("includeInfo", "true");
  const response = await fetch(url);
  const data = await response.json();
  if (!response.ok || data.status !== "ok" || !data.token) {
    throw new Error("Technitium login failed. Check local URL and credentials.");
  }
  token = data.token;
  tokenAt = Date.now();
  return token;
}

async function api(path, params = {}) {
  const auth = await login();
  const url = new URL(path, TECHNITIUM_URL);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }
  let response = await fetch(url, { headers: { Authorization: `Bearer ${auth}` } });
  let data = await response.json();
  if (response.status === 401 || data.status === "invalid-token") {
    const renewed = await login(true);
    response = await fetch(url, { headers: { Authorization: `Bearer ${renewed}` } });
    data = await response.json();
  }
  if (!response.ok || data.status !== "ok") {
    throw new Error(data.errorMessage || data.message || "Technitium API returned an error.");
  }
  return data;
}

async function execute(operation, args) {
  if (operation === "status") return api("/api/status");
  if (operation === "list_zones") {
    return api("/api/zones/list", {
      pageNumber: args.pageNumber,
      zonesPerPage: args.zonesPerPage
    });
  }
  if (operation === "get_zone_records") {
    if (!args.zone) throw new Error("A zone name is required.");
    return api("/api/zones/records/get", {
      zone: args.zone,
      domain: args.domain || args.zone,
      listZone: true
    });
  }
  throw new Error("Unsupported operation.");
}

function connect() {
  const socket = new WebSocket(BRIDGE_URL, {
    headers: { "x-connector-secret": CONNECTOR_SECRET, "x-connector-server-id": GCPUG_SERVER_ID },
    handshakeTimeout: 10000
  });

  socket.on("open", () => console.log("Connected to GCPUG cloud bridge."));
  socket.on("message", async (raw) => {
    let message;
    try { message = JSON.parse(raw.toString()); } catch { return; }
    if (!message.id || typeof message.operation !== "string") return;
    try {
      const result = await execute(message.operation, message.args || {});
      socket.send(JSON.stringify({ id: message.id, ok: true, result }));
    } catch (error) {
      socket.send(JSON.stringify({ id: message.id, ok: false, error: error.message }));
    }
  });
  socket.on("close", () => {
    console.log("Bridge disconnected; reconnecting in 5 seconds.");
    setTimeout(connect, 5000);
  });
  socket.on("error", () => {});
}

connect();
