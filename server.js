// The Flock's Price Tracker — backend v2.7.16
// Populates cached STATURE usernames in registration and admin panels.

const express = require("express");
const cors = require("cors");
const { MongoClient } = require("mongodb");
const crypto = require("crypto");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: "100kb" }));

let db;
let observations;
let playerStatuses;
let playerRegistrations;
let hospitalStatuses;
let veterinaryAidRegistrations;
let veterinaryAidHistory;
let veterinaryAidMutes;
let travelSales;
let priceAccessOverrides;

const rateLimits = new Map();

function rateLimit(req, res, next) {
  const ip = req.ip;
  const now = Date.now();
  const previous = rateLimits.get(ip);

  if (previous && now - previous.start < 60000) {
    if (previous.count >= 60) {
      return res.status(429).json({ error: "Too many requests" });
    }
    previous.count++;
  } else {
    rateLimits.set(ip, { start: now, count: 1 });
  }
  next();
}

app.use("/api", rateLimit);


const STATURE_API = "https://playstature.com/api/v1/";
const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;

function parseIdSet(value) {
  return new Set(String(value || "").split(",").map(v => v.trim()).filter(Boolean));
}

function envPlayerBanned(playerId) {
  return parseIdSet(process.env.BAN_PLAYER_IDS).has(String(playerId));
}

function envOrgBanned(orgId) {
  const bannedOrgs = parseIdSet(process.env.BAN_ORG_IDS === undefined ? "23" : process.env.BAN_ORG_IDS);
  return bannedOrgs.has(String(orgId));
}

async function getPriceAccessOverride(type, id) {
  if (!priceAccessOverrides) return null;
  const row = await priceAccessOverrides.findOne({ type, id: String(id) });
  if (!row) return null;
  if (row.mode === "temporary" && (!row.expiresAt || new Date(row.expiresAt).getTime() <= Date.now())) {
    await priceAccessOverrides.deleteOne({ _id: row._id });
    return null;
  }
  return row;
}

async function isPlayerBanned(playerId) {
  const override = await getPriceAccessOverride("player", playerId);
  if (override?.mode === "permanent" || override?.mode === "temporary") return false;
  if (override?.mode === "banned") return true;
  return envPlayerBanned(playerId);
}

async function isOrgBanned(orgId) {
  const override = await getPriceAccessOverride("organisation", orgId);
  if (override?.mode === "permanent" || override?.mode === "temporary") return false;
  if (override?.mode === "banned") return true;
  return envOrgBanned(orgId);
}

function priceTrackerAdminAuthorized(req) {
  const secret = String(process.env.PRICE_TRACKER_ADMIN_SECRET || "");
  const supplied = String(req.headers["x-price-tracker-admin-secret"] || "");
  if (secret.length < 32 || supplied.length !== secret.length) return false;
  return crypto.timingSafeEqual(Buffer.from(supplied), Buffer.from(secret));
}

const ORG_BANNED_MESSAGE = "This organisation is banned from the price tracker, please reach out to your leader to find out more.";
const PLAYER_BANNED_MESSAGE = "You are currently banned from accessing the script, please talk to Lamb [95] for more information.";

function tokenSecret() {
  const secret = process.env.ACCESS_TOKEN_SECRET;
  if (!secret || secret.length < 32) throw new Error("ACCESS_TOKEN_SECRET must be set to a random secret of at least 32 characters");
  return secret;
}

function signAccessToken(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto.createHmac("sha256", tokenSecret()).update(body).digest("base64url");
  return `${body}.${signature}`;
}

function verifyAccessToken(token) {
  if (typeof token !== "string") return null;
  const parts = token.split(".");
  if (parts.length !== 2) return null;
  const expected = crypto.createHmac("sha256", tokenSecret()).update(parts[0]).digest();
  let supplied;
  try { supplied = Buffer.from(parts[1], "base64url"); } catch { return null; }
  if (supplied.length !== expected.length || !crypto.timingSafeEqual(supplied, expected)) return null;
  let payload;
  try { payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")); } catch { return null; }
  if (!payload.exp || payload.exp <= Math.floor(Date.now() / 1000)) return null;
  return payload;
}

async function statureGet(route, selections, apiKey) {
  const url = `${STATURE_API}?route=${encodeURIComponent(route)}&selections=${encodeURIComponent(selections)}`;
  const response = await fetch(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${apiKey}`, Accept: "application/json" }
  });
  const result = await response.json().catch(() => null);
  if (!response.ok || !result || result.ok === false) {
    const apiError = result?.error;
    const code = typeof apiError === "object" ? apiError?.code : null;
    const message = typeof apiError === "object"
      ? apiError?.message
      : (apiError || result?.message || `STATURE API returned HTTP ${response.status}`);
    const error = new Error(message || "STATURE API request failed");
    error.statureCode = code || null;
    error.httpStatus = response.status;
    error.retryAfter = response.headers.get("retry-after");
    if (response.status === 429 || code === "rate_limit_exceeded") {
      error.statureCode = "rate_limit_exceeded";
    }
    throw error;
  }
  return result;
}

// Forward verified Price Tracker identity/status to the central Flock Clock Veterinary Aid service.
async function forwardVeterinaryAid(path, payload) {
  const base = String(process.env.VETERINARY_AID_CENTRAL_URL || "https://flock-clock-backend.onrender.com").replace(/\/$/, "");
  const secret = String(process.env.VETERINARY_AID_SYNC_SECRET || "");
  if (secret.length < 32) throw new Error("VETERINARY_AID_SYNC_SECRET is not configured (minimum 32 characters)");
  const response = await fetch(`${base}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "X-Veterinary-Aid-Secret": secret },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(12000)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok || result.ok === false) throw new Error(result.error || `Central Veterinary Aid returned HTTP ${response.status}`);
  return result;
}

// A Price Tracker token is short-lived and scoped to the verified player/org.
async function requirePriceAccess(req, res, next) {
  try {
    const header = String(req.headers.authorization || "");
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    const claims = verifyAccessToken(token);
    if (!claims) return res.status(401).json({ error: "Price Tracker access token missing or expired. Re-register your STATURE API key." });
    if (await isPlayerBanned(claims.playerId)) {
      return res.status(403).json({ code: "PLAYER_BANNED", error: PLAYER_BANNED_MESSAGE });
    }
    if (await isOrgBanned(claims.orgId)) {
      return res.status(403).json({ code: "ORG_BANNED", error: ORG_BANNED_MESSAGE });
    }
    req.priceUser = claims;
    next();
  } catch (error) {
    console.error("Price access check failed:", error.message);
    res.status(500).json({ error: "Could not verify Price Tracker access" });
  }
}

// Version policy. Set MIN_SCRIPT_VERSION in Render to raise the enforcement floor
// without changing the source. Keep LATEST_SCRIPT_VERSION aligned with releases.
const LATEST_SCRIPT_VERSION = process.env.LATEST_SCRIPT_VERSION || "2.7.18";
const MIN_SCRIPT_VERSION = process.env.MIN_SCRIPT_VERSION || "2.7.13";
const SCRIPT_UPDATE_URL = "https://greasyfork.org/scripts/608256";

