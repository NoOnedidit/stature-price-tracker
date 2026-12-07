
const express = require("express");
const cors = require("cors");
const { MongoClient } = require("mongodb");

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: "100kb" }));

let db;
let observations;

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

// Calculate historical price extremes.
async function getPriceExtremes(match = {}, limit = 1000) {
  const keyFields = {
    destination: "$destination",
    item: "$item",
    category: "$category"
  };

  async function findExtreme(field, direction) {
    return observations.aggregate([
      {
        $match: {
          ...match,
          [field]: { $ne: null, $exists: true }
        }
      },
      {
        $sort: {
          [field]: direction,
          observedAt: direction > 0 ? 1 : -1
        }
      },
      {
        $group: {
          _id: keyFields,
          destinationName: { $first: "$destinationName" },
          itemName: { $first: "$itemName" },
          price: { $first: `$${field}` },
          observedAt: { $first: "$observedAt" }
        }
      }
    ]).toArray();
  }

  const [buyLow, buyHigh, sellLow, sellHigh] = await Promise.all([
    findExtreme("buyPrice", 1),
    findExtreme("buyPrice", -1),
    findExtreme("sellPrice", 1),
    findExtreme("sellPrice", -1)
  ]);

  const combined = new Map();

  function addExtremes(rows, field) {
    for (const row of rows) {
      const key = [
        row._id.destination,
        row._id.item,
        row._id.category
      ].join("|");

      if (!combined.has(key)) {
        combined.set(key, {
          destination: row._id.destination,
          item: row._id.item,
          category: row._id.category,
          destinationName: row.destinationName,
          itemName: row.itemName,
          buyLow: null,
          buyHigh: null,
          sellLow: null,
          sellHigh: null
        });
      }

      combined.get(key)[field] = {
        price: row.price,
        observedAt: row.observedAt
      };
    }
  }

  addExtremes(buyLow, "buyLow");
  addExtremes(buyHigh, "buyHigh");
  addExtremes(sellLow, "sellLow");
  addExtremes(sellHigh, "sellHigh");

  let history = [...combined.values()].sort((a, b) =>
    String(a.itemName).localeCompare(String(b.itemName)) ||
    String(a.destinationName).localeCompare(String(b.destinationName))
  );

  if (limit > 0) {
    history = history.slice(0, limit);
  }

  return history;
}

app.get("/", (req, res) => {
  res.json({
    service: "STATURE Price Tracker",
    status: "online"
  });
});

app.get("/health", (req, res) => {
  res.json({ ok: true });
});

// Save observations.
app.post("/api/observations", async (req, res) => {
  try {
    const incoming = req.body.observations;

    if (!Array.isArray(incoming) || incoming.length === 0 || incoming.length > 100) {
      return res.status(400).json({
        error: "Send between 1 and 100 observations"
      });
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

    if (valid.length === 0) {
      return res.status(400).json({ error: "No valid observations" });
    }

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

    res.json({
      ok: true,
      saved: documents.length
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      error: "Could not save observations"
    });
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
          _id: {
            destination: "$destination",
            item: "$item",
            category: "$category"
          },
          observation: { $first: "$$ROOT" }
        }
      },
      { $replaceRoot: { newRoot: "$observation" } },
      { $sort: { destination: 1, item: 1 } },
      { $limit: 1000 }
    ]).toArray();

    res.json({
      ok: true,
      count: prices.length,
      prices
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      error: "Could not retrieve prices"
    });
  }
});

// Historical highs and lows for a searched item.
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

    const history = await getPriceExtremes(match, 1000);

    res.json({
      ok: true,
      count: history.length,
      history
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      error: "Could not retrieve price history"
    });
  }
});

// NEW: Retrieve historical extremes for ALL items and destinations.
app.get("/api/extremes", async (req, res) => {
  try {
    const history = await getPriceExtremes({}, 0);

    res.json({
      ok: true,
      count: history.length,
      history
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({
      error: "Could not retrieve historical extremes"
    });
  }
});

async function start() {
  const uri = process.env.MONGODB_URI;

  if (!uri) {
    throw new Error("MONGODB_URI environment variable is missing");
  }

  const client = new MongoClient(uri);
  await client.connect();

  db = client.db(process.env.DB_NAME || "stature");
  observations = db.collection("price_observations");

  await observations.createIndex({
    destination: 1,
    item: 1,
    category: 1,
    observedAt: -1
  });

  await observations.createIndex({
    itemName: 1,
    observedAt: -1
  });

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`STATURE tracker API running on port ${PORT}`);
  });
}

start().catch(error => {
  console.error("Startup failed:", error);
  process.exit(1);
});
