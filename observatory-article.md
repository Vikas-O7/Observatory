# Your Personalization Is Broken. You Just Don't Know It Yet.

*How we built Observatory — a monitoring tool that watches Adobe Target so you don't have to*

---

There's a particular kind of silence that follows a broken A/B test.

No error in the console. No alert in Slack. No angry page from the on-call engineer. The marketing campaign just quietly stops working — the hero banner reverts to default, the personalized CTA disappears, the exit-intent overlay never fires. Conversion drops a few percent. Maybe someone notices in a weekly review. Maybe they don't.

This is the daily reality of running Adobe Target at scale.

---

## The Problem Nobody Talks About

Adobe Target activities depend on CSS selectors. When your activity says "change `.hero-banner h2` to read *Get 30% Off Today*," Target needs that element to actually exist in the DOM when the page loads.

Here's what happens in the real world: a frontend developer refactors the homepage. `.hero-banner` becomes `.hero-section`. `.hero-banner h2` is now `.hero-section__headline`. The dev writes their tests, the PR passes review, the deploy goes out on Friday afternoon. Target is not in the test suite. It never is.

Monday morning: your personalization campaign has been silently broken for 72 hours. The activity shows "Active" in the Target UI. Everything looks fine. It isn't.

This happens constantly. The bigger the team, the more it happens. And there's no native alerting for it — Adobe Target has no mechanism to say "your selectors no longer exist on this page."

---

## What We Built

**Observatory** is a Node.js service that monitors Adobe Target activities against live pages. It's not a plugin or an extension — it's a standalone server that runs quietly, visits your pages with a real headless browser, checks whether Target's selectors actually exist in the DOM, and fires an alert the moment something breaks.

The alert includes a PDF report. The report includes screenshots. The screenshots show exactly what your users see right now versus what the page looks like without Target. No ambiguity. No "works on my machine." Just evidence.

---

## How It Works

The architecture is deliberately simple: one Express server, one SQLite database, one Puppeteer instance per check.

**The check cycle looks like this:**

1. Every minute, the scheduler asks: which activities are due for a check?
2. For each due activity, it calls the Target Admin API to fetch the activity definition — the actual HTML, CSS, and JavaScript that Target injects.
3. A purpose-built parser extracts every CSS selector, element ID, and JavaScript DOM query from that code. No LLMs, no guesswork — pure deterministic parsing.
4. Puppeteer navigates to the live page. It intercepts the Target delivery response to confirm the activity actually fired. Then it checks the DOM: are all these selectors present?
5. If something's missing, it waits 15 seconds and checks again. Both checks have to fail before an alert fires. This filters out transient network blips and lazy-loaded content.
6. If confirmed broken: generate a report, send the email, record the state.

The confirmation check is the detail that matters most. False positives kill trust in monitoring tools faster than anything else. An alert that fires when nothing's wrong trains your team to ignore alerts. The 15-second double-check eliminates the vast majority of noise.

---

## The Alert

This is what lands in the inbox when something breaks:

A short plain-text email body — just the activity name, reason, and URL. Works in Outlook. No stripped HTML, no broken tables. An amber button links to an interactive report hosted on the tool itself.

Attached: a multi-page PDF. Page one is the data — missing selectors organized by type (CSS, IDs, JavaScript), the Target implementation (at.js or alloy.js), impact level. The remaining pages are screenshots: the current broken state with a red border, the page without Target with a gray border, and — if we have it — the last known healthy state with a green border.

That last one is the most useful. "Here's what it looked like when it was working" answers the question every developer asks when debugging a broken deploy.

---

## Selector Suggestions

When a selector goes missing, we don't just say what broke. We say what might have replaced it.

The DOM snapshot captured during the check feeds a fuzzy-matching engine. It breaks compound selectors into segments — `.hero .heading span` becomes three parts — identifies which specific part is missing, then searches the live DOM for similar class names using a combination of Levenshtein distance and token overlap.

The tokenizer understands naming conventions. `blog-heading`, `blog__heading`, and `blogHeading` all decompose to `["blog", "heading"]`. If a class was renamed from `.hero-banner` to `.hero-banner-v2`, the engine surfaces that with 82% confidence. If `.blog .heading` broke because `.heading` became `.blog__heading`, it finds that match and notes it exists within the same parent container.

Suggestions come with confidence scores — High, Medium, or Low — and are explicitly labeled as hints requiring manual verification. The engine is useful for the most common case (CSS naming convention changes), appropriately humble about structural DOM changes, and silent when it has nothing useful to say.

---

## Conflict Detection

Running multiple Target activities on the same page is where things get quietly chaotic.

Two activities can target the same selector. Target resolves the conflict by priority — lower number wins — and the losing activity silently fails. Nobody set out to break anything. Nobody knows it happened.

Observatory cross-references selectors across all activities on each page and flags five types of conflicts: exact selector matches (both modifying the same element), shared ID targets (IDs are unique, so this is always a collision), shared JavaScript queries, parent-child relationships (if activity A replaces `.hero`'s innerHTML, activity B's `.hero .title` target is destroyed), and CSS rule overlaps.

For every High-severity conflict, the tool adds a priority verdict: *"Campaign A (priority 5) always renders. Campaign B (priority 10) is silently suppressed."* The dashboard shows how many activities are being thrown away before they ever run.

---

## What It Doesn't Do

This is worth being explicit about. Observatory is a monitoring tool, not a testing framework. It tells you when your selectors are missing from a live page. It does not:

- Tell you whether your variant is actually achieving lift
- Validate audience targeting logic
- Catch issues with offer content (wrong text, wrong image)
- Replace proper QA before going live

It watches the layer between Target's intent and the DOM. That layer is specific, important, and genuinely invisible without something like this.

---

## What's Next

The obvious gap: activities behind login walls. Most enterprise personalization happens after authentication — dashboards, account pages, checkout flows. The architecture for this is straightforward: store encrypted login credentials, run a Puppeteer login flow before checking protected pages, cache and reuse the session cookies. The vault is already built. It's the next thing on the list.

Beyond that: Slack/Teams alerts, scheduled maintenance windows (so a 2 AM deploy doesn't wake anyone up), and deployment correlation — correlating breakage timestamps with deploys so the alert says "broke 12 minutes after a deploy by jsmith" instead of just "broke."

---

## The Real Point

Monitoring infrastructure for websites is solved. Uptime, performance, error rates — there are excellent tools for all of it. Personalization layer monitoring is mostly dark. You're running experiments on your users, and you have no systematic way to know those experiments are actually executing.

Observatory is a small step toward fixing that. It watches one very specific thing — do Target's selectors exist in the DOM — and it watches it continuously, automatically, with enough evidence in the alert that a developer can fix it in minutes rather than hours.

That's the whole product. No dashboards full of metrics nobody reads. No AI-powered insights. Just a tool that tells you when something broke, shows you what it looks like, and suggests where to start looking.

---

*Observatory is built on Node.js, Puppeteer, SQLite, and PDFKit. It runs on a single machine and requires no external infrastructure beyond an email transport. Everything generated — reports, screenshots, history — lives locally.*