function compareVersions(a, b) {
  const left = String(a || "0").split(".").map(v => parseInt(v, 10) || 0);
  const right = String(b || "0").split(".").map(v => parseInt(v, 10) || 0);
  for (let i = 0; i < Math.max(left.length, right.length); i++) {
    const x = left[i] || 0;
    const y = right[i] || 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}

// This endpoint must remain available to old clients so they can be told
// which version is required. It intentionally does not require a version header.
app.get("/api/version", (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json({
    ok: true,
    latestVersion: LATEST_SCRIPT_VERSION,
    minimumVersion: MIN_SCRIPT_VERSION,
    updateUrl: SCRIPT_UPDATE_URL
  });
});

// Verify the user's key with STATURE. The raw key is never written to MongoDB or logs.
app.post("/api/access/verify", async (req, res) => {
  try {
    const apiKey = String(req.body?.apiKey || "").trim();
    if (apiKey.length < 8 || apiKey.length > 500) {
      return res.status(400).json({ error: "A valid STATURE API key is required" });
    }
    // Make requests sequentially: this avoids an unnecessary burst against a
    // player's STATURE API allowance during registration.
    const keyInfo = await statureGet("key", "info", apiKey);
    const orgInfo = await statureGet("org", "basic", apiKey);
    const playerId = keyInfo?.data?.info?.owner;
    const orgId = orgInfo?.data?.basic?.id;
    const orgName = String(orgInfo?.data?.basic?.name || orgInfo?.data?.basic?.organisation || `Organisation ${orgId ?? "unknown"}`);
    if (playerId === undefined || playerId === null || String(playerId).trim() === "") {
      return res.status(403).json({ error: "Could not identify the player who owns this API key" });
    }
    if (orgId === undefined || orgId === null || String(orgId).trim() === "") {
      return res.status(403).json({ error: "Could not verify your organisation. Ensure your key has org:basic permission." });
    }
    if (await isPlayerBanned(playerId)) {
      return res.status(403).json({ code: "PLAYER_BANNED", error: PLAYER_BANNED_MESSAGE });
    }
    if (await isOrgBanned(orgId)) {
      return res.status(403).json({ code: "ORG_BANNED", error: ORG_BANNED_MESSAGE });
    }
    // Keep a permanent, key-free record of each player who successfully verifies.
    const registrationNow = new Date();
    await playerRegistrations.updateOne(
      { playerId: String(playerId) },
      {
        $setOnInsert: { playerId: String(playerId), registeredAt: registrationNow },
        $set: { orgId: String(orgId), lastSeenAt: registrationNow }
      },
      { upsert: true }
    );
    // Automatically enrol every successfully verified Price Tracker account.
    await veterinaryAidRegistrations.updateOne(
      { playerId: String(playerId) },
      {
        $setOnInsert: { playerId: String(playerId), registeredAt: registrationNow },
        $set: { orgId: String(orgId), orgName, lastSeenAt: registrationNow, active: true }
      },
      { upsert: true }
    );
    // Fetch the verified profile name without delaying API-key verification.
    // The helper caches successful names for 30 days and preserves stale names on failures.
    void getVerifiedPlayerName(playerId).catch(error => {
      console.warn(`Player-name lookup failed for ${playerId}:`, error.message);
    });
    try {
      await forwardVeterinaryAid("/api/internal/veterinary-aid/register", {
        playerId: String(playerId), orgId: String(orgId), orgName,
        source: "price-tracker"
      });
    } catch (syncError) {
      // Keep Price Tracker verification available if the central VA service is temporarily offline.
      console.error("Central Veterinary Aid registration sync failed:", syncError.message);
    }
    const now = Math.floor(Date.now() / 1000);
    const token = signAccessToken({
      playerId: String(playerId),
      orgId: String(orgId),
      orgName,
      iat: now,
      exp: now + ACCESS_TOKEN_TTL_SECONDS,
      scope: "price-tracker"
    });
    res.json({ ok: true, token, playerId: String(playerId), orgId: String(orgId), organisationId: String(orgId), organisationName: orgName, expiresAt: now + ACCESS_TOKEN_TTL_SECONDS });
  } catch (error) {
    if (error.statureCode === "rate_limit_exceeded" || error.httpStatus === 429) {
      const retryAfter = Math.max(30, Number(error.retryAfter) || 60);
      res.set("Retry-After", String(retryAfter));
      return res.status(429).json({
        ok: false,
        code: "STATURE_RATE_LIMIT",
        error: `STATURE API request limit reached. Please wait ${retryAfter} seconds, then retry verification. This is temporary and is not a ban.`
      });
    }
    console.error("STATURE access verification failed:", error.message);
    res.status(502).json({
      ok: false,
      code: "STATURE_VERIFICATION_FAILED",
      error: `STATURE verification failed: ${error.message}`
    });
  }
});


// Private browser-readable admin statistics. Open /api/admin/stats and enter
// username "admin" plus ADMIN_STATS_SECRET when the browser prompts for credentials.
app.get("/api/admin/stats", async (req, res) => {
  const secret = String(process.env.ADMIN_STATS_SECRET || "");
  if (secret.length < 24) {
    return res.status(503).json({ ok: false, error: "ADMIN_STATS_SECRET is not configured (minimum 24 characters)" });
  }

  const header = String(req.headers.authorization || "");
  const match = header.match(/^Basic\s+([A-Za-z0-9+/=]+)$/i);
  let username = "";
  let suppliedSecret = "";
  if (match) {
    try {
      const decoded = Buffer.from(match[1], "base64").toString("utf8");
      const separator = decoded.indexOf(":");
      if (separator >= 0) {
        username = decoded.slice(0, separator);
        suppliedSecret = decoded.slice(separator + 1);
      }
    } catch { /* Treat malformed credentials as unauthorised. */ }
  }
  const supplied = Buffer.from(suppliedSecret);
  const expected = Buffer.from(secret);
  const valid = username === "admin" && supplied.length === expected.length &&
    crypto.timingSafeEqual(supplied, expected);
  if (!valid) {
    res.set("WWW-Authenticate", 'Basic realm="Flock Price Tracker Admin", charset="UTF-8"');
    return res.status(401).json({ ok: false, error: "Admin authentication required" });
  }

  try {
    const now = new Date();
    const nowSeconds = Math.floor(now.getTime() / 1000);
    const activeSince = new Date(now.getTime() - 3 * 60 * 1000);
    const [totalRegistered, veterinaryAidRegistered, currentlyTravelling, reportingRecently, registeredPlayers] = await Promise.all([
      playerRegistrations.countDocuments({}),
      veterinaryAidRegistrations.countDocuments({ active: true }),
      playerStatuses.countDocuments({
        state: { $in: ["outbound", "inbound"] },
        arrives: { $gt: nowSeconds },
        departed: { $lte: nowSeconds },
        updatedAt: { $gte: activeSince }
      }),
      playerStatuses.countDocuments({ updatedAt: { $gte: activeSince } }),
      playerRegistrations.find({}, { projection: { _id: 0, playerId: 1, playerName: 1, orgId: 1, registeredAt: 1, lastSeenAt: 1 } })
        .sort({ registeredAt: 1, playerId: 1 })
        .toArray()
    ]);

    res.set("Cache-Control", "no-store");
    res.json({
      ok: true,
      totalRegistered,
      veterinaryAidRegistered,
      currentlyTravelling,
      notCurrentlyTravelling: Math.max(0, totalRegistered - currentlyTravelling),
      reportingRecently,
      players: registeredPlayers,
      activeReportWindowSeconds: 180,
      asOf: now
    });
  } catch (error) {
    console.error("Admin statistics retrieval failed:", error);
    res.status(500).json({ ok: false, error: "Could not retrieve admin statistics" });
  }
});


function veterinaryAdminAuth(req, res) {
  const secret = String(process.env.ADMIN_STATS_SECRET || "");
  if (secret.length < 24) {
    res.status(503).json({ ok: false, error: "ADMIN_STATS_SECRET is not configured (minimum 24 characters)" });
    return false;
  }
  const match = String(req.headers.authorization || "").match(/^Basic\s+([A-Za-z0-9+/=]+)$/i);
  let user = "", pass = "";
  if (match) {
    try {
      const decoded = Buffer.from(match[1], "base64").toString("utf8");
      const i = decoded.indexOf(":");
      if (i >= 0) { user = decoded.slice(0, i); pass = decoded.slice(i + 1); }
    } catch {}
  }
  const a = Buffer.from(pass), z = Buffer.from(secret);
  if (user !== "admin" || a.length !== z.length || !crypto.timingSafeEqual(a, z)) {
    res.set("WWW-Authenticate", 'Basic realm="Veterinary Aid Admin", charset="UTF-8"');
    res.status(401).json({ ok: false, error: "Admin authentication required" });
    return false;
  }
  return true;
}

app.get("/admin/veterinary-aid", (req, res) => {
  if (String(process.env.VETERINARY_AID_SYNC_SECRET || "").length >= 32) {
    const central = String(process.env.VETERINARY_AID_CENTRAL_URL || "https://flock-clock-backend.onrender.com").replace(/\/$/, "");
    return res.redirect(302, `${central}/admin/veterinary-aid`);
  }
  res.set("Cache-Control", "no-store");
  res.type("html").send(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Veterinary Aid Admin</title><style>
  body{font:15px system-ui;background:#111827;color:#e5e7eb;margin:0;padding:24px}main{max-width:1100px;margin:auto}section{background:#1f2937;border:1px solid #374151;border-radius:12px;padding:16px;margin:14px 0}.member{border-top:1px solid #374151;padding:10px 0}.row{display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}button{background:#374151;color:white;border:1px solid #6b7280;border-radius:7px;padding:7px 11px;cursor:pointer}small{color:#9ca3af}.hospital{color:#fca5a5}.muted{color:#fbbf24}</style></head><body><main><h1>Veterinary Aid</h1><p>All verified Price Tracker users are enrolled. Treatability is currently unknown. Mutes affect Discord only; monitoring and history continue.</p><section><div class="row"><strong id="summary">Loading…</strong><button onclick="load()">Refresh</button></div></section><div id="roster"></div><section><h2>Recent hospital history</h2><div id="history"></div></section></main><script>
  const adminSecret=prompt('Enter ADMIN_STATS_SECRET (username: admin)');const auth='Basic '+btoa('admin:'+(adminSecret||''));
  async function api(path,opts={}){const r=await fetch(path,{...opts,headers:{'Authorization':auth,'Content-Type':'application/json',...(opts.headers||{})}});if(!r.ok)throw new Error(r.status===401?'Admin authentication required':await r.text());return r.json()}
  function esc(v){return String(v??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]))}
  async function mute(type,id,muted){await api('/api/admin/veterinary-aid/mute',{method:'POST',body:JSON.stringify({type,id,muted})});load()}
  async function load(){try{const d=await api('/api/admin/veterinary-aid');document.getElementById('summary').textContent=d.registered+' enrolled · '+d.hospitalised+' currently hospitalised';
  document.getElementById('roster').innerHTML=d.organisations.map(o=>'<section><div class="row"><strong>'+esc(o.orgName)+' (ID '+esc(o.orgId)+')</strong><button data-mute-org="'+esc(o.orgId)+'" data-muted="'+(!o.muted)+'">'+(o.muted?'Unmute organisation':'Mute organisation')+'</button></div>'+o.members.map(m=>'<div class="member row"><span><b>'+esc(m.playerName||('Player '+m.playerId))+'</b> <small>(ID '+esc(m.playerId)+')</small> · '+(m.state==='hospital'?'<b class="hospital">Hospitalised</b>':'Not hospitalised / stale')+' · Treatability: Unknown '+(m.muted?'<b class="muted"> · Muted</b>':'')+'<br><small>Last report: '+esc(m.updatedAt||'Never')+(m.until?' · Release '+new Date(m.until*1000).toLocaleString():'')+'</small></span><button data-mute-player="'+esc(m.playerId)+'" data-muted="'+(!m.muted)+'">'+(m.muted?'Unmute member':'Mute member')+'</button></div>').join('')+'</section>').join('');
  document.querySelectorAll('[data-mute-org]').forEach(x=>x.addEventListener('click',()=>mute('organisation',x.dataset.muteOrg,x.dataset.muted==='true')));
  document.querySelectorAll('[data-mute-player]').forEach(x=>x.addEventListener('click',()=>mute('player',x.dataset.mutePlayer,x.dataset.muted==='true')));
  document.getElementById('history').innerHTML=d.history.map(h=>'<div class="member"><b>'+esc(h.playerName||('Player '+h.playerId))+'</b> <small>(ID '+esc(h.playerId)+')</small> · '+esc(h.orgName)+' · '+esc(h.state)+' · Treatability: Unknown · '+esc(new Date(h.recordedAt).toLocaleString())+'</div>').join('')||'No reports yet.';
  }catch(e){document.getElementById('summary').textContent=e.message;}} load();</script></body></html>`);
});

app.get("/api/admin/veterinary-aid", async (req, res) => {
  if (!veterinaryAdminAuth(req, res)) return;
  try {
    const [registrations, statuses, mutes, history, playerRows] = await Promise.all([
      veterinaryAidRegistrations.find({ active: true }).sort({ orgName: 1, playerId: 1 }).toArray(),
      hospitalStatuses.find({}).toArray(), veterinaryAidMutes.find({}).toArray(),
      veterinaryAidHistory.find({}).sort({ recordedAt: -1 }).limit(100).toArray(),
      playerRegistrations.find({}, { projection: { _id: 0, playerId: 1, playerName: 1 } }).toArray()
    ]);
    const nameMap = new Map(playerRows.map(p => [String(p.playerId), p.playerName || null]));
    const statusMap = new Map(statuses.map(x => [String(x.playerId), x]));
    const muteSet = new Set(mutes.map(x => `${x.type}:${x.id}`));
    const groups = new Map();
    for (const r of registrations) {
      const orgId = String(r.orgId || "unknown");
      if (!groups.has(orgId)) groups.set(orgId, { orgId, orgName: r.orgName || `Organisation ${orgId}`, muted: muteSet.has(`organisation:${orgId}`), members: [] });
      const s = statusMap.get(String(r.playerId));
      const fresh = s?.updatedAt && Date.now() - new Date(s.updatedAt).getTime() < 3 * 60 * 1000;
      groups.get(orgId).members.push({ playerId: String(r.playerId), playerName: nameMap.get(String(r.playerId)) || r.playerName || null, state: fresh && s.state === "hospital" ? "hospital" : "okay", until: s?.until || null, updatedAt: s?.updatedAt || null, muted: muteSet.has(`player:${r.playerId}`) });
    }
    const hospitalised = [...statusMap.values()].filter(s => s.state === "hospital" && s.updatedAt && Date.now() - new Date(s.updatedAt).getTime() < 3 * 60 * 1000).length;
    res.set("Cache-Control", "no-store");
    const namedHistory = history.map(h => ({ ...h, playerName: nameMap.get(String(h.playerId)) || null }));
    res.json({ ok: true, registered: registrations.length, hospitalised, organisations: [...groups.values()], history: namedHistory });
  } catch (e) { console.error("Veterinary Aid admin read failed:", e); res.status(500).json({ error: "Could not load Veterinary Aid data" }); }
});

app.post("/api/admin/veterinary-aid/mute", async (req, res) => {
  if (!veterinaryAdminAuth(req, res)) return;
  const type = String(req.body?.type || ""), id = String(req.body?.id || "").trim(), muted = req.body?.muted === true;
  if (!["organisation", "player"].includes(type) || !id || id.length > 80) return res.status(400).json({ error: "Invalid mute target" });
  try {
    if (muted) await veterinaryAidMutes.updateOne({ type, id }, { $set: { type, id, mutedAt: new Date() } }, { upsert: true });
    else await veterinaryAidMutes.deleteOne({ type, id });
    res.json({ ok: true, type, id, muted });
  } catch (e) { console.error("Veterinary Aid mute update failed:", e); res.status(500).json({ error: "Could not update mute" }); }
});

// Reject old clients from shared tracker endpoints. The private admin service
// endpoints are exempt from the userscript version header because they are
// called server-to-server by the authenticated Flock Clock admin panel.
// They remain protected by PRICE_TRACKER_ADMIN_SECRET in each route handler.
app.use("/api", (req, res, next) => {
  if (req.path === "/internal/admin/price-access") return next();
  const clientVersion = String(req.headers["x-flock-version"] || "").trim();
  if (!clientVersion || compareVersions(clientVersion, MIN_SCRIPT_VERSION) < 0) {
    return res.status(426).json({
      ok: false,
      code: "UPDATE_REQUIRED",
      error: `The Flock's Price Tracker ${MIN_SCRIPT_VERSION} or newer is required.`,
      minimumVersion: MIN_SCRIPT_VERSION,
      latestVersion: LATEST_SCRIPT_VERSION,
      updateUrl: SCRIPT_UPDATE_URL
    });
  }
  next();
});

