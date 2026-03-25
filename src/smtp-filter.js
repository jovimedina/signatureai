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


/**
 * SignatureAI SMTP Content Filter v2.5.0
 * OAuth2 with Certificate Authentication via Microsoft Graph API
 */

const { SMTPServer } = require("smtp-server");
const { simpleParser } = require("mailparser");
const nodemailer = require("nodemailer");
const MailComposer = require("nodemailer/lib/mail-composer");
const { Pool } = require("pg");
const { ClientCertificateCredential } = require("@azure/identity");
const { Client } = require("@microsoft/microsoft-graph-client");
const { TokenCredentialAuthenticationProvider } = require("@microsoft/microsoft-graph-client/authProviders/azureTokenCredentials");
const fs = require("fs");
const crypto = require("crypto");
const designRenderer = require("./services/design-renderer");

const CONFIG = {
  port: parseInt(process.env.SMTP_PORT) || 10025,
  host: process.env.SMTP_HOST || "0.0.0.0",
  maxEmailSize: 50 * 1024 * 1024,
  messageCacheTTL: 60000,
  connectionTimeout: 60000,
  reinjectionPort: parseInt(process.env.REINJECTION_PORT) || 10026,
  // Azure OAuth2 config
  tenantId: process.env.AZURE_TENANT_ID || "",
  clientId: process.env.GRAPH_CLIENT_ID || process.env.AZURE_CLIENT_ID || "",
  certPath: process.env.AZURE_CERT_PATH || "/opt/signatureai/certs/graph-api.pem",
  useGraphAPI: process.env.USE_GRAPH_API !== "false", // Default to true
};

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is required");
}
if (CONFIG.useGraphAPI && (!CONFIG.tenantId || !CONFIG.clientId)) {
  console.warn("Graph API disabled: missing tenant/client configuration");
  CONFIG.useGraphAPI = false;
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});

pool.on("error", (err) => console.error("Database pool error:", err.message));

const processedMessages = new Map();
const headerRecipientsSent = new Map();
const bccRecipientsSent = new Map();
const cleanupInterval = setInterval(() => {
  const now = Date.now();
  for (const [key, timestamp] of processedMessages) {
    if (now - timestamp > CONFIG.messageCacheTTL) processedMessages.delete(key);
  }
  for (const [key, timestamp] of headerRecipientsSent) {
    if (now - timestamp > CONFIG.messageCacheTTL) headerRecipientsSent.delete(key);
  }
  for (const [key, timestamp] of bccRecipientsSent) {
    if (now - timestamp > CONFIG.messageCacheTTL) bccRecipientsSent.delete(key);
  }
}, 30000);

// Fallback SMTP transporter (used if Graph API fails)
const smtpTransporter = nodemailer.createTransport({
  host: "127.0.0.1",
  port: CONFIG.reinjectionPort,
  secure: false,
  tls: { rejectUnauthorized: false },
  connectionTimeout: CONFIG.connectionTimeout,
  greetingTimeout: 30000,
  socketTimeout: CONFIG.connectionTimeout,
});

// Microsoft Graph client with certificate auth
let graphClient = null;

function initGraphClient() {
  try {
    if (!CONFIG.tenantId || !CONFIG.clientId) {
      log("warn", "Graph API disabled, missing tenant/client config");
      return null;
    }
    if (!fs.existsSync(CONFIG.certPath)) {
      log("warn", "Certificate files not found, Graph API disabled", { certPath: CONFIG.certPath });
      return null;
    }

    const credential = new ClientCertificateCredential(
      CONFIG.tenantId,
      CONFIG.clientId,
      CONFIG.certPath
    );

    const authProvider = new TokenCredentialAuthenticationProvider(credential, {
      scopes: ["https://graph.microsoft.com/.default"],
    });

    const client = Client.initWithMiddleware({ authProvider });
    log("info", "Microsoft Graph client initialized with certificate auth");
    return client;
  } catch (error) {
    log("error", "Failed to initialize Graph client", { error: error.message });
    return null;
  }
}

graphClient = initGraphClient();

function log(level, message, meta = {}) {
  console.log(JSON.stringify({ timestamp: new Date().toISOString(), level, message, ...meta }));
}

async function logProcessing(senderEmail, recipientEmail, subject, action, templateUsed, status, message) {
  try {
    await pool.query(
      "INSERT INTO processing_logs (sender_email, recipient_email, subject, action, template_used, status, message) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [senderEmail, recipientEmail, (subject || "(no subject)").substring(0, 255), action, templateUsed, status, message]
    );
  } catch (err) {
    log("error", "Failed to log processing", { error: err.message });
  }
}

function sanitizeForLog(str) {
  return str ? str.replace(/[\r\n]/g, " ").substring(0, 254) : "";
}

function normalizeAttachmentName(filename, contentType) {
  const rawName = (filename || "").trim();
  const type = (contentType || "").toLowerCase();
  const isCalendar = type.startsWith("text/calendar");
  const hasExtension = /\.[A-Za-z0-9]{1,10}$/.test(rawName);

  // Keep existing names unless this is a calendar attachment missing a usable extension.
  if (rawName) {
    if (isCalendar && !hasExtension) return `${rawName}.ics`;
    return rawName;
  }

  // Graph/Outlook on Windows may not open calendar payloads when filename has no .ics extension.
  if (isCalendar) return "attachment.ics";
  return "attachment";
}

