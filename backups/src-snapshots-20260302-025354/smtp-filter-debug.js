/**
 * SignatureAI SMTP Content Filter
 * Receives emails from Postfix, injects signatures, returns to Postfix
 *
 * Security: Parameterized queries, input validation, size limits
 * Version: 2.0.1 - Debug
 */

const { SMTPServer } = require("smtp-server");
const { simpleParser } = require("mailparser");
const nodemailer = require("nodemailer");
const { Pool } = require("pg");

// Configuration with secure defaults
const CONFIG = {
  port: parseInt(process.env.SMTP_PORT) || 10025,
  host: process.env.SMTP_HOST || "127.0.0.1",
  maxEmailSize: parseInt(process.env.MAX_EMAIL_SIZE) || 50 * 1024 * 1024,
  messageCacheTTL: parseInt(process.env.MESSAGE_CACHE_TTL) || 60000,
  connectionTimeout: parseInt(process.env.CONNECTION_TIMEOUT) || 60000,
  reinjectionPort: parseInt(process.env.REINJECTION_PORT) || 10026,
};

// Database connection pool with secure configuration
const pool = new Pool({
  connectionString:
    process.env.DATABASE_URL ||
    "postgresql://signatureai:sigai2024@localhost:5432/signatureai",
  max: 20,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});

// Handle pool errors
pool.on("error", (err) => {
  console.error("Database pool error:", err.message);
});

// Track recently processed message IDs to prevent duplicates
const processedMessages = new Map();

// Clean old entries periodically
const cleanupInterval = setInterval(() => {
  const now = Date.now();
  for (const [key, timestamp] of processedMessages) {
    if (now - timestamp > CONFIG.messageCacheTTL) {
      processedMessages.delete(key);
    }
  }
}, 30000);

// Transporter to send processed mail back to Postfix
const transporter = nodemailer.createTransport({
  host: "127.0.0.1",
  port: CONFIG.reinjectionPort,
  secure: false,
  tls: { rejectUnauthorized: false },
  connectionTimeout: CONFIG.connectionTimeout,
  greetingTimeout: 30000,
  socketTimeout: CONFIG.connectionTimeout,
});

// Structured logging helper
function log(level, message, meta = {}) {
  const timestamp = new Date().toISOString();
  const logEntry = { timestamp, level, message, ...meta };
  console.log(JSON.stringify(logEntry));
}

// Log processing to database with error handling
async function logProcessing(
  senderEmail,
  recipientEmail,
  subject,
  action,
  templateUsed,
  status,
  message
) {
  try {
    const truncatedSubject = subject ? subject.substring(0, 255) : "(no subject)";
    await pool.query(
      "INSERT INTO processing_logs (sender_email, recipient_email, subject, action, template_used, status, message) VALUES (\$1, \$2, \$3, \$4, \$5, \$6, \$7)",
      [
        senderEmail,
        recipientEmail,
        truncatedSubject,
        action,
        templateUsed,
        status,
        message,
      ]
    );
  } catch (err) {
    log("error", "Failed to log processing", { error: err.message });
  }
}

// Sanitize string for logging (prevent log injection)
function sanitizeForLog(str) {
  if (!str) return "";
  return str.replace(/[\r\n]/g, "").substring(0, 254);
}

// Convert HTML signature to plain text
function htmlToPlainText(html) {
  if (!html) return "";
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<\/div>/gi, "\n")
    .replace(/<\/tr>/gi, "\n")
    .replace(/<\/td>/gi, " ")
    .replace(/<a[^>]*href="([^"]*)"[^>]*>([^<]*)<\/a>/gi, "\$2")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&reg;/gi, "®")
    .replace(/&#\d+;/g, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

// Check if email already has signature (anti-stacking)
function hasExistingSignature(html, text) {
  // Patterns that indicate start of quoted/reply content
  const replyPatterns = [
    /<div[^>]*class="[^"]*gmail_quote[^"]*"[^>]*>/i,
    /<div[^>]*id="divRplyFwdMsg"[^>]*>/i,
    /<div[^>]*id="appendonsend"[^>]*>/i,
    /<blockquote[^>]*type="cite"[^>]*>/i,
    /-----\s*Original\s+Message\s*-----/i,
    /-{3,}\s*Forwarded\s+message\s*-{3,}/i,
    />\s*On\s+.*wrote:/i,
  ];

  // Get only the NEW content (before any quoted replies)
  let newHtml = html || "";
  let newText = text || "";

  for (const pattern of replyPatterns) {
    const htmlMatch = newHtml.match(pattern);
    if (htmlMatch) {
      newHtml = newHtml.substring(0, htmlMatch.index);
    }
    const textMatch = newText.match(pattern);
    if (textMatch) {
      newText = newText.substring(0, textMatch.index);
    }
  }

  // Also check for "On ... wrote:" pattern in text
  const onWroteMatch = newText.match(/\n>\s*On\s+/i);
  if (onWroteMatch) {
    newText = newText.substring(0, onWroteMatch.index);
  }

  // Now check only the NEW content for existing signature
  if (newHtml && newHtml.includes("<!-- SignatureAI -->")) {
    return true;
  }
  if (newText && newText.includes("-- SignatureAI")) {
    return true;
  }
  if (
    newHtml &&
    newHtml.includes("DRE#01778230") &&
    newHtml.includes("SURTERRE PROPERTIES")
  ) {
    return true;
  }
  return false;
}

// Escape HTML entities to prevent XSS
function escapeHtml(text) {
  if (!text) return "";
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/\x27/g, "&#039;");
}

