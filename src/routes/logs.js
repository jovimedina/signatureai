const express = require("express");
const router = express.Router();
const { pool } = require("../db");

// Get log statistics for today - must be before the catch-all route
router.get("/stats", async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT 
        COUNT(*) as total,
        COUNT(*) FILTER (WHERE action = 'signature_added') as signed,
        COUNT(*) FILTER (WHERE action IN ('skipped', 'passthrough')) as skipped,
        COUNT(*) FILTER (WHERE status = 'error' OR action = 'error') as errors
      FROM processing_logs 
      WHERE timestamp::date = CURRENT_DATE
    `);
    
    res.json({
      total: parseInt(result.rows[0].total) || 0,
      signed: parseInt(result.rows[0].signed) || 0,
      skipped: parseInt(result.rows[0].skipped) || 0,
      errors: parseInt(result.rows[0].errors) || 0
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Get processing logs
router.get("/", async (req, res) => {
  try {
    const { page = 1, limit = 50, sender, recipient, status, startDate, endDate } = req.query;
    const offset = (page - 1) * limit;
    
    let query = "SELECT * FROM processing_logs WHERE 1=1";
    const params = [];
    
    if (sender) {
      params.push(`%${sender}%`);
      query += ` AND sender_email ILIKE $${params.length}`;
    }
    if (recipient) {
      params.push(`%${recipient}%`);
      query += ` AND recipient_email ILIKE $${params.length}`;
    }
    if (status) {
      params.push(status);
      query += ` AND status = $${params.length}`;
    }
    if (startDate) {
      params.push(startDate);
      query += ` AND timestamp >= $${params.length}`;
    }
    if (endDate) {
      params.push(endDate);
      query += ` AND timestamp <= $${params.length}`;
    }
    
    const countQuery = query.replace("SELECT *", "SELECT COUNT(*)");
    query += ` ORDER BY timestamp DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    params.push(limit, offset);
    
    const result = await pool.query(query, params);
    const countResult = await pool.query(countQuery, params.slice(0, -2));
    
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

// Export logs
router.get("/export", async (req, res) => {
  try {
    const { startDate, endDate, format = "csv" } = req.query;
    
    let query = "SELECT * FROM processing_logs";
    const params = [];
    
    if (startDate && endDate) {
      query += " WHERE timestamp BETWEEN $1 AND $2";
      params.push(startDate, endDate);
    }
    query += " ORDER BY timestamp DESC";
    
    const result = await pool.query(query, params);
    
    if (format === "csv") {
      const headers = "Timestamp,Sender,Recipient,Subject,Action,Template,Status,Message\n";
      const csv = result.rows.map(row => 
        `"${row.timestamp}","${row.sender_email || ''}","${row.recipient_email || ''}","${(row.subject || '').replace(/"/g, '""')}","${row.action || ''}","${row.template_used || ''}","${row.status || ''}","${(row.message || '').replace(/"/g, '""')}"`
      ).join("\n");
      
      res.set("Content-Type", "text/csv");
      res.set("Content-Disposition", "attachment; filename=signatureai-logs.csv");
      res.send(headers + csv);
    } else {
      res.json(result.rows);
    }
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
