/**
 * domChecker.js
 *
 * Puppeteer-based verification that a set of selectors exists in the live
 * DOM of a page. Supports shadow DOM traversal, same-origin iframe
 * descent, bounded navigation retry, and Target/alloy settling so that
 * dynamically-injected content has a fair chance to render before we check.
 *
 * Exposes:
 *   checkSelectorsOnUrl(url, selectors, options)
 *     -> { missing, unreachable, navigation, implementation }
 *
 * Every returned list preserves input order and distinguishes:
 *   - missing:     selectors whose target was not found in DOM (alert-worthy)
 *   - unreachable: selectors inside cross-origin iframes or otherwise not
 *                  checkable (NOT alert-worthy — we don't know)
 */

'use strict';

const puppeteer = require('puppeteer');
const { parseDeliveryCall, dedupeActivities } = require('./deliveryResponseParser');

// --- Tunables ----------------------------------------------------------------

const NAV_MAX_RETRIES = 3;
const NAV_BASE_BACKOFF_MS = 2000;
const NAV_TIMEOUT_MS = 60000;

// After networkidle2, how long to wait for Target/alloy to render.
const POST_NAV_SETTLING_MS = 5000;
// Max time we'll wait for at.js lifecycle events.
const AT_JS_EVENT_TIMEOUT_MS = 10000;
// Extra grace period specifically for alloy (which has no rendering event).
const ALLOY_GRACE_MS = 3000;
// If zero delivery calls detected after first attempt, how long to wait
// before concluding nothing was delivered. Covers slow at.js loading,
// deferred scripts, and edge cases where the call happens after idle.
const ZERO_INTERCEPT_EXTRA_WAIT_MS = 5000;
// Maximum number of full-page navigation attempts to intercept delivery calls.
// If the first attempt catches zero, we retry once — race conditions are
// typically transient.
const MAX_INTERCEPT_ATTEMPTS = 2;

// --- Public ------------------------------------------------------------------

/**
 * Check selectors on a URL, intercepting Target/alloy calls along the way so
 * we know which activities actually delivered.
 *
 * @param {string} url
 * @param {{ CSS_Selectors: string[], IDs_Selectors: string[], JavaScript_Selectors: string[] }} selectors
 * @param {{
 *   expectedActivityId?: string,   // if set, we correlate delivery to confirm
 *   puppeteerArgs?: string[],
 * }} options
 *
 * Returns:
 *   {
 *     navigation: { ok: boolean, error?: string, attempts: number },
 *     implementation: 'at.js' | 'alloy' | 'mixed' | 'unknown',
 *     deliveredActivities: [{ activityId, activityName, experienceId, experienceName, source }],
 *     missing:     { CSS_Selectors, IDs_Selectors, JavaScript_Selectors },
 *     unreachable: { CSS_Selectors, IDs_Selectors, JavaScript_Selectors },
 *   }
 */
