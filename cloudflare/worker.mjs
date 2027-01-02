// ATAVERSE Cloudflare Workers Edge Runtime
// Serves the exact TypeScript + React ATAX UI via env.ASSETS (from ataverse-ui-react)
// alongside pure-Blood backend contracts (google_remote_approval.blood,
// cloudflare_karma_gateway.blood, cloud_router.blood) wired to Supabase Auth + PostgREST.

import { handleSpaApiRequest, listAtaverseRemotes, queueRemotePowerAction } from "./api-routes.mjs";
import { handleMcpJsonRpc, MCP_TOOLS } from "./mcp-workflow.mjs";
import { createDualDbRestClient, createHydraMetadataClient, isD1HotStateEnabled, saveHotKarmaReceipt } from "./d1-hot-state.mjs";

const DEFAULT_SUPABASE_URL = "https://vcaerawuwffziufvpbvw.supabase.co";
const DEFAULT_DOMAIN = "ataverse.todadjp.workers.dev";
const DEFAULT_MAIN_URL = `https://${DEFAULT_DOMAIN}`;
const APPROVALS_TABLE = "ataverse_remote_approvals";

const KNOWN_SPA_PATHS = new Set([
  "/",
  "/index.html",
  "/oauth/consent",
  "/master",
  "/brains",
  "/hydra",
  "/ferna",
  "/terra",
  "/deployments",
  "/intelligence",
  "/skills",
  "/workflows",
  "/messages",
  "/settings",
]);

const ROBOTS_TXT = "User-agent: *\nAllow: /\nDisallow: /api/\nDisallow: /v1/\n";
const FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="#0B0F14"/><path d="M6 25L12 11L16 17L21 8L26 25H6Z" fill="none" stroke="#DFE4D8" stroke-width="2" stroke-linejoin="miter"/><circle cx="21" cy="8" r="2.4" fill="#38BDF8"/></svg>';
const INSTALL_SH =
  '#!/usr/bin/env sh\nset -eu\nexport ATAVERSE_URL="${ATAVERSE_URL:-https://ataverse.todadjp.workers.dev}"\nMANIFEST_URL="https://raw.githubusercontent.com/dinilsdesktopapps/apps/main/ataverse-linux-latest.json"\nINSTALL_URL="$(curl -fsSL "$MANIFEST_URL" 2>/dev/null | sed -n \'s/.*"installScriptUrl"[[:space:]]*:[[:space:]]*"\\([^"]*\\)".*/\\1/p\' | head -n1)"\nINSTALL_URL="${INSTALL_URL:-https://github.com/dinilsdesktopapps/apps/releases/download/ataverse-linux-v1.0.0/install-ataverse-remote.sh}"\ncurl -fsSL "$INSTALL_URL" | bash -s -- "$@"\n';

const memoryApprovals = new Map();
const karmaReceipts = new Map();

function getConfig(env) {
  const supabaseUrl = (env.ATAVERSE_SUPABASE_URL || DEFAULT_SUPABASE_URL).replace(/\/+$/, "");
  const supabaseSecretKey = env.ATAVERSE_SUPABASE_SECRET || "";
  const passkeySecret = env.CF_PASSKEY_SECRET || supabaseSecretKey;
  return {
    siteId: "cf-edge-karma-01",
    authContract: "ataverse.google.remote.mcp.auth.v1",
    karmaContract: "karma.server.v2",
    orchestrationContract: "techne.klev.beta.karma.v1",
    maxConcurrency: 16,
    supabaseUrl,
    supabaseSecretKey,
    passkeySecret,
    passkeySource: env.CF_PASSKEY_SECRET ? "CF_PASSKEY_SECRET" : supabaseSecretKey ? "ATAVERSE_SUPABASE_SECRET" : "none",
    supabaseConfigured: Boolean(supabaseUrl && supabaseSecretKey),
    d1HotStateConfigured: isD1HotStateEnabled(env),
    hydraMetadataConfigured: createHydraMetadataClient(env).configured,
  };
}

function stripProtocolAndPath(raw) {
  return String(raw || "")
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .replace(/\/+$/, "");
}

function normalizeOriginUrl(raw, fallback) {
  const value = String(raw || "").trim();
  if (!value) return fallback;
  const withProto = /^https?:\/\//i.test(value) ? value : `https://${value}`;
  return withProto.replace(/\/+$/, "");
}

function resolveWorkerEndpoints(env, url) {
  const requestOrigin = url && url.origin && url.origin !== "null" ? url.origin.replace(/\/+$/, "") : "";
  const envMainUrl = env && env.ATAVERSE_MAIN_URL ? normalizeOriginUrl(env.ATAVERSE_MAIN_URL, "") : "";
  const envDomain = env && env.ATAVERSE_DOMAIN ? stripProtocolAndPath(env.ATAVERSE_DOMAIN) : "";
  const mainUrl = envMainUrl || (envDomain ? `https://${envDomain}` : requestOrigin || DEFAULT_MAIN_URL);
  let domain = envDomain;
  if (!domain) {
    try {
      domain = new URL(mainUrl).host;
    } catch {
      domain = (url && url.host) || DEFAULT_DOMAIN;
    }
  }

  const envMcpUrl = env && env.ATAVERSE_MCP_URL ? normalizeOriginUrl(env.ATAVERSE_MCP_URL, "") : "";
  const envMcpDomain = env && env.ATAVERSE_MCP_DOMAIN ? stripProtocolAndPath(env.ATAVERSE_MCP_DOMAIN) : "";
  const mcpUrl = envMcpUrl || (envMcpDomain ? `https://${envMcpDomain}/mcp` : `${mainUrl}/mcp`);
  let mcpDomain = envMcpDomain;
  if (!mcpDomain) {
    try {
      mcpDomain = new URL(mcpUrl).host;
    } catch {
      mcpDomain = domain;
    }
  }

  return {
    domain,
    mainUrl,
    mcpDomain,
    mcpUrl,
    healthUrl: `${mainUrl}/health`,
    googleOauthEntrypoint: `${mainUrl}/auth/google`,
    oauthProtectedResourceUrl: `${mainUrl}/.well-known/oauth-protected-resource`,
    oauthAuthorizationServerUrl: `${mainUrl}/.well-known/oauth-authorization-server`,
  };
}