function htmlToPlainText(html) {
  if (!html) return "";
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<\/div>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function looksLikeHtmlText(text) {
  if (!text) return false;
  // Some forwarded Outlook bodies arrive in text/plain but actually contain full HTML.
  // If we escape these, recipients see raw tags/base64 blobs instead of rendered content.
  return /<(html|body|div|p|table|tr|td|img|span|a|blockquote|style|meta|head)\b/i.test(text) ||
    /<\/[a-z][a-z0-9]*>/i.test(text) ||
    /data:image\/[a-z0-9.+-]+;base64,/i.test(text);
}

// Find where the quoted/reply content starts
function findReplyInsertionPoint(html) {
  if (!html) return -1;

  const replyPatterns = [
    // Outlook Mobile reference message container (MUST BE FIRST - most reliable)
    { pattern: /<div[^>]*id="mail-editor-reference-message-container"[^>]*>/i, name: "outlook_mobile_container" },
    { pattern: /<div[^>]*class="[^"]*ms-outlook-mobile-reference-message[^"]*"[^>]*>/i, name: "outlook_mobile_ref" },

    // iOS Mail / Apple Mail "Reply from" format
    { pattern: />Reply from [^<]+\/ To [^<]+</i, name: "ios_reply_from" },
    { pattern: /<div[^>]*>Reply from\s+/i, name: "reply_from_div" },

    // Gmail quote container
    { pattern: /<div[^>]*class="[^"]*gmail_quote[^"]*"[^>]*>/i, name: "gmail_quote" },

    // Outlook Desktop reply markers
    { pattern: /<div[^>]*id="divRplyFwdMsg"[^>]*>/i, name: "outlook_reply" },
    { pattern: /<div[^>]*id="appendonsend"[^>]*>/i, name: "outlook_append" },
    { pattern: /<div[^>]*id="x_divRplyFwdMsg"[^>]*>/i, name: "outlook_x_reply" },

    // Yahoo
    { pattern: /<div[^>]*class="[^"]*yahoo_quoted[^"]*"[^>]*>/i, name: "yahoo_quote" },

    // Original Message / Forwarded markers (text-based)
    { pattern: /-----\s*Original\s+Message\s*-----/i, name: "original_msg" },
    { pattern: /-{3,}\s*Forwarded\s+message\s*-{3,}/i, name: "forwarded" },

    // "From:" header in various HTML formats
    { pattern: /<div[^>]*>\s*<b>From:<\/b>/i, name: "from_bold_div" },
    { pattern: /<div[^>]*>From:\s*[^<]{3,60}&lt;[^&]+@[^&]+&gt;/i, name: "from_div_email" },
    { pattern: /<div[^>]*>From:\s*<a[^>]+>/i, name: "from_div_link" },
    { pattern: />\s*From:\s*[^<]{3,60}&lt;[^&]+@[^&]+&gt;/i, name: "from_gt_email" },
    { pattern: /<span[^>]*>From:<\/span>/i, name: "from_span" },

    // "On ... wrote:" pattern
    { pattern: /<div[^>]*>On\s+.{10,80}\s+wrote:<\/div>/i, name: "on_wrote_div" },
    { pattern: /On\s+\w{3},\s+\w{3}\s+\d{1,2},\s+\d{4}[^<]*wrote:/i, name: "on_wrote" },
    { pattern: /On\s+\d{1,2}\/\d{1,2}\/\d{2,4}[^<]*wrote:/i, name: "on_wrote_date" },

    // Blockquotes (lower priority)
    { pattern: /<blockquote[^>]*type="cite"[^>]*>/i, name: "blockquote_cite" },
    { pattern: /<blockquote[^>]*class="[^"]*quote[^"]*"[^>]*>/i, name: "blockquote_quote" },

    // Date line followed by From
    { pattern: /<div[^>]*>Date:\s*[^<]+<\/div>\s*<div[^>]*>From:/i, name: "date_from" },
  ];

  let earliestIndex = -1;
  let matchedPattern = null;
  let allMatches = [];

  for (const { pattern, name } of replyPatterns) {
    const match = html.match(pattern);
    if (match) {
      allMatches.push({ name, index: match.index });
      if (earliestIndex === -1 || match.index < earliestIndex) {
        earliestIndex = match.index;
        matchedPattern = name;
      }
    }
  }

  if (allMatches.length > 0) {
    log("debug", "Reply markers found", {
      matches: allMatches.map(m => `${m.name}@${m.index}`).join(", "),
      using: matchedPattern,
      index: earliestIndex
    });
  }

  return earliestIndex;
}

function hasExistingSignature(html, text) {
  const insertPoint = findReplyInsertionPoint(html);
  let newHtml = html || "";
  if (insertPoint > -1) newHtml = newHtml.substring(0, insertPoint);

  if (newHtml.includes("<!-- SignatureAI -->")) return true;
  if (newHtml.includes("DRE#01778230") && newHtml.includes("SURTERRE PROPERTIES")) return true;
  return false;
}

function escapeHtml(text) {
  if (!text) return "";
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// Manual Graph API token (bypasses SDK network issues)
let cachedGroupToken = null;
let groupTokenExpiry = 0;

async function getGroupCheckToken() {
  if (cachedGroupToken && Date.now() < groupTokenExpiry - 300000) return cachedGroupToken;

  const certPem = fs.readFileSync("/opt/signatureai/certs/azure-app.pem", "utf8");
  const keyMatch = certPem.match(/-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----/);
  const certMatch = certPem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/);
  if (!keyMatch || !certMatch) throw new Error("Invalid certificate");

  const certDer = Buffer.from(certMatch[0].replace(/-----[^-]+-----|\s/g, ""), "base64");
  const thumbprint = crypto.createHash("sha1").update(certDer).digest("base64url");

  const header = { alg: "RS256", typ: "JWT", x5t: thumbprint };
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    aud: `https://login.microsoftonline.com/${CONFIG.tenantId}/oauth2/v2.0/token`,
    iss: CONFIG.clientId, sub: CONFIG.clientId,
    jti: crypto.randomUUID(), nbf: now, exp: now + 600
  };

  const toSign = Buffer.from(JSON.stringify(header)).toString("base64url") + "." + Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sign = crypto.createSign("RSA-SHA256");
  sign.update(toSign);
  const signature = sign.sign(keyMatch[0], "base64url");

  const res = await fetch(`https://login.microsoftonline.com/${CONFIG.tenantId}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      client_id: CONFIG.clientId,
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: toSign + "." + signature,
      scope: "https://graph.microsoft.com/.default",
      grant_type: "client_credentials"
    }).toString()
  });

  const data = await res.json();
  if (!data.access_token) throw new Error(data.error_description || "Token failed");
  cachedGroupToken = data.access_token;
  groupTokenExpiry = Date.now() + (data.expires_in * 1000);
  log("info", "Graph token acquired for group checks");
  return cachedGroupToken;
}

async function checkGroupMembership(userEmail, groupName) {
  try {
    const token = await getGroupCheckToken();

    // Use $filter to find the specific group
    const groupsRes = await fetch(`https://graph.microsoft.com/v1.0/groups?$filter=displayName eq '${groupName}'&$select=id,displayName`, {
      headers: { "Authorization": `Bearer ${token}` }
    });
    const groups = await groupsRes.json();
    const group = groups.value?.[0];
    if (!group) {
      log("warn", "Group not found in Azure AD", { groupName });
      return false;
    }

    // Get user ID first
    const userRes = await fetch(`https://graph.microsoft.com/v1.0/users?$filter=mail eq '${userEmail}' or userPrincipalName eq '${userEmail}'&$select=id`, {
      headers: { "Authorization": `Bearer ${token}` }
    });
    const userData = await userRes.json();
    const userId = userData.value?.[0]?.id;
    if (!userId) {
      log("debug", "User not found in Azure AD", { userEmail });
      return false;
    }

    // Use checkMemberGroups API - handles any group size without pagination
    const checkRes = await fetch(`https://graph.microsoft.com/v1.0/users/${userId}/checkMemberGroups`, {
      method: "POST",
      headers: {
        "Authorization": `Bearer ${token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify({ groupIds: [group.id] })
    });
    const checkData = await checkRes.json();
    const isMember = checkData.value?.includes(group.id);

    log("debug", "Group membership check", { userEmail, groupName, isMember });
    return isMember;
  } catch (e) {
    log("error", "Group check failed", { error: e.message });
    return false;
  }
}

// Fetch user data from Azure AD when not found in local database
async function fetchUserFromAzureAD(userEmail) {
  try {
    const token = await getGroupCheckToken();

    // Search for user by email or UPN - include companyName for %%Company%%
    const searchRes = await fetch(
      `https://graph.microsoft.com/v1.0/users?$filter=mail eq '${userEmail}' or userPrincipalName eq '${userEmail}'&$select=displayName,mail,jobTitle,department,mobilePhone,businessPhones,companyName,streetAddress,postalCode,onPremisesExtensionAttributes`,
      { headers: { "Authorization": `Bearer ${token}` } }
    );
    const searchData = await searchRes.json();

    if (searchData.value && searchData.value.length > 0) {
      const adUser = searchData.value[0];
      const mobilePhone = adUser.mobilePhone || "";
      const businessPhone = (adUser.businessPhones && adUser.businessPhones[0]) || "";
      log("info", "Fetched user from Azure AD", {
        email: userEmail,
        displayName: adUser.displayName,
        title: adUser.jobTitle,
        mobilePhone: mobilePhone,
        company: adUser.companyName
      });
      return {
        email: adUser.mail || userEmail,
        display_name: adUser.displayName || "",
        title: adUser.jobTitle || "",
        phone: businessPhone || mobilePhone,
        mobile_phone: mobilePhone || businessPhone,  // Fall back to business phone
        department: adUser.department || "",
        company: adUser.companyName || "",
        street_address: (adUser.streetAddress || "").replace(/\s*•\s*/g, " | "),
        zip_code: adUser.postalCode || "",
        custom_attribute1: adUser.onPremisesExtensionAttributes?.extensionAttribute1 || ""
      };
    }

    log("warn", "User not found in Azure AD", { email: userEmail });
    return null;
  } catch (e) {
    log("error", "Azure AD user fetch failed", { email: userEmail, error: e.message });
    return null;
  }
}