// Signature injection logic
async function injectSignature(parsed, senderEmail) {
  try {
    // Validate sender email format
    if (!senderEmail || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(senderEmail)) {
      log("warn", "Invalid sender email format", {
        senderEmail: sanitizeForLog(senderEmail),
      });
      return {
        html: parsed.html,
        text: parsed.text,
        modified: false,
        templateName: null,
      };
    }

    // Get user and template from database (parameterized query)
    const result = await pool.query(
      \`
      SELECT u.*, t.html_template, t.text_template, t.name as template_name
      FROM users u
      LEFT JOIN templates t ON u.assigned_template = t.id
      WHERE LOWER(u.email) = LOWER(\$1) AND u.signature_enabled = true AND t.id IS NOT NULL
    \`,
      [senderEmail]
    );

    if (result.rows.length === 0) {
      log("info", "No signature configured", {
        sender: sanitizeForLog(senderEmail),
      });
      return {
        html: parsed.html,
        text: parsed.text,
        modified: false,
        templateName: null,
      };
    }

    const user = result.rows[0];

    // Check for existing signature FIRST
    if (hasExistingSignature(parsed.html, parsed.text)) {
      log("info", "Signature already exists, skipping", {
        sender: sanitizeForLog(senderEmail),
      });
      return {
        html: parsed.html,
        text: parsed.text,
        modified: false,
        skipped: "duplicate",
        templateName: user.template_name,
      };
    }

    log("info", "Injecting signature", {
      sender: sanitizeForLog(senderEmail),
      displayName: sanitizeForLog(user.display_name),
    });

    // Prepare user data for template
    const userData = {
      displayName: user.display_name || "",
      title: user.title || "",
      phone: user.phone || "",
      department: user.department || "",
      email: user.email || "",
    };

    // Replace placeholders in HTML template
    let signatureHtml = user.html_template || "";
    signatureHtml = signatureHtml.replace(
      /%%DisplayName%%/gi,
      escapeHtml(userData.displayName)
    );
    signatureHtml = signatureHtml.replace(
      /%%Title%%/gi,
      escapeHtml(userData.title)
    );
    signatureHtml = signatureHtml.replace(
      /%%PhoneNumber%%/gi,
      escapeHtml(userData.phone)
    );
    signatureHtml = signatureHtml.replace(
      /%%Phone%%/gi,
      escapeHtml(userData.phone)
    );
    signatureHtml = signatureHtml.replace(
      /%%Department%%/gi,
      escapeHtml(userData.department)
    );
    signatureHtml = signatureHtml.replace(
      /%%Email%%/gi,
      escapeHtml(userData.email)
    );
    signatureHtml = signatureHtml.replace(/%%ZipCode%%/gi, "");
    signatureHtml = signatureHtml.replace(/%%StreetAddress%%/gi, "");

    // Create plain text version of signature
    let signatureText =
      user.text_template || htmlToPlainText(user.html_template || "");
    signatureText = signatureText.replace(/%%DisplayName%%/gi, userData.displayName);
    signatureText = signatureText.replace(/%%Title%%/gi, userData.title);
    signatureText = signatureText.replace(/%%PhoneNumber%%/gi, userData.phone);
    signatureText = signatureText.replace(/%%Phone%%/gi, userData.phone);
    signatureText = signatureText.replace(/%%Department%%/gi, userData.department);
    signatureText = signatureText.replace(/%%Email%%/gi, userData.email);

    let html = parsed.html || "";
    let text = parsed.text || "";
    let wasPlainText = !parsed.html;

    // If original was plain text, convert body to proper HTML
    if (wasPlainText && text) {
      log("debug", "Converting plain text email to HTML");
      const escapedText = escapeHtml(text).replace(/\n/g, "<br>\n");

      html = \`<!DOCTYPE html>
<html>
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
</head>
<body style="font-family: -apple-system, BlinkMacSystemFont, Segoe UI, Roboto, Arial, sans-serif; font-size: 14px; line-height: 1.5; color: #333333;">
<div>\${escapedText}</div>
</body>
</html>\`;
    }

    // Find insertion point for signature (before reply/forward markers)
    const replyPatterns = [
      /<div[^>]*class="[^"]*gmail_quote[^"]*"[^>]*>/i,
      /<div[^>]*id="divRplyFwdMsg"[^>]*>/i,
      /<div[^>]*id="appendonsend"[^>]*>/i,
      /<blockquote[^>]*type="cite"[^>]*>/i,
      /-----\s*Original\s+Message\s*-----/i,
      /-{3,}\s*Forwarded\s+message\s*-{3,}/i,
    ];

    let insertIndex = -1;
    for (const pattern of replyPatterns) {
      const match = html.match(pattern);
      if (match && (insertIndex === -1 || match.index < insertIndex)) {
        insertIndex = match.index;
      }
    }

    // Wrap signature with markers
    const wrappedSignatureHtml = \`
<br><br>
<!-- SignatureAI -->
\${signatureHtml}
<!-- /SignatureAI -->
\`;

    // Insert HTML signature
    if (insertIndex > -1) {
      html = html.slice(0, insertIndex) + wrappedSignatureHtml + html.slice(insertIndex);
      log("debug", "Smart placement: inserted before reply");
    } else {
      const bodyCloseMatch = html.match(/<\/body>/i);
      if (bodyCloseMatch) {
        html =
          html.slice(0, bodyCloseMatch.index) +
          wrappedSignatureHtml +
          html.slice(bodyCloseMatch.index);
      } else {
        html = html + wrappedSignatureHtml;
      }
      log("debug", "Appended signature at end");
    }

    // Update plain text version with signature
    text = text + "\n\n--\n" + signatureText;

    // DEBUG: Log that signature was successfully added to html
    const hasSignature = html.includes("<!-- SignatureAI -->");
    log("debug", "Signature injection result", {
      hasSignatureMarker: hasSignature,
      htmlLength: html.length,
      signatureHtmlLength: signatureHtml.length,
    });

    return {
      html,
      text,
      modified: true,
      templateName: user.template_name,
      wasPlainText,
    };
  } catch (error) {
    log("error", "Signature injection error", { error: error.message });
    return {
      html: parsed.html,
      text: parsed.text,
      modified: false,
      error: error.message,
    };
  }
}

// SMTP Server with security settings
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

      // Enforce size limit during streaming
      if (totalSize > CONFIG.maxEmailSize) {
        log("warn", "Email exceeds size limit", {
          size: totalSize,
          limit: CONFIG.maxEmailSize,
          remoteAddress: session.remoteAddress,
        });
        stream.destroy();
        callback(new Error("Message size exceeds limit"));
        return;
      }

      chunks.push(chunk);
    });

    stream.on("end", async () => {
      try {
        const emailData = Buffer.concat(chunks).toString();
        const parsed = await simpleParser(emailData);

        const senderEmail = parsed.from?.value?.[0]?.address || "";
        const recipientEmail = parsed.to?.value?.[0]?.address || "";
        const subject = parsed.subject || "(no subject)";

        // Create a unique key for this message
        const messageKey = \`\${parsed.messageId || ""}-\${senderEmail}-\${recipientEmail}\`;

        // Check if already processed (duplicate detection)
        if (processedMessages.has(messageKey)) {
          log("info", "Duplicate message detected, passing through", {
            messageKey,
          });
          await transporter.sendMail({
            envelope: {
              from: parsed.from?.value?.[0]?.address,
              to: (parsed.to?.value || []).map((r) => r.address),
            },
            raw: emailData,
          });
          callback();
          return;
        }

        // Check if already has our header
        const alreadyProcessed = parsed.headers?.get("x-signatureai-processed");
        if (alreadyProcessed) {
          log("info", "Already processed (header found), passing through");
          await transporter.sendMail({
            envelope: {
              from: parsed.from?.value?.[0]?.address,
              to: (parsed.to?.value || []).map((r) => r.address),
            },
            raw: emailData,
          });
          callback();
          return;
        }

        // Mark as processed
        processedMessages.set(messageKey, Date.now());

        log("info", "Processing email", {
          sender: sanitizeForLog(senderEmail),
          recipient: sanitizeForLog(recipientEmail),
          hasHtml: !!parsed.html,
          hasText: !!parsed.text,
        });

        // Inject signature
        const { html, text, modified, skipped, templateName, error, wasPlainText } =
          await injectSignature(parsed, senderEmail);

        // DEBUG: Log what we got back from injectSignature
        log("debug", "After injectSignature", {
          modified,
          htmlHasSignature: html?.includes("<!-- SignatureAI -->") || false,
          htmlLength: html?.length || 0,
        });

        // Build mail options with BCC support
        const allRecipients = [
          ...(parsed.to?.value || []).map((r) => r.address),
          ...(parsed.cc?.value || []).map((r) => r.address),
          ...(parsed.bcc?.value || []).map((r) => r.address),
        ].filter(Boolean);

        const mailOptions = {
          envelope: {
            from: parsed.from?.value?.[0]?.address,
            to: allRecipients,
          },
          from: parsed.from?.text,
          to: parsed.to?.text,
          cc: parsed.cc?.text,
          replyTo: parsed.replyTo?.text,
          subject: parsed.subject,
          references: parsed.references,
          inReplyTo: parsed.inReplyTo,
          headers: {
            "X-SignatureAI-Processed": "true",
            "X-SignatureAI-Version": "2.0.1",
          },
          attachments: parsed.attachments?.map((att) => ({
            filename: att.filename,
            content: att.content,
            contentType: att.contentType,
            cid: att.cid,
            contentDisposition: att.contentDisposition,
          })),
        };

        // Set content - ALWAYS set both html and text when modified
        if (modified) {
          mailOptions.html = html;
          mailOptions.text = text;
          log("debug", "Set mailOptions content", {
            htmlSet: !!mailOptions.html,
            textSet: !!mailOptions.text,
            htmlHasSignature: mailOptions.html?.includes("<!-- SignatureAI -->") || false,
          });
        } else if (html) {
          mailOptions.html = html;
          mailOptions.text = text;
        } else if (text) {
          mailOptions.text = text;
        }

        // Send through re-injection port
        if (!modified) {
          await transporter.sendMail({
            envelope: {
              from: parsed.from?.value?.[0]?.address,
              to: (parsed.to?.value || []).map((r) => r.address),
            },
            raw: emailData,
          });
          log("info", "Passthrough: original email forwarded unchanged");
        } else {
          // DEBUG: Final check before sending
          log("debug", "About to send modified email", {
            hasHtml: !!mailOptions.html,
            htmlLength: mailOptions.html?.length || 0,
            htmlPreview: mailOptions.html?.substring(0, 200) || "",
            containsSignatureMarker: mailOptions.html?.includes("<!-- SignatureAI -->") || false,
          });

          await transporter.sendMail(mailOptions);
          log("info", "Signature added", { wasPlainText });
        }

        // Log to database
        if (modified) {
          await logProcessing(
            senderEmail,
            recipientEmail,
            subject,
            "signature_added",
            templateName,
            "success",
            \`Signature injected\${wasPlainText ? " (plain->HTML)" : ""}\`
          );
        } else if (skipped === "duplicate") {
          await logProcessing(
            senderEmail,
            recipientEmail,
            subject,
            "skipped",
            templateName,
            "success",
            "Anti-stacking: signature exists"
          );
        } else if (error) {
          await logProcessing(
            senderEmail,
            recipientEmail,
            subject,
            "error",
            null,
            "error",
            error
          );
        } else {
          await logProcessing(
            senderEmail,
            recipientEmail,
            subject,
            "passthrough",
            null,
            "success",
            "No template assigned"
          );
        }

        callback();
      } catch (error) {
        log("error", "Processing error", {
          error: error.message,
          stack: error.stack,
        });
        callback(error);
      }
    });

    stream.on("error", (err) => {
      log("error", "Stream error", { error: err.message });
      callback(err);
    });
  },

  onConnect(session, callback) {
    log("debug", "Connection established", {
      remoteAddress: session.remoteAddress,
    });
    callback();
  },

  onClose(session) {
    log("debug", "Connection closed", { remoteAddress: session.remoteAddress });
  },
});

// Graceful shutdown handler
function gracefulShutdown(signal) {
  log("info", \`Received \${signal}, shutting down gracefully...\`);

  clearInterval(cleanupInterval);

  server.close(() => {
    log("info", "SMTP server closed");
    pool.end(() => {
      log("info", "Database pool closed");
      process.exit(0);
    });
  });

  // Force exit after timeout
  setTimeout(() => {
    log("warn", "Forced shutdown after timeout");
    process.exit(1);
  }, 30000);
}

process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));
process.on("SIGINT", () => gracefulShutdown("SIGINT"));

// Handle uncaught errors
process.on("uncaughtException", (err) => {
  log("error", "Uncaught exception", { error: err.message, stack: err.stack });
  gracefulShutdown("uncaughtException");
});

process.on("unhandledRejection", (reason, promise) => {
  log("error", "Unhandled rejection", { reason: String(reason) });
});

// Start server
server.listen(CONFIG.port, CONFIG.host, () => {
  log("info", "SignatureAI SMTP Filter started", {
    port: CONFIG.port,
    host: CONFIG.host,
    version: "2.0.1-debug",
  });
});

server.on("error", (err) => {
  log("error", "SMTP Server error", { error: err.message });
});
