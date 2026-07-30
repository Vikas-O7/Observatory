/**
 * reportGenerator.js
 *
 * Generates premium, executive-level PDF reports for alert emails.
 * Uses PDFKit to create professional documents that render consistently
 * in every email client (unlike HTML which Outlook strips).
 *
 * Two report types:
 *   - Broken alert: red severity, lists all missing selectors
 *   - Recovery alert: green, confirms selectors restored
 *
 * Install: npm install pdfkit
 */

'use strict';

const PDFDocument = require('pdfkit');

// --- Color palette ---
const COLORS = {
  navy: '#1a1a2e',
  accent: '#e8a147',
  red: '#c0392b',
  redLight: '#fadbd8',
  green: '#27ae60',
  greenLight: '#d5f5e3',
  text: '#2c3e50',
  textLight: '#7f8c8d',
  textMuted: '#95a5a6',
  border: '#dfe6e9',
  bgLight: '#f8f9fa',
  white: '#ffffff',
  mono: '#34495e',
};

// --- Public API --------------------------------------------------------------

/**
 * Generate a "broken" alert PDF report.
 * Returns a Promise<Buffer> containing the PDF bytes.
 */
function generateBrokenReport({ client, activity, verdict, domResult, selectors }) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: 'A4',
        margins: { top: 0, bottom: 40, left: 0, right: 0 },
        info: {
          Title: `Alert Report — ${activity.activity_name}`,
          Author: 'Observatory — Adobe Target Activity Monitor',
          Subject: `${verdict.impact} — Missing Selectors`,
        },
      });

      const chunks = [];
      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const missing = domResult.missing || {};
      const unresolved = selectors.Unresolved_JS_Calls || [];
      const timestamp = formatTimestamp();

      const cssSelectors = missing.CSS_Selectors || [];
      const idSelectors = missing.IDs_Selectors || [];
      const jsSelectors = missing.JavaScript_Selectors || [];
      const totalMissing = cssSelectors.length + idSelectors.length + jsSelectors.length;

      // --- Header ---
      drawHeader(doc);

      // --- Alert banner ---
      doc.rect(0, 80, 595.28, 48).fill(COLORS.red);
      doc.font('Helvetica-Bold').fontSize(11).fillColor(COLORS.white);
      doc.text('CRITICAL ALERT', 50, 95, { continued: false });
      doc.font('Helvetica').fontSize(9).fillColor('#f5c6c6');
      doc.text(timestamp, 50, 97, { align: 'right', width: 495.28 });

      // --- Activity name ---
      doc.fillColor(COLORS.navy);
      doc.font('Helvetica-Bold').fontSize(22);
      doc.text(activity.activity_name, 50, 150, { width: 495.28 });

      // --- Reason ---
      const reasonY = doc.y + 8;
      doc.font('Helvetica').fontSize(11).fillColor(COLORS.textLight);
      doc.text(verdict.reason, 50, reasonY, { width: 495.28 });

      // --- Details table ---
      const tableY = doc.y + 20;
      const details = [
        ['CLIENT', client.name],
        ['ACTIVITY ID', activity.activity_id],
        ['URL', activity.page_url],
        ['IMPLEMENTATION', domResult.implementation || 'unknown'],
        ['IMPACT', verdict.impact],
      ];
      drawDetailsTable(doc, details, tableY, COLORS.red);

      // --- Missing selectors section ---
      const selY = doc.y + 24;
      drawSectionHeader(doc, `MISSING SELECTORS — ${totalMissing} FOUND`, selY, COLORS.navy);

      if (cssSelectors.length > 0) {
        drawSelectorGroup(doc, 'CSS', cssSelectors);
      }
      if (idSelectors.length > 0) {
        drawSelectorGroup(doc, 'IDs', idSelectors);
      }
      if (jsSelectors.length > 0) {
        drawSelectorGroup(doc, 'JS', jsSelectors);
      }
      if (totalMissing === 0) {
        doc.font('Helvetica-Oblique').fontSize(10).fillColor(COLORS.textMuted);
        doc.text('No missing selectors', 50, doc.y + 8);
      }

      // --- Unresolved JS calls ---
      if (unresolved.length > 0) {
        checkPageSpace(doc, 80);
        const unY = doc.y + 20;
        drawSectionHeader(doc, 'UNRESOLVED JS CALLS — MANUAL REVIEW REQUIRED', unY, COLORS.accent);
        doc.font('Helvetica').fontSize(9).fillColor(COLORS.textMuted);
        doc.text('These use dynamic arguments that cannot be statically resolved.', 50, doc.y + 6, { width: 495.28 });
        unresolved.forEach((call) => {
          checkPageSpace(doc, 20);
          doc.font('Courier').fontSize(8.5).fillColor(COLORS.mono);
          doc.text(call, 60, doc.y + 4, { width: 475.28 });
        });
      }

      // --- Selector suggestions ---
      const suggestions = domResult.selectorSuggestions || {};
      const suggestionEntries = Object.entries(suggestions);
      if (suggestionEntries.length > 0) {
        checkPageSpace(doc, 80);
        const sugY = doc.y + 20;
        drawSectionHeader(doc, 'POSSIBLE REPLACEMENTS — MANUAL VERIFICATION REQUIRED', sugY, '#2980b9');
        doc.font('Helvetica').fontSize(9).fillColor(COLORS.textMuted);
        doc.text('These selectors exist in the live DOM and appear similar to the missing ones.', 50, doc.y + 6, { width: 495.28 });

        for (const [missing, suggs] of suggestionEntries) {
          checkPageSpace(doc, 40);
          doc.y += 8;

          // Missing selector header
          doc.font('Courier-Bold').fontSize(9).fillColor(COLORS.red);
          doc.text(missing, 55, doc.y, { width: 480 });
          doc.y += 2;

          for (const s of suggs) {
            checkPageSpace(doc, 28);
            const confColor = s.confidenceLabel === 'high' ? '#27ae60'
              : s.confidenceLabel === 'medium' ? COLORS.accent : COLORS.textMuted;

            // Suggestion with confidence
            doc.font('Courier').fontSize(8.5).fillColor('#2980b9');
            doc.text(`→ ${s.suggestion}`, 65, doc.y + 3, { continued: true, width: 340 });
            doc.font('Helvetica-Bold').fontSize(7.5).fillColor(confColor);
            doc.text(`  ${s.confidenceLabel.toUpperCase()} (${Math.round(s.confidence * 100)}%)`, { continued: false });

            // Reason
            doc.font('Helvetica').fontSize(7.5).fillColor(COLORS.textMuted);
            doc.text(s.reason, 75, doc.y + 2, { width: 460 });
            doc.y += 2;
          }
        }
      }

      // --- Footer ---
      drawFooter(doc, 'Selectors were confirmed missing on two consecutive checks.');

      // --- Screenshot pages — Side-by-side landscape comparisons ---
      const screenshotCurrent = domResult.screenshotCurrent;
      const screenshotDefault = domResult.screenshotDefault;
      const screenshotBaseline = domResult.screenshotBaseline;

      // Comparison 1: Current State vs Default Experience
      if (screenshotCurrent && screenshotDefault) {
        embedSideBySide(doc, screenshotCurrent, screenshotDefault, {
          title: 'VISUAL EXPERIENCE COMPARISON',
          leftLabel: 'CURRENT STATE — WHAT USERS SEE',
          rightLabel: 'DEFAULT — WITHOUT ADOBE TARGET',
          leftBorder: COLORS.red,
          rightBorder: '#bdc3c7',
        });
      } else if (screenshotCurrent) {
        // Only current available — show full-width on landscape page
        embedSingleLandscape(doc, screenshotCurrent, {
          title: 'VISUAL EXPERIENCE VERIFICATION',
          label: 'CURRENT STATE — WHAT USERS SEE NOW',
          borderColor: COLORS.red,
        });
      }

      // Comparison 2: Current State vs Last Healthy Baseline
      if (screenshotCurrent && screenshotBaseline) {
        embedSideBySide(doc, screenshotCurrent, screenshotBaseline, {
          title: 'REGRESSION COMPARISON — WHAT CHANGED',
          leftLabel: 'BROKEN — CURRENT STATE',
          rightLabel: 'LAST HEALTHY — WHEN IT WORKED',
          leftBorder: COLORS.red,
          rightBorder: COLORS.green,
          footnote: 'The "Last Healthy" screenshot was captured during the most recent check where all selectors were present.',
        });
      }

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

