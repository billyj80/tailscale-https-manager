const express = require("express");
const session = require("express-session");
const Docker = require("dockerode");
const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const QRCode = require("qrcode");

const app = express();
const docker = new Docker({ socketPath: "/var/run/docker.sock" });
const PORT = Number(process.env.PORT || 8080);
const USER = process.env.MANAGER_USER || "admin";
const PASSWORD = process.env.MANAGER_PASSWORD || "";
const SESSION_SECRET = process.env.SESSION_SECRET || "";
const TS_CONTAINER = process.env.TAILSCALE_CONTAINER || "tailscale";
const CONFIG_DIR = process.env.CONFIG_DIR || "/data";
const CONFIG_FILE = path.join(CONFIG_DIR, "routes.json");
const PORT_MIN = Number(process.env.PORT_MIN || 8443);
const PORT_MAX = Number(process.env.PORT_MAX || 8999);
// Tailscale Funnel only supports these public HTTPS ports.
const FUNNEL_PORTS = [443, 8443, 10000];
const funnelPortsInRange = () => FUNNEL_PORTS.filter(p => p >= PORT_MIN && p <= PORT_MAX);
// Funnel can be switched off for the whole manager from Settings (saved in settings.json).
const funnelEnabled = () => readSettings().funnelDisabled !== true;
const funnelPorts = () => funnelEnabled() ? funnelPortsInRange() : [];
const SELF_CONTAINER = "tailscale-https-manager";
const SELF_FUNNEL_MSG = "This manager cannot be made public with Funnel. It controls Docker, so it must stay tailnet-only.";
// Host ports this manager's own container is published on (used to keep it off Funnel).
async function selfHostPorts() {
  try {
    const list = await docker.listContainers({ all: true });
    const me = list.find(c => (c.Names || []).some(n => n.replace(/^\//, "") === SELF_CONTAINER));
    return me ? (me.Ports || []).map(p => Number(p.PublicPort)).filter(n => n > 0) : [];
  } catch { return []; }
}
const FUNNEL_OFF_MSG = "Funnel is turned off. Enable it in Settings → Funnel first.";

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
try { fs.accessSync(CONFIG_DIR, fs.constants.W_OK); } catch { console.error(`WARNING: ${CONFIG_DIR} is not writable. Settings and routes will not be saved.`); }

// ---- Tailscale container selection -------------------------------------
// TAILSCALE_CONTAINER is the default. A container chosen in the web UI is
// saved in settings.json and overrides it until reset.
const SETTINGS_FILE = path.join(CONFIG_DIR, "settings.json");
const CONTAINER_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
// Writes a file atomically. The folder is re-created first, because a bind-mounted /data
// can disappear while the container is running (folder deleted or moved on the host).
function writeFileAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp";
  try {
    fs.writeFileSync(tmp, text, { mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch {}
    throw new Error(`Could not save ${path.basename(file)} in ${path.dirname(file)} (${e.code || e.message}). Check that the ./data folder exists and is mounted to ${CONFIG_DIR}.`);
  }
}
// Last good copy of each file. If the file on disk vanishes or is unreadable, the manager keeps
// using this copy (so Block HTTP, two-factor and saved routes do not silently switch off) and
// writes it back to disk.
const lastGood = new Map();
let storageProblem = "";
function readJsonSafe(file, valid) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!valid(parsed)) throw new Error("unexpected content");
    lastGood.set(file, parsed);
    storageProblem = "";
    return { value: parsed };
  } catch (e) {
    const missing = e && e.code === "ENOENT";
    const cached = lastGood.get(file);
    if (cached) {
      storageProblem = missing
        ? `${path.basename(file)} is missing from ${path.dirname(file)}. The folder mounted as ${CONFIG_DIR} may have been deleted or moved.`
        : `${path.basename(file)} could not be read (${e.message}).`;
      try { writeFileAtomic(file, JSON.stringify(cached, null, 2)); } catch {}
      return { value: JSON.parse(JSON.stringify(cached)) };
    }
    return { value: null, missing };
  }
}
function readSettings() {
  const r = readJsonSafe(SETTINGS_FILE, v => v && typeof v === "object" && !Array.isArray(v));
  return r.value || {};
}
function writeSettings(settings) {
  writeFileAtomic(SETTINGS_FILE, JSON.stringify(settings, null, 2));
  lastGood.set(SETTINGS_FILE, JSON.parse(JSON.stringify(settings)));
}
let activeContainer = (() => {
  const saved = readSettings().tailscaleContainer;
  return typeof saved === "string" && CONTAINER_NAME_RE.test(saved) ? saved : TS_CONTAINER;
})();

// Saved routes belong to one Tailscale container, so each container gets its
// own file. The default container keeps using routes.json (upgrade-safe).
function configFile() {
  return activeContainer === TS_CONTAINER ? CONFIG_FILE : path.join(CONFIG_DIR, `routes.${activeContainer}.json`);
}
function readConfig() {
  const r = readJsonSafe(configFile(), v => v && Array.isArray(v.routes));
  if (!r.value) return { routes: [] };
  // Older versions saved a built-in "Vaultwarden" example on port 8443, which hid the real route there.
  return { ...r.value, routes: r.value.routes.filter(x => x.managed !== false) };
}
function writeConfig(config) {
  const file = configFile();
  writeFileAtomic(file, JSON.stringify(config, null, 2));
  lastGood.set(file, JSON.parse(JSON.stringify(config)));
}
function safeEqual(a, b) {
  const aa = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  return aa.length === bb.length && crypto.timingSafeEqual(aa, bb);
}

// ---- Two-factor authentication (TOTP, RFC 6238) -------------------------
const B32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
function base32Encode(buf) {
  let bits = 0, value = 0, out = "";
  for (const byte of buf) {
    value = (value << 8) | byte; bits += 8;
    while (bits >= 5) { out += B32[(value >>> (bits - 5)) & 31]; bits -= 5; }
  }
  if (bits > 0) out += B32[(value << (5 - bits)) & 31];
  return out;
}
function base32Decode(str) {
  let bits = 0, value = 0; const out = [];
  for (const ch of String(str).toUpperCase().replace(/[^A-Z2-7]/g, "")) {
    value = (value << 5) | B32.indexOf(ch); bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 255); bits -= 8; }
  }
  return Buffer.from(out);
}
function hotp(key, counter) {
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(BigInt(counter));
  const h = crypto.createHmac("sha1", key).update(msg).digest();
  const o = h[h.length - 1] & 15;
  const n = ((h[o] & 0x7f) << 24) | (h[o + 1] << 16) | (h[o + 2] << 8) | h[o + 3];
  return String(n % 1000000).padStart(6, "0");
}
// Returns the matching time step, or null. Steps at or before lastStep are refused so a code can't be reused.
function verifyTotp(secret, code, lastStep = 0) {
  const clean = String(code || "").replace(/\s/g, "");
  if (!/^\d{6}$/.test(clean)) return null;
  const key = base32Decode(secret);
  const now = Math.floor(Date.now() / 30000);
  for (let d = -1; d <= 1; d++) {
    const step = now + d;
    if (step > lastStep && safeEqual(hotp(key, step), clean)) return step;
  }
  return null;
}
const normRecovery = c => String(c || "").toLowerCase().replace(/[^a-z0-9]/g, "");
const hashRecovery = c => crypto.createHash("sha256").update(normRecovery(c)).digest("hex");
function newRecoveryCodes() {
  return Array.from({ length: 8 }, () => { const h = crypto.randomBytes(5).toString("hex"); return `${h.slice(0, 5)}-${h.slice(5)}`; });
}
const twoFactorConfig = () => { const t = readSettings().twoFactor; return t && typeof t.secret === "string" && t.secret ? t : null; };
// Accepts an authenticator code or an unused recovery code. Saves the used step / consumes the recovery code.
function checkSecondFactor(code) {
  const settings = readSettings();
  const tf = settings.twoFactor;
  if (!tf || !tf.secret) return { ok: false };
  const step = verifyTotp(tf.secret, code, Number(tf.lastStep) || 0);
  if (step !== null) { tf.lastStep = step; writeSettings(settings); return { ok: true }; }
  // A genuine code that was already used (or is for an earlier period) gets a clearer message.
  const reused = verifyTotp(tf.secret, code, 0) !== null;
  const hash = hashRecovery(code);
  if (normRecovery(code).length >= 8 && Array.isArray(tf.recovery)) {
    const i = tf.recovery.findIndex(h => safeEqual(h, hash));
    if (i !== -1) { tf.recovery.splice(i, 1); writeSettings(settings); return { ok: true, recovery: true, left: tf.recovery.length }; }
  }
  return { ok: false, reused };
}
const REUSED_MSG = "That code was already used. Wait for your app to show the next code, then try again.";