async function checkSelectorsOnUrl(url, selectors, options = {}) {
  const puppeteerArgs = options.puppeteerArgs || ['--no-sandbox', '--disable-setuid-sandbox'];

  const browser = await puppeteer.launch({ headless: true, args: puppeteerArgs });

  try {
    let intercepted = [];
    let navigation = { ok: false, attempts: 0 };
    let page;

    // We may attempt interception up to MAX_INTERCEPT_ATTEMPTS times if the
    // first attempt catches zero delivery calls (race condition mitigation).
    for (let attempt = 1; attempt <= MAX_INTERCEPT_ATTEMPTS; attempt++) {
      intercepted = [];

      // Fresh page per attempt — ensures clean interception state.
      if (page) {
        try { await page.close(); } catch { /* page may already be closed */ }
      }
      page = await browser.newPage();

      // --- Set up interception BEFORE anything else ---
      // A promise that resolves when at least one delivery/interact call finishes.
      // This lets us wait for it explicitly rather than hoping a fixed timeout
      // is enough.
      let deliveryCallReceived;
      let signalDeliveryCall;
      deliveryCallReceived = new Promise((resolve) => { signalDeliveryCall = resolve; });

      await page.setRequestInterception(true);
      page.on('request', (req) => req.continue());

      page.on('requestfinished', async (request) => {
        const reqUrl = request.url();
        if (
          !/\/rest\/v1\/delivery/i.test(reqUrl) &&
          !/\/ee(\/v\d+)?\/interact/i.test(reqUrl) &&
          !/\/m2\/[^/]+\/mbox\//i.test(reqUrl) &&
          !/tt\.omtrdc\.net/i.test(reqUrl)
        ) {
          return;
        }

        // Capture the response body safely. Multiple approaches because
        // Puppeteer's response.text() can fail if the response was already
        // consumed or the page navigated.
        const response = await request.response();
        if (!response) return;

        let payload = {};
        try {
          const postData = request.postData();
          payload = postData ? JSON.parse(postData) : {};
        } catch {
          /* payload not JSON — URL is enough for detection */
        }

        let responseBody = null;
        try {
          // Try response.text() first — fastest path.
          const text = await response.text();
          responseBody = text ? JSON.parse(text) : null;
        } catch {
          try {
            // Fallback: try reading the response buffer.
            const buf = await response.buffer();
            responseBody = JSON.parse(buf.toString('utf8'));
          } catch {
            // Response not readable — still push the intercept with just the
            // URL and payload, which is enough for implementation detection.
          }
        }

        intercepted.push({ url: reqUrl, payload, responseBody });
        signalDeliveryCall(); // Signal that we got at least one delivery call
      });

      // --- Navigate ---
      if (attempt === 1) {
        navigation = await navigateWithRetry(page, url);
      } else {
        // Retry attempt — single navigation, no retries within.
        console.log(`[domChecker] Retry attempt ${attempt}: re-navigating to catch delivery calls`);
        try {
          await page.goto(url, { waitUntil: 'networkidle2', timeout: NAV_TIMEOUT_MS });
          navigation = { ok: true, attempts: navigation.attempts + 1 };
        } catch (err) {
          console.error(`[domChecker] Retry navigation failed: ${err.message}`);
          // Keep the previous navigation result — if first attempt succeeded,
          // we still have a loaded page.
          break;
        }
      }

      if (!navigation.ok) {
        return {
          navigation,
          implementation: 'unknown',
          deliveredActivities: [],
          missing: emptyBuckets(),
          unreachable: emptyBuckets(),
        };
      }

      // --- Wait for Target/alloy to finish rendering ---
      await settleForTargetOrAlloy(page);

      // Scroll to bottom to trigger view-based activities.
      try {
        await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight));
      } catch { /* ignore */ }

      // Wait for either a delivery call to be received, or a generous timeout.
      // This is the key fix: instead of a fixed sleep, we wait for the actual
      // signal that a delivery call was intercepted.
      await Promise.race([
        deliveryCallReceived,
        new Promise((r) => setTimeout(r, POST_NAV_SETTLING_MS)),
      ]);

      // If we caught delivery calls, we're done. If not, give an extra grace
      // period — at.js on slow sites can take several seconds to fire.
      if (intercepted.length === 0) {
        console.log(`[domChecker] Attempt ${attempt}: zero delivery calls after settling, waiting ${ZERO_INTERCEPT_EXTRA_WAIT_MS}ms more…`);
        await new Promise((r) => setTimeout(r, ZERO_INTERCEPT_EXTRA_WAIT_MS));
      }

      // If we now have delivery calls, no need to retry.
      if (intercepted.length > 0) break;

      // If this was the last attempt, we're done — the page genuinely has no
      // Target deployment or the delivery truly didn't happen.
      if (attempt === MAX_INTERCEPT_ATTEMPTS) {
        console.log(`[domChecker] No delivery calls intercepted after ${attempt} attempts.`);
      }
    }

    // ---- Classify implementation from what we intercepted ------------------
    const parsed = intercepted.map((i) =>
      parseDeliveryCall(i.url, i.payload, i.responseBody)
    );
    const impls = new Set(parsed.map((p) => p.implementation).filter((x) => x !== 'unknown'));
    let implementation = 'unknown';
    if (impls.size === 1) implementation = [...impls][0];
    else if (impls.size > 1) implementation = 'mixed';

    const deliveredActivities = dedupeActivities(
      parsed.flatMap((p) => p.activities)
    );

    // ---- Run the DOM check, including shadow DOM + same-origin iframes -----
    const { missing, unreachable, crossOriginIframeCount } = await runDomCheck(page, selectors);

    // ---- Capture DOM snapshot for selector suggestions ----------------------
    // Only capture when there are missing selectors (suggestions only needed then).
    let domSnapshot = null;
    const hasMissing =
      (missing.CSS_Selectors && missing.CSS_Selectors.length > 0) ||
      (missing.IDs_Selectors && missing.IDs_Selectors.length > 0) ||
      (missing.JavaScript_Selectors && missing.JavaScript_Selectors.length > 0);

    if (hasMissing) {
      try {
        domSnapshot = await page.evaluate(() => {
          const classes = [];
          const ids = [];
          const classCountMap = {};

          // Walk all elements in the document.
          const allElements = document.querySelectorAll('*');
          for (const el of allElements) {
            // Collect classes with context.
            for (const cls of el.classList) {
              // Build parent class list (up to 3 levels).
              const parentClasses = [];
              let parent = el.parentElement;
              let depth = 0;
              while (parent && depth < 3) {
                for (const pc of parent.classList) parentClasses.push(pc);
                parent = parent.parentElement;
                depth++;
              }

              if (!classCountMap[cls]) {
                classCountMap[cls] = {
                  className: cls,
                  tagName: el.tagName.toLowerCase(),
                  parentClasses,
                  count: 0,
                };
              }
              classCountMap[cls].count++;
            }

            // Collect IDs.
            if (el.id) {
              const parentClasses = [];
              let parent = el.parentElement;
              let d = 0;
              while (parent && d < 3) {
                for (const pc of parent.classList) parentClasses.push(pc);
                parent = parent.parentElement;
                d++;
              }
              ids.push({
                id: el.id,
                tagName: el.tagName.toLowerCase(),
                parentClasses,
              });
            }
          }

          // Convert map to array.
          for (const cls of Object.values(classCountMap)) {
            classes.push(cls);
          }

          return { classes, ids };
        });
        console.log(`[domChecker] DOM snapshot: ${domSnapshot.classes.length} classes, ${domSnapshot.ids.length} IDs`);
      } catch (err) {
        console.error(`[domChecker] DOM snapshot failed:`, err.message);
      }
    }

    // ---- Capture screenshots if requested ----------------------------------
    let screenshotCurrent = null;
    let screenshotDefault = null;

    if (options.captureScreenshots) {
      // Set a standard desktop viewport for clean, readable screenshots.
      try {
        await page.setViewport({ width: 1280, height: 900 });
        await page.evaluate(() => window.scrollTo(0, 0));
        await new Promise(r => setTimeout(r, 1000));

        // Screenshot 1: Current state — full page capture
        screenshotCurrent = await page.screenshot({
          type: 'png',
          fullPage: true,
          encoding: 'binary',
        });
        console.log(`[domChecker] Captured current-state screenshot (${(screenshotCurrent.length / 1024).toFixed(0)} KB)`);
      } catch (err) {
        console.error(`[domChecker] Current screenshot failed:`, err.message);
      }

      try {
        // Screenshot 2: Default experience (Target JS blocked) — full page
        const defaultPage = await browser.newPage();
        await defaultPage.setViewport({ width: 1280, height: 900 });
        await defaultPage.setRequestInterception(true);
        defaultPage.on('request', (req) => {
          const reqUrl = req.url().toLowerCase();
          if (
            /at\.js/i.test(reqUrl) ||
            /mbox.*\.js/i.test(reqUrl) ||
            /alloy.*\.js/i.test(reqUrl) ||
            /launch-.*\.js/i.test(reqUrl) ||
            /\/assets\/js\/satellite/i.test(reqUrl) ||
            /tt\.omtrdc\.net/i.test(reqUrl) ||
            /\/rest\/v1\/delivery/i.test(reqUrl) ||
            /\/ee(\/v\d+)?\/interact/i.test(reqUrl)
          ) {
            req.abort();
            return;
          }
          req.continue();
        });

        await defaultPage.goto(url, { waitUntil: 'networkidle2', timeout: NAV_TIMEOUT_MS });
        await new Promise(r => setTimeout(r, 2000));
        await defaultPage.evaluate(() => window.scrollTo(0, 0));
        await new Promise(r => setTimeout(r, 500));

        screenshotDefault = await defaultPage.screenshot({
          type: 'png',
          fullPage: true,
          encoding: 'binary',
        });
        console.log(`[domChecker] Captured default-state screenshot (${(screenshotDefault.length / 1024).toFixed(0)} KB)`);

        await defaultPage.close();
      } catch (err) {
        console.error(`[domChecker] Default screenshot failed:`, err.message);
      }
    }

    return {
      navigation,
      implementation,
      deliveredActivities,
      missing,
      unreachable,
      crossOriginIframeCount: crossOriginIframeCount || 0,
      screenshotCurrent,
      screenshotDefault,
      domSnapshot,
    };
  } finally {
    await browser.close();
  }
}