app.get("/", (req, res) => {
  res.json({ service: "STATURE Price Tracker", status: "online" });
});

app.get("/health", (req, res) => {
  res.json({ ok: true });
});

function median(values) {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
}

function filterReliablePrices(rows, field) {
  const valid = rows.filter(row =>
    Number.isFinite(row[field]) && row[field] >= 0
  );
  if (!valid.length) return [];
  const middle = median(valid.map(row => row[field]));
  if (middle === null || middle === 0) return valid;
  const minimum = middle * 0.5;
  const maximum = middle * 1.5;
  return valid.filter(row =>
    row[field] >= minimum && row[field] <= maximum
  );
}

function getFieldExtremes(rows, field) {
  const reliable = filterReliablePrices(rows, field);
  if (!reliable.length) return { low: null, high: null };

  const sorted = [...reliable].sort((a, b) =>
    a[field] - b[field] ||
    new Date(a.observedAt) - new Date(b.observedAt)
  );
  const lowest = sorted[0];
  const highest = [...reliable].sort((a, b) =>
    b[field] - a[field] ||
    new Date(a.observedAt) - new Date(b.observedAt)
  )[0];

  return {
    low: { price: lowest[field], observedAt: lowest.observedAt },
    high: { price: highest[field], observedAt: highest.observedAt }
  };
}