// Simple in-memory brake on repeated failed sign-ins (per client address).
const failMap = new Map();
const FAIL_LIMIT = 8, FAIL_WINDOW = 15 * 60 * 1000;
function isLocked(req) {
  const e = failMap.get(req.ip);
  if (!e) return false;
  if (Date.now() - e.first > FAIL_WINDOW) { failMap.delete(req.ip); return false; }
  return e.count >= FAIL_LIMIT;
}
function noteFail(req) {
  const e = failMap.get(req.ip);
  if (!e || Date.now() - e.first > FAIL_WINDOW) failMap.set(req.ip, { count: 1, first: Date.now() });
  else e.count++;
}
const LOCKED_MSG = "Too many failed attempts. Please wait a few minutes and try again.";
function requireLogin(req, res, next) {
  if (req.session && req.session.authenticated === true) return next();
  res.status(401).json({ error: "Please sign in again." });
}

app.disable("x-powered-by");

// ---- HTTPS-only mode ----------------------------------------------------
// The manager itself speaks plain HTTP on its container port. HTTPS reaches it through
// Tailscale Serve (or a reverse proxy), which marks each request with X-Forwarded-Proto.
// When "Block HTTP" is switched on in Settings, any request that did not arrive over
// HTTPS is refused. Set ALLOW_HTTP=true to override the setting (lock-out recovery).
const httpsOnlyEnabled = () => readSettings().httpsOnly === true;
const httpsOnlyActive = () => httpsOnlyEnabled() && process.env.ALLOW_HTTP !== "true";
function isHttps(req) {
  if (req.socket && req.socket.encrypted) return true;
  const first = v => String(v || "").split(",")[0].trim().toLowerCase();
  if (first(req.headers["x-forwarded-proto"]) === "https") return true;
  if (first(req.headers["x-forwarded-ssl"]) === "on") return true;
  return /(?:^|[;,\s])proto=https(?:[;,\s]|$)/i.test(String(req.headers["forwarded"] || ""));
}
const HTTP_BLOCKED_MSG = "Plain HTTP is blocked. Open this manager through its HTTPS address.";
const HTTP_BLOCKED_PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>HTTPS required</title><style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0e1623;color:#e8f1fb;font:15px/1.55 system-ui,-apple-system,Segoe UI,sans-serif}main{max-width:460px;margin:24px;padding:28px;border:1px solid #34465d;border-radius:16px;background:#192638}h1{margin:0 0 10px;font-size:20px}p{margin:0;color:#a9b8cb}</style></head><body><main><h1>HTTPS required</h1><p>Plain HTTP access to Tailscale HTTPS Manager is turned off. Open it through its HTTPS address instead.</p></main></body></html>`;
app.use((req, res, next) => {
  if (!httpsOnlyActive() || isHttps(req) || req.path === "/api/health") return next();
  res.status(403);
  if (req.path.startsWith("/api/")) return res.json({ error: HTTP_BLOCKED_MSG, httpBlocked: true });
  res.set("Cache-Control", "no-store").type("html").send(HTTP_BLOCKED_PAGE);
});
const smallJson = express.json({ limit: "16kb" });
const backupJson = express.json({ limit: "256kb" });
app.use((req, res, next) => (req.path === "/api/routes/import" ? backupJson : smallJson)(req, res, next));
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

