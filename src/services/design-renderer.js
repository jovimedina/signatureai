/**
 * Design Renderer Service - UNIFIED dimensions for preview and export
 */

const puppeteer = require('puppeteer');
const QRCode = require('qrcode');
const path = require('path');
const fs = require('fs');

const FONTS_DIR = '/opt/signatureai/fonts';
const fontCache = new Map();

const FONT_FILES = {
  'Lovely Stories': 'LovelyStories.otf',
  'Ravensara Sans': 'Ravensara_sans_regular.otf',
  'Ravensara Sans Light': 'Ravensara_sans_light.otf',
  'Ravensara Light': 'Ravensara_light.otf',
  'Ravensara': 'Ravensara_regular.otf',
  'Lato': 'Lato-Regular.ttf',
  'Lato Regular': 'Lato-Regular.ttf',
  'Lato Bold': 'Lato-Bold.ttf',
  'Lato Light': 'Lato-Light.ttf',
  'Hangoe': 'Hangoe.ttf',
  'Hangoe Italic': 'Hangoe-Italic.ttf',
};

function getFontBase64(fontName) {
  if (fontCache.has(fontName)) return fontCache.get(fontName);
  var fileName = FONT_FILES[fontName];
  if (!fileName) return null;
  var filePath = path.join(FONTS_DIR, fileName);
  if (!fs.existsSync(filePath)) return null;
  var data = fs.readFileSync(filePath);
  var base64 = data.toString('base64');
  fontCache.set(fontName, base64);
  return base64;
}

