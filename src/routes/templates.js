const express = require("express");
const router = express.Router();
const { pool } = require("../db");
const crypto = require("crypto");
const Handlebars = require("handlebars");
const designRenderer = require("../services/design-renderer");

function hasOwn(obj, key) {
  return Object.prototype.hasOwnProperty.call(obj || {}, key);
}

function parseJsonInput(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return fallback;
    try {
      return JSON.parse(trimmed);
    } catch {
      return fallback;
    }
  }
  if (typeof value === "object") return value;
  return fallback;
}

function toBoolean(value, fallback) {
  if (value === undefined || value === null) return fallback;
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    const v = value.trim().toLowerCase();
    if (v === "true" || v === "1" || v === "yes" || v === "on") return true;
    if (v === "false" || v === "0" || v === "no" || v === "off") return false;
  }
  return fallback;
}

function htmlToPlainText(html) {
  if (!html) return "";
  return String(html)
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

function escapeHtml(text) {
  if (!text) return "";
  return String(text)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderLegacyHtml(templateHtml, userData) {
  const customAttribute1 = userData.customAttribute1 || "";
  let html = String(templateHtml || "")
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

  if (customAttribute1) {
    html = html.replace(/%%CustomAttribute1%%/gi, escapeHtml(customAttribute1));
  } else {
    html = html
      .replace(/<a[^>]*href="%%CustomAttribute1%%"[^>]*>%%CustomAttribute1%%<\/a>\s*\|\s*/gi, "")
      .replace(/%%CustomAttribute1%%\s*\|\s*/gi, "")
      .replace(/%%CustomAttribute1%%/gi, "");
  }

  // Keep compatibility for templates that still use Handlebars syntax.
  try {
    html = Handlebars.compile(html)(userData);
  } catch {
    // Keep partially-rendered HTML if Handlebars parse fails.
  }

  return html;
}

function renderLegacyText(templateText, templateHtml, userData) {
  const customAttribute1 = userData.customAttribute1 || "";
  let text = String(templateText || htmlToPlainText(templateHtml || ""))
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
    .replace(/%%CustomAttribute1%%/gi, customAttribute1);

  try {
    text = Handlebars.compile(text)(userData);
  } catch {
    // Keep partially-rendered text if Handlebars parse fails.
  }

  return text;
}

function normalizePreviewUserData(input) {
  const raw = input || {};
  const displayName = raw.displayName || raw.name || "";
  return {
    displayName,
    title: raw.title || raw.jobTitle || "",
    phone: raw.phone || raw.mobilePhone || "",
    mobilePhone: raw.mobilePhone || raw.phone || "",
    department: raw.department || "",
    email: raw.email || raw.mail || "",
    company: raw.company || raw.companyName || "",
    streetAddress: (raw.streetAddress || "").replace(/\s*•\s*/g, " | "),
    zipCode: raw.zipCode || raw.postalCode || "",
    customAttribute1: raw.customAttribute1 || raw.website || "",
    website: raw.website || raw.customAttribute1 || "",
    firstName: raw.firstName || (displayName ? String(displayName).split(" ")[0] : ""),
    lastName: raw.lastName || (displayName ? String(displayName).split(" ").slice(1).join(" ") : ""),
    hasPhoto: !!raw.hasPhoto,
    photoThumb: raw.photoThumb || null,
    dre: raw.dre || "",
  };
}

// List templates
router.get("/", async (req, res) => {
  try {
    const pageNum = Math.max(parseInt(req.query.page, 10) || 1, 1);
    const limitNum = Math.min(Math.max(parseInt(req.query.limit, 10) || 20, 1), 100);
    const offset = (pageNum - 1) * limitNum;
    const { status, search } = req.query;

    const whereClauses = [];
    const params = [];

    if (status) {
      params.push(String(status));
      whereClauses.push(`status = $${params.length}`);
    }

    if (search) {
      params.push(`%${String(search)}%`);
      whereClauses.push(`(name ILIKE $${params.length} OR description ILIKE $${params.length})`);
    }

    const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(" AND ")}` : "";

    const dataQuery = `SELECT * FROM templates ${whereSql} ORDER BY updated_at DESC LIMIT $${params.length + 1} OFFSET $${params.length + 2}`;
    const dataParams = [...params, limitNum, offset];

    const countQuery = `SELECT COUNT(*)::int AS count FROM templates ${whereSql}`;

    const [result, countResult] = await Promise.all([
      pool.query(dataQuery, dataParams),
      pool.query(countQuery, params),
    ]);

    const total = countResult.rows[0]?.count || 0;
    res.json({
      data: result.rows,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        pages: Math.max(Math.ceil(total / limitNum), 1),
      },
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
    const { name, description, html_template, text_template, status } = req.body;

    if (!name || !String(name).trim()) {
      return res.status(400).json({ error: "Template name is required" });
    }
    if (typeof html_template !== "string") {
      return res.status(400).json({ error: "html_template is required" });
    }

    const variables = parseJsonInput(req.body.variables, []);
    const conditions = parseJsonInput(req.body.conditions, []);
    const designSettings = parseJsonInput(req.body.design_settings, {});
    const useHybrid = hasOwn(req.body, "use_hybrid")
      ? toBoolean(req.body.use_hybrid, false)
      : toBoolean(designSettings.hybridMode, false);

    const fingerprint = crypto.createHash("sha256").update(html_template).digest("hex").slice(0, 16);

    const result = await pool.query(
      `INSERT INTO templates (
         name, description, html_template, text_template, variables, conditions,
         status, fingerprint, created_by, use_hybrid, design_settings
       ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING *`,
      [
        String(name).trim(),
        description || null,
        html_template,
        text_template || null,
        JSON.stringify(variables),
        JSON.stringify(conditions),
        status || "draft",
        fingerprint,
        req.session?.user?.email || null,
        useHybrid,
        JSON.stringify(designSettings),
      ]
    );

    res.status(201).json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Update template (safe merge to avoid wiping design settings unexpectedly)
router.put("/:id", async (req, res) => {
  try {
    const existingResult = await pool.query("SELECT * FROM templates WHERE id = $1", [req.params.id]);
    if (existingResult.rows.length === 0) {
      return res.status(404).json({ error: "Template not found" });
    }

    const existing = existingResult.rows[0];
    const nextName = hasOwn(req.body, "name") ? req.body.name : existing.name;
    const nextDescription = hasOwn(req.body, "description") ? req.body.description : existing.description;
    const nextHtml = hasOwn(req.body, "html_template") ? req.body.html_template : existing.html_template;
    const nextText = hasOwn(req.body, "text_template") ? req.body.text_template : existing.text_template;
    const nextStatus = hasOwn(req.body, "status") ? req.body.status : existing.status;

    if (!nextName || !String(nextName).trim()) {
      return res.status(400).json({ error: "Template name is required" });
    }
    if (typeof nextHtml !== "string") {
      return res.status(400).json({ error: "html_template must be a string" });
    }

    const nextVariables = hasOwn(req.body, "variables")
      ? parseJsonInput(req.body.variables, [])
      : (existing.variables || []);

    const nextConditions = hasOwn(req.body, "conditions")
      ? parseJsonInput(req.body.conditions, [])
      : (existing.conditions || []);

    const nextDesignSettings = hasOwn(req.body, "design_settings")
      ? parseJsonInput(req.body.design_settings, {})
      : (existing.design_settings || {});

    const nextUseHybrid = hasOwn(req.body, "use_hybrid")
      ? toBoolean(req.body.use_hybrid, existing.use_hybrid)
      : (hasOwn(req.body, "design_settings") && typeof nextDesignSettings.hybridMode === "boolean"
        ? nextDesignSettings.hybridMode
        : existing.use_hybrid);

    const fingerprint = crypto.createHash("sha256").update(nextHtml).digest("hex").slice(0, 16);

    const result = await pool.query(
      `UPDATE templates
       SET name = $1,
           description = $2,
           html_template = $3,
           text_template = $4,
           variables = $5,
           conditions = $6,
           fingerprint = $7,
           status = $8,
           use_hybrid = $9,
           design_settings = $10,
           version = version + 1,
           updated_at = NOW()
       WHERE id = $11
       RETURNING *`,
      [
        String(nextName).trim(),
        nextDescription || null,
        nextHtml,
        nextText || null,
        JSON.stringify(nextVariables),
        JSON.stringify(nextConditions),
        fingerprint,
        nextStatus || "draft",
        nextUseHybrid,
        JSON.stringify(nextDesignSettings),
        req.params.id,
      ]
    );

    res.json(result.rows[0]);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Delete template
router.delete("/:id", async (req, res) => {
  try {
    const inUse = await pool.query(
      "SELECT COUNT(*)::int AS count FROM users WHERE assigned_template = $1",
      [req.params.id]
    );

    if ((inUse.rows[0]?.count || 0) > 0) {
      return res.status(409).json({
        error: "Template is assigned to one or more users. Reassign users before deleting.",
      });
    }

    const deleted = await pool.query("DELETE FROM templates WHERE id = $1 RETURNING id", [req.params.id]);
    if (deleted.rows.length === 0) {
      return res.status(404).json({ error: "Template not found" });
    }

    res.status(204).send();
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Preview template using the same rendering strategy used by SMTP flow.
router.post("/:id/preview", async (req, res) => {
  try {
    const templateResult = await pool.query("SELECT * FROM templates WHERE id = $1", [req.params.id]);
    if (templateResult.rows.length === 0) {
      return res.status(404).json({ error: "Template not found" });
    }

    const template = templateResult.rows[0];
    const mergedUser = {
      ...(req.body?.userData || {}),
      ...(req.body?.recipientData || {}),
    };
    const userData = normalizePreviewUserData(mergedUser);

    const designSettings = parseJsonInput(template.design_settings, {});
    const hasDesigner = Array.isArray(designSettings.elements) && designSettings.elements.length > 0;

    if (hasDesigner) {
      const renderResult = await designRenderer.renderDesignToImage(designSettings, userData);
      const imageBuffer = renderResult.buffer || renderResult;
      const base64 = imageBuffer.toString("base64");
      const width = renderResult.width || designSettings.canvasWidth || designSettings.width || 500;
      const height = renderResult.height || designSettings.canvasHeight || designSettings.height || 250;
      const contentId = "preview-signature";

      const useHybrid = !!(template.use_hybrid || designSettings.hybridMode === true);
      let html;
      if (useHybrid) {
        html = designRenderer.generateHybridHtml(designSettings, userData, width, height, contentId);
      } else {
        html = designRenderer.generateImageOnlyHtml(width, height, contentId, designSettings.background || "#ffffff");
      }

      html = html.replace(new RegExp(`cid:${contentId}`, "g"), `data:image/png;base64,${base64}`);
      const text = renderLegacyText(template.text_template, template.html_template, userData);

      return res.json({
        html,
        text,
        renderType: useHybrid ? "visual-designer-hybrid" : "visual-designer-image",
        width,
        height,
      });
    }

    const html = renderLegacyHtml(template.html_template, userData);
    const text = renderLegacyText(template.text_template, template.html_template, userData);

    return res.json({ html, text, renderType: "legacy-html-template" });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
