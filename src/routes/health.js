const express = require("express");
const router = express.Router();
const { pool } = require("../db");
const redis = require("redis");

router.get("/", async (req, res) => {
  const checks = {
    database: "unknown",
    redis: "unknown",
    uptime: process.uptime(),
  };

  try {
    await pool.query("SELECT 1");
    checks.database = "ok";
  } catch (e) {
    checks.database = "error";
  }

  try {
    const client = redis.createClient({ url: process.env.REDIS_URL });
    await client.connect();
    await client.ping();
    await client.quit();
    checks.redis = "ok";
  } catch (e) {
    checks.redis = "error";
  }

  const status = checks.database === "ok" && checks.redis === "ok" ? "healthy" : "degraded";
  res.json({ status, version: "1.0.0", checks });
});

module.exports = router;
