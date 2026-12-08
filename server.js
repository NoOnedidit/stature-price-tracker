const express = require("express");
const cors = require("cors");
const { MongoClient } = require("mongodb");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: "100kb" }));

let db;
let observations;
let playerStatuses;
let hospitalStatuses;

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
app.post("/api/observations", async (req, res) => {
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
app.get("/api/prices", async (req, res) => {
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
app.get("/api/history", async (req, res) => {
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
app.get("/api/extremes", async (req, res) => {
  try {
    const history = await getPriceExtremes();
    res.json({ ok: true, count: history.length, history });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: "Could not retrieve historical extremes" });
  }
});

// Receive one participating player's travel status. API keys must never be sent here.
// A null travel value removes the player's previous active travel report.
app.post("/api/player-status", async (req, res) => {
  try {
    const playerId = String(req.body?.playerId ?? "").trim();
    const travel = req.body?.travel;

    if (!playerId || playerId.length > 80) {
      return res.status(400).json({ error: "A valid playerId is required" });
    }

    if (travel === null || travel === undefined) {
      await playerStatuses.deleteOne({ playerId });
      return res.json({ ok: true, travelling: false, removed: true });
    }

    if (!travel || typeof travel !== "object" || Array.isArray(travel)) {
      return res.status(400).json({ error: "travel must be an object or null" });
    }

    const city = String(travel.city ?? "").trim().toLowerCase();
    const state = String(travel.state ?? "").trim().toLowerCase();
    const departed = Number(travel.departed);
    const arrives = Number(travel.arrives);
    const nowSeconds = Math.floor(Date.now() / 1000);

    if (!/^[a-z0-9_-]{1,80}$/.test(city) ||
        !["outbound", "inbound"].includes(state) ||
        !Number.isInteger(departed) || !Number.isInteger(arrives) ||
        arrives <= departed) {
      return res.status(400).json({ error: "Invalid travel data" });
    }

    // STATURE reports the city being travelled from/to in `travel.city`.
    // Outbound journeys count toward that city. Inbound journeys are returns
    // to the player's home destination, configured with HOME_DESTINATION.
    const homeDestination = String(process.env.HOME_DESTINATION || "greyhaven")
      .trim().toLowerCase();
    const destination = state === "inbound" ? homeDestination : city;

    // Do not count journeys that have already arrived or have not yet departed.
    if (arrives <= nowSeconds || departed > nowSeconds + 300) {
      await playerStatuses.deleteOne({ playerId });
      return res.json({ ok: true, travelling: false, removed: true });
    }

    const updatedAt = new Date();
    await playerStatuses.updateOne(
      { playerId },
      {
        $set: {
          playerId,
          city: destination,
          travelCity: city,
          state,
          departed,
          arrives,
          updatedAt
        }
      },
      { upsert: true }
    );

    res.json({
      ok: true,
      travelling: true,
      destination,
      direction: state,
      updatedAt
    });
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

    const destinations = await playerStatuses.aggregate([
      {
        $match: {
          state: { $in: ["outbound", "inbound"] },
          arrives: { $gt: nowSeconds },
          departed: { $lte: nowSeconds },
          updatedAt: { $gte: staleBefore }
        }
      },
      {
        $group: {
          _id: "$city",
          travelling: { $sum: 1 }
        }
      },
      { $sort: { _id: 1 } }
    ]).toArray();

    const counts = destinations.map(item => ({
      destination: item._id,
      travelling: item.travelling
    }));
    const total = counts.reduce((sum, item) => sum + item.travelling, 0);

    res.json({ ok: true, total, count: counts.length, destinations, counts, asOf: new Date() });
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

  const detectedAt = Math.floor(Date.now() / 1000);
  const embed = {
    title: "🏥 Flock member hospitalised",
    description: `[Player #${playerId}](${hospitalProfileUrl(playerId)}) has entered hospital.`,
    color: 0xD94B4B,
    fields: [
      {
        name: "Estimated release",
        value: `<t:${until}:F> · <t:${until}:R>`,
        inline: false
      },
      {
        name: "Detected",
        value: `<t:${detectedAt}:F>`,
        inline: false
      }
    ],
    footer: { text: "Flock Hospital Watch" }
  };

  const response = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      embeds: [embed],
      allowed_mentions: { parse: [] }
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
  const uri = process.env.MONGODB_URI;
  if (!uri) throw new Error("MONGODB_URI environment variable is missing");

  const client = new MongoClient(uri);
  await client.connect();

  db = client.db(process.env.DB_NAME || "stature");
  observations = db.collection("price_observations");
  playerStatuses = db.collection("player_statuses");
  hospitalStatuses = db.collection("hospital_statuses");

  await observations.createIndex({
    destination: 1,
    item: 1,
    category: 1,
    observedAt: -1
  });
  await observations.createIndex({ itemName: 1, observedAt: -1 });

  await playerStatuses.createIndex({ playerId: 1 }, { unique: true });
  await hospitalStatuses.createIndex({ playerId: 1 }, { unique: true });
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