async function getPriceExtremes(match = {}) {
  const pipeline = [
    { $match: match },
    {
      $group: {
        _id: {
          destination: "$destination",
          itemNameKey: {
            $toLower: {
              $trim: {
                input: { $ifNull: ["$itemName", "$item"] }
              }
            }
          },
          category: "$category"
        },
        destinationName: { $first: "$destinationName" },
        itemName: { $first: "$itemName" },
        itemIds: { $addToSet: "$item" },
        rows: {
          $push: {
            buyPrice: "$buyPrice",
            sellPrice: "$sellPrice",
            observedAt: "$observedAt"
          }
        }
      }
    },
    { $sort: { "_id.itemNameKey": 1, "_id.destination": 1 } }
  ];

  const groups = await observations.aggregate(pipeline).toArray();
  const history = [];

  for (const group of groups) {
    const buy = getFieldExtremes(group.rows, "buyPrice");
    const sell = getFieldExtremes(group.rows, "sellPrice");
    history.push({
      destination: group._id.destination,
      destinationName: group.destinationName,
      item: group.itemIds[0] || group._id.itemNameKey,
      itemIds: group.itemIds,
      itemName: group.itemName || group._id.itemNameKey,
      category: group._id.category,
      buyLow: buy.low,
      buyHigh: buy.high,
      sellLow: sell.low,
      sellHigh: sell.high
    });
  }
  return history;
}

// Save price observations.
app.post("/api/observations", requirePriceAccess, async (req, res) => {
  try {
    const incoming = req.body.observations;
    if (!Array.isArray(incoming) || incoming.length === 0 || incoming.length > 100) {
      return res.status(400).json({ error: "Send between 1 and 100 observations" });
    }

    const now = new Date();
    const valid = incoming.filter(item =>
      item &&
      typeof item.destination === "string" &&
      typeof item.item === "string" &&
      typeof item.category === "string" &&
      item.destination.length <= 80 &&
      item.item.length <= 100 &&
      ["market", "speciality_shop"].includes(item.category) &&
      (item.buyPrice === null || (Number.isFinite(item.buyPrice) && item.buyPrice >= 0)) &&
      (item.sellPrice === null || (Number.isFinite(item.sellPrice) && item.sellPrice >= 0)) &&
      (item.buyPrice !== null || item.sellPrice !== null)
    );

    if (!valid.length) return res.status(400).json({ error: "No valid observations" });

    const documents = valid.map(item => ({
      destination: item.destination,
      destinationName: String(item.destinationName || item.destination).slice(0, 100),
      item: item.item,
      itemName: String(item.itemName || item.item).slice(0, 100),
      category: item.category,
      buyPrice: item.buyPrice ?? null,
      sellPrice: item.sellPrice ?? null,
      observedAt: now
    }));

    await observations.insertMany(documents);
    res.json({ ok: true, saved: documents.length });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Could not save observations" });
  }
});

// Retrieve latest prices.
app.get("/api/prices", requirePriceAccess, async (req, res) => {
  try {
    const match = {};
    if (req.query.destination) {
      match.destination = String(req.query.destination).slice(0, 80);
    }

    const prices = await observations.aggregate([
      { $match: match },
      { $sort: { observedAt: -1 } },
      {
        $group: {
          _id: { destination: "$destination", item: "$item", category: "$category" },
          observation: { $first: "$$ROOT" }
        }
      },
      { $replaceRoot: { newRoot: "$observation" } },
      { $sort: { destination: 1, item: 1 } },
      { $limit: 1000 }
    ]).toArray();

    res.json({ ok: true, count: prices.length, prices });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Could not retrieve prices" });
  }
});

// Historical extremes for a searched item.
app.get("/api/history", requirePriceAccess, async (req, res) => {
  try {
    const match = {};
    if (req.query.item) {
      const term = String(req.query.item).slice(0, 80).trim();
      if (term) {
        const escaped = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        match.$or = [
          { itemName: { $regex: escaped, $options: "i" } },
          { item: { $regex: escaped, $options: "i" } }
        ];
      }
    }
    if (req.query.destination) {
      match.destination = String(req.query.destination).slice(0, 80);
    }

    const history = await getPriceExtremes(match);
    res.json({ ok: true, count: history.length, history });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Could not retrieve price history" });
  }
});

// All historical extremes in one request.
app.get("/api/extremes", requirePriceAccess, async (req, res) => {
  try {
    const history = await getPriceExtremes();
    res.json({ ok: true, count: history.length, history });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Could not retrieve historical extremes" });
  }
});

// Store travel_sell money transactions. Every API sale is saved immediately as
// pending; a later Trade Log match enriches the same sourceKey with item/profit data.
app.post("/api/travel-sales", requirePriceAccess, async (req, res) => {
  try {
    const incoming = req.body?.sales;
    if (!Array.isArray(incoming) || incoming.length < 1 || incoming.length > 100) {
      return res.status(400).json({ error: "Send between 1 and 100 travel sales" });
    }
    const playerId = String(req.priceUser.playerId);
    let saved = 0;
    let enriched = 0;

    for (const sale of incoming) {
      const sourceKey = String(sale?.sourceKey || "").trim();
      const transactionTime = Number(sale?.transactionTime);
      const proceeds = Number(sale?.proceeds);
      const soldAt = new Date(transactionTime * 1000);
      if (!/^[a-f0-9]{8,64}$/i.test(sourceKey) ||
          !Number.isInteger(transactionTime) || !Number.isFinite(proceeds) || proceeds <= 0 ||
          Number.isNaN(soldAt.getTime()) || soldAt.getTime() > Date.now() + 5 * 60000 ||
          soldAt.getTime() < Date.now() - 10 * 86400000) continue;

      const itemName = String(sale?.itemName || "").trim();
      const destination = String(sale?.destination || "").trim();
      const quantity = Number(sale?.quantity);
      const profit = Number(sale?.profit);
      const matched = Boolean(itemName && destination && Number.isInteger(quantity) &&
        quantity >= 1 && quantity <= 100000 && Number.isFinite(profit));

      const pendingDocument = {
        playerId, sourceKey, status: "pending", itemName: null, destination: null,
        quantity: null, proceeds: Math.round(proceeds), profit: null, soldAt,
        transactionTime, sourceVersion: 3, createdAt: new Date()
      };
      const inserted = await travelSales.updateOne(
        { playerId, sourceKey },
        { $setOnInsert: pendingDocument },
        { upsert: true }
      );
      if (inserted.upsertedCount) saved++;

      // Enrichment is an update, never a second sale. A later unmatched poll
      // cannot downgrade a previously matched sale back to pending.
      if (matched) {
        const update = await travelSales.updateOne(
          { playerId, sourceKey },
          { $set: {
            status: "matched", itemName: itemName.slice(0, 100),
            destination: destination.slice(0, 80), quantity,
            proceeds: Math.round(proceeds), profit: Math.round(profit),
            soldAt, transactionTime, sourceVersion: 3, matchedAt: new Date()
          } }
        );
        if (update.modifiedCount) enriched++;
      }
    }
    res.json({ ok: true, received: incoming.length, saved, enriched });
  } catch (error) {
    console.error("Travel sale save failed:", error);
    res.status(500).json({ error: "Could not save travel sales" });
  }
});