async function getTemplateByGroupRule(senderEmail) {
  try {
    const rulesResult = await pool.query(
      "SELECT * FROM rules WHERE enabled = true AND conditions->'group' IS NOT NULL ORDER BY priority DESC"
    );

    for (const rule of rulesResult.rows) {
      const groupName = rule.conditions.group;
      const templateId = rule.actions.template_id;
      if (!groupName || !templateId) continue;

      const isMember = await checkGroupMembership(senderEmail, groupName);
      if (isMember) {
        const templateResult = await pool.query("SELECT * FROM templates WHERE id = $1", [templateId]);
        if (templateResult.rows.length > 0) {
          log("info", "Found group-based template", { sender: senderEmail, group: groupName, template: templateResult.rows[0].name });
          return templateResult.rows[0];
        }
      }
    }
    return null;
  } catch (e) {
    log("error", "getTemplateByGroupRule failed", { error: e.message });
    return null;
  }
}


// Render visual designer signature (design_settings) as image
async function renderVisualDesignerSignature(template, userData) {
  try {
    let designSettings = template.design_settings;
    
    // Parse if string
    if (typeof designSettings === 'string') {
      designSettings = JSON.parse(designSettings);
    }
    
    // Check if has visual designer elements
    if (!designSettings?.elements?.length) {
      return null; // No visual designer, use html_template
    }
    
    log("info", "Rendering visual designer signature", { 
      template: template.name, 
      elementsCount: designSettings.elements.length,
      useHybrid: template.use_hybrid 
    });
    
    // Map user data to expected format
    const designUserData = {
      displayName: userData.displayName || '',
      firstName: userData.displayName?.split(' ')[0] || '',
      lastName: userData.displayName?.split(' ').slice(1).join(' ') || '',
      jobTitle: userData.title || '',
      title: userData.title || '',
      phone: userData.phone || userData.mobilePhone || '',
      mobilePhone: userData.mobilePhone || userData.phone || '',
      email: userData.email || '',
      department: userData.department || '',
      company: userData.company || '',
      website: userData.customAttribute1 || userData.website || '',
      streetAddress: userData.streetAddress || '',
      dre: userData.dre || '',
      zipCode: userData.zipCode || '',
      customAttribute1: userData.customAttribute1 || ''
    };
    
    // Render to image using Puppeteer
    const renderResult = await designRenderer.renderDesignToImage(designSettings, designUserData);
    const imageBuffer = renderResult.buffer || renderResult;
    const base64 = imageBuffer.toString('base64');
    
    // Calculate width from settings or element positions
    let maxX = 0, maxY = 0;
    for (const el of designSettings.elements || []) {
      const elRight = (el.x || 0) + (el.width || el.fontSize * 10 || 150);
      const elBottom = (el.y || 0) + (el.height || el.fontSize * 1.5 || 30);
      maxX = Math.max(maxX, elRight);
      maxY = Math.max(maxY, elBottom);
    }
    const width = (renderResult.width) || designSettings.canvasWidth || designSettings.width || Math.max(maxX + 40, 300);
    const height = (renderResult.height) || designSettings.canvasHeight || designSettings.height || Math.max(maxY + 30, 200);
    
    const contentId = "signature-" + Date.now() + "@signatureai";
    let signatureHtml;
    
    if (template.use_hybrid) {
      // Hybrid mode: image with clickable links overlay
      signatureHtml = designRenderer.generateHybridHtml(designSettings, designUserData, width, height, contentId);
    } else {
      // Image-only mode
      signatureHtml = `<img src="cid:${contentId}" width="${width}" height="${height}" alt="Email Signature" style="display: block; max-width: 100%;" />`;
    }
    
    log("info", "Visual designer signature rendered", { 
      template: template.name,
      imageSize: imageBuffer.length,
      width,
      height,
      hybrid: template.use_hybrid
    });
    
    return {
      html: signatureHtml,
      attachment: {
        filename: "signature.png",
        content: imageBuffer,
        contentType: "image/png",
        cid: contentId,
        contentDisposition: "inline"
      }
    };
  } catch (error) {
    log("error", "Visual designer render failed", { error: error.message, template: template?.name });
    return null; // Fall back to html_template
  }
}

