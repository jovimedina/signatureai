/*******************************************************************************
*                                                                              *
*   !!! WARNING - DO NOT MODIFY WITHOUT AUTHORIZATION !!!                      *
*                                                                              *
*   I SHOULD NOT CHANGE ANY CODE WITHOUT ASKING JOVI ABOUT IT                  *
*                                                                              *
*   Contact: Jovi Medina (@jovimedina)                                         *
*   Any changes must be approved BEFORE implementation.                        *
*                                                                              *
*******************************************************************************/

const express = require("express");
const router = express.Router();
const { pool } = require("../db");
const msal = require("@azure/msal-node");
const designRenderer = require("../services/design-renderer");

// --- Configuration ---
const ALLOWED_DOMAINS = ["surterreproperties.com", "bluewaterescrow.com", "sandstonefin.com", "surterrepropertymanagement.com"];
const CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour
const MAX_CACHE_SIZE = 500;
const RATE_LIMIT_WINDOW = 60 * 1000; // 1 minute
const RATE_LIMIT_MAX = 10;
const MAX_CONCURRENT_RENDERS = 3;
const EMAIL_REGEX = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
const API_KEY = process.env.ADDIN_API_KEY || null; // Optional API key for extra security

// --- In-memory caches ---
const signatureCache = new Map();
const rateLimits = new Map();
let activeRenders = 0;

// Periodic cleanup every 10 minutes
setInterval(() => {
  const now = Date.now();
  for (const [key, entry] of signatureCache) {
    if (now - entry.timestamp > CACHE_TTL_MS) signatureCache.delete(key);
  }
  for (const [key, entry] of rateLimits) {
    if (now - entry.windowStart > RATE_LIMIT_WINDOW) rateLimits.delete(key);
  }
}, 10 * 60 * 1000);

function isRateLimited(email) {
  const now = Date.now();
  const entry = rateLimits.get(email);
  if (!entry || now - entry.windowStart > RATE_LIMIT_WINDOW) {
    rateLimits.set(email, { windowStart: now, count: 1 });
    return false;
  }
  entry.count++;
  return entry.count > RATE_LIMIT_MAX;
}

function evictCacheIfNeeded() {
  if (signatureCache.size <= MAX_CACHE_SIZE) return;
  // Evict oldest entries
  const entries = [...signatureCache.entries()].sort((a, b) => a[1].timestamp - b[1].timestamp);
  const toRemove = entries.slice(0, entries.length - MAX_CACHE_SIZE);
  for (const [key] of toRemove) signatureCache.delete(key);
}

