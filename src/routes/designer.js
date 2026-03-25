const express = require('express');
const router = express.Router();
const { pool } = require('../db');
const { getAvailableFonts, renderSignature, generateQRCode, generateVCard } = require('../services/signature-renderer');

// Get available fonts
router.get('/fonts', (req, res) => {
  try {
    const fonts = getAvailableFonts();
    res.json({ success: true, fonts });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Preview render - generate signature image
router.post('/preview', async (req, res) => {
  try {
    const { design, userData } = req.body;
    
    // Use sample data if not provided
    const sampleUser = userData || {
      displayName: 'Zach Woods',
      firstName: 'Zach',
      lastName: 'Woods',
      jobTitle: 'Real Estate Advisor',
      phone: '714.727.8170',
      email: 'zach@zachwoods.com',
      website: 'ZachWoods.com',
      company: 'Surterre Properties',
      address: '450 Newport Center Drive, Suite 250, Newport Beach, CA 92660',
      dre: 'DRE#02086480'
    };
    
    const imageBuffer = await renderSignature(design, sampleUser);
    
    res.set('Content-Type', 'image/png');
    res.send(imageBuffer);
  } catch (error) {
    console.error('Preview error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Generate QR code for user
router.get('/qrcode/:email', async (req, res) => {
  try {
    const { email } = req.params;
    const { format } = req.query; // 'png' or 'dataurl'
    
    // TODO: Fetch user data from Azure AD or database
    const userData = {
      displayName: 'Sample User',
      email: email,
      phone: '',
      website: '',
      company: 'Surterre Properties'
    };
    
    const vcard = generateVCard(userData);
    const qrDataUrl = await generateQRCode(vcard, { width: 200 });
    
    if (format === 'dataurl') {
      res.json({ success: true, qrcode: qrDataUrl });
    } else {
      // Return as PNG
      const base64Data = qrDataUrl.replace(/^data:image\/png;base64,/, '');
      const buffer = Buffer.from(base64Data, 'base64');
      res.set('Content-Type', 'image/png');
      res.send(buffer);
    }
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Save design
router.post('/designs', async (req, res) => {
  try {
    const { name, html, css, settings } = req.body;
    
    const result = await pool.query(
      `INSERT INTO signature_designs (name, html, css, settings, created_at, updated_at)
       VALUES ($1, $2, $3, $4, NOW(), NOW())
       RETURNING id`,
      [name, html, css, JSON.stringify(settings)]
    );
    
    res.json({ success: true, id: result.rows[0].id });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Get all designs
router.get('/designs', async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT id, name, settings, created_at, updated_at FROM signature_designs ORDER BY updated_at DESC'
    );
    res.json({ success: true, designs: result.rows });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Get design by ID
router.get('/designs/:id', async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query(
      'SELECT * FROM signature_designs WHERE id = $1',
      [id]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Design not found' });
    }
    
    res.json({ success: true, design: result.rows[0] });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});


// Assign design to template
router.post('/templates/:templateId/design', async (req, res) => {
  try {
    const { templateId } = req.params;
    const { designId, useHybrid } = req.body;
    
    await pool.query(
      'UPDATE templates SET design_id = $1, use_hybrid = $2, updated_at = NOW() WHERE id = $3',
      [designId || null, useHybrid || false, templateId]
    );
    
    res.json({ success: true });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Render signature for specific user (called by smtp-filter or for preview)
router.post('/render-user-signature', async (req, res) => {
  try {
    const { designId, userData } = req.body;
    
    // Get design
    const result = await pool.query(
      'SELECT * FROM signature_designs WHERE id = $1',
      [designId]
    );
    
    if (result.rows.length === 0) {
      return res.status(404).json({ success: false, error: 'Design not found' });
    }
    
    const design = result.rows[0];
    const settings = typeof design.settings === 'string' ? JSON.parse(design.settings) : design.settings;
    
    const renderDesign = {
      html: design.html,
      css: design.css,
      width: settings?.width || 400,
      height: settings?.height || 200,
      background: settings?.background || '#ffffff',
      includeQR: settings?.includeQR !== false,
      qrSize: settings?.qrSize || 80
    };
    
    const imageBuffer = await renderSignature(renderDesign, userData);
    
    // Return as base64 for embedding in email
    const base64 = imageBuffer.toString('base64');
    res.json({ 
      success: true, 
      image: base64,
      contentType: 'image/png'
    });
  } catch (error) {
    console.error('Render user signature error:', error);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Get templates with their assigned designs
router.get('/templates-with-designs', async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT t.id, t.name, t.design_id, t.use_hybrid, d.name as design_name
      FROM templates t
      LEFT JOIN signature_designs d ON t.design_id = d.id
      ORDER BY t.name
    `);
    res.json({ success: true, templates: result.rows });
  } catch (error) {
    res.status(500).json({ success: false, error: error.message });
  }
});

// Serve font files for browser preview
router.get('/fonts/:filename', (req, res) => {
  const path = require('path');
  const fs = require('fs');
  const filename = req.params.filename.replace(/[^a-zA-Z0-9._-]/g, '');
  const fontPath = path.join('/opt/signatureai/fonts', filename);
  if (!fs.existsSync(fontPath)) {
    return res.status(404).json({ error: 'Font not found' });
  }
  const ext = path.extname(filename).toLowerCase();
  const contentType = ext === '.otf' ? 'font/otf' : ext === '.woff2' ? 'font/woff2' : ext === '.woff' ? 'font/woff' : 'font/ttf';
  res.setHeader('Content-Type', contentType);
  res.setHeader('Cache-Control', 'public, max-age=31536000');
  res.sendFile(fontPath);
});

module.exports = router;
