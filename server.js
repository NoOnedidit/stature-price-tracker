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
let hospitalStatuses;
let travelSales;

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

function isPlayerBanned(playerId) {
  return parseIdSet(process.env.BAN_PLAYER_IDS).has(String(playerId));
}

function isOrgBanned(orgId) {
  const bannedOrgs = parseIdSet(process.env.BAN_ORG_IDS === undefined ? "23" : process.env.BAN_ORG_IDS);
  return bannedOrgs.has(String(orgId));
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

// A Price Tracker token is short-lived and scoped to the verified player/org.
async function requirePriceAccess(req, res, next) {
  try {
    const header = String(req.headers.authorization || "");
    const token = header.startsWith("Bearer ") ? header.slice(7) : "";
    const claims = verifyAccessToken(token);
    if (!claims) return res.status(401).json({ error: "Price Tracker access token missing or expired. Re-register your STATURE API key." });
    if (isPlayerBanned(claims.playerId)) {
      return res.status(403).json({ code: "PLAYER_BANNED", error: PLAYER_BANNED_MESSAGE });
    }
    if (isOrgBanned(claims.orgId)) {
      return res.status(403).json({ code: "ORG_BANNED", error: ORG_BANNED_MESSAGE });
    }
    req.priceUser = claims;
    next();
  } catch (error) {
    console.error("Price access check failed:", error.message);
    res.status(500).json({ error: "Could not verify Price Tracker access" });
  }
}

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
    if (playerId === undefined || playerId === null || String(playerId).trim() === "") {
      return res.status(403).json({ error: "Could not identify the player who owns this API key" });
    }
    if (orgId === undefined || orgId === null || String(orgId).trim() === "") {
      return res.status(403).json({ error: "Could not verify your organisation. Ensure your key has org:basic permission." });
    }
    if (isPlayerBanned(playerId)) {
      return res.status(403).json({ code: "PLAYER_BANNED", error: PLAYER_BANNED_MESSAGE });
    }
    if (isOrgBanned(orgId)) {
      return res.status(403).json({ code: "ORG_BANNED", error: ORG_BANNED_MESSAGE });
    }
    const now = Math.floor(Date.now() / 1000);
    const token = signAccessToken({
      playerId: String(playerId),
      orgId: String(orgId),
      iat: now,
      exp: now + ACCESS_TOKEN_TTL_SECONDS,
      scope: "price-tracker"
    });
    res.json({ ok: true, token, playerId: String(playerId), orgId: String(orgId), expiresAt: now + ACCESS_TOKEN_TTL_SECONDS });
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

// Return confirmed realised profit and unmatched sale proceeds separately.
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
    const rows = await travelSales.find({
      playerId: String(req.priceUser.playerId),
      sourceVersion: { $in: [2, 3] },
      soldAt: { $gte: since }
    }).sort({ soldAt: 1 }).toArray();

    const days = keys.map(key => {
      const dayRows = rows.filter(row => dateKey(new Date(row.soldAt)) === key);
      const confirmed = dayRows.filter(row => row.sourceVersion === 2 || row.status === "matched");
      const pending = dayRows.filter(row => row.status === "pending");
      return {
        date: key,
        profit: confirmed.reduce((sum, row) => sum + Number(row.profit || 0), 0),
        sales: confirmed.length,
        proceeds: confirmed.reduce((sum, row) => sum + Number(row.proceeds || 0), 0),
        pendingSales: pending.length,
        pendingProceeds: pending.reduce((sum, row) => sum + Number(row.proceeds || 0), 0)
      };
    });
    res.json({
      ok: true, timeZone: "UTC", days,
      totalProfit: days.reduce((sum, day) => sum + day.profit, 0),
      totalSales: days.reduce((sum, day) => sum + day.sales, 0),
      totalProceeds: days.reduce((sum, day) => sum + day.proceeds, 0),
      pendingSales: days.reduce((sum, day) => sum + day.pendingSales, 0),
      pendingProceeds: days.reduce((sum, day) => sum + day.pendingProceeds, 0),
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
      const nowSeconds = Math.floor(Daigh: sell.high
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

// Return confirmed realised profit and unmatched sale proceeds separately.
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
    const rows = await travelSales.find({
      playerId: String(req.priceUser.playerId),
      sourceVersion: { $in: [2, 3] },
      soldAt: { $gte: since }
    }).sort({ soldAt: 1 }).toArray();

    const days = keys.map(key => {
      const dayRows = rows.filter(row => dateKey(new Date(row.soldAt)) === key);
      const confirmed = dayRows.filter(row => row.sourceVersion === 2 || row.status === "matched");
      const pending = dayRows.filter(row => row.status === "pending");
      return {
        date: key,
        profit: confirmed.reduce((sum, row) => sum + Number(row.profit || 0), 0),
        sales: confirmed.length,
        proceeds: confirmed.reduce((sum, row) => sum + Number(row.proceeds || 0), 0),
        pendingSales: pending.length,
        pendingProceeds: pending.reduce((sum, row) => sum + Number(row.proceeds || 0), 0)
      };
    });
    res.json({
      ok: true, timeZone: "UTC", days,
      totalProfit: days.reduce((sum, day) => sum + day.profit, 0),
      totalSales: days.reduce((sum, day) => sum + day.sales, 0),
      totalProceeds: days.reduce((sum, day) => sum + day.proceeds, 0),
      pendingSales: days.reduce((sum, day) => sum + day.pendingSales, 0),
      pendingProceeds: days.reduce((sum, day) => sum + day.pendingProceeds, 0),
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
        Object.assign(update.$set, { city: destination, travelCity: city, state, departed, arrives });
      }
    }

    if (!travelling) {
      update.$unset = { city: "", travelCity: "", state: "", departed: "", arrives: "" };
    }
    await playerStatuses.updateOne({ playerId }, update, { upsert: true });
    res.json({ ok: true, travelling, destination, lastLocation: lastLocation || null });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Could not save player status" });
  }
});

// Return destination counts only; individual player IDs are not exposed.
app.get("/api/player-status", async (req, res) => {
  try {
    const nowSeconds = Math.floor(Date.now() / 1000);
    const staleBefore = new Date(Date.now() - 3 * 60 * 1000);
    const presentRows = await playerStatuses.aggregate([
      { $match: { lastLocation: { $type: "string", $ne: "" } } },
      { $group: { _id: "$lastLocation", there: { $sum: 1 } } }
    ]).toArray();
    const travellingRows = await playerStatuses.aggregate([
      { $match: { state: { $in: ["outbound", "inbound"] }, arrives: { $gt: nowSeconds },
        departed: { $lte: nowSeconds }, updatedAt: { $gte: staleBefore } } },
      { $group: { _id: "$city", travelling: { $sum: 1 } } }
    ]).toArray();
    const merged = new Map();
    presentRows.forEach(row => merged.set(row._id, { destination: row._id, there: row.there, travelling: 0 }));
    travellingRows.forEach(row => {
      const entry = merged.get(row._id) || { destination: row._id, there: 0, travelling: 0 };
      entry.travelling = row.travelling;
      merged.set(row._id, entry);
    });
    const counts = [...merged.values()].sort((a, b) => a.destination.localeCompare(b.destination));
    const totalThere = counts.reduce((sum, item) => sum + item.there, 0);
    const totalTravelling = counts.reduce((sum, item) => sum + item.travelling, 0);
    res.json({ ok: true, totalThere, totalTravelling, count: counts.length, counts, asOf: new Date() });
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

async function sendHospitalDiscordAlert(playerId, until) {
  const webhookUrl = process.env.DISCORD_WEBHOOK_URL;
  if (!webhookUrl) return { sent: false, reason: "webhook_not_configured" };

  const roleId = String(process.env.DISCORD_ROLE_ID || "").trim();
  const validRoleId = /^\d{17,20}$/.test(roleId);
  const message = [
    validRoleId ? `<@&${roleId}>` : null,
    "🚨 WeeWoo WeeWoo!",
    "[Someone's in the hospital](https://playstature.com/hospital.php)",
    `Estimated release: <t:${until}:R>`
  ].filter(Boolean).join("\n");

  const response = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      content: message,
      allowed_mentions: validRoleId
        ? { parse: [], roles: [roleId] }
        : { parse: [] }
    })
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => "");
    throw new Error(`Discord webhook returned HTTP ${response.status}${detail ? `: ${detail.slice(0, 200)}` : ""}`);
  }
  return { sent: true };
}