// Store confirmed cargo losses (customs seizures and robber thefts) reported by the visible Trade Log.
// Losses are deduplicated by player, event type, details, and a 36-hour time window.
app.post("/api/travel-losses", requirePriceAccess, async (req, res) => {
  try {
    const incoming = req.body?.losses;
    if (!Array.isArray(incoming) || incoming.length < 1 || incoming.length > 100) {
      return res.status(400).json({ error: "Send between 1 and 100 travel losses" });
    }
    const playerId = String(req.priceUser.playerId);
    let saved = 0;

    for (const loss of incoming) {
      const sourceKey = String(loss?.sourceKey || "").trim();
      const eventTime = Number(loss?.eventTime);
      const amount = Number(loss?.loss);
      const eventAt = new Date(eventTime * 1000);
      const quantity = Number(loss?.quantity);
      const itemName = String(loss?.itemName || "").trim();
      if (!/^[a-f0-9]{8,64}$/i.test(sourceKey) ||
          !Number.isInteger(eventTime) || !Number.isFinite(amount) || amount <= 0 ||
          !Number.isInteger(quantity) || quantity < 1 || quantity > 100000 ||
          !itemName || Number.isNaN(eventAt.getTime()) ||
          eventAt.getTime() > Date.now() + 5 * 60000 ||
          eventAt.getTime() < Date.now() - 10 * 86400000) continue;

      const eventType = String(loss?.eventType || "").trim();
      if (!["customs_seizure", "robber_theft"].includes(eventType)) continue;
      const cleanItemName = itemName.slice(0, 100);
      // Trade Log timestamps are relative labels (for example "1h ago"),
      // so the userscript's reconstructed timestamp can move slightly on
      // every scan. sourceKey alone is therefore not a reliable dedupe key.
      // Match the event details and a 36-hour time window before inserting.
      // This also catches duplicate rows already created by earlier scans.
      const duplicateWindow = 36 * 60 * 60 * 1000;
      const existingLoss = await travelSales.findOne({
        playerId,
        status: "loss",
        eventType,
        itemName: cleanItemName,
        quantity,
        loss: Math.round(amount),
        soldAt: {
          $gte: new Date(eventAt.getTime() - duplicateWindow),
          $lte: new Date(eventAt.getTime() + duplicateWindow)
        }
      });
      if (existingLoss) continue;

      const document = {
        playerId, sourceKey, status: "loss", eventType,
        itemName: cleanItemName, quantity, loss: Math.round(amount),
        proceeds: 0, profit: -Math.round(amount), soldAt: eventAt,
        transactionTime: eventTime, sourceVersion: 4, createdAt: new Date()
      };
      const result = await travelSales.updateOne(
        { playerId, sourceKey },
        { $setOnInsert: document },
        { upsert: true }
      );
      if (result.upsertedCount) saved++;
    }
    res.json({ ok: true, received: incoming.length, saved });
  } catch (error) {
    console.error("Travel loss save failed:", error);
    res.status(500).json({ error: "Could not save travel losses" });
  }
});

// Return confirmed realised profit (including recorded losses) and unmatched
// sale proceeds separately.
app.get("/api/travel-profit", requirePriceAccess, async (req, res) => {
  try {
    const dateKey = date => new Date(date).toISOString().slice(0, 10);
    const today = dateKey(new Date());
    const keys = [0, 1, 2].map(offset => {
      const d = new Date(`${today}T12:00:00Z`);
      d.setUTCDate(d.getUTCDate() - offset);
      return dateKey(d);
    });
    const since = new Date(Date.now() - 4 * 86400000);
    // One recent-sales query feeds both the private player summary and the
    // aggregate. The projection deliberately excludes sale keys and other
    // identifying details not needed for these totals.
    const recentRows = await travelSales.find({
      sourceVersion: { $in: [2, 3, 4] },
      soldAt: { $gte: since }
    }, {
      projection: {
        playerId: 1, status: 1, eventType: 1, itemName: 1,
        quantity: 1, loss: 1, profit: 1, proceeds: 1,
        soldAt: 1, sourceVersion: 1
      }
    }).sort({ soldAt: 1 }).toArray();
    const rows = recentRows.filter(row => String(row.playerId) === String(req.priceUser.playerId));

    // Aggregate confirmed realised profit across every participating player.
    // The response contains only totals; no other player's identity or sales are exposed.
    const communityRows = recentRows;

    const communityDeduped = [];
    const recentCommunityLosses = new Map();
    const communityDuplicateWindow = 36 * 60 * 60 * 1000;
    for (const row of communityRows) {
      if (row.status !== "loss" || !["customs_seizure", "robber_theft"].includes(row.eventType)) {
        communityDeduped.push(row);
        continue;
      }
      const signature = [
        String(row.playerId || ""), String(row.eventType || ""),
        String(row.itemName || "").trim().toLowerCase(),
        Number(row.quantity || 0), Number(row.loss || 0)
      ].join("|");
      const timestamp = new Date(row.soldAt).getTime();
      const previous = recentCommunityLosses.get(signature);
      if (previous !== undefined && timestamp - previous <= communityDuplicateWindow) continue;
      recentCommunityLosses.set(signature, timestamp);
      communityDeduped.push(row);
    }
    const communityTotalProfit = communityDeduped
      .filter(row => row.sourceVersion === 2 || row.status === "matched" || row.status === "loss")
      .filter(row => keys.includes(dateKey(new Date(row.soldAt))))
      .reduce((sum, row) => sum + Number(row.profit || 0), 0);

    // Collapse duplicate customs and robber-loss rows in the response as well
    // as preventing new inserts above; relative Trade Log timestamps can drift.
    const dedupedRows = [];
    const recentLosses = new Map();
    const duplicateWindow = 36 * 60 * 60 * 1000;
    for (const row of rows) {
      if (row.status !== "loss" || !["customs_seizure", "robber_theft"].includes(row.eventType)) {
        dedupedRows.push(row);
        continue;
      }
      const signature = [
        String(row.eventType || ""),
        String(row.itemName || "").trim().toLowerCase(),
        Number(row.quantity || 0),
        Number(row.loss || 0)
      ].join("|");
      const timestamp = new Date(row.soldAt).getTime();
      const previous = recentLosses.get(signature);
      if (previous !== undefined && timestamp - previous <= duplicateWindow) continue;
      recentLosses.set(signature, timestamp);
      dedupedRows.push(row);
    }

    const days = keys.map(key => {
      const dayRows = dedupedRows.filter(row => dateKey(new Date(row.soldAt)) === key);
      const confirmed = dayRows.filter(row => row.sourceVersion === 2 || row.status === "matched" || row.status === "loss");
      const pending = dayRows.filter(row => row.status === "pending");
      const losses = dayRows.filter(row => row.status === "loss");
      return {
        date: key,
        profit: confirmed.reduce((sum, row) => sum + Number(row.profit || 0), 0),
        sales: confirmed.filter(row => row.status !== "loss").length,
        proceeds: confirmed.reduce((sum, row) => sum + Number(row.proceeds || 0), 0),
        losses: losses.reduce((sum, row) => sum + Number(row.loss || 0), 0),
        lossEvents: losses.length,
        pendingSales: pending.length,
        pendingProceeds: pending.reduce((sum, row) => sum + Number(row.proceeds || 0), 0)
      };
    });
    res.json({
      ok: true, timeZone: "UTC", days,
      totalProfit: days.reduce((sum, day) => sum + day.profit, 0),
      totalSales: days.reduce((sum, day) => sum + day.sales, 0),
      totalProceeds: days.reduce((sum, day) => sum + day.proceeds, 0),
      totalLosses: days.reduce((sum, day) => sum + day.losses, 0),
      lossEvents: days.reduce((sum, day) => sum + day.lossEvents, 0),
      pendingSales: days.reduce((sum, day) => sum + day.pendingSales, 0),
      pendingProceeds: days.reduce((sum, day) => sum + day.pendingProceeds, 0),
      communityTotalProfit,
      asOf: new Date()
    });
  } catch (error) {
    console.error("Travel profit retrieval failed:", error);
    res.status(500).json({ error: "Could not retrieve travel profit" });
  }
});

