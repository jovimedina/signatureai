const express = require("express");
const router = express.Router();
const { execFile } = require("child_process");
const fs = require("fs");
const util = require("util");
const { pool } = require("../db");

const execFileAsync = util.promisify(execFile);

const adminEmails = (process.env.SETTINGS_ADMIN_EMAILS || "jmedina@surterreproperties.com")
  .split(",")
  .map((v) => v.trim().toLowerCase())
  .filter(Boolean);

function requireSettingsAdmin(req, res, next) {
  const email = String(req.session?.user?.email || "").toLowerCase();
  if (!email || !adminEmails.includes(email)) {
    return res.status(403).json({ error: "Admin access required" });
  }
  return next();
}

async function getServiceStatus(name) {
  try {
    const { stdout } = await execFileAsync("systemctl", ["is-active", name]);
    return stdout.trim() === "active";
  } catch (_e) {
    return false;
  }
}

async function getCertExpiry(pathname) {
  try {
    const { stdout } = await execFileAsync("openssl", ["x509", "-enddate", "-noout", "-in", pathname]);
    const match = stdout.match(/notAfter=(.+)/);
    return match ? new Date(match[1]).toISOString() : null;
  } catch (_e) {
    return null;
  }
}

async function getCertThumbprint(pathname) {
  try {
    const { stdout } = await execFileAsync("openssl", ["x509", "-fingerprint", "-sha1", "-noout", "-in", pathname]);
    const match = stdout.match(/Fingerprint=(.+)/);
    return match ? match[1].replace(/:/g, "") : null;
  } catch (_e) {
    return null;
  }
}

// Get system settings and status
router.get("/", async (req, res) => {
  try {
    const services = {};
    const serviceList = ["signatureai-web", "signatureai-smtp", "postfix", "nginx", "postgresql"];
    for (const svc of serviceList) {
      services[svc] = await getServiceStatus(svc);
    }

    const sslCertPath = "/etc/letsencrypt/live/signatureai.surterreproperties.com/fullchain.pem";
    const graphCertPath = "/opt/signatureai/certs/graph-api.pem";

    const sslCertExpiry = await getCertExpiry(sslCertPath);
    const oauth2CertExpiry = await getCertExpiry(graphCertPath);
    const oauth2CertThumbprint = await getCertThumbprint(graphCertPath);

    let mailQueue = 0;
    try {
      const { stdout } = await execFileAsync("postqueue", ["-p"]);
      const lines = stdout.trim().split("\n");
      const lastLine = lines[lines.length - 1] || "";
      const match = lastLine.match(/(\d+)\s+Requests?/i);
      if (match) mailQueue = parseInt(match[1], 10);
      else if (/mail queue is empty/i.test(stdout)) mailQueue = 0;
    } catch (_e) {
      mailQueue = 0;
    }

    let graphApiStatus = "enabled";
    try {
      const { stdout } = await execFileAsync("journalctl", ["-u", "signatureai-smtp", "-n", "100", "--no-pager"]);
      if (/falling back to SMTP/i.test(stdout)) {
        graphApiStatus = "fallback";
      } else if (/Email sent via Graph API/i.test(stdout)) {
        graphApiStatus = "enabled";
      }
    } catch (_e) {
      graphApiStatus = "unknown";
    }

    let smtpFilterVersion = "2.5.0";
    try {
      const source = fs.readFileSync("/opt/signatureai/src/smtp-filter.js", "utf8");
      const match = source.match(/v(\d+\.\d+\.\d+)/i);
      if (match) smtpFilterVersion = `v${match[1]}`;
    } catch (_e) {
      smtpFilterVersion = "unknown";
    }

    const exchangeConfig = {
      outboundConnector: "SignatureAI Mail Relay",
      inboundConnector: "SignatureAI Inbound",
      serverIP: process.env.SERVER_IP || "4.249.18.53",
      transportRule: "Route to SignatureAI",
      configured: true,
    };

    const oauth2Config = {
      method: "Certificate Authentication",
      tenantId: process.env.AZURE_TENANT_ID || "",
      clientId: process.env.GRAPH_CLIENT_ID || process.env.AZURE_CLIENT_ID || "",
      certPath: graphCertPath,
      certExpiry: oauth2CertExpiry,
      certThumbprint: oauth2CertThumbprint,
      graphApiStatus,
      configured: fs.existsSync(graphCertPath),
    };

    res.json({
      version: smtpFilterVersion,
      services,
      sslCertificate: {
        domain: "signatureai.surterreproperties.com",
        expiry: sslCertExpiry,
        autoRenewal: true,
      },
      oauth2: oauth2Config,
      mailQueue,
      exchange: exchangeConfig,
      smtp: {
        inboundPort: 25,
        filterPort: 10025,
        reinjectionPort: 10026,
        relayHost: "localhost (Postfix)",
        relayMethod: "Postfix MTA -> Exchange Online",
      },
      features: {
        antiStacking: true,
        smartPlacement: true,
        graphApi: graphApiStatus === "enabled",
        failover: true,
      },
    });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Restart a service
router.post("/service/:name/restart", requireSettingsAdmin, async (req, res) => {
  const allowedServices = ["signatureai-web", "signatureai-smtp", "postfix", "nginx"];
  const { name } = req.params;

  if (!allowedServices.includes(name)) {
    return res.status(400).json({ error: "Service not allowed" });
  }

  try {
    await execFileAsync("sudo", ["systemctl", "restart", name]);
    res.json({ success: true, message: `${name} restarted` });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Flush mail queue
router.post("/mail/flush", requireSettingsAdmin, async (req, res) => {
  try {
    await execFileAsync("sudo", ["postqueue", "-f"]);
    res.json({ success: true, message: "Mail queue flushed" });
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

// Test email endpoint disabled in hardened mode.
router.post("/test-email", requireSettingsAdmin, async (_req, res) => {
  return res.status(403).json({ error: "Disabled for security hardening" });
});

// Get recent processing stats
router.get("/stats/recent", async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT action, COUNT(*)::int as count
      FROM processing_logs
      WHERE timestamp > NOW() - INTERVAL '24 hours'
      GROUP BY action
    `);

    const stats = {};
    for (const row of result.rows) {
      stats[row.action] = row.count;
    }
    res.json(stats);
  } catch (error) {
    res.status(500).json({ error: error.message });
  }
});

module.exports = router;