// Sanitize email for OData filter (prevent injection via single quotes)
function sanitizeForOData(value) {
  return value.replace(/'/g, "''");
}

// --- MSAL / Graph ---
let msalClient = null;
function getMsalClient() {
  if (!msalClient) {
    msalClient = new msal.ConfidentialClientApplication({
      auth: {
        clientId: process.env.AZURE_CLIENT_ID,
        authority: `https://login.microsoftonline.com/${process.env.AZURE_TENANT_ID}`,
        clientSecret: process.env.AZURE_CLIENT_SECRET,
      },
    });
  }
  return msalClient;
}

async function getGraphToken() {
  const client = getMsalClient();
  const result = await client.acquireTokenByClientCredential({
    scopes: ["https://graph.microsoft.com/.default"],
  });
  return result.accessToken;
}

async function fetchUserFromAAD(email) {
  const token = await getGraphToken();
  const safeEmail = sanitizeForOData(email);
  const res = await fetch(
    `https://graph.microsoft.com/v1.0/users?$filter=mail eq '${safeEmail}' or userPrincipalName eq '${safeEmail}'&$select=displayName,mail,jobTitle,department,mobilePhone,businessPhones,companyName,streetAddress,postalCode,onPremisesExtensionAttributes`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  const data = await res.json();
  if (!data.value || data.value.length === 0) return null;
  return data.value[0];
}

// Check group membership via user's memberOf (single call, handles large groups)
async function isUserInGroup(email, groupName, token) {
  try {
    const userRes = await fetch(
      `https://graph.microsoft.com/v1.0/users/${encodeURIComponent(email)}/memberOf?$select=displayName&$top=200`,
      { headers: { Authorization: `Bearer ${token}` } }
    );
    const userData = await userRes.json();
    if (!userData.value) return false;
    return userData.value.some(
      (g) => (g.displayName || "").toLowerCase() === groupName.toLowerCase()
    );
  } catch (e) {
    console.error(`memberOf check error for ${email}:`, e.message);
    return false;
  }
}

// Find template for user (standalone first, then group rules)
async function findTemplateForUser(email) {
  // Standalone user check
  const standaloneResult = await pool.query(
    `SELECT u.email, t.id as template_id, t.name as template_name, t.design_settings, t.use_hybrid
     FROM users u JOIN templates t ON u.assigned_template = t.id
     WHERE LOWER(u.email) = LOWER($1) AND t.status = 'active'`,
    [email]
  );
  if (standaloneResult.rows.length > 0) return standaloneResult.rows[0];

  // Group-based rules
  const token = await getGraphToken();
  const rulesResult = await pool.query(
    `SELECT r.conditions, r.actions, t.id as template_id, t.name as template_name, t.design_settings, t.use_hybrid
     FROM rules r JOIN templates t ON (r.actions->>'template_id')::uuid = t.id
     WHERE r.enabled = true AND t.status = 'active'
     ORDER BY r.priority ASC`
  );

  for (const rule of rulesResult.rows) {
    const groupName = rule.conditions?.group;
    if (!groupName) continue;
    if (await isUserInGroup(email, groupName, token)) return rule;
  }

  return null;
}

/**
 * Convert hybrid HTML CID references to inline base64 data URLs.
 * Each CID gets its own base64 from the render attachments.
 */
function convertCidsToDataUrls(hybridHtml, renderResult) {
  if (!hybridHtml) return hybridHtml;

  // Build a map of CID -> base64 from render attachments
  const cidMap = {};
  if (renderResult.attachments && Array.isArray(renderResult.attachments)) {
    for (const att of renderResult.attachments) {
      if (att.cid && att.content) {
        const b64 = Buffer.isBuffer(att.content) ? att.content.toString("base64") : att.content;
        const mime = att.contentType || "image/png";
        cidMap[att.cid] = `data:${mime};base64,${b64}`;
      }
    }
  }

  // Fallback: if no attachments map, use the main signature image for all CIDs
  if (Object.keys(cidMap).length === 0 && renderResult.imageBuffer) {
    const base64 = renderResult.imageBuffer.toString("base64");
    hybridHtml = hybridHtml.replace(
      /cid:[^"'\s]+/gi,
      `data:image/png;base64,${base64}`
    );
    return hybridHtml;
  }

  // Replace each CID reference with its specific base64
  for (const [cid, dataUrl] of Object.entries(cidMap)) {
    hybridHtml = hybridHtml.replace(
      new RegExp(`cid:${cid.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "gi"),
      dataUrl
    );
  }

  return hybridHtml;
}

// --- Middleware: optional API key check ---
function checkApiKey(req, res, next) {
  if (!API_KEY) return next(); // No key configured = open (for development)
  const provided = req.headers["x-signatureai-key"] || req.query.key;
  if (provided === API_KEY) return next();
  return res.status(401).json({ error: "Unauthorized" });
}

/**
 * GET /api/addin/signature/:email
 * Returns rendered signature HTML for the Outlook add-in.
 */
router.get("/signature/:email", checkApiKey, async (req, res) => {
  try {
    const email = req.params.email.toLowerCase().trim();

    // Strict email validation
    if (!email || !EMAIL_REGEX.test(email) || email.length > 254) {
      return res.status(400).json({ error: "Invalid email format" });
    }

    // Domain check
    const domain = email.split("@")[1];
    if (!ALLOWED_DOMAINS.includes(domain)) {
      return res.status(403).json({ error: "Domain not allowed" });
    }

    // Rate limit
    if (isRateLimited(email)) {
      return res.status(429).json({ error: "Too many requests, try again in a minute" });
    }

    // Check cache
    const cached = signatureCache.get(email);
    if (cached && Date.now() - cached.timestamp < CACHE_TTL_MS) {
      return res.json(cached.data);
    }

    // Concurrency check for Puppeteer renders
    if (activeRenders >= MAX_CONCURRENT_RENDERS) {
      return res.status(503).json({ error: "Server busy, try again shortly" });
    }

    // Find template
    const template = await findTemplateForUser(email);
    if (!template) {
      return res.status(404).json({ error: "No template assigned", email });
    }

    // Fetch AAD data
    const adUser = await fetchUserFromAAD(email);
    if (!adUser) {
      return res.status(404).json({ error: "User not found in directory", email });
    }

    const ext = adUser.onPremisesExtensionAttributes || {};
    const userData = {
      firstName: (adUser.displayName || "").split(" ")[0],
      lastName: (adUser.displayName || "").split(" ").slice(1).join(" "),
      displayName: adUser.displayName || "",
      jobTitle: adUser.jobTitle || "",
      company: adUser.companyName || "",
      department: adUser.department || "",
      phone: (adUser.businessPhones && adUser.businessPhones[0]) || "",
      mobilePhone: adUser.mobilePhone || "",
      email: adUser.mail || email,
      website: ext.extensionAttribute1 || "",
      streetAddress: (adUser.streetAddress || "").replace(/•/g, "|"),
      zipCode: adUser.postalCode || "",
      customAttribute1: ext.extensionAttribute1 || "",
    };

    // Apply template defaults
    const designSettings = template.design_settings || {};
    const defaults = designSettings.defaults || {};
    if (defaults.jobTitle && !userData.jobTitle) userData.jobTitle = defaults.jobTitle;
    if (defaults.company && !userData.company) userData.company = defaults.company;

    // Render signature
    if (!designSettings.elements || designSettings.elements.length === 0) {
      return res.status(404).json({ error: "Template has no design elements" });
    }

    activeRenders++;
    let renderResult;
    try {
      renderResult = await designRenderer.renderDesignToImage(designSettings, userData);
    } finally {
      activeRenders--;
    }

    let responseData;

    if (template.use_hybrid) {
      // Generate hybrid HTML with clickable regions
      const contentId = "sig-" + Date.now().toString(36);
      const hybridHtml = designRenderer.generateHybridHtml(
        designSettings, userData, renderResult.width, renderResult.height, contentId
      );
      // Convert CID refs to inline base64 for Outlook compose
      const imgBase64 = renderResult.buffer.toString("base64");
      const inlinedHtml = hybridHtml.replace(
        new RegExp("cid:" + contentId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"),
        "data:image/png;base64," + imgBase64
      );
      var markedHtml = "<!-- SignatureAI-Applied -->\n" + inlinedHtml;

      responseData = {
        success: true,
        email: email,
        templateName: template.template_name,
        mode: "hybrid",
        signatureHtml: markedHtml,
        marker: "<!-- SignatureAI-Applied -->",
      };
    } else {
      var imgB64 = renderResult.buffer.toString("base64");
      var sigHtml = "<!-- SignatureAI-Applied --><div style=\"margin-top:20px;\"><img src=\"data:image/png;base64," + imgB64 + "\" width=\"" + renderResult.width + "\" height=\"" + renderResult.height + "\" style=\"border:0;\" alt=\"Email Signature\" /></div>";

      responseData = {
        success: true,
        email: email,
        templateName: template.template_name,
        mode: "image",
        signatureHtml: sigHtml,
        marker: "<!-- SignatureAI-Applied -->",
      };
    }

    // Cache result
    signatureCache.set(email, { data: responseData, timestamp: Date.now() });
    evictCacheIfNeeded();

    return res.json(responseData);
  } catch (error) {
    console.error("Addin signature render error:", error.message);
    return res.status(500).json({ error: "Failed to render signature" });
  }
});

/**
 * POST /api/addin/cache/clear
 * Protected — requires auth or API key.
 */
router.post("/cache/clear", checkApiKey, (req, res) => {
  const { email } = req.body || {};
  if (email) {
    signatureCache.delete(email.toLowerCase());
    return res.json({ cleared: email });
  }
  signatureCache.clear();
  return res.json({ cleared: "all" });
});

/**
 * GET /api/addin/health
 */
router.get("/health", (req, res) => {
  res.json({
    status: "ok",
    service: "signatureai-addin",
    cacheSize: signatureCache.size,
    activeRenders,
  });
});

module.exports = router;
