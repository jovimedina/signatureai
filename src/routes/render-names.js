const express = require("express");
const router = express.Router();
const puppeteer = require("puppeteer");
const path = require("path");
const fs = require("fs");
const QRCode = require("qrcode");
const { S3Client, PutObjectCommand } = require("@aws-sdk/client-s3");

const FONTS_DIR = "/opt/signatureai/fonts";
const s3 = new S3Client({
  endpoint: "https://sfo3.digitaloceanspaces.com", region: "sfo3",
  credentials: { accessKeyId: process.env.DO_SPACES_KEY || "DO801NPBN97QQB9EHNG7", secretAccessKey: process.env.DO_SPACES_SECRET || "PMXYdyEBonVYuws75EGs5fBq5KteHq/iyyk9pu35LLw" },
  forcePathStyle: false,
});
const BUCKET = "aidin-helpdesk-attachments";
const CDN_BASE = "https://aidin-helpdesk-attachments.sfo3.digitaloceanspaces.com";

function getFontBase64(fileName) {
  const filePath = path.join(FONTS_DIR, fileName);
  if (!fs.existsSync(filePath)) return null;
  return fs.readFileSync(filePath).toString("base64");
}

let fontCache = null;
function getFonts() {
  if (fontCache) return fontCache;
  fontCache = { lovely: getFontBase64("LovelyStories.otf"), ravensara: getFontBase64("Ravensara_regular.otf"), ravSans: getFontBase64("Ravensara_sans_regular.otf") };
  return fontCache;
}

async function renderNamePng(firstName, lastName, title, sizes) {
  const fonts = getFonts();
  const fs1 = (sizes && sizes.firstName) || 40;
  const ls1 = (sizes && sizes.lastName) || 34;
  const ts1 = (sizes && sizes.title) || 11;
  const pos = (sizes && sizes.positions) || { first:{x:10,y:10}, last:{x:30,y:55}, title:{x:10,y:95} };

  const html = `<!DOCTYPE html><html><head><meta charset="UTF-8"><style>
    @font-face { font-family:"Lovely Stories"; src:url("data:font/opentype;base64,${fonts.lovely}") format("opentype"); font-display:block; }
    @font-face { font-family:"Ravensara"; src:url("data:font/opentype;base64,${fonts.ravensara}") format("opentype"); font-display:block; }
    @font-face { font-family:"RavSans"; src:url("data:font/opentype;base64,${fonts.ravSans}") format("opentype"); font-display:block; }
    *{margin:0;padding:0;box-sizing:border-box;}
    body{background:transparent;-webkit-font-smoothing:antialiased;}
    .canvas{position:relative;width:500px;height:300px;}
    .el{position:absolute;white-space:nowrap;}
  </style></head><body>
    <div class="canvas">
      <div class="el" style="left:${pos.first.x}px;top:${pos.first.y+30}px;font-family:'Lovely Stories',cursive;font-size:${fs1}px;color:#3d6964;line-height:1.1;">${firstName}</div>
      <div class="el" style="left:${pos.last.x}px;top:${pos.last.y+30}px;font-family:'Ravensara',serif;font-size:${ls1}px;color:#19363b;line-height:1.1;">${lastName}</div>
      ${title ? `<div class="el" style="left:${pos.title.x}px;top:${pos.title.y+30}px;font-family:'RavSans',Arial,sans-serif;font-size:${ts1}px;color:#e56f08;line-height:1.1;">${title}</div>` : ''}
    </div>
  </body></html>`;

  const browser = await puppeteer.launch({ headless:"new", args:["--no-sandbox","--disable-setuid-sandbox","--disable-dev-shm-usage"] });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width:500, height:300, deviceScaleFactor:2 });
    await page.setContent(html, { waitUntil:"networkidle0" });
    await page.evaluate(async()=>{const l=[];document.fonts.forEach(f=>l.push(f.load()));await Promise.all(l);await document.fonts.ready;});
    
    // Take full page screenshot, then use sharp to trim precisely and add small top padding
    const fullBuffer = await page.screenshot({ type:"png", omitBackground:true });
    const sharp = require("sharp");
    const trimmed = await sharp(fullBuffer).trim({ threshold: 1 }).toBuffer();
    // Add small top padding (5px) so ascenders have breathing room, trim handles the rest
    const buffer = await sharp(trimmed)
      .extend({ top: 5, bottom: 8, left: 0, right: 0, background: { r:0, g:0, b:0, alpha:0 } })
      .toBuffer();
    return buffer;
  } finally { await browser.close(); }
}