function cleanFontName(font) {
  if (!font) return 'Arial';
  // Remove quotes and get first font in stack
  return font.split(',')[0].replace(/['"]/g, '').trim();
}

function generateFontFaces(elements) {
  var usedFonts = new Set();
  for (var i = 0; i < elements.length; i++) {
    if (elements[i].font) {
      usedFonts.add(cleanFontName(elements[i].font));
    }
  }
  var css = '';
  usedFonts.forEach(function(fontName) {
    var base64 = getFontBase64(fontName);
    if (base64) {
      var format = FONT_FILES[fontName] && FONT_FILES[fontName].endsWith('.otf') ? 'opentype' : 'truetype';
      css += '@font-face { font-family: "' + fontName + '"; src: url("data:font/' + format + ';base64,' + base64 + '") format("' + format + '"); font-display: block; }\n';
    }
  });
  return css;
}

function generateVCard(user, baseUrl) {
  baseUrl = baseUrl || process.env.BASE_URL || "https://signatureai.surterreproperties.com";
  var firstName = user.firstName || (user.displayName ? user.displayName.split(" ")[0] : "");
  var lastName = user.lastName || (user.displayName ? user.displayName.split(" ").slice(1).join(" ") : "");
  
  var vcard = "BEGIN:VCARD\n";
  vcard += "VERSION:3.0\n";
  vcard += "N:" + lastName + ";" + firstName + "\n";
  vcard += "FN:" + (user.displayName || "") + "\n";
  vcard += "TITLE:" + (user.jobTitle || user.title || "") + "\n";
  vcard += "TEL:" + (user.phone || user.mobilePhone || "") + "\n";
  vcard += "EMAIL:" + (user.email || "") + "\n";
  vcard += "URL:" + (user.website || "") + "\n";
  vcard += "ORG:" + (user.company || "") + "\n";
  
  // Add embedded thumbnail photo if available
  if (false && user.photoThumb) {
    vcard += "PHOTO;ENCODING=b;TYPE=JPEG:" + user.photoThumb + "\n";
  }
  
  vcard += "END:VCARD";
  return vcard;
}

async function generateQRCodeDataUrl(data, size) {
  size = size || 80;
  try {
    return await QRCode.toDataURL(data, { width: size, margin: 2, errorCorrectionLevel: 'M', color: { dark: '#000000', light: '#ffffff' } });
  } catch (err) {
    console.error('QR code generation error:', err);
    return '';
  }
}

function replacePlaceholders(text, userData) {
  if (!text) return '';
  var placeholders = {
    '{{displayName}}': userData.displayName || '',
    '{{firstName}}': userData.firstName || (userData.displayName ? userData.displayName.split(' ')[0] : ''),
    '{{lastName}}': userData.lastName || (userData.displayName ? userData.displayName.split(' ').slice(1).join(' ') : ''),
    '{{jobTitle}}': userData.jobTitle || userData.title || '',
    '{{title}}': userData.jobTitle || userData.title || '',
    '{{phone}}': userData.phone || userData.mobilePhone || '',
    '{{email}}': userData.email || '',
    '{{website}}': userData.website || '',
    '{{company}}': userData.company || '',
    '{{department}}': userData.department || '',
    '{{dre}}': userData.dre || '',
    '{{zipCode}}': userData.zipCode || '',
    '{{streetAddress}}': userData.streetAddress || '',
    '{{mobilePhone}}': userData.mobilePhone || userData.phone || '',
    '{{customAttribute1}}': userData.customAttribute1 || userData.website || ''
  };
  var result = text;
  for (var placeholder in placeholders) {
    var regex = new RegExp(placeholder.replace(/[{}]/g, '\\$&'), 'gi');
    result = result.replace(regex, placeholders[placeholder]);
  }
  return result;
}

/**
 * Calculate canvas dimensions - SINGLE SOURCE OF TRUTH
 */
function calculateCanvasDimensions(designSettings) {
  var elements = designSettings.elements || [];
  var maxX = 0, maxY = 0;
  
  for (var i = 0; i < elements.length; i++) {
    var el = elements[i];
    var fontSize = el.fontSize || 14;
    
    if (el.type === 'qrcode') {
      var qrSize = el.size || el.width || 80;
      maxX = Math.max(maxX, (el.x || 0) + qrSize);
      maxY = Math.max(maxY, (el.y || 0) + qrSize);
    } else {
      var textWidth = el.width || (el.text ? Math.max(el.text.length * fontSize * 0.6, 100) : 150);
      var textHeight = fontSize * 1.5;
      maxX = Math.max(maxX, (el.x || 0) + textWidth);
      maxY = Math.max(maxY, (el.y || 0) + textHeight);
    }
  }
  
  // Use template settings if provided, otherwise calculated + padding
  var width = Math.round(designSettings.canvasWidth || designSettings.width || Math.max(maxX + 20, 300));
  var height = Math.round(designSettings.canvasHeight || designSettings.height || Math.max(maxY + 20, 200));
  
  return { width: width, height: height };
}

/**
 * Resolve the design model - unified for preview and export
 */
function resolveDesignModel(designSettings, userData) {
  // Apply template-level defaults for empty fields
  var defaults = designSettings.defaults || {};
  if (defaults.jobTitle && !userData.jobTitle && !userData.title) {
    userData = Object.assign({}, userData, { jobTitle: defaults.jobTitle, title: defaults.jobTitle });
  }
  if (defaults.company && !userData.company) {
    userData = Object.assign({}, userData, { company: defaults.company });
  }
  var elements = designSettings.elements || [];
  var dims = calculateCanvasDimensions(designSettings);
  var resolvedElements = [];
  
  for (var j = 0; j < elements.length; j++) {
    var elem = elements[j];
    var fontName = cleanFontName(elem.font);
    var qrSize = elem.type === 'qrcode' ? (elem.size || elem.width || 80) : null;
    
    resolvedElements.push({
      id: elem.id,
      type: elem.type,
      text: replacePlaceholders(elem.text || '', userData),
      x: elem.x || 0,
      y: elem.y || 0,
      width: elem.type === 'qrcode' ? qrSize : (elem.width || 'auto'),
      height: elem.type === 'qrcode' ? qrSize : Math.round((elem.fontSize || 14) * 1.5),
      fontFamily: fontName,
      fontSize: elem.fontSize || 14,
      fontWeight: elem.bold ? 'bold' : 'normal',
      fontStyle: elem.italic ? 'italic' : 'normal',
      color: elem.color || '#333333',
      lineHeight: 1.2,
      imageUrl: elem.imageUrl,
      link: elem.link || null,
      zIndex: j + 1
    });
  }
  
  return {
    canvas: {
      width: dims.width,
      height: dims.height,
      background: designSettings.background || '#ffffff'
    },
    settings: {
      includeQR: designSettings.includeQR !== false,
      hybridMode: designSettings.hybridMode || false
    },
    elements: resolvedElements,
    userData: {
      displayName: userData.displayName || '',
      firstName: userData.firstName || (userData.displayName ? userData.displayName.split(' ')[0] : ''),
      lastName: userData.lastName || (userData.displayName ? userData.displayName.split(' ').slice(1).join(' ') : ''),
      jobTitle: userData.jobTitle || userData.title || '',
      phone: userData.phone || userData.mobilePhone || '',
      email: userData.email || '',
      website: userData.website || '',
      dre: userData.dre || '',
      zipCode: userData.zipCode || '',
      hasPhoto: userData.hasPhoto || false,
      photoThumb: userData.photoThumb || null
    }
  };
}

/**
 * Render design to PNG - returns both image AND dimensions
 */
async function renderDesignToImage(designSettings, userData) {
  var model = resolveDesignModel(designSettings, userData);
  var canvas = model.canvas;
  var elements = model.elements;
  
  // Build HTML with absolute positioning (Puppeteer supports it)
  var PADDING_TOP = 15;
  var html = '<div class="signature" style="position:relative;width:' + canvas.width + 'px;height:' + (canvas.height + PADDING_TOP) + 'px;background:' + canvas.background + ';padding-top:' + PADDING_TOP + 'px;">';
  
  for (var i = 0; i < elements.length; i++) {
    var el = elements[i];
    var style = 'position:absolute;left:' + el.x + 'px;top:' + el.y + 'px;';
    style += "font-family:'" + el.fontFamily + "',Arial,sans-serif;";
    style += 'font-size:' + el.fontSize + 'px;';
    style += 'color:' + el.color + ';';
    style += 'font-weight:' + el.fontWeight + ';';
    style += 'font-style:' + el.fontStyle + ';';
    style += 'line-height:' + el.lineHeight + ';';
    style += 'white-space:nowrap;';
    style += 'z-index:' + el.zIndex + ';';
    
    if (el.type === 'qrcode') {
      var vcard = generateVCard(model.userData);
      var qrDataUrl = await generateQRCodeDataUrl(vcard, (el.width || 100) * 3);
      html += '<img src="' + qrDataUrl + '" style="' + style + 'width:' + el.width + 'px;height:' + el.height + 'px;display:block;">';
    } else if (el.type === 'image' && el.imageUrl) {
      html += '<img src="' + el.imageUrl + '" style="' + style + 'width:' + (el.width || 100) + 'px;height:auto;display:block;">';
    } else if (el.type === 'divider' || el.type === 'line') {
      html += '<div style="' + style + 'border:none;border-top:1px solid ' + el.color + ';width:' + (el.width || 100) + 'px;height:0;"></div>';
    } else {
      html += '<div style="' + style + '">' + (el.text || '').replace(/\n/g, '<br>') + '</div>';
    }
  }
  html += '</div>';
  
  var fontFaces = generateFontFaces(designSettings.elements || []);
  var fullHtml = '<!DOCTYPE html><html><head><meta charset="UTF-8"><style>' + 
    fontFaces + 
    '* {margin:0;padding:0;box-sizing:border-box;} body {background:' + canvas.background + ';font-family:Arial,sans-serif;-webkit-font-smoothing:antialiased;}' +
    '</style></head><body>' + html + '</body></html>';
  
  var browser = await puppeteer.launch({ 
    headless: 'new', 
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'] 
  });
  
  try {
    var page = await browser.newPage();
    await page.setViewport({ width: canvas.width, height: canvas.height + PADDING_TOP, deviceScaleFactor: 2 });
    await page.setContent(fullHtml, { waitUntil: 'networkidle0' });
    await page.evaluate(async () => { var loads = []; document.fonts.forEach(f => loads.push(f.load())); await Promise.all(loads); await document.fonts.ready; });
    
    var screenshot = await page.screenshot({ 
      type: 'png', 
      omitBackground: canvas.background === 'transparent',
      clip: { x: 0, y: 0, width: canvas.width, height: canvas.height + PADDING_TOP }
    });
    
    // Return image AND dimensions so caller uses same values
    return {
      buffer: screenshot,
      width: canvas.width,
      height: canvas.height,
      background: canvas.background
    };
  } finally {
    await browser.close();
  }
}

/**
 * Generate email-safe HTML with image map
 * Uses SAME dimensions as renderDesignToImage
 */
function generateHybridHtml(designSettings, userData, imageWidth, imageHeight, contentId) {
  var model = resolveDesignModel(designSettings, userData);
  var background = model.canvas.background;
  
  // Find clickable elements
  var clickableRegions = [];
  for (var i = 0; i < model.elements.length; i++) {
    var el = model.elements[i];
    // Support explicit link property on any element (e.g. social icons)
    var hasExplicitLink = el.link && el.link.length > 0;
    var isClickable = hasExplicitLink || el.type === 'email' || el.type === 'phone' || el.type === 'website' ||
      (el.text && (el.text.indexOf('@') >= 0 || (el.text.match && el.text.match(/\d{3}/)) || el.text.indexOf('.com') >= 0));
    
    if (isClickable && el.type !== 'qrcode') {
      var href = '';
      if (hasExplicitLink) {
        href = el.link;
      } else if (el.type === 'email' || (el.text && el.text.indexOf('@') >= 0)) {
        href = 'mailto:' + model.userData.email;
      } else if (el.type === 'phone' || (el.text && el.text.match && el.text.match(/\d{3}/))) {
        href = 'tel:' + (model.userData.phone || '').replace(/[^+0-9]/g, '');
      } else if (el.type === 'website' || (el.text && el.text.indexOf('.com') >= 0)) {
        var website = model.userData.website || '';
        href = website.indexOf('http') === 0 ? website : 'https://' + website;
      }
      
      if (href) {
        var elWidth = el.type === 'image' ? (el.width || 24) : Math.round(Math.max((el.text || '').length * el.fontSize * 0.55, 80));
        var elHeight = el.type === 'image' ? (el.height || el.width || 24) : Math.round(el.fontSize * 1.5);
        clickableRegions.push({
          x1: Math.round(el.x),
          y1: Math.round(el.y),
          x2: Math.round(el.x) + elWidth,
          y2: Math.round(el.y) + elHeight,
          href: href
        });
      }
    }
  }
  
  // Build image map HTML (for SMTP filter / server-side — image maps work in received emails in most clients)
  var mapName = 'sigmap_' + Date.now();
  var mapAreas = '';
  for (var j = 0; j < clickableRegions.length; j++) {
    var r = clickableRegions[j];
    mapAreas += '<area shape="rect" coords="' + r.x1 + ',' + r.y1 + ',' + r.x2 + ',' + r.y2 + '" href="' + r.href + '" target="_blank">';
  }
  var useMap = clickableRegions.length > 0 ? ' usemap="#' + mapName + '"' : '';
  var mapHtml = clickableRegions.length > 0 ? '<map name="' + mapName + '">' + mapAreas + '</map>' : '';
  
  var html = '<!--[if mso]><table role="presentation" border="0" cellpadding="0" cellspacing="0" width="' + imageWidth + '" style="background-color:' + background + ';"><tr><td><![endif]-->' +
    '<table role="presentation" border="0" cellpadding="0" cellspacing="0" width="' + imageWidth + '" style="border-collapse:collapse;background-color:' + background + ';max-width:' + imageWidth + 'px;">' +
    '<tr><td style="padding:0;margin:0;line-height:0;font-size:0;">' +
    mapHtml +
    '<img src="cid:' + contentId + '" width="' + imageWidth + '" height="' + imageHeight + '" alt="Email Signature" style="display:block;width:' + imageWidth + 'px;height:' + imageHeight + 'px;border:0;outline:none;text-decoration:none;"' + useMap + '>' +
    '</td></tr></table>' +
    '<!--[if mso]></td></tr></table><![endif]-->';
  
  // Return string for backward compat (SMTP filter)
  // Attach clickableRegions as property for addin route to use
  var result = new String(html);
  result.clickableRegions = clickableRegions;
  result.imageWidth = imageWidth;
  result.imageHeight = imageHeight;
  result.background = background;
  return result;
}

function generateImageOnlyHtml(imageWidth, imageHeight, contentId, background) {
  background = background || '#ffffff';
  return '<!--[if mso]><table role="presentation" border="0" cellpadding="0" cellspacing="0" width="' + imageWidth + '" style="background-color:' + background + ';"><tr><td><![endif]-->' +
    '<table role="presentation" border="0" cellpadding="0" cellspacing="0" width="' + imageWidth + '" style="border-collapse:collapse;background-color:' + background + ';max-width:' + imageWidth + 'px;">' +
    '<tr><td style="padding:0;margin:0;line-height:0;font-size:0;">' +
    '<img src="cid:' + contentId + '" width="' + imageWidth + '" height="' + imageHeight + '" alt="Email Signature" style="display:block;width:' + imageWidth + 'px;height:' + imageHeight + 'px;border:0;outline:none;text-decoration:none;">' +
    '</td></tr></table>' +
    '<!--[if mso]></td></tr></table><![endif]-->';
}

function getResolvedTokens(designSettings, userData) {
  return resolveDesignModel(designSettings, userData);
}

module.exports = {
  generateVCard: generateVCard,
  generateQRCodeDataUrl: generateQRCodeDataUrl,
  replacePlaceholders: replacePlaceholders,
  calculateCanvasDimensions: calculateCanvasDimensions,
  resolveDesignModel: resolveDesignModel,
  renderDesignToImage: renderDesignToImage,
  generateHybridHtml: generateHybridHtml,
  generateImageOnlyHtml: generateImageOnlyHtml,
  getResolvedTokens: getResolvedTokens,
  FONT_FILES: FONT_FILES
};
