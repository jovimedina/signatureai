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


require("dotenv").config({ path: "/opt/signatureai/.env" });
const express = require("express");
const cors = require("cors");
const helmet = require("helmet");
const morgan = require("morgan");
const session = require("express-session");
const redis = require("redis");
const connectRedis = require("connect-redis");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const msal = require("@azure/msal-node");
const { pool, initDB } = require("./db");

const app = express();
const PORT = process.env.PORT || 3000;
const isProduction = (process.env.NODE_ENV || "development") === "production";
const RedisStore = connectRedis.RedisStore || connectRedis.default || connectRedis;
const allowedOrigins = (process.env.ALLOWED_ORIGINS || "https://signatureai.surterreproperties.com")
  .split(",")
  .map((v) => v.trim())
  .filter(Boolean);
const hasAzureConfigured = Boolean(
  process.env.AZURE_CLIENT_ID &&
  process.env.AZURE_CLIENT_ID !== "your-client-id" &&
  process.env.AZURE_TENANT_ID &&
  process.env.AZURE_REDIRECT_URI
);

// Trust nginx proxy
app.set('trust proxy', 1);
app.disable("x-powered-by");

if (isProduction && !process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is required in production");
}

function extractPemBlock(content, label) {
  const regex = new RegExp(`-----BEGIN ${label}-----[\\s\\S]+?-----END ${label}-----`);
  const match = content.match(regex);
  return match ? match[0] : null;
}

function buildMsalConfig() {
  const clientId = process.env.AZURE_CLIENT_ID || "placeholder";
  const authority = `https://login.microsoftonline.com/${process.env.AZURE_TENANT_ID || "common"}`;
  const certPath = process.env.AZURE_CERT_PATH;
  const thumbprintFromEnv = (process.env.AZURE_CERT_THUMBPRINT || "").replace(/\s+/g, "").toUpperCase();

  if (certPath) {
    try {
      const pem = fs.readFileSync(certPath, "utf8");
      const privateKey = extractPemBlock(pem, "PRIVATE KEY");
      const certificatePem = extractPemBlock(pem, "CERTIFICATE");

      if (privateKey && certificatePem) {
        const x5c = certificatePem
          .replace(/-----BEGIN CERTIFICATE-----/g, "")
          .replace(/-----END CERTIFICATE-----/g, "")
          .replace(/\s+/g, "");

        const thumbprint = thumbprintFromEnv || crypto
          .createHash("sha1")
          .update(Buffer.from(x5c, "base64"))
          .digest("hex")
          .toUpperCase();

        return {
          auth: {
            clientId,
            authority,
            clientCertificate: {
              thumbprint,
              privateKey,
              x5c,
            },
          },
        };
      }

      console.warn("MSAL cert auth: certificate or private key block missing, falling back to client secret");
    } catch (error) {
      console.warn(`MSAL cert auth: unable to read ${certPath}, falling back to client secret`, error.message);
    }
  }

  return {
    auth: {
      clientId,
      authority,
      clientSecret: process.env.AZURE_CLIENT_SECRET || "placeholder",
    },
  };
}

// MSAL Configuration
const msalConfig = buildMsalConfig();

const pca = new msal.ConfidentialClientApplication(msalConfig);

// --- SignatureAI Add-in: relax security for /addin/ and /api/addin/ paths ---
// Must be BEFORE helmet and cors middleware
app.use(function(req, res, next) {
  if (req.path.startsWith("/addin/") || req.path.startsWith("/api/addin/")) {
    // Allow Outlook/OWA to load and call these endpoints
    var origin = req.headers.origin || "*";
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization, X-SignatureAI-Key");
    res.setHeader("Access-Control-Allow-Credentials", "true");
    // Remove restrictive headers that block iframe/cross-origin
    res.removeHeader("X-Frame-Options");
    res.removeHeader("Cross-Origin-Resource-Policy");
    res.removeHeader("Cross-Origin-Opener-Policy");
    if (req.method === "OPTIONS") {
      return res.status(204).end();
    }
  }
  next();
});

// Middleware
app.use(helmet({
  contentSecurityPolicy: false,
  frameguard: false,
  referrerPolicy: false,
  strictTransportSecurity: false,
  xContentTypeOptions: false,
}));
app.use(cors({
  origin: (origin, callback) => {
    if (!origin) return callback(null, true);
    if (allowedOrigins.includes(origin)) return callback(null, true);
    return callback(null, false);
  },
  credentials: true,
}));
app.use(morgan("combined"));
app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: false, limit: "1mb", parameterLimit: 100 }));

if (isProduction && !process.env.SESSION_SECRET) {
  throw new Error("SESSION_SECRET is required in production");
}

let redisClient = null;
let sessionStore = undefined;
if (process.env.REDIS_URL) {
  redisClient = redis.createClient({
    url: process.env.REDIS_URL,
    socket: {
      connectTimeout: 5000,
      reconnectStrategy: (retries) => Math.min(retries * 200, 2000),
    },
  });
  redisClient.on("error", (err) => {
    console.error("Redis session client error:", err.message);
  });
  redisClient.connect().catch((err) => {
    console.error("Redis session client failed to connect:", err.message);
    if (isProduction) process.exit(1);
  });
  sessionStore = new RedisStore({
    client: redisClient,
    prefix: "signatureai:sess:",
  });
} else if (isProduction) {
  throw new Error("REDIS_URL is required in production");
}