// Receive a participating player's own hospital state. API keys must never be sent here.
// The client verifies that the key belongs to a member of The Flock before reporting.
app.post("/api/hospital-status", async (req, res) => {
  try {
    const playerId = String(req.body?.playerId ?? "").trim();
    const state = String(req.body?.state ?? "").trim().toLowerCase();
    const untilValue = req.body?.until;

    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(playerId)) {
      return res.status(400).json({ error: "A valid playerId is required" });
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

    const now = new Date();
    const existing = await hospitalStatuses.findOne({ playerId });
    const wasHospital = existing?.state === "hospital";
    const startingEpisode = state === "hospital" && !wasHospital;

    if (state === "okay") {
      await hospitalStatuses.updateOne(
        { playerId },
        {
          $set: {
            playerId,
            state: "okay",
            until: null,
            updatedAt: now
          },
          $unset: {
            episodeStartedAt: "",
            notificationSentAt: ""
          }
        },
        { upsert: true }
      );
      return res.json({ ok: true, state: "okay", notified: false });
    }

    const episodeStartedAt = startingEpisode
      ? now
      : (existing?.episodeStartedAt || now);

    await hospitalStatuses.updateOne(
      { playerId },
      {
        $set: {
          playerId,
          state: "hospital",
          until,
          episodeStartedAt,
          updatedAt: now
        },
      },
      { upsert: true }
    );

    // Send only once per continuous hospital episode. If Discord is unavailable,
    // notificationSentAt remains unset and the next client report retries it.
    const latest = await hospitalStatuses.findOne({ playerId });
    let notified = Boolean(latest?.notificationSentAt);

    if (!notified) {
      try {
        const result = await sendHospitalDiscordAlert(playerId, until);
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

    res.json({
      ok: true,
      count: players.length,
      players: players.map(player => ({
        playerId: player.playerId,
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

async function start() {
  tokenSecret();
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGODB_URI environment variable is missing");

  const client = new MongoClient(uri);
  await client.connect();

  db = client.db(process.env.DB_NAME || "stature");
  observations = db.collection("price_observations");
  playerStatuses = db.collection("player_statuses");
  hospitalStatuses = db.collection("hospital_statuses");
  travelSales = db.collection("travel_sales");

  await observations.createIndex({
    destination: 1,
    item: 1,
    category: 1,
    observedAt: -1
  });
  await observations.createIndex({ itemName: 1, observedAt: -1 });

  await playerStatuses.createIndex({ playerId: 1 }, { unique: true });
  await hospitalStatuses.createIndex({ playerId: 1 }, { unique: true });
  await travelSales.createIndex({ playerId: 1, sourceKey: 1 }, { unique: true });
  await travelSales.createIndex({ playerId: 1, soldAt: -1 });
  await hospitalStatuses.createIndex({ state: 1, until: 1, updatedAt: -1 });
  await playerStatuses.createIndex({ city: 1, arrives: 1 });
  await playerStatuses.createIndex(
    { updatedAt: 1 },
    { expireAfterSeconds: 180 }
  );

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`STATURE tracker API running on port ${PORT}`);
  });
}

start().catch(error => {
  console.error("Startup failed:", error);
  process.exit(1);
});
