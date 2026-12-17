const express = require("express");
const session = require("express-session");
const Docker = require("dockerode");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");

const app = express();
const docker = new Docker({ socketPath: "/var/run/docker.sock" });
const PORT = Number(process.env.PORT || 8080);
const USER = process.env.MANAGER_USER || "admin";
const PASSWORD = process.env.MANAGER_PASSWORD || "";
const SESSION_SECRET = process.env.SESSION_SECRET || "";
const TS_CONTAINER = process.env.TAILSCALE_CONTAINER || "tailscale";
const CONFIG_DIR = process.env.CONFIG_DIR || "/data";
const CONFIG_FILE = path.join(CONFIG_DIR, "routes.json");
const PORT_MIN = Number(process.env.PORT_MIN || 1);
const PORT_MAX = Number(process.env.PORT_MAX || 65535);

if (!PASSWORD || PASSWORD.includes("CHANGE-THIS")) {
  console.error("Set MANAGER_PASSWORD to a strong password before starting.");
  process.exit(1);
}
if (SESSION_SECRET.length < 32) {
  console.error("Set SESSION_SECRET to a random value of at least 32 characters.");
  process.exit(1);
}
if (!Number.isInteger(PORT_MIN) || !Number.isInteger(PORT_MAX) || PORT_MIN < 1 || PORT_MAX > 65535 || PORT_MIN > PORT_MAX) {
  throw new Error("Invalid PORT_MIN / PORT_MAX configuration");
}

fs.mkdirSync(CONFIG_DIR, { recursive: true });
function readConfig() {
  try {
    const parsed = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    return Array.isArray(parsed.routes) ? parsed : { routes: [] };
  } catch {
    return { routes: [{ name: "Vaultwarden", httpsPort: 8443, targetPort: 10380, enabled: true, managed: false }] };
  }
}
function writeConfig(config) {
  const tmp = CONFIG_FILE + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(config, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, CONFIG_FILE);
}
function safeEqual(a, b) {
  const aa = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}
function requireLogin(req, res, next) {
  if (req.session && req.session.authenticated === true) return next();
  res.status(401).json({ error: "Please sign in again." });
}

app.disable("x-powered-by");
app.use(express.json({ limit: "16kb" }));
app.use(session({
  name: "tsmanager.sid",
  secret: SESSION_SECRET,
  resave: false,
  saveUninitialized: false,
  rolling: true,
  cookie: {
    httpOnly: true,
    sameSite: "strict",
    secure: process.env.COOKIE_SECURE === "true",
    maxAge: 8 * 60 * 60 * 1000
  }
}));

app.post("/api/login", (req, res, next) => {
  const username = String(req.body.username || "");
  const password = String(req.body.password || "");
  if (!safeEqual(username, USER) || !safeEqual(password, PASSWORD)) {
    return res.status(401).json({ error: "Incorrect username or password." });
  }
  req.session.regenerate(err => {
    if (err) return next(err);
    req.session.authenticated = true;
    req.session.username = USER;
    req.session.save(saveErr => {
      if (saveErr) return next(saveErr);
      res.json({ ok: true, username: USER });
    });
  });
});
app.get("/api/session", (req, res) => {
  res.json({ authenticated: Boolean(req.session && req.session.authenticated), username: req.session?.username || null });
});
app.post("/api/logout", (req, res) => {
  req.session.destroy(() => {
    res.clearCookie("tsmanager.sid", { httpOnly: true, sameSite: "strict", secure: process.env.COOKIE_SECURE === "true" });
    res.json({ ok: true });
  });
});

app.use("/api", (req, res, next) => {
  if (req.path === "/login" || req.path === "/session" || req.path === "/logout" || req.path === "/health") return next();
  requireLogin(req, res, next);
});
app.use(express.static(path.join(__dirname, "public"), {
  index: "index.html",
  setHeaders(res) {
    res.setHeader("Cache-Control", "no-store");
  }
}));

function validatePort(value, label) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error(`${label} must be a valid TCP port`);
  return n;
}
async function execTailscale(args) {
  const container = docker.getContainer(TS_CONTAINER);
  const info = await container.inspect();
  if (!info.State || !info.State.Running) throw new Error(`Tailscale container "${TS_CONTAINER}" is not running`);
  const exec = await container.exec({ Cmd: ["tailscale", ...args], AttachStdout: true, AttachStderr: true, Tty: false });
  const stream = await exec.start({ hijack: true, stdin: false });
  return await new Promise((resolve, reject) => {
    let output = "";
    docker.modem.demuxStream(stream,
      { write: chunk => output += chunk.toString() },
      { write: chunk => output += chunk.toString() });
    stream.on("end", async () => {
      try {
        const result = await exec.inspect();
        if (result.ExitCode !== 0) reject(new Error(output.trim() || `tailscale exited with code ${result.ExitCode}`));
        else resolve(output.trim());
      } catch (e) { reject(e); }
    });
    stream.on("error", reject);
  });
}
function parseServeStatus(output) {
  const entries = [];
  const blocks = output.split(/(?=https:\/\/)/g);
  for (const block of blocks) {
    const head = block.match(/https:\/\/[^\s:]+:(\d+)/);
    const target = block.match(/proxy\s+(https?:\/\/[^\s]+)/);
    if (head) entries.push({ httpsPort: Number(head[1]), target: target ? target[1] : null });
  }
  return entries;
}
async function getLive() {
  const output = await execTailscale(["serve", "status"]);
  return { output, listeners: parseServeStatus(output) };
}
async function getTailnetDnsName() {
  try {
    const output = await execTailscale(["status", "--json"]);
    const status = JSON.parse(output);
    return String(status.Self?.DNSName || "").replace(/\.$/, "");
  } catch {
    return "";
  }
}
function safeRoute(r) {
  return { name: String(r.name || ""), httpsPort: Number(r.httpsPort), targetPort: Number(r.targetPort), enabled: Boolean(r.enabled), managed: Boolean(r.managed) };
}