/**
 * Generate a "recovery" alert PDF report.
 * Returns a Promise<Buffer> containing the PDF bytes.
 */
function generateRecoveryReport({ client, activity, verdict }) {
  return new Promise((resolve, reject) => {
    try {
      const doc = new PDFDocument({
        size: 'A4',
        margins: { top: 0, bottom: 40, left: 0, right: 0 },
        info: {
          Title: `Recovery Report — ${activity.activity_name}`,
          Author: 'Observatory — Adobe Target Activity Monitor',
          Subject: 'Activity Recovered',
        },
      });

      const chunks = [];
      doc.on('data', (chunk) => chunks.push(chunk));
      doc.on('end', () => resolve(Buffer.concat(chunks)));
      doc.on('error', reject);

      const timestamp = formatTimestamp();

      // --- Header ---
      drawHeader(doc);

      // --- Recovery banner ---
      doc.rect(0, 80, 595.28, 48).fill(COLORS.green);
      doc.font('Helvetica-Bold').fontSize(11).fillColor(COLORS.white);
      doc.text('RECOVERED', 50, 95, { continued: false });
      doc.font('Helvetica').fontSize(9).fillColor('#a9dfbf');
      doc.text(timestamp, 50, 97, { align: 'right', width: 495.28 });

      // --- Activity name ---
      doc.fillColor(COLORS.navy);
      doc.font('Helvetica-Bold').fontSize(22);
      doc.text(activity.activity_name, 50, 150, { width: 495.28 });

      // --- Message ---
      const msgY = doc.y + 10;
      doc.font('Helvetica').fontSize(12).fillColor(COLORS.text);
      doc.text('This activity is ', 50, msgY, { continued: true, width: 495.28 });
      doc.fillColor(COLORS.green).text('healthy again', { continued: true });
      doc.fillColor(COLORS.text).text('. All selectors are present in the live DOM. No further action is required.');

      // --- Details table ---
      const tableY = doc.y + 24;
      const details = [
        ['CLIENT', client.name],
        ['ACTIVITY ID', activity.activity_id],
        ['URL', activity.page_url],
        ['STATUS', 'Healthy — All selectors present'],
      ];
      drawDetailsTable(doc, details, tableY, COLORS.green);

      // --- Footer ---
      drawFooter(doc, 'The previously broken selectors have been restored.');

      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

// --- Drawing helpers ---------------------------------------------------------

/**
 * Embed two screenshots side-by-side on landscape pages.
 * Both images are tiled in sync — each page shows the same vertical slice
 * of both screenshots so the viewer can compare line-by-line.
 */
function embedSideBySide(doc, leftBuffer, rightBuffer, opts) {
  const { title, leftLabel, rightLabel, leftBorder, rightBorder, footnote } = opts;

  // Landscape A4 dimensions
  const L_WIDTH = 841.89;
  const L_HEIGHT = 595.28;
  const MARGIN = 36;
  const GAP = 16;
  const HEADER_H = 60;     // navy header
  const BANNER_H = 30;     // title banner
  const LABEL_H = 28;      // labels above images
  const FOOTER_H = 36;

  const IMG_W = (L_WIDTH - MARGIN * 2 - GAP) / 2; // ~384pt each
  const LEFT_X = MARGIN;
  const RIGHT_X = MARGIN + IMG_W + GAP;

  try {
    const leftImg = doc.openImage(leftBuffer);
    const rightImg = doc.openImage(rightBuffer);

    const leftAspect = leftImg.height / leftImg.width;
    const rightAspect = rightImg.height / rightImg.width;
    const leftScaledH = IMG_W * leftAspect;
    const rightScaledH = IMG_W * rightAspect;
    const maxScaledH = Math.max(leftScaledH, rightScaledH);

    // Available image height per page
    const FIRST_IMG_Y = HEADER_H + BANNER_H + LABEL_H + 8;
    const FIRST_AVAIL = L_HEIGHT - FIRST_IMG_Y - FOOTER_H;
    const CONT_IMG_Y = 40;
    const CONT_AVAIL = L_HEIGHT - CONT_IMG_Y - FOOTER_H;

    let remaining = maxScaledH;
    let offset = 0;
    let pageNum = 0;

    while (remaining > 0) {
      const isFirst = (pageNum === 0);
      doc.addPage({ size: 'A4', layout: 'landscape' });

      const imgY = isFirst ? FIRST_IMG_Y : CONT_IMG_Y;
      const avail = isFirst ? FIRST_AVAIL : CONT_AVAIL;
      const sliceH = Math.min(remaining, avail);

      if (isFirst) {
        // Navy header
        doc.rect(0, 0, L_WIDTH, HEADER_H).fill(COLORS.navy);
        doc.font('Helvetica-Bold').fontSize(18).fillColor(COLORS.white);
        doc.text('Observatory', MARGIN, 20, { continued: true });
        doc.fillColor(COLORS.accent).text('.', { continued: false });
        doc.font('Helvetica').fontSize(8).fillColor('#888899');
        doc.text('ADOBE TARGET · ACTIVITY MONITOR', L_WIDTH - MARGIN - 200, 28, { width: 200, align: 'right' });

        // Title banner
        doc.rect(0, HEADER_H, L_WIDTH, BANNER_H).fill('#2c3e50');
        doc.font('Helvetica-Bold').fontSize(9).fillColor(COLORS.white);
        doc.text(title, MARGIN, HEADER_H + 9, { characterSpacing: 2 });

        // Labels
        const labelY = HEADER_H + BANNER_H + 6;
        doc.font('Helvetica-Bold').fontSize(8).fillColor(leftBorder);
        doc.text(leftLabel, LEFT_X, labelY, { width: IMG_W, characterSpacing: 0.8 });
        doc.font('Helvetica-Bold').fontSize(8).fillColor(rightBorder === '#bdc3c7' ? '#7f8c8d' : rightBorder);
        doc.text(rightLabel, RIGHT_X, labelY, { width: IMG_W, characterSpacing: 0.8 });
      } else {
        // Continuation bar
        doc.rect(0, 0, L_WIDTH, 30).fill('#2c3e50');
        doc.font('Helvetica-Bold').fontSize(7).fillColor(COLORS.white);
        doc.text(`${title} (continued)`, MARGIN, 9, { characterSpacing: 1 });
      }

      // Left image — border + clipped slice
      doc.rect(LEFT_X - 1, imgY - 1, IMG_W + 2, sliceH + 2)
        .lineWidth(1.5).strokeColor(leftBorder).stroke();
      doc.save();
      doc.rect(LEFT_X, imgY, IMG_W, sliceH).clip();
      doc.image(leftBuffer, LEFT_X, imgY - offset, { width: IMG_W });
      doc.restore();

      // Right image — border + clipped slice
      doc.rect(RIGHT_X - 1, imgY - 1, IMG_W + 2, sliceH + 2)
        .lineWidth(1.5).strokeColor(rightBorder).stroke();
      doc.save();
      doc.rect(RIGHT_X, imgY, IMG_W, sliceH).clip();
      doc.image(rightBuffer, RIGHT_X, imgY - offset, { width: IMG_W });
      doc.restore();

      // Center divider line
      const divX = MARGIN + IMG_W + GAP / 2;
      doc.moveTo(divX, imgY).lineTo(divX, imgY + sliceH)
        .strokeColor(COLORS.border).lineWidth(0.5).stroke();

      offset += sliceH;
      remaining -= sliceH;
      pageNum++;
    }

    // Footer on last page
    doc.font('Helvetica').fontSize(7).fillColor(COLORS.textMuted);
    doc.text(
      footnote || 'Full-page screenshots captured at 1280px width. Left and right show the same page section for direct comparison.',
      MARGIN, L_HEIGHT - FOOTER_H + 8, { width: L_WIDTH - MARGIN * 2 }
    );
  } catch (err) {
    doc.addPage({ size: 'A4', layout: 'landscape' });
    doc.font('Helvetica').fontSize(10).fillColor(COLORS.textMuted);
    doc.text('Side-by-side comparison could not be rendered: ' + err.message, 50, 50);
  }
}

/**
 * Embed a single screenshot on landscape pages (fallback when only one is available).
 * Full-width, tiled across pages if needed.
 */
function embedSingleLandscape(doc, imageBuffer, opts) {
  const { title, label, borderColor } = opts;
  const L_WIDTH = 841.89;
  const L_HEIGHT = 595.28;
  const MARGIN = 36;
  const HEADER_H = 60;
  const BANNER_H = 30;
  const LABEL_H = 28;
  const FOOTER_H = 36;
  const IMG_W = L_WIDTH - MARGIN * 2; // ~770pt
  const IMG_X = MARGIN;

  try {
    const img = doc.openImage(imageBuffer);
    const aspect = img.height / img.width;
    const scaledH = IMG_W * aspect;

    const FIRST_IMG_Y = HEADER_H + BANNER_H + LABEL_H + 8;
    const FIRST_AVAIL = L_HEIGHT - FIRST_IMG_Y - FOOTER_H;
    const CONT_IMG_Y = 40;
    const CONT_AVAIL = L_HEIGHT - CONT_IMG_Y - FOOTER_H;

    let remaining = scaledH;
    let offset = 0;
    let pageNum = 0;

    while (remaining > 0) {
      const isFirst = (pageNum === 0);
      doc.addPage({ size: 'A4', layout: 'landscape' });

      const imgY = isFirst ? FIRST_IMG_Y : CONT_IMG_Y;
      const avail = isFirst ? FIRST_AVAIL : CONT_AVAIL;
      const sliceH = Math.min(remaining, avail);

      if (isFirst) {
        doc.rect(0, 0, L_WIDTH, HEADER_H).fill(COLORS.navy);
        doc.font('Helvetica-Bold').fontSize(18).fillColor(COLORS.white);
        doc.text('Observatory', MARGIN, 20, { continued: true });
        doc.fillColor(COLORS.accent).text('.', { continued: false });
        doc.font('Helvetica').fontSize(8).fillColor('#888899');
        doc.text('ADOBE TARGET · ACTIVITY MONITOR', L_WIDTH - MARGIN - 200, 28, { width: 200, align: 'right' });
        doc.rect(0, HEADER_H, L_WIDTH, BANNER_H).fill('#2c3e50');
        doc.font('Helvetica-Bold').fontSize(9).fillColor(COLORS.white);
        doc.text(title, MARGIN, HEADER_H + 9, { characterSpacing: 2 });
        doc.font('Helvetica-Bold').fontSize(8).fillColor(borderColor);
        doc.text(label, IMG_X, HEADER_H + BANNER_H + 6, { characterSpacing: 0.8 });
      } else {
        doc.rect(0, 0, L_WIDTH, 30).fill('#2c3e50');
        doc.font('Helvetica-Bold').fontSize(7).fillColor(COLORS.white);
        doc.text(`${title} (continued)`, MARGIN, 9, { characterSpacing: 1 });
      }

      doc.rect(IMG_X - 1, imgY - 1, IMG_W + 2, sliceH + 2)
        .lineWidth(1.5).strokeColor(borderColor).stroke();
      doc.save();
      doc.rect(IMG_X, imgY, IMG_W, sliceH).clip();
      doc.image(imageBuffer, IMG_X, imgY - offset, { width: IMG_W });
      doc.restore();

      offset += sliceH;
      remaining -= sliceH;
      pageNum++;
    }

    doc.font('Helvetica').fontSize(7).fillColor(COLORS.textMuted);
    doc.text('Full-page screenshot captured at 1280px width by Observatory.', MARGIN, L_HEIGHT - FOOTER_H + 8, { width: L_WIDTH - MARGIN * 2 });
  } catch (err) {
    doc.addPage({ size: 'A4', layout: 'landscape' });
    doc.font('Helvetica').fontSize(10).fillColor(COLORS.textMuted);
    doc.text('Screenshot could not be rendered: ' + err.message, 50, 50);
  }
}

function drawHeader(doc) {
  // Navy header bar
  doc.rect(0, 0, 595.28, 80).fill(COLORS.navy);

  // Brand name
  doc.font('Helvetica-Bold').fontSize(20).fillColor(COLORS.white);
  doc.text('Observatory', 50, 28, { continued: true });
  doc.fillColor(COLORS.accent).text('.', { continued: false });

  // Tagline
  doc.font('Helvetica').fontSize(8).fillColor('#888899');
  doc.text('ADOBE TARGET · ACTIVITY MONITOR', 350, 35, { align: 'right', width: 195.28 });
}

function drawDetailsTable(doc, rows, startY, accentColor) {
  const leftCol = 50;
  const rightCol = 180;
  const width = 495.28;
  let y = startY;

  rows.forEach((row, i) => {
    const [label, value] = row;
    const rowHeight = 32;

    checkPageSpace(doc, rowHeight + 4);
    y = doc.y > startY && i > 0 ? doc.y : y;

    // Background for alternating rows
    if (i % 2 === 0) {
      doc.rect(50, y, width, rowHeight).fill(COLORS.bgLight);
    }

    // Border bottom
    doc.moveTo(50, y + rowHeight).lineTo(50 + width, y + rowHeight)
      .strokeColor(COLORS.border).lineWidth(0.5).stroke();

    // Label
    doc.font('Helvetica-Bold').fontSize(8).fillColor(COLORS.textMuted);
    doc.text(label, leftCol + 10, y + 10, { width: 110 });

    // Value — special treatment for Impact
    if (label === 'IMPACT') {
      doc.font('Helvetica-Bold').fontSize(11).fillColor(accentColor);
    } else if (label === 'STATUS') {
      doc.font('Helvetica-Bold').fontSize(11).fillColor(COLORS.green);
    } else {
      doc.font('Helvetica').fontSize(10).fillColor(COLORS.text);
    }
    doc.text(value, rightCol, y + 9, { width: width - 140 });

    y += rowHeight;
    doc.y = y;
  });
}

function drawSectionHeader(doc, title, y, color) {
  checkPageSpace(doc, 30);
  doc.y = y;

  // Line
  doc.moveTo(50, y).lineTo(545.28, y)
    .strokeColor(color).lineWidth(1.5).stroke();

  // Title
  doc.font('Helvetica-Bold').fontSize(8).fillColor(COLORS.textMuted);
  doc.text(title, 50, y + 8, { width: 495.28, characterSpacing: 1.5 });
  doc.y = y + 24;
}

function drawSelectorGroup(doc, type, selectors) {
  checkPageSpace(doc, 30);

  // Type label
  const labelY = doc.y + 6;
  doc.font('Helvetica-Bold').fontSize(8).fillColor(COLORS.textMuted);
  doc.text(type, 55, labelY);

  // Selectors
  selectors.forEach((sel, i) => {
    checkPageSpace(doc, 18);
    const rowY = doc.y + 2;

    // Subtle left accent bar
    doc.rect(60, rowY, 2.5, 14).fill(COLORS.accent);

    // Alternating background
    if (i % 2 === 0) {
      doc.rect(66, rowY - 1, 479.28, 16).fill('#fafafa');
    }

    doc.font('Courier').fontSize(9).fillColor(COLORS.mono);
    doc.text(sel, 72, rowY + 2, { width: 470 });
  });

  doc.y += 6;
}

function drawFooter(doc, note) {
  // Position footer at bottom of last page
  const footerY = doc.page.height - 60;
  if (doc.y < footerY - 20) {
    doc.y = footerY;
  } else {
    doc.addPage();
    doc.y = doc.page.height - 60;
  }

  doc.moveTo(50, doc.y).lineTo(545.28, doc.y)
    .strokeColor(COLORS.border).lineWidth(0.5).stroke();

  doc.font('Helvetica').fontSize(8).fillColor(COLORS.textMuted);
  doc.text('Observatory — Adobe Target Activity Monitor', 50, doc.y + 8, { width: 495.28 });
  doc.font('Helvetica').fontSize(7.5).fillColor(COLORS.textMuted);
  doc.text(note, 50, doc.y + 2, { width: 495.28 });
}

function checkPageSpace(doc, needed) {
  if (doc.y + needed > doc.page.height - 70) {
    doc.addPage();
    doc.y = 40;
  }
}

function formatTimestamp() {
  return new Date().toLocaleString('en-US', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
    hour: '2-digit', minute: '2-digit', timeZoneName: 'short',
  });
}

module.exports = {
  generateBrokenReport,
  generateRecoveryReport,
};