async function injectSignature(parsed, senderEmail) {
  try {
    if (!senderEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(senderEmail)) {
      return { html: parsed.html, text: parsed.text, modified: false, templateName: null };
    }

    // FIRST: Check for group-based template rules
    let user = null;
    const groupTemplate = await getTemplateByGroupRule(senderEmail);

    if (groupTemplate) {
      log("info", "Using group-based template", { sender: senderEmail, template: groupTemplate.name });
      const userResult = await pool.query("SELECT * FROM users WHERE LOWER(email) = LOWER($1)", [senderEmail]);

      if (userResult.rows.length > 0) {
        user = userResult.rows[0];
      } else {
        // User not in local DB - fetch from Azure AD
        const adUser = await fetchUserFromAzureAD(senderEmail);
        user = adUser || { email: senderEmail, display_name: "", title: "", phone: "", department: "" };
      }

      user.html_template = groupTemplate.html_template;
      user.text_template = groupTemplate.text_template;
      user.template_name = groupTemplate.name;
      user.design_settings = groupTemplate.design_settings;
      user.use_hybrid = groupTemplate.use_hybrid;
    } else {
      // FALLBACK: Check individual user assignment
      const result = await pool.query(
        `SELECT u.*, t.html_template, t.text_template, t.name as template_name, t.design_settings, t.use_hybrid
         FROM users u LEFT JOIN templates t ON u.assigned_template = t.id
         WHERE LOWER(u.email) = LOWER($1) AND u.signature_enabled = true AND t.id IS NOT NULL`,
        [senderEmail]
      );

      if (result.rows.length === 0) {
        log("info", "No signature configured", { sender: sanitizeForLog(senderEmail) });
        return { html: parsed.html, text: parsed.text, modified: false, templateName: null };
      }
      user = result.rows[0];

      // Enrich standalone user with live Azure AD data
      const adUser = await fetchUserFromAzureAD(senderEmail);
      if (adUser) {
        user.display_name = adUser.display_name || user.display_name;
        user.title = adUser.title || user.title;
        user.phone = adUser.phone || user.phone;
        user.mobile_phone = adUser.mobile_phone || user.mobile_phone;
        user.department = adUser.department || user.department;
        user.company = adUser.company || user.company;
        user.street_address = adUser.street_address || user.street_address;
        user.zip_code = adUser.zip_code || user.zip_code;
        user.custom_attribute1 = adUser.custom_attribute1 || user.custom_attribute1;
        log("info", "Enriched standalone user with AAD data", { sender: senderEmail, displayName: adUser.display_name });
      }

    }

    if (hasExistingSignature(parsed.html, parsed.text)) {
      log("info", "Signature already exists, skipping");
      return { html: parsed.html, text: parsed.text, modified: false, skipped: "duplicate", templateName: user.template_name };
    }

    log("info", "Injecting signature", { sender: sanitizeForLog(senderEmail), displayName: sanitizeForLog(user.display_name) });

    const userData = {
      displayName: user.display_name || "",
      title: user.title || "",
      phone: user.phone || "",
      mobilePhone: user.mobile_phone || user.phone || "",
      department: user.department || "",
      email: user.email || "",
      company: user.company || "",
      streetAddress: (user.street_address || "").replace(/\s*•\s*/g, " | "),
      zipCode: user.zip_code || "",
    };

    // CustomAttribute1 is typically the agent's website URL.
    // Accept value from direct field and common keys in custom_variables JSON.
    let customVars = {};
    if (user.custom_variables && typeof user.custom_variables === "object") {
      customVars = user.custom_variables;
    } else if (typeof user.custom_variables === "string" && user.custom_variables.trim()) {
      try {
        customVars = JSON.parse(user.custom_variables);
      } catch (e) {
        customVars = {};
      }
    }
    const customAttribute1 = (
      user.custom_attribute1 ||
      customVars.CustomAttribute1 ||
      customVars.customAttribute1 ||
      customVars.custom_attribute1 ||
      ""
    ).trim();


    // TRY VISUAL DESIGNER FIRST: Check if template has design_settings
    let signatureAttachment = null;
    let parsedDesignSettings = user.design_settings;
    if (typeof parsedDesignSettings === "string") {
      try {
        parsedDesignSettings = JSON.parse(parsedDesignSettings);
      } catch {
        parsedDesignSettings = {};
      }
    }

    if (parsedDesignSettings?.elements?.length) {
      const effectiveUseHybrid = user.use_hybrid === true || parsedDesignSettings?.hybridMode === true;
      const templateForRender = {
        name: user.template_name,
        design_settings: parsedDesignSettings,
        use_hybrid: effectiveUseHybrid
      };
      const visualUserData = {
        ...userData,
        customAttribute1: customAttribute1,
        website: customAttribute1
      };
      const visualSignature = await renderVisualDesignerSignature(templateForRender, visualUserData);
      if (visualSignature && visualSignature.html) {
        log("info", "Using visual designer signature", { template: user.template_name, cid: visualSignature.attachment?.cid });
        // Build text version
        let signatureText = "\n--\n" + userData.displayName;
        if (userData.title) signatureText += "\n" + userData.title;
        if (userData.phone) signatureText += "\n" + userData.phone;
        if (userData.email) signatureText += "\n" + userData.email;

        const wrappedSig = `<br><br><!-- SignatureAI -->${visualSignature.html}<!-- /SignatureAI -->`;
        let html = parsed.html || "";
        const bodyCloseMatch = html.match(/<\/body>/i);
        if (bodyCloseMatch) {
          html = html.slice(0, bodyCloseMatch.index) + wrappedSig + html.slice(bodyCloseMatch.index);
        } else {
          html = html + wrappedSig;
        }
        const text = (parsed.text || "") + signatureText;
        return { html, text, modified: true, templateName: user.template_name, signatureAttachment: visualSignature.attachment };
      }
      // If render failed, fall through to %%Variable%% replacement
    }

    let signatureHtml = (user.html_template || "")
      .replace(/%%DisplayName%%/gi, escapeHtml(userData.displayName))
      .replace(/%%Title%%/gi, escapeHtml(userData.title))
      .replace(/%%PhoneNumber%%/gi, escapeHtml(userData.phone))
      .replace(/%%Phone%%/gi, escapeHtml(userData.phone))
      .replace(/%%MobileNumber%%/gi, escapeHtml(userData.mobilePhone))
      .replace(/%%MobilePhone%%/gi, escapeHtml(userData.mobilePhone))
      .replace(/%%Department%%/gi, escapeHtml(userData.department))
      .replace(/%%Email%%/gi, escapeHtml(userData.email))
      .replace(/%%Company%%/gi, escapeHtml(userData.company))
      .replace(/%%ZipCode%%/gi, escapeHtml(userData.zipCode))
      .replace(/%%StreetAddress%%/gi, escapeHtml(userData.streetAddress));

    // Handle CustomAttribute1 (website) - remove the link and "|" if empty
    if (customAttribute1) {
      signatureHtml = signatureHtml.replace(/%%CustomAttribute1%%/gi, escapeHtml(customAttribute1));
    } else {
      // Remove the entire link element and trailing " | " when no website
      signatureHtml = signatureHtml
        .replace(/<a[^>]*href="%%CustomAttribute1%%"[^>]*>%%CustomAttribute1%%<\/a>\s*\|\s*/gi, "")
        .replace(/%%CustomAttribute1%%\s*\|\s*/gi, "")
        .replace(/%%CustomAttribute1%%/gi, "");
    }

    let signatureText = (user.text_template || htmlToPlainText(user.html_template || ""))
      .replace(/%%DisplayName%%/gi, userData.displayName)
      .replace(/%%Title%%/gi, userData.title)
      .replace(/%%PhoneNumber%%/gi, userData.phone)
      .replace(/%%Phone%%/gi, userData.phone)
      .replace(/%%MobileNumber%%/gi, userData.mobilePhone)
      .replace(/%%MobilePhone%%/gi, userData.mobilePhone)
      .replace(/%%Department%%/gi, userData.department)
      .replace(/%%Email%%/gi, userData.email)
      .replace(/%%Company%%/gi, userData.company)
      .replace(/%%ZipCode%%/gi, userData.zipCode)
      .replace(/%%StreetAddress%%/gi, userData.streetAddress)
      .replace(/%%CustomAttribute1%%\s*\|\s*/gi, customAttribute1 ? customAttribute1 + " | " : "")
      .replace(/%%CustomAttribute1%%/gi, customAttribute1)
      .replace(/%%CustomAttribute1%%/gi, "");

    let html = parsed.html || "";
    let text = parsed.text || "";
    let wasPlainText = !parsed.html;

    if (wasPlainText && text) {
      if (looksLikeHtmlText(text)) {
        html = text;
        wasPlainText = false;
      } else {
        const escapedText = escapeHtml(text).replace(/\n/g, "<br>\n");
        html = `<!DOCTYPE html><html><head><meta charset="UTF-8"></head><body style="font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Arial, sans-serif; font-size: 14px; line-height: 1.5; color: #333;"><div>${escapedText}</div></body></html>`;
      }
    }

    const insertIndex = findReplyInsertionPoint(html);
    const wrappedSignatureHtml = `<br><br><!-- SignatureAI -->${signatureHtml}<!-- /SignatureAI -->`;

    if (insertIndex > -1) {
      html = html.slice(0, insertIndex) + wrappedSignatureHtml + html.slice(insertIndex);
      log("debug", "Smart placement: inserted before reply", { insertIndex });
    } else {
      const bodyCloseMatch = html.match(/<\/body>/i);
      if (bodyCloseMatch) {
        html = html.slice(0, bodyCloseMatch.index) + wrappedSignatureHtml + html.slice(bodyCloseMatch.index);
      } else {
        html = html + wrappedSignatureHtml;
      }
      log("debug", "Appended at end");
    }

    if (looksLikeHtmlText(text)) {
      text = htmlToPlainText(html);
    }

    text = text + "\n\n--\n" + signatureText;

    return { html, text, modified: true, templateName: user.template_name, wasPlainText };
  } catch (error) {
    log("error", "Signature injection error", { error: error.message });
    return { html: parsed.html, text: parsed.text, modified: false, error: error.message };
  }
}

