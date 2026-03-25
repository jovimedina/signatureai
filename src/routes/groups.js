const express = require("express");
const router = express.Router();
const fs = require("fs");
const crypto = require("crypto");

const CONFIG = {
  tenantId: process.env.AZURE_TENANT_ID || "",
  clientId: process.env.GRAPH_CLIENT_ID || process.env.AZURE_CLIENT_ID || "",
  certPath: process.env.AZURE_CERT_PATH || "/opt/signatureai/certs/graph-api.pem",
};

const configuredGroups = (process.env.ALLOWED_GROUPS || "AgentsSignatureAI-UAT,StaffSignatureAI-UAT")
  .split(",")
  .map(name => name.trim())
  .filter(Boolean);
const defaultAgentsGroup = configuredGroups.find(name => /agent/i.test(name)) || "AgentsSignatureAI-UAT";
const defaultStaffGroup = configuredGroups.find(name => /staff/i.test(name)) || "StaffSignatureAI-UAT";

// Map shorthand names to actual Azure AD group names
const GROUP_NAME_MAP = {
  "agents": defaultAgentsGroup,
  "staff": defaultStaffGroup
};

let cachedToken = null;
let tokenExpiry = 0;

async function getToken() {
  if (cachedToken && Date.now() < tokenExpiry - 300000) return cachedToken;
  if (!CONFIG.tenantId || !CONFIG.clientId) {
    throw new Error("Azure Graph config missing tenant/client");
  }
  if (!fs.existsSync(CONFIG.certPath)) {
    throw new Error(`Azure Graph cert not found: ${CONFIG.certPath}`);
  }
  
  const certPem = fs.readFileSync(CONFIG.certPath, "utf8");
  const keyMatch = certPem.match(/-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----/);
  const certMatch = certPem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/);
  if (!keyMatch || !certMatch) throw new Error("Invalid certificate");
  
  const certDer = Buffer.from(certMatch[0].replace(/-----[^-]+-----|\s/g, ""), "base64");
  const thumbprint = crypto.createHash("sha1").update(certDer).digest("base64url");
  
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "RS256", typ: "JWT", x5t: thumbprint };
  const payload = { aud: `https://login.microsoftonline.com/${CONFIG.tenantId}/oauth2/v2.0/token`, iss: CONFIG.clientId, sub: CONFIG.clientId, jti: crypto.randomUUID(), nbf: now, exp: now + 600 };
  
  const toSign = Buffer.from(JSON.stringify(header)).toString("base64url") + "." + Buffer.from(JSON.stringify(payload)).toString("base64url");
  const sign = crypto.createSign("RSA-SHA256");
  sign.update(toSign);
  const signature = sign.sign(keyMatch[0], "base64url");
  
  const res = await fetch(`https://login.microsoftonline.com/${CONFIG.tenantId}/oauth2/v2.0/token`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_id: CONFIG.clientId, client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer", client_assertion: toSign + "." + signature, scope: "https://graph.microsoft.com/.default", grant_type: "client_credentials" }).toString()
  });
  
  const data = await res.json();
  if (!data.access_token) throw new Error(data.error_description || "Token failed");
  cachedToken = data.access_token;
  tokenExpiry = Date.now() + (data.expires_in * 1000);
  return cachedToken;
}

async function graphRequest(endpoint, method = "GET", body = null, headers = {}) {
  const token = await getToken();
  const options = { method, headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json", ...headers } };
  if (body) options.body = JSON.stringify(body);
  const res = await fetch(`https://graph.microsoft.com/v1.0${endpoint}`, options);
  if (res.status === 204) return null;
  const data = await res.json();
  if (!res.ok) throw new Error(data.error?.message || JSON.stringify(data));
  return data;
}

// Helper: fetch all pages of results
async function graphRequestAllPages(endpoint, headers = {}) {
  let allResults = [];
  let nextLink = `https://graph.microsoft.com/v1.0${endpoint}`;
  const token = await getToken();
  
  while (nextLink) {
    const res = await fetch(nextLink, {
      headers: { "Authorization": `Bearer ${token}`, "Content-Type": "application/json", ...headers }
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error?.message || JSON.stringify(data));
    
    if (data.value) {
      allResults = allResults.concat(data.value);
    }
    
    nextLink = data["@odata.nextLink"] || null;
  }
  
  return allResults;
}

// Helper: resolve group ID from shorthand name or direct ID
async function resolveGroupId(idOrName) {
  // Check if it's a shorthand name
  const groupName = GROUP_NAME_MAP[idOrName.toLowerCase()];
  if (groupName) {
    // Look up the group by exact name
    const result = await graphRequest(`/groups?$filter=displayName eq '${groupName}'&$select=id,displayName`);
    if (!result.value || result.value.length === 0) {
      throw new Error(`Group '${groupName}' not found in Azure AD`);
    }
    return result.value[0].id;
  }
  // Otherwise assume it's already a GUID
  return idOrName;
}

// List SignatureAI groups
router.get("/", async (req, res) => {
  try {
    // Use $search to find groups with SignatureAI in name (requires ConsistencyLevel header)
    const result = await graphRequest(
      "/groups?$search=\"displayName:SignatureAI\"&$select=id,displayName,mail,description&$top=50",
      "GET", null, { "ConsistencyLevel": "eventual" }
    );
    
    const groups = await Promise.all((result.value || []).map(async (g) => {
      try {
        // Get all members with pagination to get accurate count
        const members = await graphRequestAllPages(`/groups/${g.id}/members?$select=id`);
        return { id: g.id, name: g.displayName, email: g.mail, description: g.description, memberCount: members.length };
      } catch { return { id: g.id, name: g.displayName, email: g.mail, memberCount: 0 }; }
    }));
    
    res.json({ groups });
  } catch (error) {
    console.error("Groups error:", error.message);
    res.status(500).json({ error: error.message });
  }
});

// Get members of a group (supports shorthand: "agents", "staff" or actual group ID)
router.get("/:id/members", async (req, res) => {
  try {
    const groupId = await resolveGroupId(req.params.id);
    
    // Fetch ALL members with pagination
    const allMembers = await graphRequestAllPages(`/groups/${groupId}/members?$select=id,displayName,mail,jobTitle`);
    
    const members = allMembers.map(m => ({ 
      id: m.id, 
      displayName: m.displayName || "Unknown", 
      email: m.mail || "", 
      title: m.jobTitle || "" 
    }));
    
    res.json({ members });
  } catch (error) {
    console.error("Get members error:", error.message);
    res.status(500).json({ error: error.message });
  }
});

// Add member to group (disabled - read-only mode)
router.post("/:id/members", async (req, res) => {
  res.status(403).json({ error: "Read-only mode. Use Azure Portal to manage members." });
});

// Remove member from group (disabled - read-only mode)
router.delete("/:id/members/:userId", async (req, res) => {
  res.status(403).json({ error: "Read-only mode. Use Azure Portal to manage members." });
});

module.exports = router;
