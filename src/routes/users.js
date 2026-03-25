const express = require("express");
const router = express.Router();
const { pool } = require("../db");


// Lookup user from Azure AD by email (for preview)
router.get("/lookup", async (req, res) => {
  try {
    const { email } = req.query;
    if (!email) {
      return res.status(400).json({ success: false, error: "Email required" });
    }

    // Get token using client credentials
    const params = new URLSearchParams({
      grant_type: "client_credentials",
      client_id: process.env.AZURE_CLIENT_ID,
      client_secret: process.env.AZURE_CLIENT_SECRET,
      scope: "https://graph.microsoft.com/.default"
    });

    const tokenRes = await fetch(
      `https://login.microsoftonline.com/${process.env.AZURE_TENANT_ID}/oauth2/v2.0/token`,
      { method: "POST", body: params }
    );
    const tokenData = await tokenRes.json();

    if (!tokenData.access_token) {
      return res.json({ success: false, error: "Failed to get token" });
    }

    const graphRes = await fetch(
      `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(email)}?$select=displayName,mail,jobTitle,mobilePhone,businessPhones,companyName,department,postalCode,streetAddress,onPremisesExtensionAttributes`,
      { headers: { Authorization: `Bearer ${tokenData.access_token}` } }
    );

    if (!graphRes.ok) {
      return res.json({ success: false, error: "User not found in Azure AD" });
    }

    const user = await graphRes.json();
    res.json({ success: true, user });
  } catch (error) {
    console.error("User lookup error:", error);
    res.json({ success: false, error: error.message });
  }
});

// List users with template info
router.get("/", async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT u.*, t.name as template_name 
      FROM users u 
      LEFT JOIN templates t ON u.assigned_template = t.id 
      ORDER BY u.display_name ASC
    `);
    res.json(result.rows);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get user
router.get("/:id", async (req, res) => {
  try {
    const result = await pool.query("SELECT * FROM users WHERE id = $1", [req.params.id]);
    if (result.rows.length === 0) return res.status(404).json({ error: "User not found" });
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Create user
router.post("/", async (req, res) => {
  try {
    const { email, display_name, title, department, phone, assigned_template, signature_enabled } = req.body;
    const result = await pool.query(
      `INSERT INTO users (email, display_name, title, department, phone, assigned_template, signature_enabled)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
      [email.toLowerCase(), display_name, title, department, phone, assigned_template, signature_enabled !== false]
    );
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update user
router.put("/:id", async (req, res) => {
  try {
    const { email, display_name, title, department, phone, assigned_template, signature_enabled } = req.body;
    const result = await pool.query(
      `UPDATE users SET email = $1, display_name = $2, title = $3, department = $4, 
       phone = $5, assigned_template = $6, signature_enabled = $7, updated_at = NOW()
       WHERE id = $8 RETURNING *`,
      [email.toLowerCase(), display_name, title, department, phone, assigned_template, signature_enabled, req.params.id]
    );
    if (result.rows.length === 0) return res.status(404).json({ error: "User not found" });
    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Delete user
router.delete("/:id", async (req, res) => {
  try {
    await pool.query("DELETE FROM users WHERE id = $1", [req.params.id]);
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