// --- Navigation with retry ---------------------------------------------------

async function navigateWithRetry(page, url) {
  let lastError = null;

  for (let attempt = 1; attempt <= NAV_MAX_RETRIES; attempt++) {
    try {
      await page.goto(url, { waitUntil: 'networkidle2', timeout: NAV_TIMEOUT_MS });
      return { ok: true, attempts: attempt };
    } catch (error) {
      lastError = error;
      console.error(
        `[domChecker.navigate] attempt ${attempt}/${NAV_MAX_RETRIES} — ${error.message}`
      );
      if (attempt < NAV_MAX_RETRIES) {
        const backoff = NAV_BASE_BACKOFF_MS * Math.pow(2, attempt - 1);
        await new Promise((r) => setTimeout(r, backoff));
      }
    }
  }

  return {
    ok: false,
    error: lastError ? lastError.message : 'unknown navigation error',
    attempts: NAV_MAX_RETRIES,
  };
}

// --- Settling ----------------------------------------------------------------

/**
 * Wait for Target or alloy to finish rendering.
 *
 *   - at.js: listen for `at-content-rendering-succeeded` or
 *     `at-request-succeeded` on document. Documented, widely used event.
 *   - alloy: no equivalent event exists per Adobe's own response to community
 *     questions, so we wait a bounded grace period (plus post-nav settling
 *     already happened via networkidle2).
 *
 * We install both listeners regardless — whichever fires first ends the wait.
 * If neither fires within the overall timeout, we proceed anyway; the DOM
 * check will simply report what it sees.
 */
