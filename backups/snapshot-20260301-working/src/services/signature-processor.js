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


/**
 * SignatureAI - Smart Signature Processor
 * Handles intelligent signature placement and anti-stacking
 */

const crypto = require('crypto');
const Handlebars = require('handlebars');

// Reply/forward detection patterns
const REPLY_PATTERNS = [
  // Outlook style
  /(<div[^>]*class="[^"]*gmail_quote[^"]*"[^>]*>)/i,
  /(On\s+.+wrote:)/i,
  /(From:\s*.+\nSent:\s*.+\nTo:\s*.+\nSubject:\s*.+)/i,
  /(<div[^>]*id="divRplyFwdMsg"[^>]*>)/i,
  /(<div[^>]*id="appendonsend"[^>]*>)/i,
  // Apple Mail
  /(On\s+\w+\s+\d+,\s+\d+,\s+at\s+.+wrote:)/i,
  /(<blockquote[^>]*type="cite"[^>]*>)/i,
  // Generic
  /(-----\s*Original\s+Message\s*-----)/i,
  /(-{3,}\s*Forwarded\s+message\s*-{3,})/i,
  /(_{5,})/,  // Outlook separator line
  /(<hr[^>]*>)/i,
];

// Signature fingerprint markers
const SIGNATURE_MARKER_START = '<!-- sig-ai:';
const SIGNATURE_MARKER_END = ' -->';

class SignatureProcessor {

  /**
   * Generate a fingerprint for a signature template
   */
  static generateFingerprint(templateId, userId) {
    const hash = crypto.createHash('md5')
      .update(`${templateId}:${userId}`)
      .digest('hex')
      .slice(0, 12);
    return hash;
  }

  /**
   * Check if email body already contains a SignatureAI signature
   */
  static hasExistingSignature(htmlBody, userId) {
    if (!htmlBody) return false;

    // Check for our signature marker
    const markerRegex = new RegExp(`${SIGNATURE_MARKER_START}[^:]+:${userId}`);
    return markerRegex.test(htmlBody);
  }

  /**
   * Find the insertion point for the signature (smart placement)
   * Returns the index where signature should be inserted
   */
  static findInsertionPoint(htmlBody) {
    if (!htmlBody) return { index: 0, found: false };

    let earliestMatch = { index: htmlBody.length, pattern: null };

    for (const pattern of REPLY_PATTERNS) {
      const match = htmlBody.match(pattern);
      if (match && match.index < earliestMatch.index) {
        earliestMatch = { index: match.index, pattern: pattern };
      }
    }

    // If we found a reply marker, insert before it
    if (earliestMatch.pattern) {
      return { index: earliestMatch.index, found: true };
    }

    // No reply found - check for closing body tag
    const bodyCloseMatch = htmlBody.match(/<\/body>/i);
    if (bodyCloseMatch) {
      return { index: bodyCloseMatch.index, found: false };
    }

    // Fallback to end
    return { index: htmlBody.length, found: false };
  }

  /**
   * Render a signature template with user data
   * Supports both Handlebars {{var}} and CodeTwo %%var%% syntax
   */
  static renderSignature(template, userData) {
    let html = template.html_template;

    // Map CodeTwo placeholders to our user data fields
    const placeholderMap = {
      'DisplayName': userData.displayName || '',
      'FirstName': userData.firstName || '',
      'LastName': userData.lastName || '',
      'Title': userData.title || '',
      'Department': userData.department || '',
      'Email': userData.email || '',
      'PhoneNumber': userData.phone || '',
      'Phone': userData.phone || '',
      'MobilePhone': userData.mobilePhone || userData.phone || '',
      'StreetAddress': userData.streetAddress || '',
      'City': userData.city || '',
      'State': userData.state || '',
      'ZipCode': userData.zipCode || '',
      'Country': userData.country || '',
      'Company': userData.company || 'Surterre Properties',
      'Website': userData.website || 'SurterreProperties.com',
    };

    // Replace %%Variable%% placeholders (CodeTwo style)
    for (const [key, value] of Object.entries(placeholderMap)) {
      const regex = new RegExp(`%%${key}%%`, 'gi');
      html = html.replace(regex, value);
    }

    // Also support custom variables from user data
    for (const [key, value] of Object.entries(userData)) {
      if (typeof value === 'string') {
        const regex = new RegExp(`%%${key}%%`, 'gi');
        html = html.replace(regex, value);
      }
    }

    // Then process any remaining Handlebars syntax
    try {
      const compiled = Handlebars.compile(html);
      html = compiled(userData);
    } catch (e) {
      // If Handlebars fails, just return the partially processed HTML
      console.error('Handlebars error:', e.message);
    }

    return html;
  }

  /**
   * Wrap signature HTML with markers for anti-stacking detection
   */
  static wrapSignature(signatureHtml, templateId, userId) {
    const fingerprint = this.generateFingerprint(templateId, userId);
    const marker = `${SIGNATURE_MARKER_START}${fingerprint}:${userId}${SIGNATURE_MARKER_END}`;

    return `
<div class="sig-ai-wrapper" style="margin-top: 20px;">
${marker}
${signatureHtml}
</div>`;
  }

  /**
   * Process an email and insert signature smartly
   *
   * @param {string} htmlBody - The email HTML body
   * @param {object} template - The signature template
   * @param {object} userData - User data for template variables
   * @param {string} userId - User ID for anti-stacking
   * @returns {object} { html: processedHtml, signatureAdded: boolean, reason: string }
   */
  static processEmail(htmlBody, template, userData, userId) {
    // Check for existing signature (anti-stacking)
    if (this.hasExistingSignature(htmlBody, userId)) {
      return {
        html: htmlBody,
        signatureAdded: false,
        reason: 'anti-stack: signature already exists in thread'
      };
    }

    // Render the signature
    const signatureHtml = this.renderSignature(template, userData);
    const wrappedSignature = this.wrapSignature(signatureHtml, template.id, userId);

    // Find smart insertion point
    const insertion = this.findInsertionPoint(htmlBody);

    // Insert signature
    const beforeSignature = htmlBody.slice(0, insertion.index);
    const afterSignature = htmlBody.slice(insertion.index);

    const processedHtml = beforeSignature + wrappedSignature + afterSignature;

    return {
      html: processedHtml,
      signatureAdded: true,
      reason: insertion.found ? 'smart: inserted before reply' : 'append: inserted at end'
    };
  }

  /**
   * Process plain text email
   */
  static processPlainText(textBody, template, userData, userId) {
    // Simple text signature handling
    if (!template.text_template) {
      return { text: textBody, signatureAdded: false, reason: 'no text template' };
    }

    const textSignature = Handlebars.compile(template.text_template)(userData);

    // Find reply marker in plain text
    const replyPatterns = [
      /\n\nOn .+ wrote:\n/,
      /\n\n-{3,}\s*Original Message\s*-{3,}/i,
      /\n\nFrom:\s*.+\nSent:\s*.+/,
    ];

    let insertIndex = textBody.length;
    for (const pattern of replyPatterns) {
      const match = textBody.match(pattern);
      if (match && match.index < insertIndex) {
        insertIndex = match.index;
      }
    }

    const processedText =
      textBody.slice(0, insertIndex) +
      '\n\n' + textSignature +
      textBody.slice(insertIndex);

    return {
      text: processedText,
      signatureAdded: true,
      reason: insertIndex < textBody.length ? 'smart: inserted before reply' : 'append: inserted at end'
    };
  }
}

module.exports = SignatureProcessor;
