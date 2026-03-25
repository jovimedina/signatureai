const express = require("express");
const router = express.Router();
const { pool } = require("../db");

// List all rules
router.get("/", async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT r.*, t.name as template_name 
      FROM rules r 
      LEFT JOIN templates t ON (r.actions->>'template_id')::uuid = t.id
      ORDER BY r.priority DESC
    `);
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get single rule
router.get("/:id", async (req, res) => {
  try {
    const result = await pool.query("SELECT * FROM rules WHERE id = $1", [req.params.id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Rule not found" });
    }
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create rule
router.post("/", async (req, res) => {
  try {
    const { name, priority, enabled, conditions, actions } = req.body;
    
    const result = await pool.query(
      `INSERT INTO rules (name, priority, enabled, conditions, actions)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [name, priority || 0, enabled !== false, JSON.stringify(conditions), JSON.stringify(actions)]
    );
    
    res.status(201).json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update rule
router.put("/:id", async (req, res) => {
  try {
    const { name, priority, enabled, conditions, actions } = req.body;
    
    const result = await pool.query(
      `UPDATE rules SET name = $1, priority = $2, enabled = $3, conditions = $4, actions = $5, updated_at = NOW()
       WHERE id = $6 RETURNING *`,
      [name, priority, enabled, JSON.stringify(conditions), JSON.stringify(actions), req.params.id]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Rule not found" });
    }
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Delete rule
router.delete("/:id", async (req, res) => {
  try {
    await pool.query("DELETE FROM rules WHERE id = $1", [req.params.id]);
    res.status(204).send();
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Toggle rule enabled/disabled
router.patch("/:id/toggle", async (req, res) => {
  try {
    const result = await pool.query(
      "UPDATE rules SET enabled = NOT enabled, updated_at = NOW() WHERE id = $1 RETURNING *",
      [req.params.id]
    );
    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Rule not found" });
    }
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
