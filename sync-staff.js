const { ClientCertificateCredential } = require("@azure/identity");
const { Client } = require("@microsoft/microsoft-graph-client");
const { TokenCredentialAuthenticationProvider } = require("@microsoft/microsoft-graph-client/authProviders/azureTokenCredentials");

const tenantId = "a4000698-9e71-4f9a-8f4e-b64d8f8cbca7";
const clientId = "554573fe-1c4a-461d-bb89-00309779eb39";
const certPath = "/opt/signatureai/certs/azure-app.pem";

async function syncGroups() {
  try {
    const credential = new ClientCertificateCredential(tenantId, clientId, certPath);
    const authProvider = new TokenCredentialAuthenticationProvider(credential, {
      scopes: ["https://graph.microsoft.com/.default"],
    });
    const client = Client.initWithMiddleware({ authProvider });
    
    // Find both groups
    const allGroups = await client.api("/groups").top(100).select("id,displayName").get();
    const signaturesStaff = allGroups.value.find(g => g.displayName === "SignaturesStaff");
    const staffSignatureAI = allGroups.value.find(g => g.displayName === "StaffSignatureAI");
    
    if (!signaturesStaff) {
      console.log("SignaturesStaff group not found");
      return;
    }
    if (!staffSignatureAI) {
      console.log("StaffSignatureAI group not found");
      return;
    }
    
    console.log("Source group:", signaturesStaff.displayName, signaturesStaff.id);
    console.log("Target group:", staffSignatureAI.displayName, staffSignatureAI.id);
    
    // Get members of SignaturesStaff
    const members = await client.api("/groups/" + signaturesStaff.id + "/members")
      .select("id,displayName,mail")
      .get();
    
    console.log("\nMembers to sync:", members.value.length);
    
    // Add each member to StaffSignatureAI
    for (const member of members.value) {
      try {
        await client.api("/groups/" + staffSignatureAI.id + "/members/$ref").post({
          "@odata.id": "https://graph.microsoft.com/v1.0/directoryObjects/" + member.id
        });
        console.log("Added:", member.displayName, "(", member.mail, ")");
      } catch (e) {
        if (e.message.includes("already exist")) {
          console.log("Already member:", member.displayName);
        } else {
          console.log("Failed to add", member.displayName, ":", e.message);
        }
      }
    }
    
    console.log("\nSync complete!");
  } catch (e) {
    console.log("Error:", e.message);
  }
}
syncGroups();
