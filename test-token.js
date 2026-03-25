const fs = require("fs");
const crypto = require("crypto");

async function getTokenManually() {
  const certPem = fs.readFileSync("/opt/signatureai/certs/azure-app.pem", "utf8");
  
  const keyMatch = certPem.match(/-----BEGIN PRIVATE KEY-----[\s\S]+?-----END PRIVATE KEY-----/);
  const certMatch = certPem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/);
  
  if (!keyMatch || !certMatch) {
    console.log("Could not parse PEM file");
    return;
  }
  
  const certDer = Buffer.from(certMatch[0].replace(/-----[^-]+-----|\s/g, ""), "base64");
  const thumbprint = crypto.createHash("sha1").update(certDer).digest("base64url");
  
  const header = { alg: "RS256", typ: "JWT", x5t: thumbprint };
  const now = Math.floor(Date.now() / 1000);
  const payload = {
    aud: "https://login.microsoftonline.com/a4000698-9e71-4f9a-8f4e-b64d8f8cbca7/oauth2/v2.0/token",
    iss: "554573fe-1c4a-461d-bb89-00309779eb39",
    sub: "554573fe-1c4a-461d-bb89-00309779eb39",
    jti: crypto.randomUUID(),
    nbf: now,
    exp: now + 600
  };
  
  const toSign = Buffer.from(JSON.stringify(header)).toString("base64url") + "." +
                 Buffer.from(JSON.stringify(payload)).toString("base64url");
  
  const sign = crypto.createSign("RSA-SHA256");
  sign.update(toSign);
  const signature = sign.sign(keyMatch[0], "base64url");
  
  const assertion = toSign + "." + signature;
  console.log("JWT created, thumbprint:", thumbprint);
  
  const body = new URLSearchParams({
    client_id: "554573fe-1c4a-461d-bb89-00309779eb39",
    client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    client_assertion: assertion,
    scope: "https://graph.microsoft.com/.default",
    grant_type: "client_credentials"
  }).toString();
  
  const res = await fetch("https://login.microsoftonline.com/a4000698-9e71-4f9a-8f4e-b64d8f8cbca7/oauth2/v2.0/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body
  });
  
  const data = await res.json();
  if (data.access_token) {
    console.log("Token acquired!");
    const graphRes = await fetch("https://graph.microsoft.com/v1.0/groups?$top=100&$select=displayName", {
      headers: { "Authorization": `Bearer ${data.access_token}` }
    });
    const graphData = await graphRes.json();
    const sigGroups = graphData.value?.filter(g => g.displayName.toLowerCase().includes("signatureai"));
    console.log("SignatureAI groups:", sigGroups?.map(g => g.displayName).join(", "));
  } else {
    console.log("Error:", data);
  }
}
getTokenManually().catch(e => console.log("Error:", e.message));