app.use(session({
  secret: process.env.SESSION_SECRET || "dev-secret",
  store: sessionStore,
  name: "signatureai.sid",
  resave: false,
  saveUninitialized: false,
  cookie: {
    secure: true,
    httpOnly: true,
    sameSite: 'lax',
    maxAge: 24 * 60 * 60 * 1000
  }
}));

// Static files (disable index to force auth check)
app.use(express.static(path.join(__dirname, "../public"), { index: false }));

// Auth middleware - bypass in dev mode
const requireAuth = (req, res, next) => {
  if (!hasAzureConfigured) {
    if (isProduction) {
      return res.status(503).send("Authentication is not configured");
    }
    req.session.user = { id: "dev", name: "Developer", email: "dev@local", groups: ["IT"] };
    return next();
  }
  if (req.session && req.session.user) {
    return next();
  }
  res.redirect("/login");
};

// Restrict mail-processing HTTP endpoints to localhost or API key callers.
// SMTP flow remains primary; this avoids exposing processing endpoints publicly.
const requireMailApiAuth = (req, res, next) => {
  const ip = req.ip || req.socket?.remoteAddress || "";
  const localIpSet = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
  const headerApiKey = req.get("x-signatureai-api-key") || "";
  const hasApiKey = !!process.env.MAIL_API_KEY && headerApiKey === process.env.MAIL_API_KEY;
  if (localIpSet.has(ip) || hasApiKey) return next();
  return res.status(403).json({ error: "Forbidden" });
};

// Routes
const healthRoutes = require("./routes/health");
const templateRoutes = require("./routes/templates");
const userRoutes = require("./routes/users");
const analyticsRoutes = require("./routes/analytics");
const mailRoutes = require("./routes/mail-processor");
const statsRoutes = require("./routes/stats");
const logsRoutes = require("./routes/logs");
const settingsRoutes = require("./routes/settings");
const groupsRoutes = require("./routes/groups");
const rulesRoutes = require("./routes/rules");
const designerRoutes = require("./routes/designer");
const addinRoutes = require("./routes/addin");
const renderNamesRoutes = require("./routes/render-names");

app.use("/api/health", healthRoutes);
app.use("/api/templates", requireAuth, templateRoutes);
app.use("/api/users", requireAuth, userRoutes);
app.use("/api/analytics", requireAuth, analyticsRoutes);
app.use("/api/mail", requireMailApiAuth, mailRoutes);
app.use("/api/stats", requireAuth, statsRoutes);
app.get("/api/logs/stats", requireAuth, async (req, res) => {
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
app.use("/api/logs", requireAuth, logsRoutes);
app.use("/api/settings", requireAuth, settingsRoutes);
app.use("/api/groups", requireAuth, groupsRoutes);
app.use("/api/rules", requireAuth, rulesRoutes);
app.use("/api/designer", requireAuth, designerRoutes);
app.use("/api/addin", addinRoutes);
app.use("/api/render-names", requireAuth, renderNamesRoutes);

// Microsoft SSO Routes
app.get("/login", async (req, res) => {
  if (!hasAzureConfigured) {
    if (isProduction) {
      return res.status(503).send("Authentication is not configured");
    }
    req.session.user = { id: "dev", name: "Developer", email: "dev@local", groups: ["IT"] };
    return res.redirect("/");
  }
  try {
    const authUrl = await pca.getAuthCodeUrl({
      scopes: ["user.read", "GroupMember.Read.All"],
      redirectUri: process.env.AZURE_REDIRECT_URI,
    });
    res.redirect(authUrl);
  } catch (e) {
    console.error("Auth URL error:", e);
    res.status(500).send("Authentication configuration error");
  }
});

app.get("/auth/callback", async (req, res) => {
  try {
    const tokenResponse = await pca.acquireTokenByCode({
      code: req.query.code,
      scopes: ["user.read", "GroupMember.Read.All"],
      redirectUri: process.env.AZURE_REDIRECT_URI,
    });

    const graphResponse = await fetch("https://graph.microsoft.com/v1.0/me/memberOf", {
      headers: { Authorization: `Bearer ${tokenResponse.accessToken}` }
    });
    const groupData = await graphResponse.json();
    const groups = (groupData.value || [])
      .filter(g => g["@odata.type"] === "#microsoft.graph.group")
      .map(g => g.displayName);

    req.session.user = {
      id: tokenResponse.account.localAccountId,
      name: tokenResponse.account.name,
      email: tokenResponse.account.username,
      groups: groups,
    };

    res.redirect("/");
  } catch (error) {
    console.error("Auth error:", error);
    res.status(500).send("Authentication failed");
  }
});

app.get("/logout", (req, res) => {
  req.session.destroy();
  if (process.env.AZURE_TENANT_ID) {
    res.redirect(`https://login.microsoftonline.com/${process.env.AZURE_TENANT_ID}/oauth2/v2.0/logout?post_logout_redirect_uri=https://signatureai.surterreproperties.com`);
  } else {
    res.redirect("/");
  }
});

app.get("/api/me", requireAuth, (req, res) => {
  res.json(req.session.user);
});

// Serve dashboard (no cache to ensure auth check)
app.get("/", requireAuth, (req, res) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.set('Pragma', 'no-cache');
app.get("/render-names", (req, res) => res.sendFile(path.join(__dirname, "../public/render-names.html")));
  res.sendFile(path.join(__dirname, "../public/index.html"));
});

// Start server after DB init
initDB().then(() => {
  app.listen(PORT, "127.0.0.1", () => {
    console.log(`SignatureAI running on port ${PORT}`);
  });
}).catch(err => {
  console.error("Failed to initialize database:", err);
  process.exit(1);
});
