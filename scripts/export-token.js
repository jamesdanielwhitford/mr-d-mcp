#!/usr/bin/env node
/**
 * Export a fresh Mr D auth header set from the live logged-in browser session.
 *
 * Passive capture only: it attaches to the running browser's CDP endpoint, watches the page's OWN
 * requests to *.mrdfood.com, and lifts the auth headers off one of them. It never forges or guesses
 * anything, and never types credentials or clicks anything the user hasn't already reached by
 * logging in themselves. Writes them as MRD_* shell exports to mr-d-mcp/.env.local (gitignored) and
 * DOES NOT print the bearer token to stdout.
 *
 * If the attached tab isn't already on an order-detail page, this navigates it there itself
 * (/profile/orders -> first order's /restaurant/order/{id}/details link) rather than asking the
 * operator to click through manually.
 *
 * Usage:
 *   node scripts/export-token.js [cdpHost:port]   # default 127.0.0.1:18800
 * Then:
 *   set -a; source .env.local; set +a
 *   node dist/server.js        # or run the replay
 */
import CDP from "chrome-remote-interface";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const [hostArg] = process.argv.slice(2);
const [host = "127.0.0.1", port = "18800"] = (hostArg ?? "").split(":");
const HOST = host || "127.0.0.1";
const PORT = parseInt(port || "18800", 10);

const HDR_KEYS = [
  "authorization",
  "x-api-key",
  "x-user-id",
  "x-device-id",
  "x-client-id",
  "x-client-version",
  "x-client-build-number",
  "x-platform-version",
];

const ENV_MAP = {
  authorization: "MRD_BEARER",
  "x-api-key": "MRD_API_KEY",
  "x-user-id": "MRD_USER_ID",
  "x-device-id": "MRD_DEVICE_ID",
  "x-client-id": "MRD_CLIENT_ID",
  "x-client-version": "MRD_CLIENT_VERSION",
  "x-client-build-number": "MRD_CLIENT_BUILD_NUMBER",
  "x-platform-version": "MRD_PLATFORM_VERSION",
};