function corsHeaders(extra = {}) {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,PUT,PATCH,DELETE,OPTIONS",
    "access-control-allow-headers": "content-type,authorization,apikey",
    ...extra,
  };
}

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: corsHeaders({ "content-type": "application/json; charset=utf-8", ...extraHeaders }),
  });
}

function parseCookie(request, name) {
  const raw = request.headers.get("cookie") || "";
  if (!raw) return "";
  for (const part of raw.split(";")) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    const k = part.slice(0, idx).trim();
    if (k === name) {
      return decodeURIComponent(part.slice(idx + 1).trim());
    }
  }
  return "";
}

async function sha256Hex(input) {
  const data = new TextEncoder().encode(input);
  const hash = await crypto.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(hash))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

async function passkeySessionCookieValue(cfg) {
  if (!cfg.passkeySecret) return "";
  const digest = await sha256Hex(`ataverse:passkey:${cfg.supabaseUrl}:${cfg.passkeySecret}`);
  return `passkey:${digest}`;
}

function buildSessionCookie(value, maxAgeSeconds = 604800) {
  return `ataverse_session=${encodeURIComponent(value)}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAgeSeconds}`;
}

async function resolveAppSession(request, cfg) {
  const bearer = extractBearerToken(request);
  const cookieVal = parseCookie(request, "ataverse_session");
  if (cookieVal && cookieVal.startsWith("passkey:") && cfg.passkeySecret) {
    const expected = await passkeySessionCookieValue(cfg);
    if (cookieVal === expected) {
      return {
        authenticated: true,
        mode: "passkey",
        user: {
          user_id: "ataverse-owner",
          google_sub: "ataverse-owner",
          email: "owner@ataverse.local",
          display_name: "ATAVERSE Owner",
          avatar_url: "",
          provider: "passkey",
          verified_by: "instance_passkey",
        },
      };
    }
  }
  const token = bearer || (cookieVal && !cookieVal.startsWith("passkey:") ? cookieVal : "");
  if (token) {
    const user = await verifySupabaseUser(token, cfg);
    if (user) {
      return { authenticated: true, mode: "supabase", user };
    }
  }
  return { authenticated: false, mode: null, user: null };
}

function extractBearerToken(request) {
  const auth = request.headers.get("authorization") || "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    return auth.slice(7).trim();
  }
  return "";
}

function decodeJwtPayload(token) {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    return JSON.parse(atob(padded));
  } catch {
    return null;
  }
}

async function verifySupabaseUser(token, cfg) {
  if (!token) return null;
  if (cfg.supabaseSecretKey) {
    const res = await fetch(`${cfg.supabaseUrl}/auth/v1/user`, {
      method: "GET",
      headers: {
        authorization: `Bearer ${token}`,
        apikey: cfg.supabaseSecretKey,
      },
    });
    if (!res.ok) return null;
    const user = await res.json();
    const meta = user.user_metadata || {};
    return {
      user_id: user.id || "",
      google_sub: meta.provider_id || meta.sub || user.id || "",
      email: user.email || meta.email || "",
      display_name: meta.full_name || meta.name || user.email || "Google User",
      avatar_url: meta.avatar_url || meta.picture || "",
      provider: (user.app_metadata && user.app_metadata.provider) || "google",
      verified_by: "supabase_auth",
    };
  }
  const payload = decodeJwtPayload(token);
  if (!payload || !payload.sub) return null;
  const expectedIss = `${cfg.supabaseUrl}/auth/v1`;
  if (payload.iss && payload.iss !== expectedIss) return null;
  if (payload.exp && Date.now() / 1000 > Number(payload.exp)) return null;
  const meta = payload.user_metadata || {};
  return {
    user_id: payload.sub,
    google_sub: meta.provider_id || meta.sub || payload.sub,
    email: payload.email || meta.email || "",
    display_name: meta.full_name || meta.name || payload.email || "Google User",
    avatar_url: meta.avatar_url || meta.picture || "",
    provider: (payload.app_metadata && payload.app_metadata.provider) || "google",
    verified_by: "supabase_jwt_claims",
  };
}

