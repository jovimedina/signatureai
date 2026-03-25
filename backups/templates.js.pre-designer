const express = require("express");
const router = express.Router();
const { pool } = require("../db");
const crypto = require("crypto");
const Handlebars = require("handlebars");

// List templates
router.get("/", async (req, res) => {
  try {
    const { page = 1, limit = 20, status, search } = req.query;
    const offset = (page - 1) * limit;
    
    let query = "SELECT * FROM templates WHERE 1=1";
    const params = [];
    
    if (status) {
      params.push(status);
      query += ` AND status = $${params.length}`;
    }
    if (search) {
      params.push(`%${search}%`);
      query += ` AND (name ILIKE $${params.length} OR description ILIKE $${params.length})`;
    }
    
    query += ` ORDER BY updated_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    params.push(limit, offset);
    
    const result = await pool.query(query, params);
    const countResult = await pool.query("SELECT COUNT(*) FROM templates");
    
    res.json({
      data: result.rows,
      pagination: {
        page: parseInt(page),
        limit: parseInt(limit),
        total: parseInt(countResult.rows[0].count),
        pages: Math.ceil(countResult.rows[0].count / limit)
      }
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get template
router.get("/:id", async (req, res) => {
  try {
    const result = await pool.query("SELECT * FROM templates WHERE id = $1", [req.params.id]);
    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Template not found" });
    }
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create template
router.post("/", async (req, res) => {
  try {
    const { name, description, html_template, text_template, variables, conditions } = req.body;
    const fingerprint = crypto.createHash("sha256").update(html_template).digest("hex").slice(0, 16);
    
    const result = await pool.query(
      `INSERT INTO templates (name, description, html_template, text_template, variables, conditions, fingerprint, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
      [name, description, html_template, text_template, JSON.stringify(variables || []), JSON.stringify(conditions || []), fingerprint, req.session?.user?.email]
    );
    
    res.status(201).json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update template
router.put("/:id", async (req, res) => {
  try {
    const { name, description, html_template, text_template, variables, conditions, status } = req.body;
    const fingerprint = crypto.createHash("sha256").update(html_template).digest("hex").slice(0, 16);
    
    const result = await pool.query(
      `UPDATE templates SET name = $1, description = $2, html_template = $3, text_template = $4, 
       variables = $5, conditions = $6, fingerprint = $7, status = $8, version = version + 1, updated_at = NOW()
       WHERE id = $9 RETURNING *`,
      [name, description, html_template, text_template, JSON.stringify(variables || []), JSON.stringify(conditions || []), fingerprint, status, req.params.id]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ error: "Template not found" });
    }
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Delete template
router.delete("/:id", async (req, res) => {
  try {
    await pool.query("DELETE FROM templates WHERE id = $1", [req.params.id]);
    res.status(204).send();
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Preview template
router.post("/:id/preview", async (req, res) => {
  try {
    const templateResult = await pool.query("SELECT * FROM templates WHERE id = $1", [req.params.id]);
    if (templateResult.rows.length === 0) {
      return res.status(404).json({ error: "Template not found" });
    }
    
    const template = templateResult.rows[0];
    const { userData = {}, recipientData = {} } = req.body;
    
    const htmlCompiled = Handlebars.compile(template.html_template);
    const textCompiled = template.text_template ? Handlebars.compile(template.text_template) : null;
    
    const data = { ...userData, ...recipientData };
    
    res.json({
      html: htmlCompiled(data),
      text: textCompiled ? textCompiled(data) : null
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
