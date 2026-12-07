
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

app.get("/", (req, res) => {
  res.json({
    service: "STATURE Price Tracker",
    status: "online"
  });
});

app.get("/health", (req, res) => {
  res.json({ ok: true });
});

// Calculate the median of an array of numbers.
function median(values) {
  if (!values.length) return null;

  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);

  if (sorted.length % 2) {
    return sorted[middle];
  }

  return (sorted[middle - 1] + sorted[middle]) / 2;
}

// Exclude prices more than 50% above or below the median.
function filterReliablePrices(rows, field) {
  const valid = rows.filter(row =>
    Number.isFinite(row[field]) && row[field] >= 0
  );

  if (!valid.length) return [];

  const middle = median(valid.map(row => row[field]));

  if (middle === null || middle === 0) {
    return valid;
  }

  const minimum = middle * 0.5;
  const maximum = middle * 1.5;

  return valid.filter(row =>
    row[field] >= minimum && row[field] <= maximum
  );
}

// Get the lowest and highest reliable historical prices.
function getFieldExtremes(rows, field) {
  const reliable = filterReliablePrices(rows, field);

  if (!reliable.length) {
    return {
      low: null,
      high: null
    };
  }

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
    low: {
      price: lowest[field],
      observedAt: lowest.observedAt
    },
    high: {
      price: highest[field],
      observedAt: highest.observedAt
    }
  };
}

// Build historical extremes, merging duplicate item IDs.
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
                input: {
                  $ifNull: ["$itemName", "$item"]
                }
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

    if (!Array.isArray(incoming) ||
        incoming.length === 0 ||
        incoming.length > 100) {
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
      (item.buyPrice === null ||
        (Number.isFinite(item.buyPrice) && item.buyPrice >= 0)) &&
      (item.sellPrice === null ||
        (Number.isFinite(item.sellPrice) && item.sellPrice >= 0)) &&
      (item.buyPrice !== null || item.sellPrice !== null)
    );

    if (!valid.length) {
      return res.status(400).json({
        error: "No valid observations"
      });
    }

    const documents = valid.map(item => ({
      destination: item.destination,
      destinationName: String(
        item.destinationName || item.destination
      ).slice(0, 100),
      item: item.item,
      itemName: String(
        item.itemName || item.item
      ).slice(0, 100),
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

// All historical extremes in one request.
app.get("/api/extremes", async (req, res) => {
  try {
    const history = await getPriceExtremes();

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