// Send email via Microsoft Graph API (JSON mode for new messages)
async function sendViaGraphAPI(senderEmail, mailOptions) {
  if (!graphClient) {
    throw new Error("Graph client not initialized");
  }

  const message = {
    subject: mailOptions.subject || "(no subject)",
    body: {
      contentType: mailOptions.html ? "HTML" : "Text",
      content: mailOptions.html || mailOptions.text || "",
    },
    toRecipients: parseRecipients(mailOptions.to),
    ccRecipients: parseRecipients(mailOptions.cc),
    bccRecipients: parseRecipients(mailOptions.bcc),
    replyTo: parseRecipients(mailOptions.replyTo),
  };

  // Add attachments if present
  if (mailOptions.attachments && mailOptions.attachments.length > 0) {
    message.attachments = mailOptions.attachments.map(att => {
      let cid = att.cid;
      if (cid) {
        cid = cid.replace(/^<|>$/g, "");
      }
      log("debug", "Processing attachment", {
        filename: att.filename,
        contentType: att.contentType,
        cid: cid,
        contentDisposition: att.contentDisposition,
        contentLength: att.content?.length || 0
      });
      return {
        "@odata.type": "#microsoft.graph.fileAttachment",
        name: normalizeAttachmentName(att.filename, att.contentType),
        contentType: att.contentType || "application/octet-stream",
        contentBytes: Buffer.isBuffer(att.content) ? att.content.toString("base64") : att.content,
        contentId: cid || undefined,
        isInline: att.contentDisposition === "inline",
      };
    });
  }

  // Always add X-SignatureAI headers
  if (!message.internetMessageHeaders) {
    message.internetMessageHeaders = [];
  }
  // Check if headers already exist
  const hasProcessedHeader = message.internetMessageHeaders.some(h => h.name === 'X-SignatureAI-Processed');
  if (!hasProcessedHeader) {
    message.internetMessageHeaders.push({ name: 'X-SignatureAI-Processed', value: 'true' });
    message.internetMessageHeaders.push({ name: 'X-SignatureAI-Version', value: '2.5.0' });
  }

  // Use direct fetch instead of Graph SDK (SDK has network issues)
  const token = await getGroupCheckToken();
  const res = await fetch(`https://graph.microsoft.com/v1.0/users/${senderEmail}/sendMail`, {
    method: 'POST',
    headers: { 
      'Authorization': `Bearer ${token}`,
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ message, saveToSentItems: false })
  });
  
  if (res.status !== 202) {
    const errorText = await res.text();
    throw new Error(`Graph API error ${res.status}: ${errorText}`);
  }
  log("info", "Email sent via Graph API", { 
      sender: senderEmail, 
      method: "oauth2",
      sendMode: "json",
      toCount: message.toRecipients?.length || 0,
      ccCount: message.ccRecipients?.length || 0,
      bccCount: message.bccRecipients?.length || 0,
      attachmentCount: message.attachments?.length || 0
    });
}

function hasThreadingContext(mailOptions) {
  const hasInReplyTo = Array.isArray(mailOptions.inReplyTo)
    ? mailOptions.inReplyTo.length > 0
    : !!mailOptions.inReplyTo;
  const hasReferences = Array.isArray(mailOptions.references)
    ? mailOptions.references.length > 0
    : !!mailOptions.references;
  return hasInReplyTo || hasReferences;
}

async function buildMimeMessage(mailOptions, rawEmail) {
  if (rawEmail && typeof rawEmail === "string" && rawEmail.trim()) {
    const bccValue = (mailOptions?.bcc || "").trim();
    if (!bccValue) {
      return Buffer.from(rawEmail, "utf8");
    }

    // In Graph MIME mode, recipients are resolved from MIME headers.
    // SMTP envelope BCC recipients are not present in raw RFC822 by default,
    // so inject Bcc only when missing to preserve intended hidden delivery.
    const hasBccHeader = /^bcc\s*:/im.test(rawEmail);
    if (hasBccHeader) {
      return Buffer.from(rawEmail, "utf8");
    }

    const eol = rawEmail.includes("\r\n") ? "\r\n" : "\n";
    const headerBreak = rawEmail.indexOf(`${eol}${eol}`);
    if (headerBreak === -1) {
      return Buffer.from(`Bcc: ${bccValue}${eol}${rawEmail}`, "utf8");
    }

    const headers = rawEmail.slice(0, headerBreak);
    const body = rawEmail.slice(headerBreak);
    return Buffer.from(`${headers}${eol}Bcc: ${bccValue}${body}`, "utf8");
  }

  const composerOptions = { ...mailOptions };
  delete composerOptions.envelope;

  return await new Promise((resolve, reject) => {
    const composer = new MailComposer(composerOptions);
    composer.compile().build((err, message) => {
      if (err) return reject(err);
      resolve(message);
    });
  });
}

async function sendViaGraphAPIMime(senderEmail, mailOptions, rawEmail) {
  if (!graphClient) {
    throw new Error("Graph client not initialized");
  }

  const mimeMessage = await buildMimeMessage(mailOptions, rawEmail);
  const token = await getGroupCheckToken();
  const res = await fetch(`https://graph.microsoft.com/v1.0/users/${senderEmail}/sendMail?saveToSentItems=false`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "text/plain",
    },
    body: mimeMessage.toString("base64"),
  });

  if (res.status !== 202) {
    const errorText = await res.text();
    throw new Error(`Graph MIME API error ${res.status}: ${errorText}`);
  }

  log("info", "Email sent via Graph API (MIME)", {
    sender: senderEmail,
    method: "oauth2_mime",
    sendMode: "mime",
    toCount: parseRecipients(mailOptions.to).length,
    ccCount: parseRecipients(mailOptions.cc).length,
    bccCount: parseRecipients(mailOptions.bcc).length,
    attachmentCount: mailOptions.attachments?.length || 0,
    mimeBytes: mimeMessage.length,
  });
}

function parseRecipients(recipientStr) {
  if (!recipientStr) return [];

  const recipients = [];
  const parts = recipientStr.split(",").map(s => s.trim()).filter(Boolean);

  for (const part of parts) {
    // Check if it's in format "Name <email>"
    const bracketMatch = part.match(/^(?:"?([^"<]*)"?\s*)?<([^>]+)>$/);
    if (bracketMatch) {
      recipients.push({
        emailAddress: {
          name: bracketMatch[1]?.trim() || undefined,
          address: bracketMatch[2].trim(),
        },
      });
    } else if (part.includes('@')) {
      // Plain email address without brackets
      recipients.push({
        emailAddress: {
          address: part.trim(),
        },
      });
    }
  }

  return recipients;
}