// Generate vCard string for a user
function generateVCard(user) {
  const escape = (s) => (s || "").replace(/[;,\\]/g, c => "\\" + c);
  const lines = [
    "BEGIN:VCARD",
    "VERSION:3.0",
    `N:${escape(user.lastName)};${escape(user.firstName)};;;`,
    `FN:${escape(user.displayName)}`,
    `ORG:${escape(user.company || "Surterre Properties")}`,
  ];
  if (user.title) lines.push(`TITLE:${escape(user.title)}`);
  if (user.email) lines.push(`EMAIL;TYPE=INTERNET;TYPE=WORK:${user.email}`);
  if (user.phone) lines.push(`TEL;TYPE=WORK,VOICE:${user.phone}`);
  if (user.mobile) lines.push(`TEL;TYPE=CELL,VOICE:${user.mobile}`);
  if (user.officeAddress) lines.push(`ADR;TYPE=WORK:;;${escape(user.officeAddress)};;;;`);
  lines.push("END:VCARD");
  return lines.join("\r\n");
}

// Generate QR code PNG buffer from vCard text
async function generateQRCodePng(vcardText, size) {
  const qrSize = size || 300;
  const buffer = await QRCode.toBuffer(vcardText, {
    type: "png",
    width: qrSize,
    margin: 1,
    color: { dark: "#19363b", light: "#ffffff" }, // dark teal on transparent
    errorCorrectionLevel: "M",
  });
  return buffer;
}

async function uploadToSpaces(buffer, key) {
  await s3.send(new PutObjectCommand({ Bucket:BUCKET, Key:key, Body:buffer, ContentType:"image/png", ACL:"public-read" }));
  return `${CDN_BASE}/${key}`;
}

// Upload vCard file to spaces
async function uploadVCardToSpaces(vcardText, key) {
  await s3.send(new PutObjectCommand({ Bucket:BUCKET, Key:key, Body:Buffer.from(vcardText, "utf-8"), ContentType:"text/vcard", ACL:"public-read" }));
  return `${CDN_BASE}/${key}`;
}

async function fetchAADUsers() {
  const params = new URLSearchParams({ grant_type:"client_credentials", client_id:process.env.AZURE_CLIENT_ID, client_secret:process.env.AZURE_CLIENT_SECRET, scope:"https://graph.microsoft.com/.default" });
  const tokenRes = await fetch(`https://login.microsoftonline.com/${process.env.AZURE_TENANT_ID}/oauth2/v2.0/token`, { method:"POST", body:params });
  const tokenData = await tokenRes.json();
  if (!tokenData.access_token) throw new Error("Failed to get AAD token");
  let users = [];
  let url = "https://graph.microsoft.com/v1.0/users?$select=displayName,givenName,surname,mail,jobTitle,userPrincipalName,businessPhones,mobilePhone,companyName,officeLocation,streetAddress,city,state,postalCode&$filter=accountEnabled eq true&$top=999";
  while (url) {
    const res = await fetch(url, { headers:{ Authorization:`Bearer ${tokenData.access_token}` } });
    const data = await res.json();
    if (data.value) users = users.concat(data.value);
    url = data["@odata.nextLink"] || null;
  }
  return users.filter(u => u.mail).map(u => {
    const phone = (u.businessPhones && u.businessPhones.length > 0) ? u.businessPhones[0] : "";
    const address = [u.streetAddress, u.city, u.state, u.postalCode].filter(Boolean).join(", ");
    return {
      email: u.mail, displayName: u.displayName || "",
      firstName: u.givenName || (u.displayName ? u.displayName.split(" ")[0] : ""),
      lastName: u.surname || (u.displayName ? u.displayName.split(" ").slice(1).join(" ") : ""),
      title: u.jobTitle || "", username: u.mail.split("@")[0],
      phone: phone, mobile: u.mobilePhone || "",
      company: u.companyName || "Surterre Properties",
      officeAddress: address,
    };
  });
}