// Receive one participating player's travel status. API keys must never be sent here.
// A null travel value clears active travel but preserves the player's last logged location.
app.post("/api/player-status", async (req, res) => {
  try {
    const playerId = String(req.body?.playerId ?? "").trim();
    const travel = req.body?.travel ?? null;
    const lastLocation = req.body?.lastLocation == null ? null : String(req.body.lastLocation).trim().toLowerCase();

    if (!playerId || playerId.length > 80) {
      return res.status(400).json({ error: "A valid playerId is required" });
    }
    if (lastLocation !== null && !/^[a-z0-9_-]{1,80}$/.test(lastLocation)) {
      return res.status(400).json({ error: "Invalid lastLocation" });
    }

    const update = { $set: { playerId, updatedAt: new Date() } };
    if (lastLocation) update.$set.lastLocation = lastLocation;

    let travelling = false;
    let destination = null;
    if (travel !== null) {
      if (!travel || typeof travel !== "object" || Array.isArray(travel)) {
        return res.status(400).json({ error: "travel must be an object or null" });
      }
      const city = String(travel.city ?? "").trim().toLowerCase();
      const state = String(travel.state ?? "").trim().toLowerCase();
      const departed = Number(travel.departed);
      const arrives = Number(travel.arrives);
      const nowSeconds = Math.floor(Date.now() / 1000);
      if (!/^[a-z0-9_-]{1,80}$/.test(city) || !["outbound", "inbound"].includes(state) ||
          !Number.isInteger(departed) || !Number.isInteger(arrives) || arrives <= departed) {
        return res.status(400).json({ error: "Invalid travel data" });
      }
      if (arrives > nowSeconds && departed <= nowSeconds + 300) {
        const homeDestination = String(process.env.HOME_DESTINATION || "greyhaven").trim().toLowerCase();
        destination = state === "inbound" ? homeDestination : city;
        travelling = true;
        // Store the expected arrival in its clock-aligned half-hour window.
        // These arrival fields deliberately survive when active travel is cleared.
        const arrivalWindowStart = Math.floor(arrives / 1800) * 1800;
        Object.assign(update.$set, {
          city: destination,
          travelCity: city,
          state,
          departed,
          arrives,
          arrivalDestination: destination,
          arrivalAt: arrives,
          arrivalWindowStart
        });
      }
    }

    if (!travelling) {
      update.$unset = { city: "", travelCity: "", state: "", departed: "", arrives: "" };
    }
    const reportTime = new Date();
    await playerStatuses.updateOne({ playerId }, update, { upsert: true });
    // Preserve registration independently of the short-lived travel-status record.
    await playerRegistrations.updateOne(
      { playerId },
      {
        $setOnInsert: { playerId, registeredAt: reportTime },
        $set: { lastSeenAt: reportTime }
      },
      { upsert: true }
    );
    res.json({ ok: true, travelling, destination, lastLocation: lastLocation || null });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Could not save player status" });
  }
});

// Return destination counts only; individual player IDs are not exposed.
// Arrival counts use clock-aligned half-hour windows: :00–:29:59 and :30–:59:59.
app.get("/api/player-status", async (req, res) => {
  try {
    const now = new Date();
    const nowSeconds = Math.floor(now.getTime() / 1000);
    const currentWindowStart = Math.floor(nowSeconds / 1800) * 1800;
    const staleBefore = new Date(now.getTime() - 3 * 60 * 1000);

    const presentRows = await playerStatuses.aggregate([
      { $match: { lastLocation: { $type: "string", $ne: "" } } },
      { $group: { _id: "$lastLocation", there: { $sum: 1 } } }
    ]).toArray();

    const travellingRows = await playerStatuses.aggregate([
      {
        $match: {
          state: { $in: ["outbound", "inbound"] },
          arrives: { $gt: nowSeconds },
          departed: { $lte: nowSeconds },
          updatedAt: { $gte: staleBefore }
        }
      },
      { $group: { _id: "$city", travelling: { $sum: 1 } } }
    ]).toArray();

    // One document exists per playerId. Repeated status reports for the same
    // journey therefore update the same arrival record rather than adding counts.
    const arrivalRows = await playerStatuses.aggregate([
      {
        $match: {
          arrivalWindowStart: currentWindowStart,
          arrivalDestination: { $type: "string", $ne: "" }
        }
      },
      { $group: { _id: "$arrivalDestination", arrivals: { $sum: 1 } } }
    ]).toArray();

    const merged = new Map();
    presentRows.forEach(row => merged.set(row._id, {
      destination: row._id, there: row.there, travelling: 0, arrivals: 0
    }));
    travellingRows.forEach(row => {
      const entry = merged.get(row._id) || {
        destination: row._id, there: 0, travelling: 0, arrivals: 0
      };
      entry.travelling = row.travelling;
      merged.set(row._id, entry);
    });
    arrivalRows.forEach(row => {
      const entry = merged.get(row._id) || {
        destination: row._id, there: 0, travelling: 0, arrivals: 0
      };
      entry.arrivals = row.arrivals;
      merged.set(row._id, entry);
    });

    const counts = [...merged.values()].sort((a, b) =>
      a.destination.localeCompare(b.destination)
    );
    const totalThere = counts.reduce((sum, item) => sum + item.there, 0);
    const totalTravelling = counts.reduce((sum, item) => sum + item.travelling, 0);
    const totalArrivals = counts.reduce((sum, item) => sum + item.arrivals, 0);

    res.json({
      ok: true,
      totalThere,
      totalTravelling,
      totalArrivals,
      arrivalWindowStart: currentWindowStart,
      arrivalWindowEnd: currentWindowStart + 1800,
      count: counts.length,
      counts,
      asOf: now
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Could not retrieve player counts" });
  }
});

// Let a player withdraw their report. This does not revoke their local API key.
app.delete("/api/player-status", async (req, res) => {
  try {
    const playerId = String(req.query.playerId ?? "").trim();
    if (!playerId || playerId.length > 80) {
      return res.status(400).json({ error: "A valid playerId query parameter is required" });
    }
    const result = await playerStatuses.deleteOne({ playerId });
    res.json({ ok: true, removed: result.deletedCount > 0 });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Could not remove player status" });
  }
});


// --------------------------------------------------
// FLOCK HOSPITAL WATCH
// --------------------------------------------------

function hospitalProfileUrl(playerId) {
  return `https://playstature.com/index.php?page=profile&id=${encodeURIComponent(playerId)}`;
}

const PLAYER_NAME_CACHE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const PLAYER_PROFILE_FETCH_TIMEOUT_MS = 8000;
const PLAYER_NAME_SELECTOR = "body > div.profile-shell > aside > div.bps-profile > strong";

function decodeProfileHtmlText(value) {
  const named = {
    amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " "
  };
  return String(value || "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, entity) => {
      if (entity[0] === "#") {
        const hex = entity[1]?.toLowerCase() === "x";
        const number = Number.parseInt(entity.slice(hex ? 2 : 1), hex ? 16 : 10);
        return Number.isFinite(number) ? String.fromCodePoint(number) : "";
      }
      return named[entity.toLowerCase()] ?? whole;
    })
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80);
}

