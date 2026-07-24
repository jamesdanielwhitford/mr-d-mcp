/**
 * Transport for the Mr D MCP server.
 *
 * Auth is header-based (confirmed sessions 038-039): every authenticated call carries an
 * `authorization` bearer token, `x-api-key`, `x-user-id`, and a set of client-fingerprint headers.
 * No cookie participates in auth (a bare fetch with cookies alone returns 403). So this client is a
 * "token-forwarding replay": it reads those headers from the environment — exported from a
 * logged-in browser session — and issues plain HTTPS requests, no browser at runtime.
 *
 * Open risk (documented in the design doc): the bearer token's lifetime/refresh is not yet
 * characterised, so a forwarded token will eventually expire. The client surfaces a clear error in
 * that case rather than failing opaquely.
 */

const API = "https://api.mrdfood.com";
const CA_API = "https://ca-api.mrdfood.com";

export interface MrDAuth {
  bearer: string;
  apiKey: string;
  userId: string;
  deviceId?: string;
  clientId?: string;
  clientVersion?: string;
  clientBuildNumber?: string;
  platformVersion?: string;
  userAgent?: string;
}

export class MrDAuthError extends Error {}

/**
 * Read auth from a set of incoming HTTP headers (the multi-user, deployed transport).
 *
 * The deployed server holds NO credential of its own — each user's agent captures its own Mr D
 * session locally and forwards it on every request. We read the same header set the user's browser
 * sends, under an `x-mrd-` prefix so it survives intermediaries and can't be confused with the
 * server's own auth. The user id comes from `x-mrd-user-id` (the web app scopes the user via URL
 * path, so it isn't in the browser's own headers — the capture step derives it).
 *
 * Throws MrDAuthError if the required pieces are missing, so a caller gets a clear "you didn't
 * forward your credential" message rather than a downstream 401.
 */
export function authFromHeaders(get: (name: string) => string | null | undefined): MrDAuth {
  const h = (name: string) => get(name)?.trim() || undefined;
  const bearer = h("x-mrd-authorization");
  const apiKey = h("x-mrd-api-key");
  const userId = h("x-mrd-user-id");
  const missing: string[] = [];
  if (!bearer) missing.push("x-mrd-authorization");
  if (!apiKey) missing.push("x-mrd-api-key");
  if (!userId) missing.push("x-mrd-user-id");
  if (missing.length) {
    throw new MrDAuthError(
      `Missing forwarded Mr D credential header(s): ${missing.join(", ")}. ` +
        `Each user's client must capture its own Mr D session (see scripts/export-token.js) and ` +
        `forward it as x-mrd-* headers on every request. The server stores no credential.`
    );
  }
  return {
    bearer: bearer!,
    apiKey: apiKey!,
    userId: userId!,
    deviceId: h("x-mrd-device-id"),
    clientId: h("x-mrd-client-id"),
    clientVersion: h("x-mrd-client-version"),
    clientBuildNumber: h("x-mrd-client-build-number"),
    platformVersion: h("x-mrd-platform-version"),
    userAgent: h("x-mrd-user-agent"),
  };
}

/** Read auth from environment. Throws a clear MrDAuthError if the required pieces are missing. */
export function authFromEnv(env: NodeJS.ProcessEnv = process.env): MrDAuth {
  const bearer = env.MRD_BEARER?.trim();
  const apiKey = env.MRD_API_KEY?.trim();
  const userId = env.MRD_USER_ID?.trim();
  const missing: string[] = [];
  if (!bearer) missing.push("MRD_BEARER");
  if (!apiKey) missing.push("MRD_API_KEY");
  if (!userId) missing.push("MRD_USER_ID");
  if (missing.length) {
    throw new MrDAuthError(
      `Missing required auth env var(s): ${missing.join(", ")}. ` +
        `Export the bearer token, x-api-key, and user id from a logged-in Mr D session. ` +
        `See mr-d-mcp/README.md.`
    );
  }
  return {
    bearer: bearer!,
    apiKey: apiKey!,
    userId: userId!,
    deviceId: env.MRD_DEVICE_ID?.trim(),
    clientId: env.MRD_CLIENT_ID?.trim(),
    clientVersion: env.MRD_CLIENT_VERSION?.trim(),
    clientBuildNumber: env.MRD_CLIENT_BUILD_NUMBER?.trim(),
    platformVersion: env.MRD_PLATFORM_VERSION?.trim(),
    userAgent: env.MRD_USER_AGENT?.trim(),
  };
}