async function fetchGroupMembers(token, groupName) {
  try {
    // Fetch all groups and find by exact displayName (Graph $filter unreliable with special chars)
    let allGroups = [], gUrl = `https://graph.microsoft.com/v1.0/groups?$select=id,displayName&$top=999`;
    while (gUrl) {
      const gRes = await fetch(gUrl, { headers:{ Authorization:`Bearer ${token}` } });
      const gData = await gRes.json();
      if (gData.value) allGroups = allGroups.concat(gData.value);
      gUrl = gData['@odata.nextLink'] || null;
    }
    const match = allGroups.find(g => g.displayName === groupName);
    if (!match) { console.error('Group not found:', groupName); return new Set(); }
    const groupId = match.id;
    let members = [];
    let url = `https://graph.microsoft.com/v1.0/groups/${groupId}/members?$select=mail&$top=999`;
    while (url) {
      const res = await fetch(url, { headers:{ Authorization:`Bearer ${token}` } });
      const data = await res.json();
      if (data.value) members = members.concat(data.value);
      url = data["@odata.nextLink"] || null;
    }
    return new Set(members.filter(m => m.mail).map(m => m.mail.toLowerCase()));
  } catch(e) { console.error("fetchGroupMembers error:", e.message); return new Set(); }
}

router.get("/", async (req, res) => {
  try {
    const allUsers = await fetchAADUsers();
    // Get token for group lookups
    const params = new URLSearchParams({ grant_type:"client_credentials", client_id:process.env.AZURE_CLIENT_ID, client_secret:process.env.AZURE_CLIENT_SECRET, scope:"https://graph.microsoft.com/.default" });
    const tokenRes = await fetch(`https://login.microsoftonline.com/${process.env.AZURE_TENANT_ID}/oauth2/v2.0/token`, { method:"POST", body:params });
    const tokenData = await tokenRes.json();
    const staffEmails = tokenData.access_token ? await fetchGroupMembers(tokenData.access_token, "SPI Staff") : new Set();
    const agentEmails = tokenData.access_token ? await fetchGroupMembers(tokenData.access_token, "~SPI Agents") : new Set();
    // Filter to only staff + agents
    const users = allUsers.filter(u => {
      const email = (u.email || "").toLowerCase();
      return staffEmails.has(email) || agentEmails.has(email);
    }).map(u => ({
      ...u,
      group: staffEmails.has((u.email || "").toLowerCase()) ? "Staff" : "Agent"
    }));
    res.json({ success:true, users, count:users.length });
  } catch (err) { res.status(500).json({ success:false, error:err.message }); }
});

