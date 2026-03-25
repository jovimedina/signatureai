/**
 * SignatureAI - Azure AD Sync Service
 * Syncs users from Azure AD groups
 */

const fs = require("fs");
const { ClientCertificateCredential } = require("@azure/identity");

class AzureSync {
  constructor() {
    this.tenantId = process.env.AZURE_TENANT_ID;
    this.clientId = process.env.GRAPH_CLIENT_ID || process.env.AZURE_CLIENT_ID;
    this.certPath = process.env.AZURE_CERT_PATH || "/opt/signatureai/certs/graph-api.pem";
    if (!this.tenantId || !this.clientId) {
      throw new Error("Azure sync missing required tenant/client config");
    }
    if (!fs.existsSync(this.certPath)) {
      throw new Error(`Azure sync certificate not found at ${this.certPath}`);
    }
    this.credential = new ClientCertificateCredential(
      this.tenantId,
      this.clientId,
      this.certPath
    );
  }

  async getAppToken() {
    const token = await this.credential.getToken("https://graph.microsoft.com/.default");
    if (!token || !token.token) {
      throw new Error("Failed to acquire Graph app token");
    }
    return token.token;
  }

  async graphRequest(endpoint, token) {
    const response = await fetch(`https://graph.microsoft.com/v1.0${endpoint}`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!response.ok) {
      const error = await response.text();
      throw new Error(`Graph API error: ${response.status} - ${error}`);
    }
    return response.json();
  }

  async findGroup(groupName) {
    const token = await this.getAppToken();
    const result = await this.graphRequest(
      `/groups?$filter=displayName eq '${groupName}'&$select=id,displayName`,
      token
    );
    if (!result.value || result.value.length === 0) {
      throw new Error(`Group '${groupName}' not found`);
    }
    return result.value[0];
  }

  async getGroupMembers(groupId) {
    const token = await this.getAppToken();
    let endpoint = `/groups/${groupId}/members?$select=id,displayName,mail,jobTitle,department,mobilePhone,businessPhones`;
    let allMembers = [];
    while (endpoint) {
      const result = await this.graphRequest(endpoint, token);
      allMembers = allMembers.concat(result.value || []);
      endpoint = result["@odata.nextLink"]
        ? result["@odata.nextLink"].replace("https://graph.microsoft.com/v1.0", "")
        : null;
    }
    return allMembers;
  }

  async syncGroup(groupName, pool) {
    console.log(`Syncing group: ${groupName}`);

    // Find the group
    const group = await this.findGroup(groupName);
    console.log(`Found group: ${group.displayName} (${group.id})`);

    // Get members
    const members = await this.getGroupMembers(group.id);
    console.log(`Found ${members.length} members`);

    let created = 0, updated = 0;

    for (const member of members) {
      if (!member.mail) continue; // Skip members without email

      const email = member.mail.toLowerCase();
      const phone = member.mobilePhone || (member.businessPhones && member.businessPhones[0]) || null;

      const existing = await pool.query('SELECT id FROM users WHERE email = $1', [email]);

      if (existing.rows.length > 0) {
        await pool.query(`
          UPDATE users
          SET display_name = $1, title = $2, department = $3, phone = $4, updated_at = NOW()
          WHERE email = $5
        `, [member.displayName, member.jobTitle, member.department, phone, email]);
        updated++;
      } else {
        await pool.query(`
          INSERT INTO users (email, display_name, title, department, phone, signature_enabled)
          VALUES ($1, $2, $3, $4, $5, true)
        `, [email, member.displayName, member.jobTitle, member.department, phone]);
        created++;
      }
    }

    return {
      group: group.displayName,
      total: members.length,
      created,
      updated,
      members: members.map(m => ({ email: m.mail, name: m.displayName }))
    };
  }
}

module.exports = AzureSync;
