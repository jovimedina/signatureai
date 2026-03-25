const puppeteer = require('puppeteer');
const QRCode = require('qrcode');
const path = require('path');
const fs = require('fs');

const FONTS_DIR = '/opt/signatureai/fonts';

// Get available fonts
function getAvailableFonts() {
  const fonts = [];
  const files = fs.readdirSync(FONTS_DIR);
  
  for (const file of files) {
    if (file.endsWith('.otf') || file.endsWith('.ttf') || file.endsWith('.woff')) {
      const name = file.replace(/\.(otf|ttf|woff)$/, '').replace(/_/g, ' ');
      fonts.push({
        name,
        file,
        path: path.join(FONTS_DIR, file)
      });
    }
  }
  return fonts;
}

// Generate QR code as data URL
async function generateQRCode(data, options = {}) {
  const defaults = {
    width: 100,
    margin: 1,
    color: {
      dark: '#000000',
      light: '#ffffff'
    }
  };
  
  const opts = { ...defaults, ...options };
  return await QRCode.toDataURL(data, opts);
}

// Generate vCard string
function generateVCard(user) {
  return `BEGIN:VCARD
VERSION:3.0
N:${user.lastName || ''};${user.firstName || ''}
FN:${user.displayName || ''}
TITLE:${user.jobTitle || ''}
TEL:${user.phone || ''}
EMAIL:${user.email || ''}
URL:${user.website || ''}
ORG:${user.company || ''}
ADR:;;${user.address || ''}
END:VCARD`;
}

// Render signature as PNG
async function renderSignature(design, userData) {
  const browser = await puppeteer.launch({
    headless: 'new',
    args: ['--no-sandbox', '--disable-setuid-sandbox']
  });
  
  try {
    const page = await browser.newPage();
    
    // Build font-face CSS
    const fonts = getAvailableFonts();
    const fontFaces = fonts.map(f => `
      @font-face {
        font-family: '${f.name}';
        src: url('file://${f.path}') format('opentype');
      }
    `).join('\n');
    
    // Generate QR if needed
    let qrDataUrl = '';
    if (design.includeQR) {
      const vcard = generateVCard(userData);
      qrDataUrl = await generateQRCode(vcard, { width: design.qrSize || 80 });
    }
    
    // Replace placeholders in design
    let html = design.html || '';
    html = html.replace(/\{\{displayName\}\}/g, userData.displayName || '');
    html = html.replace(/\{\{firstName\}\}/g, userData.firstName || '');
    html = html.replace(/\{\{lastName\}\}/g, userData.lastName || '');
    html = html.replace(/\{\{jobTitle\}\}/g, userData.jobTitle || '');
    html = html.replace(/\{\{phone\}\}/g, userData.phone || '');
    html = html.replace(/\{\{email\}\}/g, userData.email || '');
    html = html.replace(/\{\{website\}\}/g, userData.website || '');
    html = html.replace(/\{\{company\}\}/g, userData.company || '');
    html = html.replace(/\{\{qrcode\}\}/g, qrDataUrl ? `<img src=${qrDataUrl} alt=QR Code>` : '');
    
    const fullHtml = `
      <!DOCTYPE html>
      <html>
      <head>
        <style>
          ${fontFaces}
          * { margin: 0; padding: 0; box-sizing: border-box; }
          body { 
            background: ${design.background || 'transparent'}; 
            width: ${design.width || 400}px;
            padding: 20px;
          }
          ${design.css || ''}
        </style>
      </head>
      <body>
        ${html}
      </body>
      </html>
    `;
    
    await page.setContent(fullHtml, { waitUntil: 'networkidle0' });
    
    // Set viewport to design size
    await page.setViewport({
      width: design.width || 400,
      height: design.height || 200,
      deviceScaleFactor: 2 // Retina quality
    });
    
    // Get actual content size
    const bodyHandle = await page.$('body');
    const boundingBox = await bodyHandle.boundingBox();
    
    // Take screenshot
    const screenshot = await page.screenshot({
      type: 'png',
      omitBackground: design.background === 'transparent',
      clip: {
        x: 0,
        y: 0,
        width: Math.ceil(boundingBox.width),
        height: Math.ceil(boundingBox.height)
      }
    });
    
    return screenshot;
  } finally {
    await browser.close();
  }
}

module.exports = {
  getAvailableFonts,
  generateQRCode,
  generateVCard,
  renderSignature
};
