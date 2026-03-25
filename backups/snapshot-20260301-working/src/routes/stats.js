const express = require("express");
const router = express.Router();
const { pool } = require("../db");

// Get dashboard stats
router.get("/", async (req, res) => {
  try {
    const todayTotal = await pool.query(
      "SELECT COUNT(*) as total FROM processing_logs WHERE timestamp::date = CURRENT_DATE"
    );
    const todaySignatures = await pool.query(
      "SELECT COUNT(*) as total FROM processing_logs WHERE timestamp::date = CURRENT_DATE AND action = 'signature_added'"
    );
    const todaySkipped = await pool.query(
      "SELECT COUNT(*) as total FROM processing_logs WHERE timestamp::date = CURRENT_DATE AND action = 'passthrough'"
    );
    const todayErrors = await pool.query(
      "SELECT COUNT(*) as total FROM processing_logs WHERE timestamp::date = CURRENT_DATE AND action = 'error'"
    );
    const templatesResult = await pool.query(
      "SELECT COUNT(*) as total, COUNT(*) FILTER (WHERE status = 'active') as active FROM templates"
    );
    const usersResult = await pool.query(
      "SELECT COUNT(*) as total, COUNT(*) FILTER (WHERE signature_enabled = true) as active FROM users"
    );
    const rulesResult = await pool.query(
      "SELECT COUNT(*) as total, COUNT(*) FILTER (WHERE enabled = true) as active FROM rules"
    );
    
    res.json({
      processed_today: parseInt(todayTotal.rows[0].total) || 0,
      signatures_added_today: parseInt(todaySignatures.rows[0].total) || 0,
      skipped_today: parseInt(todaySkipped.rows[0].total) || 0,
      errors_today: parseInt(todayErrors.rows[0].total) || 0,
      templates: {
        total: parseInt(templatesResult.rows[0].total) || 0,
        active: parseInt(templatesResult.rows[0].active) || 0
      },
      users: {
        total: parseInt(usersResult.rows[0].total) || 0,
        active: parseInt(usersResult.rows[0].active) || 0
      },
      rules: {
        total: parseInt(rulesResult.rows[0].total) || 0,
        active: parseInt(rulesResult.rows[0].active) || 0
      }
    });
  } catch (error) {
    console.error("Stats error:", error);
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
