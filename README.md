# SignatureAI v2.5.0

Email signature injection system for Surterre Properties that automatically adds professional signatures to outbound emails based on Azure AD group membership.

## Overview

SignatureAI intercepts outbound emails from Exchange Online, determines the appropriate signature template based on the sender's group membership, injects the signature, and delivers the email via Microsoft Graph API.

## Architecture

```
Outlook/Exchange -> Transport Rule -> Postfix (25) -> SignatureAI (10025) -> Graph API -> Exchange Online
```

### Components

| Component | Port | Description |
|-----------|------|-------------|
| signatureai-web | 3000 | Web dashboard (behind nginx) |
| signatureai-smtp | 10025 | SMTP filter service |
| Postfix | 25 | Mail transfer agent |
| PostgreSQL | 5432 | Database |
| Nginx | 443 | Reverse proxy |

## Azure AD Configuration

### App Registration

| Setting | Value |
|---------|-------|
| App Name | SignatureAI-SMTP |
| Client ID | 554573fe-1c4a-461d-bb89-00309779eb39 |
| Tenant ID | a4000698-9e71-4f9a-8f4e-b64d8f8cbca7 |
| Auth Method | Certificate (OAuth2) |
| Certificate | /opt/signatureai/certs/graph-api.pem |
| Thumbprint | 8A73DF793DABE8C8F31190A35FBA0D57CAE17B56 |
| Cert Expiry | February 6, 2036 (10 years) |

### API Permissions (Application)

- Mail.Send
- Group.Read.All
- GroupMember.Read.All
- User.Read.All

### Azure AD Groups

| Group | Email | Members | Template |
|-------|-------|---------|----------|
| AgentsSignatureAI | agentssignatureai@surterreproperties.com | 184 | Agent Signature |
| StaffSignatureAI | staffsignatureai@surterreproperties.com | 20 | Staff Signature |

## Exchange Online Configuration

### Transport Rules

| Priority | Rule | State | Purpose |
|----------|------|-------|---------|
| 0 | SignatureAI - Route Outbound | Enabled | Routes emails to SignatureAI |
| 1 | SignatureAI - Bypass Spam Filter | Disabled | Bypass spam for relay |

### Connectors

**Outbound Connector:** SignatureAI Mail Relay
- SmartHost: 20.14.72.99:25

**Inbound Connector:** SignatureAI Inbound
- Sender IP: 20.14.72.99

## Server Configuration

### Server Details

| Setting | Value |
|---------|-------|
| IP Address | 20.14.72.99 |
| OS | Ubuntu 24.04 LTS |
| Domain | signatures.surterreproperties.com |
| SSL | Let's Encrypt (auto-renewal) |

### File Locations

| Path | Description |
|------|-------------|
| /opt/signatureai/ | Application root |
| /opt/signatureai/src/smtp-filter.js | Main SMTP filter |
| /opt/signatureai/src/index.js | Web dashboard |
| /opt/signatureai/src/routes/ | API routes |
| /opt/signatureai/public/ | Frontend files |
| /opt/signatureai/certs/ | Certificates |
| /opt/signatureai/.env | Environment config |

### Environment Variables (.env)

```
NODE_ENV=production
PORT=3000
DATABASE_URL=postgresql://signatureai:***@localhost:5432/signatureai
AZURE_TENANT_ID=a4000698-9e71-4f9a-8f4e-b64d8f8cbca7
AZURE_CLIENT_ID=f5d42363-2c33-4258-a892-f8da646eea39 (Web SSO)
GRAPH_CLIENT_ID=554573fe-1c4a-461d-bb89-00309779eb39 (Graph API)
AZURE_CERT_PATH=/opt/signatureai/certs/graph-api.pem
```

## Services

### Managing Services

```bash
# Check status
sudo systemctl status signatureai-smtp
sudo systemctl status signatureai-web

# Restart services
sudo systemctl restart signatureai-smtp
sudo systemctl restart signatureai-web

# View logs
sudo journalctl -u signatureai-smtp -f
sudo journalctl -u signatureai-web -f
```

### Service Files

- /etc/systemd/system/signatureai-smtp.service
- /etc/systemd/system/signatureai-web.service

## Email Flow

1. User sends email from Outlook
2. Exchange transport rule routes to SignatureAI (port 25)
3. Postfix receives and forwards to SignatureAI (port 10025)
4. SignatureAI:
   - Checks X-SignatureAI-Processed header (prevents loops)
   - Looks up sender in Azure AD
   - Checks group membership (AgentsSignatureAI or StaffSignatureAI)
   - Selects appropriate template
   - Injects signature into email
   - Sends via Microsoft Graph API
5. Email delivered with signature

## Anti-Loop Protection

Header: `X-SignatureAI-Processed: true`

Emails with this header are passed through without modification.

## Database

### PostgreSQL Tables

- `processing_logs` - Email processing history
- `templates` - Signature templates
- `users` - User overrides
- `rules` - Custom routing rules

### Useful Queries

```sql
-- Today's stats
SELECT COUNT(*) as total,
       COUNT(*) FILTER (WHERE action = 'signature_added') as signed
FROM processing_logs
WHERE timestamp::date = CURRENT_DATE;

-- Recent activity
SELECT * FROM processing_logs ORDER BY timestamp DESC LIMIT 20;
```

## Dashboard

URL: https://signatures.surterreproperties.com

### Features

- Real-time statistics
- Template management
- Azure AD group viewer
- Processing logs
- Settings overview

## Purview DLP Integration

### Active Policies

| Policy | Status |
|--------|--------|
| Surterre_DLP1 | Enabled |
| Default Copilot DLP | Testing |

### Active Rules (Surterre_DLP1)

| Rule | Trigger | Action |
|------|---------|--------|
| Manual Encrypt Rule | Subject contains "secure:" | Encrypt email |
| NPPI Encryption | Contains SSN, bank account, etc. | Do Not Forward + Report |

Incident reports sent to: jmedina@surterreproperties.com

## Troubleshooting

### Check if email was processed

```bash
sudo journalctl -u signatureai-smtp --since "1 hour ago" | grep "sender@email.com"
```

### Check mail queue

```bash
postqueue -p
```

### Flush mail queue

```bash
sudo postqueue -f
```

### Test Graph API

```bash
node /tmp/test-graph-send.js
```

### Common Issues

1. **Emails not getting signatures**
   - Check sender is in AgentsSignatureAI or StaffSignatureAI group
   - Check transport rule is enabled
   - Check service is running: `systemctl status signatureai-smtp`

2. **Mail loop**
   - Verify X-SignatureAI-Processed header is being added
   - Check transport rule has exception for this header

3. **Graph API errors**
   - Check certificate hasn't expired
   - Verify app permissions in Azure AD
   - Check logs: `journalctl -u signatureai-smtp -n 100`

## Maintenance

### Certificate Renewal

Current certificate expires: **February 6, 2036**

To renew:
1. Generate new certificate
2. Upload to Azure AD App Registration
3. Update /opt/signatureai/certs/graph-api.pem
4. Restart signatureai-smtp

### SSL Certificate

Let's Encrypt auto-renews. Check with:
```bash
sudo certbot certificates
```

## Support

IT Contact: jmedina@surterreproperties.com

---

*Last updated: February 9, 2026*