async function settleForTargetOrAlloy(page) {
  try {
    await page.evaluate(
      (atTimeout, alloyGrace) =>
        new Promise((resolve) => {
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            resolve();
          };

          // at.js path: the library dispatches these events on document.
          const onAt = () => finish();
          document.addEventListener('at-content-rendering-succeeded', onAt, { once: true });
          document.addEventListener('at-request-succeeded', onAt, { once: true });

          // alloy path: no event — if window.alloy exists, give it a grace
          // window past this evaluate's start time.
          if (typeof window.alloy === 'function' || window.__alloyNS) {
            setTimeout(finish, alloyGrace);
          }

          // Hard cap: proceed even if nothing signals readiness.
          setTimeout(finish, atTimeout);
        }),
      AT_JS_EVENT_TIMEOUT_MS,
      ALLOY_GRACE_MS
    );
  } catch {
    /* If evaluate itself fails, just proceed — the DOM check is still useful. */
  }
}

// --- DOM check ---------------------------------------------------------------

function emptyBuckets() {
  return { CSS_Selectors: [], IDs_Selectors: [], JavaScript_Selectors: [] };
}

async function runDomCheck(page, selectors) {
  const cssList = Array.isArray(selectors.CSS_Selectors) ? selectors.CSS_Selectors : [];
  const idList = Array.isArray(selectors.IDs_Selectors) ? selectors.IDs_Selectors : [];
  const jsList = Array.isArray(selectors.JavaScript_Selectors)
    ? selectors.JavaScript_Selectors
    : [];

  // Collect same-origin iframe frames; cross-origin ones we can't read.
  const mainFrame = page.mainFrame();
  const allFrames = page.frames();

  const sameOriginFrames = [];
  const crossOriginFrameUrls = [];
  const mainUrl = new URL(mainFrame.url());

  for (const frame of allFrames) {
    if (frame === mainFrame) {
      sameOriginFrames.push(frame);
      continue;
    }
    let frameUrl;
    try {
      frameUrl = new URL(frame.url());
    } catch {
      // about:blank etc. — treat as same-origin (accessible via Puppeteer).
      sameOriginFrames.push(frame);
      continue;
    }
    if (frameUrl.origin === mainUrl.origin) {
      sameOriginFrames.push(frame);
    } else {
      crossOriginFrameUrls.push(frame.url());
    }
  }

  // Run the check in each accessible frame and union the "found" results.
  const foundCss = new Set();
  const foundIds = new Set();
  const foundJsTargets = new Set();

  for (const frame of sameOriginFrames) {
    try {
      const frameResult = await frame.evaluate(
        (css, ids, jsCalls) => {
          // --- helpers (must be self-contained inside page context) ---
          const querySelectorDeep = (root, sel) => {
            try {
              if (root.querySelector && root.querySelector(sel)) return true;
            } catch {
              return false;
            }
            const walker = (node) => {
              if (!node || !node.children) return false;
              for (const child of node.children) {
                if (child.shadowRoot) {
                  try {
                    if (child.shadowRoot.querySelector(sel)) return true;
                  } catch {
                    /* invalid selector syntax — short-circuit as not found */
                  }
                  if (walker(child.shadowRoot)) return true;
                }
                if (walker(child)) return true;
              }
              return false;
            };
            return walker(root);
          };

          const idExistsDeep = (root, id) => {
            if (root.getElementById && root.getElementById(id)) return true;
            const walker = (node) => {
              if (!node || !node.children) return false;
              for (const child of node.children) {
                if (child.shadowRoot) {
                  if (child.shadowRoot.getElementById && child.shadowRoot.getElementById(id))
                    return true;
                  if (walker(child.shadowRoot)) return true;
                }
                if (walker(child)) return true;
              }
              return false;
            };
            return walker(root);
          };

          const classExistsDeep = (root, className) => {
            if (
              root.getElementsByClassName &&
              root.getElementsByClassName(className).length > 0
            )
              return true;
            const walker = (node) => {
              if (!node || !node.children) return false;
              for (const child of node.children) {
                if (child.shadowRoot) {
                  if (
                    child.shadowRoot.getElementsByClassName &&
                    child.shadowRoot.getElementsByClassName(className).length > 0
                  )
                    return true;
                  if (walker(child.shadowRoot)) return true;
                }
                if (walker(child)) return true;
              }
              return false;
            };
            return walker(root);
          };

          const out = { css: [], ids: [], jsTargets: [] };

          for (const sel of css) {
            if (querySelectorDeep(document, sel)) out.css.push(sel);
          }
          for (const id of ids) {
            if (idExistsDeep(document, id)) out.ids.push(id);
          }

          // JS calls: we check that the ARGUMENT to the call exists in DOM,
          // using the appropriate method for each kind of call. Report the
          // full call expression so users see which call site is affected.
          for (const call of jsCalls) {
            const argMatch = call.match(/['"`]([^'"`]+)['"`]/);
            if (!argMatch) continue;
            const arg = argMatch[1];
            let exists = false;
            if (/getElementById/.test(call)) {
              exists = idExistsDeep(document, arg);
            } else if (/getElementsByClassName/.test(call)) {
              exists = classExistsDeep(document, arg);
            } else if (/getElementsByTagName/.test(call)) {
              exists = document.getElementsByTagName(arg).length > 0;
            } else {
              exists = querySelectorDeep(document, arg);
            }
            if (exists) out.jsTargets.push(call);
          }

          return out;
        },
        cssList,
        idList,
        jsList
      );

      frameResult.css.forEach((s) => foundCss.add(s));
      frameResult.ids.forEach((s) => foundIds.add(s));
      frameResult.jsTargets.forEach((s) => foundJsTargets.add(s));
    } catch {
      // A frame may have detached during eval (SPA reroute, late render).
      // Skip it — this is not a selector failure.
    }
  }

  const missing = {
    CSS_Selectors: cssList.filter((s) => !foundCss.has(s)),
    IDs_Selectors: idList.filter((s) => !foundIds.has(s)),
    JavaScript_Selectors: jsList.filter((s) => !foundJsTargets.has(s)),
  };

  // Unreachable stays empty. Adobe Target activities target the main
  // document — if a selector is missing from the main document + shadow
  // DOMs + same-origin iframes, it's genuinely missing. A cross-origin
  // chat widget or analytics iframe is NOT where Target injects content.
  //
  // We report cross-origin iframes as informational metadata so the UI
  // can mention them, but they do NOT downgrade the verdict.
  const unreachable = emptyBuckets();

  return { missing, unreachable, crossOriginIframeCount: crossOriginFrameUrls.length };
}

module.exports = {
  checkSelectorsOnUrl,
};
