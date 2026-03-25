/**
 * SignatureAI - Mail Processing Routes
 * Handles email signature injection for Exchange
 */

const express = require('express');
const router = express.Router();
const { pool } = require('../db');
const SignatureProcessor = require('../services/signature-processor');
const AzureSync = require('../services/azure-sync');

/**
 * POST /api/mail/process
 * Process an email and add signature
 *
 * Body: { email: string, htmlBody: string, textBody: string, sender: string }
 * Returns: { html: string, text: string, signatureAdded: boolean }
 */
router.post('/process', async (req, res) => {
  try {
    const { sender, htmlBody, textBody, messageId } = req.body;

    if (!sender) {
      return res.status(400).json({ error: 'sender email required' });
    }

    // Find user and their assigned template
    const userResult = await pool.query(`
      SELECT u.*, t.id as template_id, t.html_template, t.text_template, t.name as template_name
      FROM users u
      LEFT JOIN templates t ON u.assigned_template = t.id
      WHERE u.email = $1 AND u.signature_enabled = true
    `, [sender.toLowerCase()]);

    if (userResult.rows.length === 0) {
      return res.json({
        html: htmlBody,
        text: textBody,
        signatureAdded: false,
        reason: 'user not found or signature disabled'
      });
    }

    const user = userResult.rows[0];

    if (!user.template_id) {
      return res.json({
        html: htmlBody,
        text: textBody,
        signatureAdded: false,
        reason: 'no template assigned'
      });
    }

    // Prepare user data for template rendering
    const userData = {
      displayName: user.display_name,
      firstName: user.display_name ? user.display_name.split(' ')[0] : '',
      lastName: user.display_name ? user.display_name.split(' ').slice(1).join(' ') : '',
      email: user.email,
      title: user.title,
      department: user.department,
      phone: user.phone,
      ...user.custom_variables
    };

    // Process HTML
    const htmlResult = SignatureProcessor.processEmail(
      htmlBody,
      { id: user.template_id, html_template: user.html_template },
      userData,
      user.id
    );

    // Process plain text if provided
    let textResult = { text: textBody, signatureAdded: false };
    if (textBody && user.text_template) {
      textResult = SignatureProcessor.processPlainText(
        textBody,
        { text_template: user.text_template },
        userData,
        user.id
      );
    }

    // Log for analytics
    if (htmlResult.signatureAdded) {
      await pool.query(`
        UPDATE users SET emails_processed = emails_processed + 1, last_processed = NOW()
        WHERE id = $1
      `, [user.id]);
    }

    res.json({
      html: htmlResult.html,
      text: textResult.text,
      signatureAdded: htmlResult.signatureAdded,
      reason: htmlResult.reason,
      templateName: user.template_name
    });

  } catch (error) {
    console.error('Mail processing error:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * GET /api/mail/signature/:email
 * Get rendered signature HTML for a user (for Exchange transport rules)
 */
router.get('/signature/:email', async (req, res) => {
  try {
    const email = req.params.email.toLowerCase();

    const result = await pool.query(`
      SELECT u.*, t.html_template, t.text_template
      FROM users u
      LEFT JOIN templates t ON u.assigned_template = t.id
      WHERE u.email = $1 AND u.signature_enabled = true AND t.id IS NOT NULL
    `, [email]);

    if (result.rows.length === 0) {
      return res.status(404).json({ error: 'User not found or no signature assigned' });
    }

    const user = result.rows[0];
    const userData = {
      displayName: user.display_name,
      firstName: user.display_name ? user.display_name.split(' ')[0] : '',
      lastName: user.display_name ? user.display_name.split(' ').slice(1).join(' ') : '',
      email: user.email,
      title: user.title,
      department: user.department,
      phone: user.phone,
      ...user.custom_variables
    };

    // Use SignatureProcessor for consistent placeholder handling
    const html = SignatureProcessor.renderSignature({ html_template: user.html_template }, userData);
    const text = user.text_template ? SignatureProcessor.renderSignature({ html_template: user.text_template }, userData) : null;

    res.json({ html, text, user: userData });

  } catch (error) {
    console.error('Signature fetch error:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * POST /api/mail/sync-users
 * Sync users from Azure AD group
 */
router.post('/sync-users', async (req, res) => {
  try {
    const { users } = req.body;

    if (!users || !Array.isArray(users)) {
      return res.status(400).json({ error: 'users array required' });
    }

    let created = 0, updated = 0;

    for (const user of users) {
      const existing = await pool.query('SELECT id FROM users WHERE email = $1', [user.email.toLowerCase()]);

      if (existing.rows.length > 0) {
        await pool.query(`
          UPDATE users SET display_name = $1, title = $2, department = $3, phone = $4, updated_at = NOW()
          WHERE email = $5
        `, [user.displayName, user.title, user.department, user.phone, user.email.toLowerCase()]);
        updated++;
      } else {
        await pool.query(`
          INSERT INTO users (email, display_name, title, department, phone)
          VALUES ($1, $2, $3, $4, $5)
        `, [user.email.toLowerCase(), user.displayName, user.title, user.department, user.phone]);
        created++;
      }
    }

    res.json({ success: true, created, updated, total: users.length });

  } catch (error) {
    console.error('User sync error:', error);
    res.status(500).json({ error: error.message });
  }
});

/**
 * POST /api/mail/sync-group
 * Sync users from an Azure AD group
 */
router.post('/sync-group', async (req, res) => {
  try {
    const { groupName } = req.body;

    if (!groupName) {
      return res.status(400).json({ error: 'groupName required' });
    }

    const azureSync = new AzureSync();
    const result = await azureSync.syncGroup(groupName, pool);

    res.json(result);

  } catch (error) {
    console.error('Group sync error:', error);
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