function extractStaturePlayerName(html) {
  // Match the exact hierarchy supplied from STATURE's profile page, rather
  // than the first <strong> element (there are several elsewhere on profiles).
  const selectorMatch = String(html || "").match(
    /<body\b[^>]*>\s*<div\b(?=[^>]*\bclass\s*=\s*["'][^"']*\bprofile-shell\b[^"']*["'])[^>]*>\s*<aside\b[^>]*>\s*<div\b(?=[^>]*\bclass\s*=\s*["'][^"']*\bbps-profile\b[^"']*["'])[^>]*>\s*<strong\b[^>]*>([\s\S]*?)<\/strong>/i
  );
  if (!selectorMatch) return null;
  const name = decodeProfileHtmlText(selectorMatch[1]);
  return name || null;
}

async function getVerifiedPlayerName(playerId) {
  const id = String(playerId);
  let lastKnownName = null;
  try {
    const registration = await playerRegistrations.findOne(
      { playerId: id },
      { projection: { _id: 0, playerName: 1, playerNameFetchedAt: 1 } }
    );
    const cachedName = String(registration?.playerName || "").trim();
    lastKnownName = cachedName || null;
    const fetchedAt = registration?.playerNameFetchedAt
      ? new Date(registration.playerNameFetchedAt).getTime()
      : 0;
    if (cachedName && Number.isFinite(fetchedAt) && Date.now() - fetchedAt < PLAYER_NAME_CACHE_MAX_AGE_MS) {
      return cachedName;
    }

    const response = await fetch(hospitalProfileUrl(id), {
      method: "GET",
      redirect: "follow",
      headers: {
        Accept: "text/html,application/xhtml+xml",
        "User-Agent": "Mozilla/5.0 (compatible; FlockPriceTracker/2.7.14)"
      },
      signal: AbortSignal.timeout(PLAYER_PROFILE_FETCH_TIMEOUT_MS)
    });
    if (!response.ok) {
      throw new Error(`STATURE profile returned HTTP ${response.status}`);
    }
    const contentType = String(response.headers.get("content-type") || "").toLowerCase();
    if (contentType && !contentType.includes("text/html") && !contentType.includes("application/xhtml+xml")) {
      throw new Error(`Unexpected STATURE profile content type: ${contentType}`);
    }

    const html = await response.text();
    const playerName = extractStaturePlayerName(html);
    if (!playerName) throw new Error(`Could not find player name using selector: ${PLAYER_NAME_SELECTOR}`);

    await playerRegistrations.updateOne(
      { playerId: id },
      {
        $setOnInsert: { playerId: id, registeredAt: new Date() },
        $set: { playerName, playerNameFetchedAt: new Date() }
      },
      { upsert: true }
    );
    return playerName;
  } catch (error) {
    console.warn(`Could not retrieve STATURE profile name for player ${id}:`, error.message);
    // Keep alerts working even if STATURE blocks or changes its profile page.
    // If a cached name exists but is stale, continue using it until refresh succeeds.
    return lastKnownName;
  }
}

async function sendHospitalDiscordAlert(playerId, orgId, orgName, until) {
  const webhookUrl = process.env.DISCORD_WEBHOOK_URL;
  if (!webhookUrl) return { sent: false, reason: "webhook_not_configured" };

  const playerName = await getVerifiedPlayerName(playerId);
  const safePlayerName = playerName
    ? playerName.replace(/[\\*_`~|]/g, "")
    : null;
  const roleId = String(process.env.DISCORD_ROLE_ID || "").trim();
  const validRoleId = /^\d{17,20}$/.test(roleId);
  const message = [
    validRoleId ? `<@&${roleId}>` : null,
    "🚨 WeeWoo WeeWoo!",
    "[Someone's in the hospital](https://playstature.com/hospital.php)",
    `Organisation: **${String(orgName || `Organisation ${orgId}`).replace(/[\\*_`~|]/g, "")}** (ID: ${orgId})`,
    `Member: **${safePlayerName ? `${safePlayerName} (ID: ${playerId})` : playerId}**`,
    `Estimated release: <t:${until}:R>`,
    "Treatability: **Unknown**"
  ].filter(Boolean).join("\n");

  const response = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      content: message,
      flags: 4,
      allowed_mentions: validRoleId
        ? { parse: [], roles: [roleId] }
        : { parse: [] }
    })
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`Discord webhook returned HTTP ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ""}`);
  }
  return { sent: true, playerName: safePlayerName };
}

// Receive hospital state from a verified Price Tracker session. Raw STATURE API keys are never sent here.
app.post("/api/hospital-status", requirePriceAccess, async (req, res) => {
  try {
    // Identity and organisation come exclusively from the signed verification token.
    const playerId = String(req.priceUser?.playerId ?? "").trim();
    const orgId = String(req.priceUser?.orgId ?? "").trim();
    const orgName = String(req.priceUser?.orgName || `Organisation ${orgId}`);
    const state = String(req.body?.state ?? "").trim().toLowerCase();
    const untilValue = req.body?.until;

    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(playerId)) {
      return res.status(400).json({ error: "A valid verified player identity is required" });
    }
    if (!["hospital", "okay"].includes(state)) {
      return res.status(400).json({ error: "state must be hospital or okay" });
    }

    let until = null;
    if (state === "hospital") {
      until = Number(untilValue);
      if (!Number.isSafeInteger(until) || until <= 0) {
        return res.status(400).json({ error: "A valid hospital release timestamp is required" });
      }
    }

    try {
      await forwardVeterinaryAid("/api/internal/veterinary-aid/report", {
        playerId, orgId, orgName, state, until,
        source: "price-tracker"
      });
    } catch (syncError) {
      // Local reporting remains available during central outages; the next status poll retries.
      console.error("Central Veterinary Aid hospital report sync failed:", syncError.message);
    }

    const now = new Date();
    const existing = await hospitalStatuses.findOne({ playerId });
    const wasHospital = existing?.state === "hospital";
    const startingEpisode = state === "hospital" && !wasHospital;

    if (state === "okay") {
      await hospitalStatuses.updateOne(
        { playerId },
        {
          $set: {
            playerId, orgId, orgName,
            state: "okay", until: null, treatability: "unknown",
            updatedAt: now
          },
          $unset: {
            episodeStartedAt: "",
            notificationSentAt: ""
          }
        },
        { upsert: true }
      );
      if (wasHospital) {
        await veterinaryAidHistory.insertOne({ playerId, orgId, orgName, state: "okay", treatability: "unknown", recordedAt: now });
      }
      return res.json({ ok: true, state: "okay", treatability: "unknown", notified: false });
    }

    const episodeStartedAt = startingEpisode
      ? now
      : (existing?.episodeStartedAt || now);

    await hospitalStatuses.updateOne(
      { playerId },
      {
        $set: {
          playerId, orgId, orgName,
          state: "hospital", until, treatability: "unknown",
          episodeStartedAt, updatedAt: now
        },
      },
      { upsert: true }
    );

    if (startingEpisode) {
      await veterinaryAidHistory.insertOne({ playerId, orgId, orgName, state: "hospital", until, treatability: "unknown", recordedAt: now });
    }

    // Mutes suppress Discord only; monitoring and history continue normally.
    const latest = await hospitalStatuses.findOne({ playerId });
    let notified = Boolean(latest?.notificationSentAt);

    const muted = await veterinaryAidMutes.findOne({
      $or: [{ type: "player", id: playerId }, { type: "organisation", id: orgId }]
    });
    if (!notified && !muted && String(process.env.VETERINARY_AID_SYNC_SECRET || "").length < 32) {
      try {
        const result = await sendHospitalDiscordAlert(playerId, orgId, orgName, until);
        if (result.sent) {
          await hospitalStatuses.updateOne(
            { playerId, state: "hospital" },
            { $set: { notificationSentAt: new Date() } }
          );
          notified = true;
        }
      } catch (discordError) {
        console.error("Hospital Watch Discord notification failed:", discordError.message);
        return res.status(502).json({
          ok: false,
          state: "hospital",
          saved: true,
          notified: false,
          error: "Hospital status saved, but Discord notification failed; it will be retried."
        });
      }
    }

    res.json({
      ok: true,
      state: "hospital",
      until,
      notified,
      muted: Boolean(muted),
      treatability: "unknown",
      notificationConfigured: Boolean(process.env.DISCORD_WEBHOOK_URL)
    });
  } catch (error) {
    console.error("Hospital Watch report failed:", error);
    res.status(500).json({ error: "Could not save hospital status" });
  }
});

// Return only currently reported hospitalised players; stale reports disappear after 3 minutes.
app.get("/api/hospital-status", async (req, res) => {
  try {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const staleBefore = new Date(Date.now() - 3 * 60 * 1000);
    const players = await hospitalStatuses.find({
      state: "hospital",
      until: { $gt: nowSeconds },
      updatedAt: { $gte: staleBefore }
    }, {
      projection: { _id: 0, playerId: 1, until: 1, episodeStartedAt: 1, updatedAt: 1 }
    }).sort({ until: 1 }).limit(200).toArray();

    const registeredNames = await playerRegistrations.find(
      { playerId: { $in: players.map(player => String(player.playerId)) } },
      { projection: { _id: 0, playerId: 1, playerName: 1 } }
    ).toArray();
    const nameMap = new Map(registeredNames.map(row => [String(row.playerId), row.playerName || null]));
    res.json({
      ok: true,
      count: players.length,
      players: players.map(player => ({
        playerId: player.playerId,
        playerName: nameMap.get(String(player.playerId)) || null,
        until: player.until,
        detectedAt: player.episodeStartedAt,
        updatedAt: player.updatedAt,
        profileUrl: hospitalProfileUrl(player.playerId)
      })),
      asOf: new Date()
    });
  } catch (error) {
    console.error("Hospital Watch roster failed:", error);
    res.status(500).json({ error: "Could not retrieve hospital status" });
  }
});


// Server-to-server access management, called only by the authenticated Flock Clock admin panel.
app.get("/api/internal/admin/price-access", async (req, res) => {
  if (!priceTrackerAdminAuthorized(req)) return res.status(401).json({ ok: false, error: "Admin service authentication failed" });
  try {
    const [players, overrides] = await Promise.all([
      playerRegistrations.find({}, { projection: { _id: 0, playerId: 1, playerName: 1, orgId: 1, registeredAt: 1, lastSeenAt: 1 } }).sort({ lastSeenAt: -1 }).toArray(),
      priceAccessOverrides.find({}).toArray()
    ]);
    const orgMap = new Map();
    for (const p of players) {
      const id = String(p.orgId || "unknown");
      if (!orgMap.has(id)) orgMap.set(id, { orgId: id, playerCount: 0, lastSeenAt: null, registeredAt: null });
      const o = orgMap.get(id); o.playerCount++;
      if (p.lastSeenAt && (!o.lastSeenAt || new Date(p.lastSeenAt) > new Date(o.lastSeenAt))) o.lastSeenAt = p.lastSeenAt;
      if (p.registeredAt && (!o.registeredAt || new Date(p.registeredAt) < new Date(o.registeredAt))) o.registeredAt = p.registeredAt;
    }
    const activeOverrides = overrides.filter(x => x.mode !== "temporary" || (x.expiresAt && new Date(x.expiresAt).getTime() > Date.now()));
    const overrideMap = new Map(activeOverrides.map(x => [`${x.type}:${x.id}`, x]));
    const rowsFor = (type, rows) => rows.map(row => {
      const id = String(type === "player" ? row.playerId : row.orgId);
      const override = overrideMap.get(`${type}:${id}`);
      const envBanned = type === "player" ? envPlayerBanned(id) : envOrgBanned(id);
      const mode = override?.mode || (envBanned ? "banned" : "default");
      return { ...row, id, type, mode, source: override ? "admin" : (envBanned ? "environment" : "default"), expiresAt: override?.expiresAt || null, note: override?.note || null };
    });
    res.set("Cache-Control", "no-store");
    res.json({ ok: true, players: rowsFor("player", players), organisations: rowsFor("organisation", [...orgMap.values()]) });
  } catch (error) {
    console.error("Price Tracker admin list failed:", error.message);
    res.status(500).json({ ok: false, error: "Could not load Price Tracker access records" });
  }
});

app.post("/api/internal/admin/price-access", async (req, res) => {
  if (!priceTrackerAdminAuthorized(req)) return res.status(401).json({ ok: false, error: "Admin service authentication failed" });
  try {
    const type = String(req.body?.type || "");
    const id = String(req.body?.id || "").trim();
    const mode = String(req.body?.mode || "");
    const note = String(req.body?.note || "").trim().slice(0, 200);
    if (!["player", "organisation"].includes(type) || !/^\d{1,20}$/.test(id)) return res.status(400).json({ ok: false, error: "Choose a valid player or organisation ID" });
    if (!["banned", "temporary", "permanent", "default"].includes(mode)) return res.status(400).json({ ok: false, error: "Invalid access mode" });
    if (mode === "default") {
      await priceAccessOverrides.deleteOne({ type, id });
      return res.json({ ok: true, type, id, mode: "default" });
    }
    let expiresAt = null;
    if (mode === "temporary") {
      const hours = Number(req.body?.durationHours);
      if (!Number.isFinite(hours) || hours < 1 || hours > 8760) return res.status(400).json({ ok: false, error: "Temporary access must be between 1 and 8760 hours" });
      expiresAt = new Date(Date.now() + hours * 3600000);
    }
    await priceAccessOverrides.updateOne({ type, id }, { $set: { type, id, mode, expiresAt, note, updatedAt: new Date() } }, { upsert: true });
    res.json({ ok: true, type, id, mode, expiresAt });
  } catch (error) {
    console.error("Price Tracker admin update failed:", error.message);
    res.status(500).json({ ok: false, error: "Could not update Price Tracker access" });
  }
});

async function start() {
  tokenSecret();
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGODB_URI environment variable is missing");

  const client = new MongoClient(uri);
  await client.connect();

  db = client.db(process.env.DB_NAME || "stature");
  observations = db.collection("price_observations");
  playerStatuses = db.collection("player_statuses");
  playerRegistrations = db.collection("player_registrations");
  hospitalStatuses = db.collection("hospital_statuses");
  veterinaryAidRegistrations = db.collection("veterinary_aid_registrations");
  veterinaryAidHistory = db.collection("veterinary_aid_history");
  veterinaryAidMutes = db.collection("veterinary_aid_mutes");
  travelSales = db.collection("travel_sales");
  priceAccessOverrides = db.collection("price_access_overrides");

  await observations.createIndex({
    destination: 1,
    item: 1,
    category: 1,
    observedAt: -1
  });
  await observations.createIndex({ itemName: 1, observedAt: -1 });

  await playerStatuses.createIndex({ playerId: 1 }, { unique: true });
  await playerRegistrations.createIndex({ playerId: 1 }, { unique: true });
  await playerRegistrations.createIndex({ registeredAt: 1 });
  await priceAccessOverrides.createIndex({ type: 1, id: 1 }, { unique: true });
  // Backfill players still present in the existing status collection on first deployment.
  // Players who have already aged out of that collection cannot be reconstructed historically.
  for await (const status of playerStatuses.find({}, { projection: { playerId: 1 } })) {
    if (status.playerId == null) continue;
    const playerId = String(status.playerId);
    await playerRegistrations.updateOne(
      { playerId },
      { $setOnInsert: { playerId, registeredAt: new Date() } },
      { upsert: true }
    );
  }
  await hospitalStatuses.createIndex({ playerId: 1 }, { unique: true });
  await veterinaryAidRegistrations.createIndex({ playerId: 1 }, { unique: true });
  await veterinaryAidRegistrations.createIndex({ active: 1, lastSeenAt: -1 });
  await veterinaryAidRegistrations.createIndex({ orgId: 1, playerId: 1 });
  await veterinaryAidHistory.createIndex({ playerId: 1, recordedAt: -1 });
  await veterinaryAidMutes.createIndex({ type: 1, id: 1 }, { unique: true });
  await travelSales.createIndex({ playerId: 1, sourceKey: 1 }, { unique: true });
  await travelSales.createIndex({ playerId: 1, status: 1, eventType: 1, itemName: 1, quantity: 1, loss: 1, soldAt: 1 });
  await travelSales.createIndex({ playerId: 1, soldAt: -1 });
  await travelSales.createIndex({ soldAt: -1, sourceVersion: 1 });
  await hospitalStatuses.createIndex({ state: 1, until: 1, updatedAt: -1 });
  await playerStatuses.createIndex({ city: 1, arrives: 1 });
  // Keep arrival records long enough to cover the full half-hour window.
  // Active-travel counts independently ignore reports older than 3 minutes.
  // MongoDB cannot change a TTL value in place through createIndex, so replace it.
  try {
    await playerStatuses.dropIndex("updatedAt_1");
  } catch (error) {
    if (error.code !== 27 && error.codeName !== "IndexNotFound") throw error;
  }
  await playerStatuses.createIndex(
    { updatedAt: 1 },
    { expireAfterSeconds: 2100 }
  );

  // Backfill usernames for existing registrations without delaying startup.
  // The helper uses a 30-day cache; the delay prevents a burst of profile requests.
  setImmediate(async () => {
    try {
      for await (const row of playerRegistrations.find({}, { projection: { playerId: 1, playerName: 1, playerNameFetchedAt: 1 } })) {
        if (row.playerId == null) continue;
        const fetchedAt = row.playerNameFetchedAt ? new Date(row.playerNameFetchedAt).getTime() : 0;
        const fresh = row.playerName && Number.isFinite(fetchedAt) && Date.now() - fetchedAt < PLAYER_NAME_CACHE_MAX_AGE_MS;
        if (!fresh) {
          await getVerifiedPlayerName(row.playerId);
          await new Promise(resolve => setTimeout(resolve, 500));
        }
      }
      console.log("Player username backfill completed");
    } catch (error) {
      console.error("Player username backfill failed:", error.message);
    }
  });

  const HOST = process.env.HOST || "0.0.0.0";

app.listen(Number(process.env.PORT || PORT), HOST, () => {
    console.log(`STATURE tracker API running on ${HOST}:${process.env.PORT || PORT}`);
  });
}
  
start().catch(error => {
  console.error("Startup failed:", error);
  process.exit(1);
});