async function main() {
  const targets = await CDP.List({ host: HOST, port: PORT });
  const page = targets.find((t) => t.type === "page" && /mrd\.com/.test(t.url));
  if (!page) {
    console.error(
      "No logged-in mrd.com tab found on the browser. Open mrd.com (logged in) first, then re-run."
    );
    process.exit(1);
  }
  console.error("Attaching to:", page.url);
  const client = await CDP({ host: HOST, port: PORT, target: page.webSocketDebuggerUrl });
  const { Network, Runtime, Page } = client;
  await Network.enable();
  await Runtime.enable();
  await Page.enable();

  try {
    await Page.bringToFront();
  } catch {
    // Non-fatal — some CDP builds lack this; the reload below still works either way.
  }

  // The order-detail view is what carries authenticated api.mrdfood.com/ca-api.mrdfood.com
  // requests. If the tab isn't already there, navigate it ourselves: /profile/orders lists past
  // orders, and its first order link is .../restaurant/order/{id}/details. This only follows a
  // link the logged-in user's own account already renders — it doesn't guess or type anything.
  let targetUrl = page.url;
  if (!/\/restaurant\/order\/\d+\/details/.test(targetUrl)) {
    console.error("Tab isn't on an order-detail page — navigating via /profile/orders...");
    await Page.navigate({ url: "https://www.mrd.com/profile/orders" });
    await Page.loadEventFired();
    // The orders list is client-rendered; give it a moment to hydrate before reading links.
    let orderHref = null;
    const t0 = Date.now();
    while (!orderHref && Date.now() - t0 < 10000) {
      const result = await Runtime.evaluate({
        expression: `(() => {
          const a = document.querySelector('a[href*="/restaurant/order/"][href*="/details"]');
          return a ? a.getAttribute('href') : null;
        })()`,
        returnByValue: true,
      });
      orderHref = result.result.value;
      if (!orderHref) await new Promise((r) => setTimeout(r, 500));
    }
    if (!orderHref) {
      console.error(
        "Could not find any order on /profile/orders to open. If this account has no past or\n" +
          "active orders, open one manually (Orders -> any order's detail page) and re-run."
      );
      await client.close();
      process.exit(1);
    }
    targetUrl = new URL(orderHref, "https://www.mrd.com").toString();
    console.error("Found order, navigating to:", targetUrl);
    await Page.navigate({ url: targetUrl });
    await Page.loadEventFired();
  }

  // Accumulate headers across several requests — different endpoints carry different subsets.
  // Also derive x-user-id from a user-scoped URL (/v3/users/{id}/...) if no header supplies it.
  const captured = {};
  let derivedUserId = null;
  Network.requestWillBeSent((p) => {
    const url = p.request.url;
    if (!/api\.mrdfood\.com|ca-api\.mrdfood\.com/.test(url)) return;
    const h = p.request.headers || {};
    const lower = {};
    for (const [k, v] of Object.entries(h)) lower[k.toLowerCase()] = v;
    // Accept the authorization header (with its scheme) from the API hosts. Mr D's order/user
    // endpoints use HTTP **Basic** (base64 id:secret), not Bearer — so keep whatever scheme the
    // real request carries, verbatim. Just require that a scheme is present.
    if (!lower["authorization"] || !/^(Basic|Bearer)\s/i.test(lower["authorization"])) return;
    for (const key of HDR_KEYS) if (lower[key] && !captured[key]) captured[key] = lower[key];
    const m = url.match(/\/v\d+\/users\/(\d+)/);
    if (m && !derivedUserId) derivedUserId = m[1];
  });

  // Watch THEN reload, not the other way around. The order-detail view's status poll interval
  // isn't reliably ~1.5s in practice — waiting passively for it to fire can miss the window
  // entirely. Reloading the page (with the listener already attached) forces an immediate burst
  // of authenticated requests instead of gambling on the timer.
  try {
    await Page.bringToFront();
  } catch {
    // Non-fatal.
  }
  console.error("Reloading order-detail page to force fresh authenticated requests...");
  await Page.navigate({ url: targetUrl });

  const t0b = Date.now();
  const haveAll = () => captured["authorization"] && captured["x-api-key"] && (captured["x-user-id"] || derivedUserId);
  while (!haveAll() && Date.now() - t0b < 20000) await new Promise((r) => setTimeout(r, 300));
  await client.close();

  if (!captured["authorization"]) {
    console.error(
      "Could not capture auth headers in 20s after reloading an order-detail page. Two likely\n" +
        "causes:\n" +
        "  1. This account has no orders, so the order-detail view never loaded real order data.\n" +
        "  2. The tab is in the background — Chrome slows/pauses timers on unfocused tabs, even\n" +
        "     right after Page.bringToFront(). Click the Chrome window to bring it to the\n" +
        "     foreground yourself, then re-run.\n" +
        "Then re-run this script."
    );
    process.exit(1);
  }
  // Backfill x-user-id from the URL if no header carried it.
  if (!captured["x-user-id"] && derivedUserId) {
    captured["x-user-id"] = derivedUserId;
    console.error("x-user-id not in headers; derived from user-scoped URL path.");
  }

  const missingRequired = ["authorization", "x-api-key", "x-user-id"].filter((k) => !captured[k]);
  if (missingRequired.length) {
    console.error("Captured headers but missing required:", missingRequired.join(", "));
    process.exit(1);
  }

  const here = path.dirname(fileURLToPath(import.meta.url));
  const outPath = path.join(here, "..", ".env.local");
  const lines = Object.entries(captured).map(([k, v]) => `export ${ENV_MAP[k]}=${JSON.stringify(v)}`);
  fs.writeFileSync(outPath, lines.join("\n") + "\n", { mode: 0o600 });

  // Report WITHOUT leaking the bearer value.
  console.error("Wrote", Object.keys(captured).length, "headers to", outPath, "(chmod 600, gitignored)");
  console.error("Captured keys:", Object.keys(captured).join(", "));
  console.error("Bearer length:", (captured["authorization"] || "").length, "chars (value not printed)");
  console.error("\nNext:  set -a; source .env.local; set +a   # then run dist/server.js or the replay");
}

main().catch((e) => {
  console.error("ERR", e.message);
  process.exit(1);
});