app.get("/api/docker-apps", async (_req, res) => {
  try {
    const containers = await docker.listContainers({ all: true });
    const apps = containers
      .filter(c => !(c.Names || []).some(n => n.replace(/^\//, "") === "tailscale-https-manager"))
      .map(c => {
        const name = (c.Names || [c.Id.slice(0, 12)])[0].replace(/^\//, "");
        const ports = (c.Ports || [])
          .filter(p => Number(p.PublicPort) > 0)
          .map(p => ({
            hostPort: Number(p.PublicPort),
            containerPort: Number(p.PrivatePort),
            protocol: p.Type || "tcp",
            hostIp: p.IP || ""
          }));
        const uniquePorts = [...new Map(ports.map(p => [p.hostPort + "/" + p.protocol, p])).values()];
        return {
          id: c.Id,
          name,
          image: c.Image,
          state: c.State,
          status: c.Status,
          ports: uniquePorts
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    res.json({ ok: true, apps });
  } catch (e) {
    res.status(500).json({ error: `Could not read Docker applications: ${e.message}` });
  }
});

app.get("/api/next-port", async (_req, res) => {
  try {
    const [live, config] = await Promise.all([getLive(), Promise.resolve(readConfig())]);
    const used = new Set([
      ...live.listeners.map(route => Number(route.httpsPort)),
      ...config.routes.map(route => Number(route.httpsPort))
    ]);
    // Start at 8443 by default, then choose the first higher port not
    // already present in Serve or this manager's config.
    let nextPort = 8443;
    while (nextPort <= PORT_MAX && (nextPort < PORT_MIN || used.has(nextPort))) nextPort++;
    if (nextPort > PORT_MAX) throw new Error("No available HTTPS ports remain in the configured range");
    res.json({ ok: true, port: nextPort });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.get("/api/status", async (_req, res) => {
  try {
    const [live, config, dnsName] = await Promise.all([getLive(), Promise.resolve(readConfig()), getTailnetDnsName()]);
    const routeUrl = port => dnsName ? `https://${dnsName}:${port}` : null;
    const routes = config.routes.map(safeRoute).map(r => {
      const listener = live.listeners.find(x => x.httpsPort === r.httpsPort);
      return { ...r, live: Boolean(listener), liveTarget: listener?.target || null, url: routeUrl(r.httpsPort) };
    });
    for (const listener of live.listeners) {
      if (!routes.some(r => r.httpsPort === listener.httpsPort)) {
        routes.push({ name: "Unmanaged route", httpsPort: listener.httpsPort, targetPort: null, enabled: true, managed: false, live: true, liveTarget: listener.target, url: routeUrl(listener.httpsPort) });
      }
    }
    res.json({ ok: true, routes: routes.sort((a,b) => a.httpsPort-b.httpsPort), status: live.output, portRange: { min: PORT_MIN, max: PORT_MAX } });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/routes", async (req, res) => {
  try {
    const name = String(req.body.name || "").trim().slice(0, 60);
    const httpsPort = validatePort(req.body.httpsPort, "HTTPS port");
    const targetPort = validatePort(req.body.targetPort, "Docker host port");
    if (!name) throw new Error("Application name is required");
    if (httpsPort < PORT_MIN || httpsPort > PORT_MAX) throw new Error(`HTTPS port must be between ${PORT_MIN} and ${PORT_MAX}`);
    const config = readConfig();
    if (config.routes.some(r => Number(r.httpsPort) === httpsPort)) throw new Error("That HTTPS port is already configured");
    const live = await getLive();
    if (live.listeners.some(r => r.httpsPort === httpsPort)) throw new Error("That HTTPS port is already in use by Tailscale Serve");
    await execTailscale(["serve", "--bg", `--https=${httpsPort}`, `http://127.0.0.1:${targetPort}`]);
    config.routes.push({ name, httpsPort, targetPort, enabled: true, managed: true });
    writeConfig(config);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post("/api/routes/:port/disable", async (req, res) => {
  try {
    const port = validatePort(req.params.port, "HTTPS port");
    await execTailscale(["serve", `--https=${port}`, "off"]);
    const config = readConfig();
    const route = config.routes.find(r => Number(r.httpsPort) === port);
    if (route) route.enabled = false;
    writeConfig(config);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post("/api/routes/:port/enable", async (req, res) => {
  try {
    const port = validatePort(req.params.port, "HTTPS port");
    const config = readConfig();
    const route = config.routes.find(r => Number(r.httpsPort) === port);
    if (!route) throw new Error("Route details are not saved; add it again to manage it here");
    await execTailscale(["serve", "--bg", `--https=${port}`, `http://127.0.0.1:${validatePort(route.targetPort, "Docker host port")}`]);
    route.enabled = true;
    writeConfig(config);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.delete("/api/routes/:port", async (req, res) => {
  try {
    const port = validatePort(req.params.port, "HTTPS port");
    await execTailscale(["serve", `--https=${port}`, "off"]);
    const config = readConfig();
    config.routes = config.routes.filter(r => Number(r.httpsPort) !== port);
    writeConfig(config);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.get("/api/health", (_req, res) => res.json({ ok: true }));
app.listen(PORT, "0.0.0.0", () => console.log(`Tailscale HTTPS Manager listening on ${PORT}`));
