# CLAUDE.md - SignatureAI Context File

> **IMPORTANT:** This file is automatically read by Claude Code. Always read `/opt/signatureai/README.md` for full documentation before making any changes.

## Quick Context

**SignatureAI** is an email signature injection system for Surterre Properties. It automatically adds professional signatures to outbound emails based on Azure AD group membership.

## Critical Information

### Server
- **IP:** 20.14.72.99
- **Domain:** signatures.surterreproperties.com
- **SSH User:** jovimedina

### Services
```bash
sudo systemctl status signatureai-smtp   # SMTP filter (port 10025)
sudo systemctl status signatureai-web    # Dashboard (port 3000)
```

### Azure AD App
- **Client ID (Graph API):** 554573fe-1c4a-461d-bb89-00309779eb39
- **Tenant ID:** a4000698-9e71-4f9a-8f4e-b64d8f8cbca7
- **Certificate:** /opt/signatureai/certs/graph-api.pem (expires 2036)

### Groups
- **AgentsSignatureAI** - 184 members (real estate agents)
- **StaffSignatureAI** - 20 members (office staff)

### Key Files
- `/opt/signatureai/src/smtp-filter.js` - Main email processing
- `/opt/signatureai/src/index.js` - Web dashboard
- `/opt/signatureai/src/routes/` - API endpoints
- `/opt/signatureai/.env` - Environment config

### Email Flow
```
Outlook → Exchange → Transport Rule → Postfix (25) → SignatureAI (10025) → Graph API → Delivered
```

### Anti-Loop Header
`X-SignatureAI-Processed: true` - Prevents infinite mail loops

### Logs
```bash
sudo journalctl -u signatureai-smtp -f   # Live SMTP logs
sudo journalctl -u signatureai-web -f    # Live web logs
```

### Database
PostgreSQL on localhost:5432, database: `signatureai`

## Before Making Changes

1. **Always read** `/opt/signatureai/README.md` for full documentation
2. **Check service status** before and after changes
3. **Test with a single email** before enabling for all users
4. **Watch for mail loops** - always preserve the X-SignatureAI-Processed header logic

## Owner

**Jovi Medina** - Sr. IT Manager
jmedina@surterreproperties.com