// A browser-realistic User-Agent. Mr D's API rejects requests that don't look like they came from
// the web app (see below), so a non-browser client must present a plausible one.
const DEFAULT_UA =
  "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36";

function headers(auth: MrDAuth): Record<string, string> {
  // The captured authorization header already includes its scheme. Mr D's order/user endpoints
  // authenticate with HTTP **Basic** (a base64 `id:secret`), not Bearer — so DO NOT assume/prepend
  // a scheme. Pass a value that already has one through untouched; only add `Bearer ` for a bare
  // token with no scheme (a plausible other endpoint), never for something already prefixed.
  const authValue = /^(Basic|Bearer)\s/i.test(auth.bearer) ? auth.bearer : `Bearer ${auth.bearer}`;
  const h: Record<string, string> = {
    authorization: authValue,
    "x-api-key": auth.apiKey,
    "content-type": "application/json",
    accept: "application/json",
    // Mr D's API gates on request provenance, not just the token: a captured, valid bearer returns
    // 401 from a plain client that omits these. The browser always sends Referer/Origin = mrd.com
    // and a real UA. Sending them is not spoofing capability we don't have — it's the same origin
    // the token was minted for. (Documented finding: the API is soft-gated against non-browser use.)
    referer: "https://www.mrd.com/",
    origin: "https://www.mrd.com",
    "user-agent": auth.userAgent ?? DEFAULT_UA,
  };
  // x-user-id is NOT sent by the web app (the user is scoped via the URL path); omit it to match.
  if (auth.deviceId) h["x-device-id"] = auth.deviceId;
  if (auth.clientId) h["x-client-id"] = auth.clientId;
  if (auth.clientVersion) h["x-client-version"] = auth.clientVersion;
  if (auth.clientBuildNumber) h["x-client-build-number"] = auth.clientBuildNumber;
  if (auth.platformVersion) h["x-platform-version"] = auth.platformVersion;
  return h;
}

export interface RequestOpts {
  method?: "GET" | "POST" | "PUT";
  /** which host: api.mrdfood.com (default) or ca-api.mrdfood.com */
  ca?: boolean;
  query?: Record<string, string | number | undefined>;
  body?: unknown;
}

/** Low-level authenticated request. Returns parsed JSON, or throws with an actionable message. */
export async function mrdRequest<T = unknown>(
  auth: MrDAuth,
  path: string,
  opts: RequestOpts = {}
): Promise<T> {
  const base = opts.ca ? CA_API : API;
  const url = new URL(base + path);
  if (opts.query) {
    for (const [k, v] of Object.entries(opts.query)) {
      if (v !== undefined) url.searchParams.set(k, String(v));
    }
  }
  const res = await fetch(url, {
    method: opts.method ?? "GET",
    headers: headers(auth),
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
  });

  if (res.status === 401 || res.status === 403) {
    throw new MrDAuthError(
      `Mr D returned ${res.status} for ${opts.method ?? "GET"} ${path}. ` +
        `The forwarded bearer token is likely expired or invalid — re-export a fresh token from a ` +
        `logged-in session (token lifetime/refresh is not yet characterised).`
    );
  }
  const text = await res.text();
  let json: unknown;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    throw new Error(`Mr D returned non-JSON (${res.status}) for ${path}: ${text.slice(0, 200)}`);
  }
  if (!res.ok) {
    throw new Error(`Mr D ${res.status} for ${path}: ${text.slice(0, 300)}`);
  }
  // Mr D wraps most payloads in { data: ... }; unwrap when present.
  const j = json as { data?: unknown };
  return (j && typeof j === "object" && "data" in j ? j.data : json) as T;
}