router.post("/render", async (req, res) => {
  try {
    const { email, all, sizes, renderType } = req.body;
    // renderType: "both" (default), "name", "qr"
    const type = renderType || "both";
    let users = await fetchAADUsers();
    if (!all && email) {
      users = users.filter(u => u.email.toLowerCase() === email.toLowerCase());
      if (!users.length) return res.status(404).json({ success:false, error:"User not found" });
    }
    // Fetch group memberships to determine title rendering
    const tokenParams = new URLSearchParams({ grant_type:"client_credentials", client_id:process.env.AZURE_CLIENT_ID, client_secret:process.env.AZURE_CLIENT_SECRET, scope:"https://graph.microsoft.com/.default" });
    const grpTokenRes = await fetch(`https://login.microsoftonline.com/${process.env.AZURE_TENANT_ID}/oauth2/v2.0/token`, { method:"POST", body:tokenParams });
    const grpTokenData = await grpTokenRes.json();
    const staffMembers = grpTokenData.access_token ? await fetchGroupMembers(grpTokenData.access_token, "SPI Staff") : new Set();
    const agentMembers = grpTokenData.access_token ? await fetchGroupMembers(grpTokenData.access_token, "~SPI Agents") : new Set();
    res.writeHead(200, { "Content-Type":"text/event-stream", "Cache-Control":"no-cache", Connection:"keep-alive" });
    for (let i = 0; i < users.length; i++) {
      const u = users[i];
      try {
        const results = {};

        // Use email prefix as folder (matches CodeTwo {E-mail} prefix — no spaces, Gmail-safe)
        const folder = u.email;

        // Render name.png
        if (type === "both" || type === "name") {
          const email = (u.email || "").toLowerCase();
          const isStaff = staffMembers.has(email);
          const isAgent = agentMembers.has(email);
          const renderTitle = (isStaff || !isAgent) ? u.title : "";
          const nameBuffer = await renderNamePng(u.firstName, u.lastName, renderTitle, sizes);
          const nameKey = `signatures/${folder}/name.png`;
          results.nameUrl = await uploadToSpaces(nameBuffer, nameKey);
        }

        // Generate & upload vCard + QR code
        if (type === "both" || type === "qr") {
          const vcard = generateVCard(u);
          const vcardKey = `signatures/${folder}/contact.vcf`;
          results.vcardUrl = await uploadVCardToSpaces(vcard, vcardKey);

          const qrBuffer = await generateQRCodePng(vcard, sizes?.qrSize || 300);
          const qrKey = `signatures/${folder}/qrcode.png`;
          results.qrUrl = await uploadToSpaces(qrBuffer, qrKey);
        }

        res.write(`data: ${JSON.stringify({ progress:i+1, total:users.length, email:u.email, status:"ok", ...results })}\n\n`);
      } catch (err) {
        res.write(`data: ${JSON.stringify({ progress:i+1, total:users.length, email:u.email, status:"error", error:err.message })}\n\n`);
      }
    }
    res.write(`data: ${JSON.stringify({ done:true })}\n\n`);
    res.end();
  } catch (err) {
    if (!res.headersSent) res.status(500).json({ success:false, error:err.message });
    else { res.write(`data: ${JSON.stringify({ done:true, error:err.message })}\n\n`); res.end(); }
  }
});

router.post("/preview", async (req, res) => {
  try {
    const { firstName, lastName, title, sizes } = req.body;
    const buffer = await renderNamePng(firstName||"Jovi", lastName||"Medina", title||"Sr. IT Manager", sizes||{});
    res.set("Content-Type","image/png");
    res.send(buffer);
  } catch (err) { res.status(500).json({ success:false, error:err.message }); }
});

// Preview QR code for a specific user or custom vCard data
router.post("/preview-qr", async (req, res) => {
  try {
    const { firstName, lastName, title, email, phone, mobile, company, size } = req.body;
    const user = {
      displayName: `${firstName || "Jovi"} ${lastName || "Medina"}`,
      firstName: firstName || "Jovi", lastName: lastName || "Medina",
      title: title || "Sr. IT Manager", email: email || "jmedina@surterreproperties.com",
      phone: phone || "", mobile: mobile || "",
      company: company || "Surterre Properties", officeAddress: "",
    };
    const vcard = generateVCard(user);
    const buffer = await generateQRCodePng(vcard, size || 300);
    res.set("Content-Type", "image/png");
    res.send(buffer);
  } catch (err) { res.status(500).json({ success:false, error:err.message }); }
});

module.exports = router;