function startSession(req, res, next, extra = {}) {
  req.session.regenerate(err => {
    if (err) return next(err);
    req.session.authenticated = true;
    req.session.username = USER;
    req.session.save(saveErr => {
      if (saveErr) return next(saveErr);
      res.json({ ok: true, username: USER, ...extra });
    });
  });
}
app.post("/api/login", (req, res, next) => {
  if (isLocked(req)) return res.status(429).json({ error: LOCKED_MSG });
  const username = String(req.body.username || "");
  const password = String(req.body.password || "");
  if (!safeEqual(username, USER) || !safeEqual(password, PASSWORD)) {
    noteFail(req);
    return res.status(401).json({ error: "Incorrect username or password." });
  }
  if (!twoFactorConfig()) { failMap.delete(req.ip); return startSession(req, res, next); }
  // Password is right, but a second step is needed before the session counts as signed in.
  req.session.regenerate(err => {
    if (err) return next(err);
    req.session.pending2fa = Date.now();
    req.session.pendingFails = 0;
    req.session.save(saveErr => {
      if (saveErr) return next(saveErr);
      res.json({ ok: true, twoFactorRequired: true });
    });
  });
});
app.post("/api/login/2fa", (req, res, next) => {
  const started = req.session && req.session.pending2fa;
  if (!started || Date.now() - started > 5 * 60 * 1000) {
    return res.status(401).json({ error: "Your sign-in timed out. Enter your password again.", restart: true });
  }
  if (isLocked(req)) return res.status(429).json({ error: LOCKED_MSG });
  const result = checkSecondFactor(req.body.code);
  if (!result.ok && result.reused) return res.status(401).json({ error: REUSED_MSG });
  if (!result.ok) {
    noteFail(req);
    req.session.pendingFails = (req.session.pendingFails || 0) + 1;
    if (req.session.pendingFails >= 5) {
      return req.session.destroy(() => res.status(401).json({ error: "Too many incorrect codes. Enter your password again.", restart: true }));
    }
    return res.status(401).json({ error: "That code is not correct. Check the code and try again." });
  }
  failMap.delete(req.ip);
  startSession(req, res, next, result.recovery ? { recoveryCodesLeft: result.left } : {});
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
  if (req.path === "/login" || req.path === "/login/2fa" || req.path === "/session" || req.path === "/logout" || req.path === "/health") return next();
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
async function execTailscale(args, containerName = activeContainer) {
  const container = docker.getContainer(containerName);
  const info = await container.inspect();
  if (!info.State || !info.State.Running) throw new Error(`Tailscale container "${containerName}" is not running`);
  const exec = await container.exec({ Cmd: ["tailscale", ...args], AttachStdout: true, AttachStderr: true, Tty: false });
  const stream = await exec.start({ hijack: true, stdin: false });
  const timeoutMs = 30000;
  return await new Promise((resolve, reject) => {
    let output = "";
    let settled = false;
    const finish = (fn, value) => { if (settled) return; settled = true; clearTimeout(timer); fn(value); };
    const timer = setTimeout(() => {
      try { stream.destroy(); } catch {}
      finish(reject, new Error(output.trim() || `tailscale ${args.join(" ")} timed out after ${timeoutMs / 1000}s`));
    }, timeoutMs);
    docker.modem.demuxStream(stream,
      { write: chunk => output += chunk.toString() },
      { write: chunk => output += chunk.toString() });
    stream.on("end", async () => {
      try {
        const result = await exec.inspect();
        if (result.ExitCode !== 0) finish(reject, new Error(output.trim() || `tailscale exited with code ${result.ExitCode}`));
        else finish(resolve, output.trim());
      } catch (e) { finish(reject, e); }
    });
    stream.on("error", e => finish(reject, e));
  });
}
function parseServeStatus(output) {
  const entries = [];
  const funnelPortsOn = new Set();
  let current = null;
  let inFunnelBlock = false;
  for (const raw of String(output).split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#")) {
      // "# Funnel on:" followed by "#     - https://host:8443" lines
      if (/^#\s*Funnel on:/i.test(line)) { inFunnelBlock = true; continue; }
      const listed = line.match(/^#\s*-\s*https:\/\/[^\s:/]+(?::(\d+))?/);
      if (inFunnelBlock && listed) funnelPortsOn.add(Number(listed[1] || 443));
      continue;
    }
    inFunnelBlock = false;
    const head = line.match(/^https:\/\/[^\s:/]+(?::(\d+))?/);
    if (head) {
      current = { httpsPort: Number(head[1] || 443), target: null, funnel: /\(Funnel on\)/i.test(line) };
      entries.push(current);
      continue;
    }
    const proxy = line.match(/proxy\s+(https?(?:\+insecure)?:\/\/\S+)/);
    if (proxy && current && !current.target) current.target = proxy[1];
  }
  for (const e of entries) if (funnelPortsOn.has(e.httpsPort)) e.funnel = true;
  return entries;
}
async function getLive() {
  const output = await execTailscale(["serve", "status"]);
  return { output, listeners: parseServeStatus(output) };
}
// Turns a listener fully off, switching Funnel off first so nothing stays public.
async function removeRoute(port) {
  let live = await getLive();
  let listener = live.listeners.find(x => x.httpsPort === port);
  if (listener && listener.funnel) {
    try { await execTailscale(["funnel", `--https=${port}`, "off"]); } catch {}
    live = await getLive();
    listener = live.listeners.find(x => x.httpsPort === port);
  }
  if (listener) await execTailscale(["serve", `--https=${port}`, "off"]);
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
// How Tailscale talks to the app on this server. "https+insecure" accepts a self-signed certificate.
const BACKEND_SCHEMES = ["http", "https+insecure", "https"];
const schemeOf = value => BACKEND_SCHEMES.includes(value) ? value : "http";
const LOCAL_TARGET_RE = /^(http|https|https\+insecure):\/\/(?:127\.0\.0\.1|localhost|\[::1\]):(\d+)\/?$/;
const localPort = target => Number(String(target || "").match(LOCAL_TARGET_RE)?.[2] || 0);
const localScheme = target => schemeOf(String(target || "").match(LOCAL_TARGET_RE)?.[1]);
const PROXY_TARGET_RE = /^https?(?:\+insecure)?:\/\//;
const routeTarget = r => `${schemeOf(r.backendScheme)}://127.0.0.1:${validatePort(r.targetPort, "Host port")}`;
function safeRoute(r) {
  return { backendScheme: schemeOf(r.backendScheme), name: String(r.name || ""), httpsPort: Number(r.httpsPort), targetPort: Number(r.targetPort), enabled: Boolean(r.enabled), managed: Boolean(r.managed), funnel: Boolean(r.funnel) };
}


app.get("/api/docker-apps", async (_req, res) => {
  try {
    const containers = await docker.listContainers({ all: true });
    const apps = containers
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
          self: name === SELF_CONTAINER,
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

app.get("/api/settings", async (req, res) => {
  try {
    const list = await docker.listContainers({ all: true });
    const containers = list
      .map(c => ({ name: (c.Names || [c.Id.slice(0, 12)])[0].replace(/^\//, ""), image: c.Image, state: c.State }))
      .filter(c => c.name !== SELF_CONTAINER)
      .map(c => ({ ...c, likely: /tailscale/i.test(`${c.name} ${c.image}`) }))
      .sort((a, b) => Number(b.likely) - Number(a.likely) || a.name.localeCompare(b.name));
    const tf = twoFactorConfig();
    res.json({ ok: true, current: activeContainer, default: TS_CONTAINER, containers, funnelEnabled: funnelEnabled(), httpsOnly: { enabled: httpsOnlyEnabled(), overridden: httpsOnlyEnabled() && process.env.ALLOW_HTTP === "true", viaHttps: isHttps(req) }, twoFactor: { enabled: Boolean(tf), recoveryLeft: tf && Array.isArray(tf.recovery) ? tf.recovery.length : 0 }, storageProblem });
  } catch (e) { res.status(500).json({ error: `Could not read Docker containers: ${e.message}` }); }
});
app.post("/api/settings", async (req, res) => {
  try {
    const requested = String(req.body.container || "").trim();
    const name = requested || TS_CONTAINER; // empty = reset to the default
    if (!CONTAINER_NAME_RE.test(name)) throw new Error("Invalid container name");
    let info;
    try { info = await docker.getContainer(name).inspect(); }
    catch { throw new Error(`Container "${name}" was not found`); }
    if (!info.State || !info.State.Running) throw new Error(`Container "${name}" is not running`);
    let backendState = "";
    try {
      const status = JSON.parse(await execTailscale(["status", "--json"], name));
      backendState = String(status.BackendState || "");
    } catch (e) {
      throw new Error(`"${name}" does not look like a working Tailscale container: ${e.message}`);
    }
    const warnings = [];
    if (backendState && backendState !== "Running") warnings.push(`Tailscale in "${name}" reports state "${backendState}", so it may not be signed in yet.`);
    if (info.HostConfig && info.HostConfig.NetworkMode !== "host") warnings.push(`"${name}" is not using host networking. Routes target 127.0.0.1, so they will not reach your other apps.`);
    const settings = readSettings();
    if (name !== TS_CONTAINER) settings.tailscaleContainer = name; else delete settings.tailscaleContainer;
    writeSettings(settings);
    activeContainer = name;
    res.json({ ok: true, current: activeContainer, warning: warnings.join(" ") });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// First free HTTPS port in the allowed range, starting at 8443 (or PORT_MIN if 8443 is outside the range).
// A port counts as taken if Tailscale Serve is listening on it or a saved route (even a disabled one) uses it.
function findFreePort(usedPorts) {
  const start = 8443 >= PORT_MIN && 8443 <= PORT_MAX ? 8443 : PORT_MIN;
  for (let p = start; p <= PORT_MAX; p++) if (!usedPorts.has(p)) return p;
  for (let p = PORT_MIN; p < start; p++) if (!usedPorts.has(p)) return p;
  return null;
}

// Routes follow the order saved from the drag-and-drop list; routes not in it yet (new ones) go last, by port.
function sortByOrder(routes, order) {
  const pos = new Map((Array.isArray(order) ? order : []).map((p, i) => [Number(p), i]));
  const rank = r => pos.has(r.httpsPort) ? pos.get(r.httpsPort) : Infinity;
  return routes.sort((a, b) => (rank(a) - rank(b)) || (a.httpsPort - b.httpsPort) || 0);
}
app.get("/api/status", async (_req, res) => {
  try {
    const [live, config, dnsName] = await Promise.all([getLive(), Promise.resolve(readConfig()), getTailnetDnsName()]);
    const routeUrl = port => dnsName ? `https://${dnsName}:${port}` : null;
    const routes = config.routes.map(safeRoute).map(r => {
      const listener = live.listeners.find(x => x.httpsPort === r.httpsPort);
      return { ...r, live: Boolean(listener), funnel: Boolean(listener?.funnel), liveTarget: listener?.target || null, url: routeUrl(r.httpsPort) };
    });
    for (const listener of live.listeners) {
      if (!routes.some(r => r.httpsPort === listener.httpsPort)) {
        routes.push({ name: "Unmanaged route", httpsPort: listener.httpsPort, targetPort: null, enabled: true, managed: false, funnel: Boolean(listener.funnel), live: true, liveTarget: listener.target, url: routeUrl(listener.httpsPort) });
      }
    }
    let portNames = new Map();
    try {
      for (const c of await docker.listContainers({ all: true })) {
        const n = (c.Names || [""])[0].replace(/^\//, "");
        if (n && n !== SELF_CONTAINER) for (const pp of (c.Ports || [])) if (Number(pp.PublicPort) > 0 && !portNames.has(Number(pp.PublicPort))) portNames.set(Number(pp.PublicPort), n);
      }
    } catch {}
    for (const r of routes) {
      if (r.managed || r.targetPort) continue;
      const m = localPort(r.liveTarget);
      if (m) r.suggestedName = portNames.get(m) || "";
    }
    const usedPorts = new Set([...config.routes.map(r => Number(r.httpsPort)), ...live.listeners.map(l => l.httpsPort)]);
    res.json({ ok: true, container: activeContainer, routes: sortByOrder(routes, config.order), status: live.output, portRange: { min: PORT_MIN, max: PORT_MAX }, funnelPorts: funnelPorts(), funnelEnabled: funnelEnabled(), suggestedPort: findFreePort(usedPorts), storageProblem });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post("/api/routes", async (req, res) => {
  try {
    const name = String(req.body.name || "").trim().slice(0, 60);
    const httpsPort = validatePort(req.body.httpsPort, "HTTPS port");
    const targetPort = validatePort(req.body.targetPort, "Host port");
    const funnel = req.body.funnel === true;
    const backendScheme = req.body.backendHttps === true ? "https+insecure" : "http";
    if (!name) throw new Error("Application name is required");
    if (httpsPort < PORT_MIN || httpsPort > PORT_MAX) throw new Error(`HTTPS port must be between ${PORT_MIN} and ${PORT_MAX}`);
    const config = readConfig();
    if (config.routes.some(r => Number(r.httpsPort) === httpsPort)) throw new Error("That HTTPS port is already configured");
    const live = await getLive();
    if (live.listeners.some(r => r.httpsPort === httpsPort)) throw new Error("That HTTPS port is already in use by Tailscale Serve");
    if (funnel && !funnelEnabled()) throw new Error(FUNNEL_OFF_MSG);
    if (funnel && (await selfHostPorts()).includes(targetPort)) throw new Error(SELF_FUNNEL_MSG);
    if (funnel && !funnelPorts().includes(httpsPort)) throw new Error(`Tailscale Funnel only works on port ${funnelPorts().join(", ") || "443, 8443 or 10000"} within the allowed range`);
    await execTailscale([funnel ? "funnel" : "serve", "--bg", `--https=${httpsPort}`, routeTarget({ backendScheme, targetPort })]);
    config.routes.push({ name, httpsPort, targetPort, backendScheme, enabled: true, managed: true, funnel });
    writeConfig(config);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
// ---- Backup and import of routes -----------------------------------------
app.get("/api/routes/export", async (_req, res) => {
  try {
    const config = readConfig();
    const live = await getLive();
    const listening = new Map(live.listeners.map(l => [l.httpsPort, l]));
    // Skip entries that were never set up here and are not live (the built-in example route).
    const routes = config.routes.map(safeRoute)
      .filter(r => r.managed || listening.has(r.httpsPort))
      .map(({ name, httpsPort, targetPort, backendScheme, enabled }) => ({ name, httpsPort, targetPort, backendScheme, enabled }));
    // Routes created outside the manager are included when they point at this server.
    for (const l of live.listeners) {
      const targetPort = localPort(l.target);
      if (targetPort && !routes.some(r => r.httpsPort === l.httpsPort)) routes.push({ name: `Route ${l.httpsPort}`, httpsPort: l.httpsPort, targetPort, backendScheme: localScheme(l.target), enabled: true });
    }
    res.json({ app: "tailscale-https-manager", formatVersion: 1, exportedAt: new Date().toISOString(), container: activeContainer, routes, order: Array.isArray(config.order) ? config.order : [] });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Adds the routes in a backup that are missing here. Existing routes are never changed or removed.
// Imported routes are always tailnet-only: Funnel has to be switched on again by hand.
app.post("/api/routes/import", async (req, res) => {
  try {
    const backup = req.body || {};
    if (backup.app !== "tailscale-https-manager" || backup.formatVersion !== 1 || !Array.isArray(backup.routes)) throw new Error("This is not a route backup from this manager");
    if (backup.routes.length > 500) throw new Error("The backup has too many routes");
    const config = readConfig();
    const live = await getLive();
    const added = [], skipped = [], failed = [];
    const baseOrder = sortByOrder(config.routes.map(safeRoute), config.order).map(r => r.httpsPort);
    for (const item of backup.routes) {
      let route;
      try {
        const httpsPort = validatePort(item?.httpsPort, "HTTPS port");
        const targetPort = validatePort(item?.targetPort, "Host port");
        if (httpsPort < PORT_MIN || httpsPort > PORT_MAX) throw new Error(`HTTPS port must be between ${PORT_MIN} and ${PORT_MAX}`);
        const name = String(item.name || "").trim().slice(0, 60) || `Route ${httpsPort}`;
        route = { name, httpsPort, targetPort, backendScheme: schemeOf(item.backendScheme), enabled: item.enabled !== false, managed: true, funnel: false };
      } catch (e) { failed.push(`${String(item?.name || "Unnamed route").slice(0, 60)}: ${e.message}`); continue; }
      const label = `${route.name} (${route.httpsPort})`;
      const listener = live.listeners.find(l => l.httpsPort === route.httpsPort);
      const saved = config.routes.find(r => Number(r.httpsPort) === route.httpsPort);
      if (saved && (saved.managed !== false || listener)) { skipped.push(`${label}: HTTPS port already saved here`); continue; }
      if (listener && localPort(listener.target) !== route.targetPort) { skipped.push(`${label}: HTTPS port already used by another Tailscale route`); continue; }
      if (listener) { route.backendScheme = localScheme(listener.target); route.enabled = true; route.funnel = Boolean(listener.funnel); }
      else if (route.enabled) {
        try {
          await execTailscale(["serve", "--bg", `--https=${route.httpsPort}`, routeTarget(route)]);
          live.listeners.push({ httpsPort: route.httpsPort, target: routeTarget(route), funnel: false });
        } catch (e) {
          route.enabled = false; // keep it, so it can be enabled later
          failed.push(`${label}: saved as disabled. ${e.message}`);
        }
      }
      config.routes = config.routes.filter(r => Number(r.httpsPort) !== route.httpsPort);
      config.routes.push(route);
      writeConfig(config);
      added.push(route.httpsPort);
    }
    if (added.length) {
      const imported = sortByOrder(backup.routes.map(r => ({ httpsPort: Number(r?.httpsPort) })), backup.order).map(r => r.httpsPort);
      config.order = [...new Set([...baseOrder, ...imported.filter(p => added.includes(p))])];
      writeConfig(config);
    }
    res.json({ ok: true, added: added.length, skipped, failed });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

app.post("/api/routes/order", (req, res) => {
  try {
    const raw = req.body.order;
    if (!Array.isArray(raw) || raw.length > 500) throw new Error("Invalid order");
    const order = [...new Set(raw.map(n => validatePort(n, "HTTPS port")))];
    const config = readConfig();
    config.order = order;
    writeConfig(config);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
// Saves a route that is already live in Tailscale Serve (shown as "Unmanaged") so it is managed here.
app.post("/api/routes/:port/adopt", async (req, res) => {
  try {
    const port = validatePort(req.params.port, "HTTPS port");
    const name = String(req.body.name || "").trim().slice(0, 60) || `Route ${port}`;
    const live = await getLive();
    const listener = live.listeners.find(x => x.httpsPort === port);
    if (!listener) throw new Error("That route is not active in Tailscale");
    const targetPort = localPort(listener.target);
    if (!targetPort) throw new Error("This route does not point to a port on this server, so it cannot be saved here");
    const config = readConfig();
    config.routes = config.routes.filter(r => !(Number(r.httpsPort) === port && r.managed === false && !r.targetPort));
    if (config.routes.some(r => Number(r.httpsPort) === port)) throw new Error("That route is already managed here");
    config.routes.push({ name, httpsPort: port, targetPort, backendScheme: localScheme(listener.target), enabled: true, managed: true, funnel: Boolean(listener.funnel) });
    writeConfig(config);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
// Changes a managed route's name, ports or backend type.
app.post("/api/routes/:port/edit", async (req, res) => {
  try {
    const oldPort = validatePort(req.params.port, "HTTPS port");
    const config = readConfig();
    const route = config.routes.find(r => Number(r.httpsPort) === oldPort);
    if (!route || route.managed === false) throw new Error("Only routes managed here can be edited");
    const name = String(req.body.name || "").trim().slice(0, 60);
    if (!name) throw new Error("Application name is required");
    const httpsPort = validatePort(req.body.httpsPort, "HTTPS port");
    const targetPort = validatePort(req.body.targetPort, "Host port");
    const backendScheme = req.body.backendHttps === true ? (route.backendScheme === "https" ? "https" : "https+insecure") : "http";
    const moved = httpsPort !== oldPort;
    const live = await getLive();
    const listener = live.listeners.find(x => x.httpsPort === oldPort);
    if (moved) {
      if (httpsPort < PORT_MIN || httpsPort > PORT_MAX) throw new Error(`HTTPS port must be between ${PORT_MIN} and ${PORT_MAX}`);
      if (config.routes.some(r => Number(r.httpsPort) === httpsPort)) throw new Error("That HTTPS port is already configured");
      if (live.listeners.some(r => r.httpsPort === httpsPort)) throw new Error("That HTTPS port is already in use by Tailscale Serve");
    }
    const isPublic = Boolean(listener ? listener.funnel : route.funnel);
    if (isPublic && moved && !funnelPorts().includes(httpsPort)) throw new Error("This route is public. Make it private before moving it to a port that Funnel does not support.");
    if (isPublic && (await selfHostPorts()).includes(targetPort)) throw new Error(SELF_FUNNEL_MSG);
    const updated = { ...route, name, httpsPort, targetPort, backendScheme, funnel: isPublic };
    const changed = moved || targetPort !== Number(route.targetPort) || backendScheme !== schemeOf(route.backendScheme);
    if (changed && (listener || route.enabled)) {
      // Start the new listener first, so a failure leaves the old one working.
      await execTailscale([isPublic && funnelEnabled() ? "funnel" : "serve", "--bg", `--https=${httpsPort}`, routeTarget(updated)]);
      if (moved && listener) {
        try { await removeRoute(oldPort); }
        catch (e) { await removeRoute(httpsPort).catch(() => {}); throw e; }
      }
    }
    Object.assign(route, updated);
    if (moved && Array.isArray(config.order)) config.order = config.order.map(n => Number(n) === oldPort ? httpsPort : n);
    writeConfig(config);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post("/api/routes/:port/disable", async (req, res) => {
  try {
    const port = validatePort(req.params.port, "HTTPS port");
    await removeRoute(port);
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
    const selfPorts = await selfHostPorts();
    const useFunnel = Boolean(route.funnel) && funnelPorts().includes(port) && !selfPorts.includes(Number(route.targetPort));
    await execTailscale([useFunnel ? "funnel" : "serve", "--bg", `--https=${port}`, routeTarget(route)]);
    route.enabled = true;
    writeConfig(config);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post("/api/routes/:port/funnel", async (req, res) => {
  try {
    const port = validatePort(req.params.port, "HTTPS port");
    const enable = req.body.enabled === true;
    if (enable && !funnelEnabled()) throw new Error(FUNNEL_OFF_MSG);
    if (enable && !funnelPorts().includes(port)) throw new Error(`Tailscale Funnel only works on port ${funnelPorts().join(", ") || "443, 8443 or 10000"} within the allowed range`);
    const live = await getLive();
    const listener = live.listeners.find(x => x.httpsPort === port);
    if (!listener) throw new Error("That route is not active; enable it first");
    const config = readConfig();
    const route = config.routes.find(r => Number(r.httpsPort) === port);
    const target = route && route.targetPort ? routeTarget(route) : listener.target;
    if (!target || !PROXY_TARGET_RE.test(target)) throw new Error("Could not determine this route's target");
    if (enable && (await selfHostPorts()).includes(Number(new URL(target).port))) throw new Error(SELF_FUNNEL_MSG);
    if (enable) {
      await execTailscale(["funnel", "--bg", `--https=${port}`, target]);
    } else {
      await execTailscale(["funnel", `--https=${port}`, "off"]);
      const after = await getLive();
      // Some versions drop the handler too; restore it as tailnet-only.
      if (!after.listeners.some(x => x.httpsPort === port)) await execTailscale(["serve", "--bg", `--https=${port}`, target]);
    }
    const check = (await getLive()).listeners.find(x => x.httpsPort === port);
    if (enable && !(check && check.funnel)) throw new Error("Funnel did not turn on. Check that Funnel is enabled for this device in your Tailscale admin console.");
    if (!enable && check && check.funnel) throw new Error("Funnel is still on for this route");
    if (route) { route.funnel = enable; writeConfig(config); }
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.delete("/api/routes/:port", async (req, res) => {
  try {
    const port = validatePort(req.params.port, "HTTPS port");
    await removeRoute(port);
    const config = readConfig();
    config.routes = config.routes.filter(r => Number(r.httpsPort) !== port);
    if (Array.isArray(config.order)) config.order = config.order.filter(n => Number(n) !== port);
    writeConfig(config);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ---- Settings: Funnel ---------------------------------------------------
app.get("/api/funnel/status", async (_req, res) => {
  const out = { ok: true, enabled: funnelEnabled(), allowedPorts: funnelPortsInRange(), backendState: null, dnsName: "", httpsCerts: null, nodeFunnel: null, publicRoutes: [], funnelOutput: "" };
  try {
    const status = JSON.parse(await execTailscale(["status", "--json"]));
    out.backendState = String(status.BackendState || "");
    out.dnsName = String(status.Self?.DNSName || "").replace(/\.$/, "");
    if (Array.isArray(status.CertDomains)) out.httpsCerts = status.CertDomains.length > 0;
    const caps = [...Object.keys(status.Self?.CapMap || {}), ...(Array.isArray(status.Self?.Capabilities) ? status.Self.Capabilities : [])];
    if (caps.length) out.nodeFunnel = caps.some(k => k === "funnel" || k.endsWith("/funnel") || k.startsWith("funnel-ports"));
  } catch (e) { out.error = e.message; return res.json(out); }
  try {
    const live = await getLive();
    out.publicRoutes = live.listeners.filter(l => l.funnel).map(l => ({ httpsPort: l.httpsPort, target: l.target, url: out.dnsName ? `https://${out.dnsName}${l.httpsPort === 443 ? "" : ":" + l.httpsPort}` : null }));
  } catch (e) { out.error = e.message; }
  try { out.funnelOutput = await execTailscale(["funnel", "status"]); } catch {}
  res.json(out);
});
app.post("/api/funnel", async (req, res) => {
  try {
    const enable = req.body.enabled === true;
    const settings = readSettings();
    if (enable) delete settings.funnelDisabled; else settings.funnelDisabled = true;
    writeSettings(settings);
    const madePrivate = [], failed = [];
    if (!enable) {
      // Nothing should stay public while Funnel is switched off.
      let live = null;
      try { live = await getLive(); } catch (e) { failed.push(`Could not read Tailscale status: ${e.message}`); }
      for (const l of (live ? live.listeners : []).filter(x => x.funnel)) {
        try {
          await execTailscale(["funnel", `--https=${l.httpsPort}`, "off"]);
          const after = await getLive();
          if (!after.listeners.some(x => x.httpsPort === l.httpsPort) && l.target && PROXY_TARGET_RE.test(l.target)) {
            await execTailscale(["serve", "--bg", `--https=${l.httpsPort}`, l.target]);
          }
          madePrivate.push(l.httpsPort);
        } catch (e) { failed.push(`Port ${l.httpsPort}: ${e.message}`); }
      }
      const config = readConfig();
      let changed = false;
      for (const r of config.routes) if (r.funnel) { r.funnel = false; changed = true; }
      if (changed) writeConfig(config);
    }
    res.json({ ok: true, enabled: enable, madePrivate, failed });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ---- Settings: block plain HTTP -------------------------------------------
app.post("/api/https-only", (req, res) => {
  try {
    const enable = req.body.enabled === true;
    // Refuse to switch on from a plain-HTTP page: the very next request would be blocked and lock the person out.
    if (enable && !isHttps(req)) throw new Error("You are on plain HTTP right now. Open the manager through its HTTPS address first, then turn this on.");
    const settings = readSettings();
    if (enable) settings.httpsOnly = true; else delete settings.httpsOnly;
    writeSettings(settings);
    res.json({ ok: true, enabled: enable });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ---- Settings: two-factor authentication --------------------------------
app.post("/api/2fa/setup", async (req, res) => {
  try {
    if (twoFactorConfig()) throw new Error("Two-factor authentication is already on. Turn it off first to set it up again.");
    const secret = base32Encode(crypto.randomBytes(20));
    req.session.pendingSecret = secret;
    const issuer = "Tailscale HTTPS Manager";
    const otpauth = `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(USER)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=6&period=30`;
    const qr = await QRCode.toDataURL(otpauth, { margin: 2, width: 220 });
    res.json({ ok: true, secret, qr });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post("/api/2fa/enable", (req, res) => {
  try {
    if (twoFactorConfig()) throw new Error("Two-factor authentication is already on.");
    const secret = req.session.pendingSecret;
    if (!secret) throw new Error("Start the setup again to get a new QR code.");
    if (isLocked(req)) throw new Error(LOCKED_MSG);
    const step = verifyTotp(secret, req.body.code, 0);
    if (step === null) { noteFail(req); throw new Error("That code is not correct. Check the code in your app and try again."); }
    const recoveryCodes = newRecoveryCodes();
    const settings = readSettings();
    settings.twoFactor = { secret, lastStep: step, recovery: recoveryCodes.map(hashRecovery), enabledAt: new Date().toISOString() };
    writeSettings(settings);
    delete req.session.pendingSecret;
    res.json({ ok: true, recoveryCodes });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post("/api/2fa/disable", (req, res) => {
  try {
    if (!twoFactorConfig()) throw new Error("Two-factor authentication is not on.");
    if (isLocked(req)) throw new Error(LOCKED_MSG);
    if (!safeEqual(String(req.body.password || ""), PASSWORD)) { noteFail(req); throw new Error("Incorrect password."); }
    const second = checkSecondFactor(req.body.code);
    if (!second.ok && second.reused) throw new Error(REUSED_MSG);
    if (!second.ok) { noteFail(req); throw new Error("That code is not correct."); }
    const settings = readSettings();
    delete settings.twoFactor;
    writeSettings(settings);
    res.json({ ok: true });
  } catch (e) { res.status(400).json({ error: e.message }); }
});
app.post("/api/2fa/cancel", (req, res) => { delete req.session.pendingSecret; res.json({ ok: true }); });
app.get("/api/health", (_req, res) => res.json({ ok: true }));
app.listen(PORT, "0.0.0.0", () => console.log(`Tailscale HTTPS Manager listening on ${PORT}`));