async function sbRest(cfg, path, { method = "GET", body = null, prefer = "" } = {}) {
  const headers = {
    apikey: cfg.supabaseSecretKey,
    authorization: `Bearer ${cfg.supabaseSecretKey}`,
    "content-type": "application/json",
  };
  if (prefer) headers["prefer"] = prefer;
  const res = await fetch(`${cfg.supabaseUrl}/rest/v1/${path}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    parsed = { raw: text };
  }
  if (!res.ok) {
    throw new Error(`Supabase REST ${method} ${path} failed (${res.status}): ${text.slice(0, 240)}`);
  }
  return parsed;
}

async function listApprovalRecords(cfg, statusFilter = "") {
  if (cfg.supabaseConfigured) {
    const q = statusFilter
      ? `${APPROVALS_TABLE}?status=eq.${encodeURIComponent(statusFilter)}&order=created_at.desc&limit=100`
      : `${APPROVALS_TABLE}?order=created_at.desc&limit=100`;
    return (await sbRest(cfg, q)) || [];
  }
  const all = Array.from(memoryApprovals.values());
  return statusFilter ? all.filter((r) => r.status === statusFilter) : all;
}

async function upsertApprovalRecord(cfg, record) {
  if (cfg.supabaseConfigured) {
    const rows = await sbRest(cfg, APPROVALS_TABLE, {
      method: "POST",
      body: record,
      prefer: "return=representation,resolution=merge-duplicates",
    });
    return Array.isArray(rows) ? rows[0] : record;
  }
  memoryApprovals.set(record.request_id, record);
  return record;
}

async function updateApprovalStatus(cfg, requestId, patch) {
  if (cfg.supabaseConfigured) {
    const rows = await sbRest(cfg, `${APPROVALS_TABLE}?request_id=eq.${encodeURIComponent(requestId)}`, {
      method: "PATCH",
      body: { ...patch, updated_at: new Date().toISOString() },
      prefer: "return=representation",
    });
    return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
  }
  const existing = memoryApprovals.get(requestId);
  if (!existing) return null;
  const updated = { ...existing, ...patch, updated_at: new Date().toISOString() };
  memoryApprovals.set(requestId, updated);
  return updated;
}

function normalizeEmail(raw) {
  return String(raw || "").trim().toLowerCase();
}

function normalizeWorkerIdKey(raw) {
  return String(raw || "").trim().toLowerCase();
}

function extractCanonicalWorkerId(obj) {
  if (!obj || typeof obj !== "object") return "";
  return String(
    obj.worker_id ||
      obj.workerId ||
      obj.remote_id ||
      obj.remoteId ||
      obj.device_id ||
      obj.deviceId ||
      obj.device_label ||
      ""
  ).trim();
}

function parseApprovalMeta(decisionNote) {
  const raw = typeof decisionNote === "string" ? decisionNote.trim() : "";
  if (!raw || !raw.startsWith("{")) return { note: raw };
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed : { note: raw };
  } catch {
    return { note: raw };
  }
}

function encodeApprovalMeta(meta) {
  const clean = {};
  if (meta.worker_id) clean.worker_id = String(meta.worker_id).trim();
  if (meta.remote_id) clean.remote_id = String(meta.remote_id).trim();
  if (meta.grant_id) clean.grant_id = String(meta.grant_id).trim();
  if (Number.isFinite(Number(meta.expires_at_ms)) && Number(meta.expires_at_ms) > 0) {
    clean.expires_at_ms = Number(meta.expires_at_ms);
  }
  if (meta.note) clean.note = String(meta.note);
  return JSON.stringify(clean);
}

function hydrateApprovalRecord(record) {
  if (!record || typeof record !== "object") return record;
  const meta = parseApprovalMeta(record.decision_note);
  const workerId = String(
    record.worker_id || record.remote_id || meta.worker_id || meta.remote_id || record.device_label || ""
  ).trim();
  const grantId = record.grant_id || meta.grant_id || null;
  const expiresAtMs =
    Number.isFinite(Number(record.expires_at_ms)) && Number(record.expires_at_ms) > 0
      ? Number(record.expires_at_ms)
      : Number.isFinite(Number(meta.expires_at_ms)) && Number(meta.expires_at_ms) > 0
        ? Number(meta.expires_at_ms)
        : null;
  return {
    ...record,
    worker_id: workerId,
    remote_id: workerId,
    grant_id: grantId,
    expires_at_ms: expiresAtMs,
  };
}

function approvalMatchesIdentity(record, { requestId = "", googleSub = "", email = "", workerId = "" }) {
  const r = hydrateApprovalRecord(record);
  if (!r) return false;
  const reqId = String(requestId || "").trim();
  const sub = String(googleSub || "").trim().toLowerCase();
  const normEmail = normalizeEmail(email);
  const normWorker = normalizeWorkerIdKey(workerId);

  if (reqId && String(r.request_id || "").trim() === reqId) return true;

  const rSub = String(r.google_sub || "").trim().toLowerCase();
  const rEmail = normalizeEmail(r.email);
  const rWorker = normalizeWorkerIdKey(r.worker_id || r.remote_id || r.device_label);

  const identityMatch =
    (sub && (rSub === sub || rEmail === sub)) ||
    (normEmail && (rEmail === normEmail || rSub === normEmail));

  if (normWorker) {
    if (identityMatch) return rWorker === normWorker;
    return !sub && !normEmail && rWorker === normWorker;
  }
  return Boolean(identityMatch);
}

async function findApprovedRecord(cfg, { googleSub = "", email = "", workerId = "" }) {
  const all = await listApprovalRecords(cfg, "approved");
  const normWorker = normalizeWorkerIdKey(workerId);
  const matches = all.map(hydrateApprovalRecord).filter((r) =>
    approvalMatchesIdentity(r, { googleSub, email, workerId: normWorker })
  );
  if (matches.length > 0) return matches[0];
  // Backward-compatibility: if caller provided a workerId but legacy approved row had only device_label
  if (normWorker) {
    const legacy = all.map(hydrateApprovalRecord).filter((r) =>
      approvalMatchesIdentity(r, { googleSub, email })
    );
    if (legacy.length > 0) return legacy[0];
  }
  return null;
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const cfg = getConfig(env);
    const restClient = createDualDbRestClient({ cfg, env, coldSbRest: sbRest });
    const url = new URL(request.url);
    const path = url.pathname;
    const endpoints = resolveWorkerEndpoints(env, url);

    try {
      // Direct Supabase Google OAuth redirect entrypoint
      if (request.method === "GET" && (path === "/auth/google" || path === "/api/auth/google")) {
        const redirectTo = url.searchParams.get("redirect_to") || `${url.origin}/`;
        const target = `${cfg.supabaseUrl}/auth/v1/authorize?provider=google&redirect_to=${encodeURIComponent(redirectTo)}`;
        return Response.redirect(target, 302);
      }

      // AppAuthGate session & backend status
      if (request.method === "GET" && path === "/api/settings/status") {
        const session = await resolveAppSession(request, cfg);
        return json({
          domain: endpoints.domain,
          mainUrl: endpoints.mainUrl,
          mcpDomain: endpoints.mcpDomain,
          mcpUrl: endpoints.mcpUrl,
          backend: {
            reachable: true,
            service: "ataverse-cloud",
            persistence: cfg.d1HotStateConfigured && cfg.supabaseConfigured ? "dual_supabase_cold_d1_hot" : cfg.d1HotStateConfigured ? "cloudflare_d1_hot" : cfg.supabaseConfigured ? "supabase_postgrest" : "memory_fallback",
            hotStateTransport: cfg.d1HotStateConfigured ? "cloudflare-d1" : "memory_fallback",
            domain: endpoints.domain,
            mainUrl: endpoints.mainUrl,
            mcpDomain: endpoints.mcpDomain,
            mcpUrl: endpoints.mcpUrl,
          },
          authentication: {
            authenticated: session.authenticated,
            supabaseUrl: cfg.supabaseUrl,
            googleEnabled: Boolean(cfg.supabaseUrl),
            user: session.user,
            mode: session.mode,
          },
        });
      }

      // AppAuthGate Supabase OAuth token exchange -> persistent session cookie
      if (request.method === "POST" && path === "/api/settings/auth/supabase") {
        const body = await request.json().catch(() => ({}));
        const accessToken = (body.accessToken || body.access_token || "").trim();
        if (!accessToken) {
          return json({ authenticated: false, error: "Missing Supabase access token." }, 400);
        }
        const user = await verifySupabaseUser(accessToken, cfg);
        if (!user) {
          return json({ authenticated: false, error: "Google sign-in could not be verified with Supabase." }, 401);
        }
        return json(
          { authenticated: true, user },
          200,
          { "set-cookie": buildSessionCookie(accessToken, 604800) }
        );
      }

      // AppAuthGate instance passkey unlock (CF_PASSKEY_SECRET with ATAVERSE_SUPABASE_SECRET fallback)
      if (request.method === "POST" && path === "/api/settings/auth/unlock") {
        const body = await request.json().catch(() => ({}));
        const passkey = typeof body.passkey === "string" ? body.passkey.trim() : "";
        if (!cfg.passkeySecret) {
          return json({ authenticated: false, error: "Instance passkey is not configured on this Worker." }, 503);
        }
        if (!passkey || passkey !== cfg.passkeySecret) {
          return json({ authenticated: false, error: "Invalid instance passkey. Use Continue with Google or enter the configured instance passkey." }, 401);
        }
        const cookieVal = await passkeySessionCookieValue(cfg);
        return json(
          { authenticated: true },
          200,
          { "set-cookie": buildSessionCookie(cookieVal, 604800) }
        );
      }

      // AppAuthGate preview bootstrap (disabled in production)
      if (request.method === "POST" && path === "/api/settings/auth/preview") {
        return json({ authenticated: false }, 200);
      }

      // AppAuthGate logout -> clear session cookie
      if (request.method === "POST" && path === "/api/settings/auth/logout") {
        return json(
          { authenticated: false },
          200,
          { "set-cookie": buildSessionCookie("", 0) }
        );
      }

      // Lightweight ping endpoint for event_driven_on_demand_ping probes
      if (request.method === "GET" && path === "/ping") {
        return json({ ok: true, service: "ataverse-cloud", status: "ok", timestamp: new Date().toISOString() });
      }

      // Health & contract status
      if (request.method === "GET" && (path === "/health" || path === "/api/health")) {
        return json({
          status: "ok",
          service: "ataverse-cloud",
          ui: "ataverse-ui-react",
          backend: "blood-contracts",
          databaseTransport: cfg.d1HotStateConfigured && cfg.supabaseConfigured ? "dual-supabase-cold+cloudflare-d1-hot" : cfg.d1HotStateConfigured ? "cloudflare-d1" : cfg.supabaseConfigured ? "supabase-data-api" : "unconfigured",
          hotState: {
            provider: cfg.d1HotStateConfigured ? "cloudflare-d1" : "memory_fallback",
            binding: cfg.d1HotStateConfigured ? (env.ATAVERSE_DB ? "ATAVERSE_DB" : "ATAX_DB") : null,
            database: "atax-state",
          },
          hydraMetadata: {
            isolated: true,
            database: "hydra-metadata",
            configured: cfg.hydraMetadataConfigured,
          },
          site_id: cfg.siteId,
          domain: endpoints.domain,
          main_url: endpoints.mainUrl,
          mcp_domain: endpoints.mcpDomain,
          mcp_url: endpoints.mcpUrl,
          urls: {
            main: endpoints.mainUrl,
            mcp: endpoints.mcpUrl,
            health: endpoints.healthUrl,
            google_oauth: endpoints.googleOauthEntrypoint,
            oauth_protected_resource: endpoints.oauthProtectedResourceUrl,
            oauth_authorization_server: endpoints.oauthAuthorizationServerUrl,
          },
          contracts: {
            auth: cfg.authContract,
            karma: cfg.karmaContract,
            orchestration: cfg.orchestrationContract,
          },
          supabase: {
            url: cfg.supabaseUrl,
            google_oauth_entrypoint: endpoints.googleOauthEntrypoint,
            persistence: cfg.supabaseConfigured ? "supabase_postgrest" : "memory_fallback",
            table: APPROVALS_TABLE,
          },
          karma: {
            max_concurrency: cfg.maxConcurrency,
            capable_languages: ["javascript"],
            engines: ["acorn"],
          },
        });
      }

      // OAuth 2.0 Protected Resource Metadata (RFC 9728) for MCP clients
      if (
        request.method === "GET" &&
        (path === "/.well-known/oauth-protected-resource" || path === "/.well-known/oauth-protected-resource/mcp")
      ) {
        return json({
          resource: endpoints.mcpUrl,
          domain: endpoints.domain,
          main_url: endpoints.mainUrl,
          mcp_domain: endpoints.mcpDomain,
          mcp_url: endpoints.mcpUrl,
          authorization_servers: [`${cfg.supabaseUrl}/auth/v1`],
          bearer_methods_supported: ["header"],
          scopes_supported: ["openid", "profile", "email", "offline_access"],
          resource_documentation: endpoints.healthUrl,
          registration_endpoint: `${cfg.supabaseUrl}/auth/v1/oauth/clients/register`,
        });
      }

      // OAuth 2.0 Authorization Server Metadata (RFC 8414)
      if (request.method === "GET" && path === "/.well-known/oauth-authorization-server") {
        const issuer = `${cfg.supabaseUrl}/auth/v1`;
        return json({
          issuer,
          authorization_endpoint: `${issuer}/oauth/authorize`,
          token_endpoint: `${issuer}/oauth/token`,
          jwks_uri: `${issuer}/.well-known/jwks.json`,
          userinfo_endpoint: `${issuer}/oauth/userinfo`,
          registration_endpoint: `${issuer}/oauth/clients/register`,
          scopes_supported: ["openid", "profile", "email", "phone", "offline_access"],
          response_types_supported: ["code"],
          response_modes_supported: ["query"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          subject_types_supported: ["public"],
          id_token_signing_alg_values_supported: ["RS256", "HS256", "ES256", "ES384", "ES512"],
          token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post", "none"],
          claims_supported: ["sub", "aud", "iss", "exp", "iat", "auth_time", "nonce", "email", "email_verified", "phone_number", "phone_number_verified", "name", "picture", "preferred_username", "updated_at"],
          code_challenge_methods_supported: ["S256", "plain"],
        });
      }

      // ATAVERSE Cloud MCP endpoint discovery (GET) & JSON-RPC 2.0 handler (POST)
      if (path === "/mcp" || path === "/api/mcp") {
        const mcpDescriptor = {
          ok: true,
          service: "ataverse-cloud",
          site_id: cfg.siteId,
          protocol: "mcp-streamable-http",
          domain: endpoints.domain,
          main_url: endpoints.mainUrl,
          mcp_domain: endpoints.mcpDomain,
          mcp_url: endpoints.mcpUrl,
          endpoints: {
            main: endpoints.mainUrl,
            mcp: endpoints.mcpUrl,
            health: endpoints.healthUrl,
            google_oauth: endpoints.googleOauthEntrypoint,
            oauth_protected_resource: endpoints.oauthProtectedResourceUrl,
            oauth_authorization_server: endpoints.oauthAuthorizationServerUrl,
            allowed_emails: `${endpoints.mainUrl}/v1/mcp/allowed-emails`,
            authorize: `${endpoints.mainUrl}/v1/mcp/authorize`,
          },
          contracts: {
            auth: cfg.authContract,
            karma: cfg.karmaContract,
            orchestration: cfg.orchestrationContract,
          },
        };
        if (request.method === "GET") {
          return json({
            ...mcpDescriptor,
            workflow_first: true,
            fragments_window_days: 30,
            direct_remote_protocol: "ataverse.remote.direct-mcp.v1",
            tools: MCP_TOOLS.map((t) => t.name),
          });
        }
        if (request.method === "POST") {
          const mcpRes = await handleMcpJsonRpc(request, env, endpoints.mainUrl, {
            mcpUrl: endpoints.mcpUrl,
            listAtaverseRemotes: () => listAtaverseRemotes({ cfg, sbRest: restClient }),
            queueRemotePowerAction: (args) => queueRemotePowerAction({ cfg, sbRest: restClient, ...(args || {}) }),
          });
          const headers = new Headers(mcpRes.headers);
          for (const [k, v] of Object.entries(corsHeaders())) headers.set(k, v);
          return new Response(mcpRes.body, { status: mcpRes.status, headers });
        }
      }

      // Verified Google user identity + MCP approval status
      if (request.method === "GET" && (path === "/v1/remote/auth/me" || path === "/api/auth/me" || path === "/api/auth/status")) {
        const token = extractBearerToken(request);
        const user = await verifySupabaseUser(token, cfg);
        if (!user) {
          return json({ authenticated: false, user: null, google_auth_url: `${url.origin}/auth/google` }, path.startsWith("/api/") ? 200 : 401);
        }
        const approved = await findApprovedRecord(cfg, {
          googleSub: user.google_sub,
          email: user.email,
        });
        return json({
          authenticated: true,
          user,
          mcp_authorized: Boolean(approved),
          approved_scopes: approved ? approved.approved_scopes : [],
          contract: cfg.authContract,
        });
      }

      // Submit a Google remote MCP approval request
      if (request.method === "POST" && path === "/v1/remote/auth/request") {
        const body = await request.json().catch(() => ({}));
        const token = extractBearerToken(request);
        const user = await verifySupabaseUser(token, cfg);

        const googleSub = String((user && user.google_sub) || body.google_sub || "").trim();
        const email = normalizeEmail((user && user.email) || body.email || "");
        if (!googleSub && !email) {
          return json(
            {
              error: "Sign in with Google via Supabase Auth first (Authorization: Bearer <token>) or supply google_sub/email.",
              google_auth_url: `${url.origin}/auth/google`,
            },
            401
          );
        }

        const workerId = extractCanonicalWorkerId(body) || "ataverse-remote";
        const existingPending = (await listApprovalRecords(cfg, "pending"))
          .map(hydrateApprovalRecord)
          .find((r) => approvalMatchesIdentity(r, { googleSub, email, workerId }));
        if (existingPending) {
          return json(
            {
              ok: true,
              deduplicated: true,
              storage: cfg.supabaseConfigured ? "supabase_postgrest" : "memory_fallback",
              worker_id: existingPending.worker_id,
              remote_id: existingPending.remote_id,
              request: existingPending,
            },
            200
          );
        }

        const requestId = body.request_id || `req_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
        const now = new Date().toISOString();
        const metaNote = encodeApprovalMeta({
          worker_id: workerId,
          remote_id: workerId,
          note: typeof body.decision_note === "string" ? body.decision_note : "",
        });
        const record = {
          request_id: requestId,
          google_sub: googleSub || email,
          email: email || googleSub.toLowerCase(),
          display_name: (user && user.display_name) || body.display_name || "",
          device_label: body.device_label || workerId,
          platform: body.platform || "web",
          requested_scopes: Array.isArray(body.requested_scopes) ? body.requested_scopes : ["mcp:read", "mcp:execute"],
          approved_scopes: [],
          status: "pending",
          decision_note: metaNote,
          created_at: now,
          updated_at: now,
        };
        const saved = hydrateApprovalRecord(await upsertApprovalRecord(cfg, record));
        return json({
          ok: true,
          storage: cfg.supabaseConfigured ? "supabase_postgrest" : "memory_fallback",
          worker_id: saved.worker_id,
          remote_id: saved.remote_id,
          request: saved,
        }, 201);
      }

      // Poll remote approval status by request_id, google_sub, email, or worker_id/remote_id
      if (request.method === "GET" && path === "/v1/remote/auth/status") {
        const requestId = url.searchParams.get("request_id") || "";
        const googleSub = url.searchParams.get("google_sub") || "";
        const email = url.searchParams.get("email") || "";
        const workerId =
          url.searchParams.get("worker_id") ||
          url.searchParams.get("workerId") ||
          url.searchParams.get("remote_id") ||
          url.searchParams.get("remoteId") ||
          url.searchParams.get("device_label") ||
          "";
        const requests = (await listApprovalRecords(cfg, "")).map(hydrateApprovalRecord);
        const match = requests.find((r) =>
          approvalMatchesIdentity(r, { requestId, googleSub, email, workerId })
        );
        if (!match) {
          return json({ ok: true, found: false, status: "not_found", approved: false });
        }
        return json({
          ok: true,
          found: true,
          request_id: match.request_id,
          worker_id: match.worker_id,
          remote_id: match.remote_id,
          grant_id: match.grant_id,
          expires_at_ms: match.expires_at_ms,
          status: match.status,
          approved: match.status === "approved",
          approved_scopes: match.approved_scopes || [],
          request: match,
        });
      }

      // List approval requests
      if (request.method === "GET" && path === "/v1/remote/auth/requests") {
        const statusFilter = url.searchParams.get("status") || "";
        const requests = (await listApprovalRecords(cfg, statusFilter)).map(hydrateApprovalRecord);
        return json({
          ok: true,
          storage: cfg.supabaseConfigured ? "supabase_postgrest" : "memory_fallback",
          requests,
        });
      }

      // Approve / Deny / Revoke remote Google account
      if (
        request.method === "POST" &&
        (path === "/v1/remote/auth/approve" || path === "/v1/remote/auth/deny" || path === "/v1/remote/auth/revoke")
      ) {
        const body = await request.json().catch(() => ({}));
        const requestId = body.request_id || "";
        if (!requestId) return json({ error: "request_id is required" }, 400);

        const existingList = (await listApprovalRecords(cfg, "")).map(hydrateApprovalRecord);
        const existing = existingList.find((r) => r.request_id === requestId) || null;
        const existingMeta = existing ? parseApprovalMeta(existing.decision_note) : {};
        const canonicalWorkerId =
          extractCanonicalWorkerId(body) ||
          (existing && (existing.worker_id || existing.device_label)) ||
          "";

        const token = extractBearerToken(request);
        const approver = await verifySupabaseUser(token, cfg);
        const status = path.endsWith("/approve") ? "approved" : path.endsWith("/deny") ? "denied" : "revoked";
        const grantId =
          status === "approved"
            ? body.grant_id || existingMeta.grant_id || `grant_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`
            : null;
        const defaultExpiryMs = Date.now() + 30 * 24 * 60 * 60 * 1000;
        const expiresAtMs =
          status === "approved"
            ? Number.isFinite(Number(body.expires_at_ms)) && Number(body.expires_at_ms) > 0
              ? Number(body.expires_at_ms)
              : defaultExpiryMs
            : null;
        const decisionNote = encodeApprovalMeta({
          worker_id: canonicalWorkerId,
          remote_id: canonicalWorkerId,
          grant_id: grantId,
          expires_at_ms: expiresAtMs,
          note: typeof body.decision_note === "string" ? body.decision_note : existingMeta.note || "",
        });
        const patch = {
          status,
          approved_scopes:
            status === "approved"
              ? Array.isArray(body.approved_scopes) && body.approved_scopes.length > 0
                ? body.approved_scopes
                : ["mcp:read", "mcp:execute", "mcp:direct", "agora:participant", "device:control"]
              : [],
          decided_by: (approver && approver.email) || body.decided_by || "ataverse-owner",
          decision_note: decisionNote,
        };

        const rawUpdated = await updateApprovalStatus(cfg, requestId, patch);
        if (!rawUpdated) return json({ error: "Approval request not found" }, 404);
        const updated = hydrateApprovalRecord(rawUpdated);
        const cloudMcpUnlocked = status === "approved" && Boolean(updated.email);
        return json({
          ok: true,
          worker_id: updated.worker_id,
          remote_id: updated.remote_id,
          grant_id: updated.grant_id,
          expires_at_ms: updated.expires_at_ms,
          request: updated,
          allowed_email: cloudMcpUnlocked ? updated.email : null,
          cloud_mcp_access_enabled: cloudMcpUnlocked,
          shared_mcp_clients: cloudMcpUnlocked ? ["chatgpt", "gemini", "claude", "mcp"] : [],
        });
      }

      // List all approved emails authorized to connect ChatGPT/Gemini/MCP clients to main ATAVERSE Cloud
      if (request.method === "GET" && (path === "/v1/mcp/allowed-emails" || path === "/api/mcp/allowed-emails")) {
        const approved = await listApprovalRecords(cfg, "approved");
        const seen = new Set();
        const emails = [];
        for (const r of approved) {
          const e = String((r && r.email) || "").trim().toLowerCase();
          if (!e || seen.has(e)) continue;
          seen.add(e);
          emails.push({
            email: e,
            display_name: r.display_name || "",
            device_label: r.device_label || "",
            platform: r.platform || "",
            approved_scopes: r.approved_scopes || [],
            approved_at: r.updated_at || r.created_at || null,
          });
        }
        return json({
          ok: true,
          domain: endpoints.domain,
          main_url: endpoints.mainUrl,
          mcp_domain: endpoints.mcpDomain,
          mcp_url: endpoints.mcpUrl,
          count: emails.length,
          emails,
          shared_mcp_clients: ["chatgpt", "gemini", "claude", "mcp"],
        });
      }

      // Authorize an incoming remote or external AI agent (ChatGPT/Gemini) MCP request by email/google_sub/worker_id
      if (request.method === "GET" && path === "/v1/mcp/authorize") {
        const token = extractBearerToken(request);
        const user = await verifySupabaseUser(token, cfg);
        const googleSub = String((user && user.google_sub) || url.searchParams.get("google_sub") || "").trim();
        const email = normalizeEmail((user && user.email) || url.searchParams.get("email") || "");
        const workerId =
          url.searchParams.get("worker_id") ||
          url.searchParams.get("workerId") ||
          url.searchParams.get("remote_id") ||
          url.searchParams.get("remoteId") ||
          "";
        const grantId = String(url.searchParams.get("grant_id") || "").trim();
        if (!googleSub && !email) {
          return json({ authorized: false, reason: "missing_identity" }, 401);
        }
        const approved = await findApprovedRecord(cfg, { googleSub, email, workerId });
        if (!approved) {
          return json({ authorized: false, reason: "not_approved", contract: cfg.authContract }, 403);
        }
        if (approved.expires_at_ms && Date.now() > Number(approved.expires_at_ms)) {
          return json({ authorized: false, reason: "grant_expired", contract: cfg.authContract }, 401);
        }
        if (grantId && approved.grant_id && approved.grant_id !== grantId) {
          return json({ authorized: false, reason: "grant_mismatch", contract: cfg.authContract }, 401);
        }
        return json({
          authorized: true,
          cloud_mcp_access_enabled: true,
          domain: endpoints.domain,
          main_url: endpoints.mainUrl,
          mcp_domain: endpoints.mcpDomain,
          mcp_url: endpoints.mcpUrl,
          agora_role: "remote_participant",
          google_sub: approved.google_sub,
          email: approved.email,
          worker_id: approved.worker_id,
          remote_id: approved.remote_id,
          grant_id: approved.grant_id,
          expires_at_ms: approved.expires_at_ms,
          scopes: approved.approved_scopes,
          contract: cfg.authContract,
        });
      }

      // Karma Compute-Site Shard capabilities & execution gateway
      if (request.method === "GET" && path === "/v1/karma/capabilities") {
        return json({
          site_id: cfg.siteId,
          contract: cfg.karmaContract,
          orchestration_contract: cfg.orchestrationContract,
          max_concurrency: cfg.maxConcurrency,
          capable_languages: ["javascript"],
          engines: [{ id: "acorn", language: "javascript", mode: "ast_and_eval" }],
        });
      }

      if (request.method === "POST" && path === "/v1/karma/execute") {
        const body = await request.json().catch(() => ({}));
        const lang = (body.language || "javascript").toLowerCase();
        if (lang !== "javascript") {
          return json({ error: `Unsupported language on site ${cfg.siteId}: ${lang}`, capable_languages: ["javascript"] }, 400);
        }
        const receiptId = `krcpt_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
        const receipt = {
          receipt_id: receiptId,
          site_id: cfg.siteId,
          language: lang,
          engine: "acorn",
          status: "accepted",
          accepted_at: new Date().toISOString(),
        };
        karmaReceipts.set(receiptId, receipt);
        await saveHotKarmaReceipt(env, receipt);
        return json(receipt, 202);
      }

      // Delegate SPA API routes and /v1/remote/direct-connect* to modular handler
      if (path.startsWith("/api/") || path.startsWith("/v1/remote/")) {
        const apiRes = await handleSpaApiRequest({
          request,
          cfg,
          url,
          path,
          method: request.method,
          json,
          corsHeaders,
          sbRest: restClient,
        });
        if (apiRes) return apiRes;
      }

      // CRITICAL: Never allow /api/* or /v1/* to fall through to SPA fallback HTML.
      if (path.startsWith("/api/") || path.startsWith("/v1/")) {
        return json({ error: "Not found", path }, 404);
      }

      // Dedicated static responses (never SPA HTML)
      if (request.method === "GET" || request.method === "HEAD") {
        if (path === "/robots.txt") {
          return new Response(request.method === "HEAD" ? null : ROBOTS_TXT, {
            status: 200,
            headers: corsHeaders({
              "content-type": "text/plain; charset=utf-8",
              "cache-control": "public, max-age=3600",
            }),
          });
        }
        if (path === "/favicon.ico") {
          return new Response(request.method === "HEAD" ? null : FAVICON_SVG, {
            status: 200,
            headers: corsHeaders({
              "content-type": "image/svg+xml; charset=utf-8",
              "cache-control": "public, max-age=86400",
            }),
          });
        }
        if (path === "/install.sh") {
          return new Response(request.method === "HEAD" ? null : INSTALL_SH, {
            status: 200,
            headers: corsHeaders({
              "content-type": "text/x-shellscript; charset=utf-8",
              "cache-control": "public, max-age=300",
            }),
          });
        }
      }

      // Serve the exact TypeScript + React ATAX UI from Cloudflare Workers ASSETS
      if (env.ASSETS && typeof env.ASSETS.fetch === "function") {
        // For known SPA routes, serve index HTML directly with 200 (never let
        // Cloudflare Assets auto-trailing-slash rewrite /index.html -> 307 /).
        if (request.method === "GET" && KNOWN_SPA_PATHS.has(path)) {
          const tryAsset = async (targetPath) => {
            const targetUrl = new URL(targetPath, url.origin);
            let res = await env.ASSETS.fetch(new Request(targetUrl, { method: "GET", headers: request.headers }));
            if (res.status >= 300 && res.status < 400) {
              const loc = res.headers.get("location");
              if (loc) {
                const locUrl = new URL(loc, url.origin);
                res = await env.ASSETS.fetch(new Request(locUrl, { method: "GET", headers: request.headers }));
              }
            }
            return res;
          };
          let indexRes = await tryAsset("/");
          if (indexRes.status !== 200) {
            indexRes = await tryAsset("/index.html");
          }
          if (indexRes.status === 200) {
            const headers = new Headers(indexRes.headers);
            headers.set("cache-control", "no-store, must-revalidate");
            headers.set("x-ataverse-spa-fallback", path);
            headers.set("x-ataverse-edge-fix", "no-307-v1");
            return new Response(indexRes.body, { status: 200, headers });
          }
          return indexRes;
        }
        const assetRes = await env.ASSETS.fetch(request);
        if (assetRes.status !== 404) {
          return assetRes;
        }
      }

      // Unknown routes return 404 (never SPA HTML)
      const accept = request.headers.get("accept") || "";
      if (accept.includes("application/json")) {
        return json({ error: "Not found", path }, 404);
      }
      return new Response(`404 Not Found: ${path}\n`, {
        status: 404,
        headers: corsHeaders({ "content-type": "text/plain; charset=utf-8" }),
      });
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  },
};