function isCalendarMessage(parsed, rawEmail) {
  const subject = parsed?.subject || "";
  if (/^\s*(accepted|declined|tentative|canceled|cancelled)\s*:/i.test(subject)) {
    return true;
  }

  if (parsed?.calendar) return true;

  const contentClass = parsed?.headers?.get("content-class");
  if (typeof contentClass === "string" && /calendarmessage/i.test(contentClass)) {
    return true;
  }

  const contentTypeHeader = parsed?.headers?.get("content-type");
  const contentTypeValue = Array.isArray(contentTypeHeader)
    ? contentTypeHeader.join(" ")
    : String(contentTypeHeader || "");
  if (/text\/calendar/i.test(contentTypeValue)) {
    return true;
  }

  const hasCalendarAttachment = (parsed?.attachments || []).some((att) =>
    /text\/calendar/i.test(att?.contentType || "") || /\.ics$/i.test(att?.filename || "")
  );
  if (hasCalendarAttachment) return true;

  const raw = rawEmail || "";
  if (/^content-class:\s*urn:content-classes:calendarmessage/im.test(raw)) return true;
  if (/^content-type:\s*text\/calendar\b/im.test(raw)) return true;
  if (/method\s*=\s*\"?(request|reply|cancel)\"?/i.test(raw)) return true;
  if (/BEGIN:VCALENDAR/i.test(raw)) return true;

  return false;
}

function addLoopPreventionHeaders(rawEmail) {
  const headerToAdd = "X-SignatureAI-Processed: true\r\nX-SignatureAI-Version: 2.5.0\r\n";
  const firstLineEnd = rawEmail.indexOf("\r\n");
  return firstLineEnd > -1
    ? rawEmail.slice(0, firstLineEnd + 2) + headerToAdd + rawEmail.slice(firstLineEnd + 2)
    : headerToAdd + rawEmail;
}

function inferContentTypeFromUrl(url) {
  const lower = String(url || "").toLowerCase().split("?")[0].split("#")[0];
  if (lower.endsWith(".png")) return "image/png";
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
  if (lower.endsWith(".gif")) return "image/gif";
  if (lower.endsWith(".webp")) return "image/webp";
  if (lower.endsWith(".svg")) return "image/svg+xml";
  return "application/octet-stream";
}

function filenameFromUrl(url, fallback = "inline-image") {
  try {
    const parsed = new URL(url);
    const pathname = parsed.pathname || "";
    const raw = pathname.substring(pathname.lastIndexOf("/") + 1) || fallback;
    const cleaned = raw.split("?")[0].split("#")[0].trim();
    if (!cleaned) return fallback;
    return cleaned;
  } catch (_e) {
    return fallback;
  }
}

function isKnownSignatureAssetUrl(url) {
  const normalized = String(url || "").toLowerCase();
  return (
    normalized.includes("helpdesk.surterreproperties.com/signature-icons/") ||
    normalized.includes("aidin-helpdesk-attachments.sfo3.digitaloceanspaces.com/surterre-logo-transparent.png")
  );
}

async function fetchBufferWithTimeout(url, timeoutMs = 7000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(url, { signal: controller.signal, redirect: "follow" });
    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }
    const data = Buffer.from(await response.arrayBuffer());
    const responseType = (response.headers.get("content-type") || "").split(";")[0].trim();
    return {
      buffer: data,
      contentType: responseType || inferContentTypeFromUrl(url),
    };
  } finally {
    clearTimeout(timer);
  }
}

// Fix Outlook HTML image references:
// Convert data URLs to CID attachments so recipients (especially Gmail) render them reliably.

async function fixInlineImageReferences(html, attachments) {
  if (!html) {
    return html;
  }

  const attachmentList = Array.isArray(attachments) ? attachments : [];
  let modified = html;
  let cidCounter = 0;
  const newAttachments = [];

  // PART 1: Convert data URLs to CID references
  const largeDataUrlRegex = /(<img[^>]*?)src="data:(image\/[^;]+);base64,([A-Za-z0-9+\/=]+)"([^>]*>)/gi;
  
  modified = modified.replace(largeDataUrlRegex, (match, before, mimeType, base64Data, after) => {
    try {
      const decoded = Buffer.from(base64Data, "base64");

      cidCounter++;
      const newCid = `converted-image-${cidCounter}-${Date.now().toString(36)}`;

      newAttachments.push({
        filename: `image${cidCounter}.${mimeType.split("/")[1] || "jpg"}`,
        content: decoded,
        contentType: mimeType,
        cid: newCid,
        contentDisposition: "inline"
      });

      log("info", "Converted data URL to CID", {
        size: decoded.length,
        cid: newCid,
        mimeType: mimeType
      });

      return `${before}src="cid:${newCid}"${after}`;
    } catch (e) {
      log("warn", "Failed to process data URL", { error: e.message });
    }
    return match;
  });

  // PART 2: Convert known external signature assets to CID attachments
  // This fixes Outlook Web rendering where remote images are blocked.
  const externalImageRegex = /(<img[^>]*?)src="(https?:\/\/[^"]+)"([^>]*>)/gi;
  const externalMatches = [];
  let match;
  while ((match = externalImageRegex.exec(modified)) !== null) {
    externalMatches.push({
      full: match[0],
      before: match[1],
      url: match[2],
      after: match[3],
    });
  }

  const urlToCid = new Map();
  for (const img of externalMatches) {
    if (!isKnownSignatureAssetUrl(img.url)) continue;

    let cid = urlToCid.get(img.url);
    if (!cid) {
      try {
        const { buffer, contentType } = await fetchBufferWithTimeout(img.url, 7000);
        if (!buffer || buffer.length === 0) {
          throw new Error("empty image payload");
        }
        if (buffer.length > 1024 * 1024) {
          throw new Error(`image too large (${buffer.length} bytes)`);
        }

        const hash = crypto.createHash("sha1").update(img.url).digest("hex").slice(0, 12);
        cid = `sigimg-${hash}`;
        urlToCid.set(img.url, cid);

        newAttachments.push({
          filename: filenameFromUrl(img.url, `signature-${hash}.png`),
          content: buffer,
          contentType: contentType || inferContentTypeFromUrl(img.url),
          cid,
          contentDisposition: "inline",
        });

        log("info", "Converted signature asset URL to CID", {
          url: img.url,
          cid,
          size: buffer.length,
        });
      } catch (e) {
        log("warn", "Failed to inline signature asset URL", {
          url: img.url,
          error: e.message,
        });
        continue;
      }
    }

    modified = modified.replace(img.full, `${img.before}src="cid:${cid}"${img.after}`);
  }

  // PART 2 intentionally disabled:
  // Heuristic "no-src -> sequential CID" remapping can mismatch image placeholders
  // and distort layouts in forwarded Outlook HTML. We only apply deterministic rewrites.

  if (newAttachments.length > 0) {
    attachmentList.push(...newAttachments);
    log("info", "Added new CID attachments", { count: newAttachments.length });
  }

  return modified;
}


// Office 365 SMTP transporter with OAuth2 for inline image emails
async function sendViaO365SMTP(senderEmail, mailOptions) {
  const { ConfidentialClientApplication } = require('@azure/msal-node');
  
  const msalConfig = {
    auth: {
      clientId: CONFIG.clientId,
      authority: `https://login.microsoftonline.com/${CONFIG.tenantId}`,
      clientCertificate: {
        thumbprint: CONFIG.certThumbprint,
        privateKey: fs.readFileSync(CONFIG.certPath, 'utf8'),
      },
    },
  };
  
  const cca = new ConfidentialClientApplication(msalConfig);
  const tokenResponse = await cca.acquireTokenByClientCredential({
    scopes: ['https://outlook.office365.com/.default'],
  });
  
  const o365Transport = nodemailer.createTransport({
    host: 'smtp.office365.com',
    port: 587,
    secure: false,
    auth: {
      type: 'OAuth2',
      user: senderEmail,
      accessToken: tokenResponse.accessToken,
    },
  });
  
  await o365Transport.sendMail(mailOptions);
  log('info', 'Email sent via O365 SMTP', { sender: senderEmail });
}


async function sendEmail(senderEmail, mailOptions, rawEmail) {
  const tenantDomains = ["surterreproperties.com", "sandstonefin.com", "bluewaterescrow.com"];
  const senderDomain = senderEmail.toLowerCase().split("@")[1];
  const threadedMessage = hasThreadingContext(mailOptions);
  const hasRawMime = !!(rawEmail && typeof rawEmail === "string" && rawEmail.trim());
  
  // Keep Graph as primary:
  // - MIME mode preserves reply/forward threading headers.
  // - MIME mode is also used when raw MIME is available to preserve structure/CID fidelity.
  // - JSON mode is used for brand-new messages without raw MIME.
  if (CONFIG.useGraphAPI && graphClient && tenantDomains.includes(senderDomain)) {
    try {
      if (threadedMessage || hasRawMime) {
        await sendViaGraphAPIMime(senderEmail, mailOptions, rawEmail);
        return { method: "graph_api_mime" };
      }
      await sendViaGraphAPI(senderEmail, mailOptions);
      return { method: "graph_api_json" };
    } catch (error) {
      log("warn", "Graph API send failed, falling back to SMTP", {
        error: error.message,
        graphMode: threadedMessage ? "mime" : "json",
      });
      if (!mailOptions.headers) mailOptions.headers = {};
      mailOptions.headers["X-SignatureAI-Processed"] = "true";
      mailOptions.headers["X-SignatureAI-Version"] = "2.5.0";
    }
  }

  // Fallback to SMTP relay
  if (rawEmail) {
    await smtpTransporter.sendMail({
      envelope: mailOptions.envelope,
      raw: rawEmail,
    });
  } else {
    await smtpTransporter.sendMail(mailOptions);
  }
  return { method: "smtp_relay" };
}

