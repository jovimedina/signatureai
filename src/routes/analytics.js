const express = require("express");
const router = express.Router();
const { pool } = require("../db");

// Tracking pixel (1x1 transparent GIF)
const PIXEL = Buffer.from("R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7", "base64");

// Track impression (public endpoint)
router.get("/track/impression/:templateId/:userId", async (req, res) => {
  try {
    const { templateId, userId } = req.params;
    const recipientDomain = req.query.d || "unknown";
    const emailClient = req.get("User-Agent") || "unknown";
    
    await pool.query(
      "INSERT INTO analytics_impressions (template_id, user_id, recipient_domain, email_client) VALUES ($1, $2, $3, $4)",
      [templateId, userId, recipientDomain, emailClient]
    );
  } catch (e) {
    console.error("Impression tracking error:", e);
  }
  
  res.set("Content-Type", "image/gif");
  res.set("Cache-Control", "no-store, no-cache, must-revalidate");
  res.send(PIXEL);
});

// Track click (redirect)
router.get("/track/click/:templateId/:userId", async (req, res) => {
  try {
    const { templateId, userId } = req.params;
    const { url, d: recipientDomain = "unknown" } = req.query;
    
    if (!url) {
      return res.status(400).send("Missing URL");
    }
    
    await pool.query(
      "INSERT INTO analytics_clicks (template_id, user_id, link_url, recipient_domain) VALUES ($1, $2, $3, $4)",
      [templateId, userId, url, recipientDomain]
    );
    
    res.redirect(url);
  } catch (e) {
    console.error("Click tracking error:", e);
    res.redirect(req.query.url || "/");
  }
});

// Get impressions
router.get("/impressions", async (req, res) => {
  try {
    const { startDate, endDate, groupBy = "day", templateId, userId } = req.query;
    
    if (!startDate || !endDate) {
      return res.status(400).json({ error: "startDate and endDate required" });
    }
    
    let dateFormat;
    switch (groupBy) {
      case "week": dateFormat = "YYYY-WW"; break;
      case "month": dateFormat = "YYYY-MM"; break;
      default: dateFormat = "YYYY-MM-DD";
    }
    
    let query = `
      SELECT TO_CHAR(created_at, '${dateFormat}') as date, 
             COUNT(*) as impressions,
             COUNT(DISTINCT recipient_domain) as unique_domains
      FROM analytics_impressions 
      WHERE created_at BETWEEN $1 AND $2
    `;
    const params = [startDate, endDate];
    
    if (templateId) {
      params.push(templateId);
      query += ` AND template_id = $${params.length}`;
    }
    if (userId) {
      params.push(userId);
      query += ` AND user_id = $${params.length}`;
    }
    
    query += ` GROUP BY TO_CHAR(created_at, '${dateFormat}') ORDER BY date`;
    
    const result = await pool.query(query, params);
    const totalResult = await pool.query(
      "SELECT COUNT(*) as total, COUNT(DISTINCT recipient_domain) as unique_domains FROM analytics_impressions WHERE created_at BETWEEN $1 AND $2",
      [startDate, endDate]
    );
    
    res.json({
      total: parseInt(totalResult.rows[0].total),
      unique: parseInt(totalResult.rows[0].unique_domains),
      data: result.rows
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get clicks
router.get("/clicks", async (req, res) => {
  try {
    const { startDate, endDate, templateId, userId } = req.query;
    
    if (!startDate || !endDate) {
      return res.status(400).json({ error: "startDate and endDate required" });
    }
    
    let query = `
      SELECT DATE(created_at) as date, COUNT(*) as clicks
      FROM analytics_clicks 
      WHERE created_at BETWEEN $1 AND $2
    `;
    const params = [startDate, endDate];
    
    if (templateId) {
      params.push(templateId);
      query += ` AND template_id = $${params.length}`;
    }
    if (userId) {
      params.push(userId);
      query += ` AND user_id = $${params.length}`;
    }
    
    query += ` GROUP BY DATE(created_at) ORDER BY date`;
    
    const result = await pool.query(query, params);
    
    const topLinksResult = await pool.query(`
      SELECT link_url as url, COUNT(*) as clicks
      FROM analytics_clicks 
      WHERE created_at BETWEEN $1 AND $2
      GROUP BY link_url ORDER BY clicks DESC LIMIT 10
    `, [startDate, endDate]);
    
    const totalResult = await pool.query(
      "SELECT COUNT(*) as total FROM analytics_clicks WHERE created_at BETWEEN $1 AND $2",
      [startDate, endDate]
    );
    
    res.json({
      total: parseInt(totalResult.rows[0].total),
      data: result.rows,
      topLinks: topLinksResult.rows
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get report
router.get("/report", async (req, res) => {
  try {
    const { startDate, endDate } = req.query;
    
    const start = startDate || new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString();
    const end = endDate || new Date().toISOString();
    
    const impressionsResult = await pool.query(
      "SELECT COUNT(*) as total FROM analytics_impressions WHERE created_at BETWEEN $1 AND $2",
      [start, end]
    );
    
    const clicksResult = await pool.query(
      "SELECT COUNT(*) as total FROM analytics_clicks WHERE created_at BETWEEN $1 AND $2",
      [start, end]
    );
    
    const byTemplateResult = await pool.query(`
      SELECT t.id as template_id, t.name as template_name,
             COUNT(DISTINCT i.id) as impressions,
             COUNT(DISTINCT c.id) as clicks
      FROM templates t
      LEFT JOIN analytics_impressions i ON t.id = i.template_id AND i.created_at BETWEEN $1 AND $2
      LEFT JOIN analytics_clicks c ON t.id = c.template_id AND c.created_at BETWEEN $1 AND $2
      GROUP BY t.id, t.name
    `, [start, end]);
    
    const impressions = parseInt(impressionsResult.rows[0].total);
    const clicks = parseInt(clicksResult.rows[0].total);
    
    res.json({
      period: { start, end },
      summary: {
        impressions,
        clicks,
        clickRate: impressions > 0 ? ((clicks / impressions) * 100).toFixed(2) : 0
      },
      byTemplate: byTemplateResult.rows
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
