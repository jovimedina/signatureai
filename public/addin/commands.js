/*******************************************************************************
*   SignatureAI Outlook Add-in — Event Handler (JS-only runtime)              *
*   This file is loaded by OWA and new Outlook via the javascript Override.   *
*   Classic Outlook loads commands.html instead.                              *
*******************************************************************************/

var API_BASE = "https://signatureai.surterreproperties.com";
var MARKER = "<!-- SignatureAI-Applied -->";

function onNewMessageCompose(event) {
  try {
    var item = Office.context.mailbox.item;
    var senderEmail = Office.context.mailbox.userProfile.emailAddress;

    if (!senderEmail) {
      event.completed();
      return;
    }

    item.body.getAsync(Office.CoercionType.Html, function (bodyResult) {
      if (bodyResult.status !== Office.AsyncResultStatus.Succeeded) {
        event.completed();
        return;
      }

      var currentBody = bodyResult.value || "";

      if (currentBody.indexOf(MARKER) !== -1) {
        event.completed();
        return;
      }

      var xhr = new XMLHttpRequest();
      xhr.open("GET", API_BASE + "/api/addin/signature/" + encodeURIComponent(senderEmail), true);
      xhr.timeout = 10000;

      xhr.onload = function () {
        if (xhr.status !== 200) {
          event.completed();
          return;
        }

        var data;
        try {
          data = JSON.parse(xhr.responseText);
        } catch (e) {
          event.completed();
          return;
        }

        if (!data.success || !data.signatureHtml) {
          event.completed();
          return;
        }

        if (item.body.setSignatureAsync) {
          item.body.setSignatureAsync(
            data.signatureHtml,
            { coercionType: Office.CoercionType.Html },
            function (result) {
              if (result.status !== Office.AsyncResultStatus.Succeeded) {
                insertSignatureBeforeClose(item, data.signatureHtml, currentBody, event);
              } else {
                event.completed();
              }
            }
          );
        } else {
          insertSignatureBeforeClose(item, data.signatureHtml, currentBody, event);
        }
      };

      xhr.onerror = function () {
        event.completed();
      };

      xhr.ontimeout = function () {
        event.completed();
      };

      xhr.send();
    });
  } catch (e) {
    event.completed();
  }
}

function insertSignatureBeforeClose(item, signatureHtml, currentBody, event) {
  var newBody;
  var bodyCloseIdx = currentBody.toLowerCase().lastIndexOf("</body>");
  if (bodyCloseIdx !== -1) {
    newBody = currentBody.substring(0, bodyCloseIdx) +
              "<br/>" + signatureHtml +
              currentBody.substring(bodyCloseIdx);
  } else {
    newBody = currentBody + "<br/>" + signatureHtml;
  }

  item.body.setAsync(
    newBody,
    { coercionType: Office.CoercionType.Html },
    function (result) {
      event.completed();
    }
  );
}

Office.actions.associate("onNewMessageCompose", onNewMessageCompose);