const server = new SMTPServer({
  secure: false,
  authOptional: true,
  disabledCommands: ["AUTH"],
  size: CONFIG.maxEmailSize,
  socketTimeout: CONFIG.connectionTimeout,
  closeTimeout: 30000,

  onData(stream, session, callback) {
    const chunks = [];
    let totalSize = 0;

    stream.on("data", (chunk) => {
      totalSize += chunk.length;
      if (totalSize > CONFIG.maxEmailSize) {
        stream.destroy();
        callback(new Error("Message size exceeds limit"));
        return;
      }
      chunks.push(chunk);
    });

    stream.on("end", async () => {
      let reservedBccKeys = [];
      try {
        const emailData = Buffer.concat(chunks).toString();
        const parsed = await simpleParser(emailData);

        const senderEmail = parsed.from?.value?.[0]?.address || "";
        const recipientEmail = parsed.to?.value?.[0]?.address || "";
        const subject = parsed.subject || "(no subject)";
        const senderEmailLower = senderEmail.toLowerCase();
        const envelopeRecipients = session.envelope?.rcptTo?.map(r => r.address.toLowerCase()).sort() || [];
        const messageId = (parsed.messageId || "").toLowerCase().trim();
        const subjectKey = (subject || "").toLowerCase().trim();
        const dateKey = parsed.date ? new Date(parsed.date).toISOString() : "";
        const threadIndexKey = String(parsed.headers?.get("thread-index") || "").trim();
        const inReplyToKey = Array.isArray(parsed.inReplyTo)
          ? parsed.inReplyTo.join("|")
          : String(parsed.inReplyTo || "");
        const bodyKey = String(parsed.text || parsed.html || "")
          .replace(/\s+/g, " ")
          .slice(0, 2048);
        const routingHash = crypto
          .createHash("sha1")
          .update(`${senderEmailLower}|${subjectKey}|${dateKey}|${threadIndexKey}|${inReplyToKey}|${bodyKey}`)
          .digest("hex")
          .slice(0, 24);
        const routingKey = `${senderEmailLower}-${routingHash}`;
        const messageKey = messageId
          ? `${messageId}-${senderEmailLower}-${envelopeRecipients.join("|")}`
          : `${routingKey}-${envelopeRecipients.join("|")}`;

        if (messageKey && processedMessages.has(messageKey)) {
          log("info", "Duplicate message detected - discarding to prevent double delivery", {
            sender: sanitizeForLog(senderEmail),
            envelopeCount: envelopeRecipients.length,
          });
          // Do NOT send again - just acknowledge and discard
          // The original was already sent via Graph API
          callback();
          return;
        }

        if (parsed.headers?.get("x-signatureai-processed")) {
          log("info", "Already processed (header found) - discarding to prevent double delivery");
          // Do NOT send again - just acknowledge and discard
          // The original was already sent via Graph API
          callback();
          return;
        }

        if (messageKey) {
          processedMessages.set(messageKey, Date.now());
        } else {
          log("debug", "Skipping duplicate suppression: missing Message-ID", {
            sender: sanitizeForLog(senderEmail),
            envelopeCount: envelopeRecipients.length,
          });
        }

        log("info", "Processing email", { sender: sanitizeForLog(senderEmail), recipient: sanitizeForLog(recipientEmail), hasHtml: !!parsed.html, hasText: !!parsed.text });

        // Get recipients from SMTP envelope (includes BCC which is stripped from headers)
        const toRecipients = (parsed.to?.value || []).map(r => r.address.toLowerCase());
        const ccRecipients = (parsed.cc?.value || []).map(r => r.address.toLowerCase());
        
        // BCC = envelope recipients minus TO and CC
        const headerRecipients = new Set([...toRecipients, ...ccRecipients]);
        // Ignore sender-self BCC fan-out copies to prevent duplicate Sent items
        // when Outlook/Exchange splits a submission into header-recipient and sender-BCC copies.
        const rawBccRecipients = envelopeRecipients.filter(
          (r) => !headerRecipients.has(r) && r !== senderEmailLower
        );
        const bccRecipients = [...new Set(rawBccRecipients)];
        const unsentBccRecipients = [];
        for (const recipient of bccRecipients) {
          const reservationKey = `${routingKey}-${recipient}`;
          if (bccRecipientsSent.has(reservationKey)) continue;
          bccRecipientsSent.set(reservationKey, Date.now());
          reservedBccKeys.push(reservationKey);
          unsentBccRecipients.push(recipient);
        }
        const envelopeIncludesHeaderRecipient = envelopeRecipients.some(r => headerRecipients.has(r));
        
        // Build BCC string for Graph API
        const bccString = unsentBccRecipients.length > 0 ? unsentBccRecipients.join(", ") : null;
        
        log("debug", "Recipients calculated", { 
          envelope: envelopeRecipients.length, 
          to: toRecipients.length, 
          cc: ccRecipients.length, 
          bcc: bccRecipients.length,
          bccUnsent: unsentBccRecipients.length,
        });

        const allRecipients = [...new Set([...envelopeRecipients])];

        const mailOptions = {
          envelope: { from: parsed.from?.value?.[0]?.address, to: allRecipients },
          from: parsed.from?.text,
          to: parsed.to?.text,
          cc: parsed.cc?.text,
          bcc: bccString,
          replyTo: parsed.replyTo?.text,
          subject: parsed.subject,
          references: parsed.references,
          inReplyTo: parsed.inReplyTo,
          headers: { "X-SignatureAI-Processed": "true", "X-SignatureAI-Version": "2.5.0" },
          attachments: parsed.attachments?.map((att) => ({
            filename: att.filename,
            content: att.content,
            contentType: att.contentType,
            cid: att.cid,
            contentDisposition: att.contentDisposition,
          })),
        };

        // Prevent duplicate visible copies when Exchange fans out a single message
        // into multiple SMTP submissions (e.g., one header-recipient copy + BCC copy).
        // Send To/Cc only once per messageId/sender; later copies deliver only BCC deltas.
        let suppressHeaderRecipients = false;
        if (routingKey) {
          if (!envelopeIncludesHeaderRecipient && bccRecipients.length > 0) {
            suppressHeaderRecipients = true;
          } else if (envelopeIncludesHeaderRecipient && headerRecipientsSent.has(routingKey)) {
            suppressHeaderRecipients = true;
          } else if (envelopeIncludesHeaderRecipient) {
            headerRecipientsSent.set(routingKey, Date.now());
          }
        }

        if (suppressHeaderRecipients) {
          mailOptions.to = null;
          mailOptions.cc = null;
          log("info", "Suppressing duplicate To/Cc for fan-out copy", {
            sender: sanitizeForLog(senderEmail),
            subject: sanitizeForLog(subject),
            envelopeCount: envelopeRecipients.length,
            bccCount: unsentBccRecipients.length,
          });
        }

        // When To/Cc suppressed but BCC exists, force JSON mode to avoid
        // MIME mode re-sending to suppressed header recipients
        if (suppressHeaderRecipients && mailOptions.bcc) {
          mailOptions.references = undefined;
          mailOptions.inReplyTo = undefined;
          log("info", "BCC-only fan-out: forcing JSON mode", {
            sender: sanitizeForLog(senderEmail),
            bccCount: unsentBccRecipients.length,
          });
        }

        if (suppressHeaderRecipients && !mailOptions.bcc) {
          log("info", "Skipping fan-out copy with no remaining recipients", {
            sender: sanitizeForLog(senderEmail),
            subject: sanitizeForLog(subject),
            envelopeCount: envelopeRecipients.length,
          });
          await logProcessing(
            senderEmail,
            recipientEmail,
            subject,
            "skipped",
            null,
            "success",
            "Skipped duplicate fan-out copy with no remaining recipients"
          );
          callback();
          return;
        }

        const calendarBypass = isCalendarMessage(parsed, emailData);
        if (calendarBypass) {
          const modifiedEmailData = addLoopPreventionHeaders(emailData);
          const sendResult = await sendEmail(senderEmail, mailOptions, modifiedEmailData);
          log("info", "Calendar bypass: preserved native invite/RSVP behavior", {
            sender: sanitizeForLog(senderEmail),
            subject: sanitizeForLog(subject),
            method: sendResult.method,
            bccCount: unsentBccRecipients.length,
          });
          reservedBccKeys = [];
          await logProcessing(
            senderEmail,
            recipientEmail,
            subject,
            "passthrough",
            null,
            "success",
            "Calendar bypass: preserved native invite/RSVP behavior"
          );
          callback();
          return;
        }

        const { html, text, modified, skipped, templateName, error, wasPlainText, signatureAttachment } = await injectSignature(parsed, senderEmail);
        const hasInlineCidAttachments = (parsed.attachments || []).some(
          (att) => att.cid && att.contentDisposition === "inline"
        );
        const hasCidHtmlReferences = /cid:/i.test(parsed.html || "");
        const preserveOriginalMime = modified && (hasInlineCidAttachments || hasCidHtmlReferences);

        let sendResult;
        if (modified && !preserveOriginalMime) {
          const mutableAttachments = Array.isArray(parsed.attachments) ? [...parsed.attachments] : [];
          mailOptions.html = await fixInlineImageReferences(html, mutableAttachments);
          // Re-set attachments to include any new ones added by the fix
          mailOptions.attachments = [
            ...mutableAttachments.map((att) => ({ filename: att.filename, content: att.content, contentType: att.contentType, cid: att.cid, contentDisposition: att.contentDisposition })),
            ...(signatureAttachment ? [signatureAttachment] : [])
          ];
          mailOptions.text = text;
          sendResult = await sendEmail(senderEmail, mailOptions, null);
          reservedBccKeys = [];
          log("info", "Signature added", { wasPlainText, method: sendResult.method });
        } else if (preserveOriginalMime) {
          log("warn", "Bypassing signature injection to preserve inline CID/MIME fidelity", {
            sender: sanitizeForLog(senderEmail),
            inlineCidAttachments: (parsed.attachments || []).filter(att => att.cid && att.contentDisposition === "inline").length
          });

          const mutableAttachments = Array.isArray(parsed.attachments) ? [...parsed.attachments] : [];
          mailOptions.html = await fixInlineImageReferences(html, mutableAttachments);
          mailOptions.attachments = [
            ...mutableAttachments.map((att) => ({ filename: att.filename, content: att.content, contentType: att.contentType, cid: att.cid, contentDisposition: att.contentDisposition })),
            ...(signatureAttachment ? [signatureAttachment] : [])
          ];
          mailOptions.text = text;
          // Rebuild MIME from normalized mailOptions so HTML/CID fixes are preserved.
          // Passing raw inbound MIME here can replay malformed/plain-text-forward bodies.
          sendResult = await sendEmail(senderEmail, mailOptions, null);
          reservedBccKeys = [];
          log("info", "Rebuilt send with preserved CID/MIME completed", { method: sendResult.method });
        } else {
          // Non-calendar passthrough: avoid MIME re-send to prevent duplicate Sent items.
          const mutableAttachments = Array.isArray(parsed.attachments) ? [...parsed.attachments] : [];
          mailOptions.html = await fixInlineImageReferences(html, mutableAttachments);
          mailOptions.attachments = [
            ...mutableAttachments.map((att) => ({ filename: att.filename, content: att.content, contentType: att.contentType, cid: att.cid, contentDisposition: att.contentDisposition })),
            ...(signatureAttachment ? [signatureAttachment] : [])
          ];
          mailOptions.text = text;
          sendResult = await sendEmail(senderEmail, mailOptions, null);
          reservedBccKeys = [];
          log("info", "Passthrough without MIME re-wrap", { method: sendResult.method });
        }

        if (modified && !preserveOriginalMime) {

          await logProcessing(senderEmail, recipientEmail, subject, "signature_added", templateName, "success", `Signature injected via ${sendResult.method}${wasPlainText ? " (plain->HTML)" : ""}`);
        } else if (skipped === "duplicate") {
          await logProcessing(senderEmail, recipientEmail, subject, "skipped", templateName, "success", "Anti-stacking: signature exists");
        } else if (error) {
          await logProcessing(senderEmail, recipientEmail, subject, "error", null, "error", error);
        } else {
          await logProcessing(senderEmail, recipientEmail, subject, "passthrough", null, "success", "No template assigned");
        }

        callback();
      } catch (error) {
        for (const key of reservedBccKeys) {
          bccRecipientsSent.delete(key);
        }
        log("error", "Processing error - attempting passthrough", { error: error.message });
        // CRITICAL: Never lose emails - try to forward original on any error
        try {
          const emailData = Buffer.concat(chunks).toString();
          await smtpTransporter.sendMail({
            envelope: { from: session.envelope?.mailFrom?.address, to: session.envelope?.rcptTo?.map(r => r.address) },
            raw: emailData
          });
          log("info", "Emergency passthrough succeeded");
          callback();
        } catch (fallbackError) {
          log("error", "Emergency passthrough also failed", { error: fallbackError.message });
          callback(); // Still accept to prevent bounce loops - email may be lost but won't bounce back
        }
      }
    });

    stream.on("error", (err) => {
      log("error", "Stream error", { error: err.message });
      callback(); // Accept anyway to prevent bounces
    });
  },

  onConnect(session, callback) {
    log("debug", "Connection established", { remoteAddress: session.remoteAddress });
    callback();
  },

  onClose(session) {
    log("debug", "Connection closed", { remoteAddress: session.remoteAddress });
  },
});

function gracefulShutdown(signal) {
  log("info", `Received ${signal}, shutting down gracefully...`);
  clearInterval(cleanupInterval);
  server.close(() => {
    log("info", "SMTP server closed");
    pool.end(() => {
      log("info", "Database pool closed");
      process.exit(0);
    });
  });
  setTimeout(() => process.exit(1), 30000);
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));
process.on("uncaughtException", (err) => { log("error", "Uncaught exception", { error: err.message }); gracefulShutdown("uncaughtException"); });
process.on("unhandledRejection", (reason) => log("error", "Unhandled rejection", { reason: String(reason) }));

server.listen(CONFIG.port, CONFIG.host, () => {
  log("info", "SignatureAI SMTP Filter started", {
    port: CONFIG.port,
    host: CONFIG.host,
    version: "2.5.0",
    graphAPI: CONFIG.useGraphAPI && graphClient ? "enabled" : "disabled"
  });
});

server.on("error", (err) => log("error", "SMTP Server error", { error: err.message }));
