// ATAVERSE Cloudflare Workers Edge Runtime
// Mirrors pure-Blood contracts in src/google_remote_approval.blood,
// src/cloudflare_karma_gateway.blood, and src/cloud_router.blood,
// wired to Supabase Auth (Google OAuth) and Supabase PostgREST persistence.

const DEFAULT_SUPABASE_URL = "https://vcaerawuwffziufvpbvw.supabase.co";
const APPROVALS_TABLE = "ataverse_remote_approvals";

// In-memory fallback used only when ATAX_SUPABASE_SECRET_KEY is not bound yet.
const memoryApprovals = new Map();
const karmaReceipts = new Map();

function getConfig(env) {
  const supabaseUrl = (env.ATAX_SUPABASE_URL || env.SUPABASE_URL || DEFAULT_SUPABASE_URL).replace(/\/+$/, "");
  const supabaseSecretKey = env.ATAX_SUPABASE_SECRET_KEY || env.SUPABASE_SECRET_KEY || "";
  return {
    siteId: env.ATAVERSE_SITE_ID || "cf-edge-karma-01",
    authContract: env.ATAVERSE_AUTH_CONTRACT || "atax.google.remote.mcp.auth.v1",
    karmaContract: env.ATAVERSE_KARMA_CONTRACT || "karma.server.v2",
    orchestrationContract: env.ATAVERSE_ORCHESTRATION_CONTRACT || "techne.klev.beta.karma.v1",
    maxConcurrency: Number(env.ATAVERSE_MAX_CONCURRENCY || 16),
    supabaseUrl,
    supabaseSecretKey,
    supabaseConfigured: Boolean(supabaseUrl && supabaseSecretKey),
  };
}

function corsHeaders(extra = {}) {
  return {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET,POST,OPTIONS",
    "access-control-allow-headers": "content-type,authorization,apikey",
    ...extra,
  };
}

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: corsHeaders({ "content-type": "application/json; charset=utf-8" }),
  });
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
    const decoded = atob(padded);
    return JSON.parse(decoded);
  } catch {
    return null;
  }
}

async function verifySupabaseUser(token, cfg) {
  if (!token) return null;

  // Primary path: verify live against Supabase Auth GoTrue /auth/v1/user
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

  // Fallback path when ATAX_SUPABASE_SECRET_KEY is not bound yet:
  // validate issuer & expiry of Supabase-issued JWT so UI sign-in works immediately.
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

async function findApprovedRecord(cfg, { googleSub = "", email = "" }) {
  if (cfg.supabaseConfigured) {
    if (googleSub) {
      const bySub = await sbRest(
        cfg,
        `${APPROVALS_TABLE}?google_sub=eq.${encodeURIComponent(googleSub)}&status=eq.approved&order=updated_at.desc&limit=1`
      );
      if (Array.isArray(bySub) && bySub.length > 0) return bySub[0];
    }
    if (email) {
      const byEmail = await sbRest(
        cfg,
        `${APPROVALS_TABLE}?email=eq.${encodeURIComponent(email)}&status=eq.approved&order=updated_at.desc&limit=1`
      );
      if (Array.isArray(byEmail) && byEmail.length > 0) return byEmail[0];
    }
    return null;
  }
  for (const r of memoryApprovals.values()) {
    if (r.status !== "approved") continue;
    if ((googleSub && r.google_sub === googleSub) || (email && r.email === email)) {
      return r;
    }
  }
  return null;
}

function renderWatchFaceHtml(cfg, origin) {
  const googleAuthUrl = `${cfg.supabaseUrl}/auth/v1/authorize?provider=google&redirect_to=${encodeURIComponent(origin + "/")}`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>ATAVERSE — Watch Face &amp; Constellations</title>
  <style>
    :root {
      --bg: #05070d;
      --surface: #0d1322;
      --border: rgba(56, 189, 248, 0.24);
      --accent: #38bdf8;
      --accent-2: #a855f7;
      --ok: #34d399;
      --warn: #fbbf24;
      --danger: #f87171;
      --text: #e2e8f0;
      --muted: #94a3b8;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      min-height: 100vh;
      font-family: ui-sans-serif, system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
      color: var(--text);
      background:
        radial-gradient(circle at 20% 20%, rgba(56,189,248,0.14), transparent 40%),
        radial-gradient(circle at 80% 75%, rgba(168,85,247,0.14), transparent 45%),
        var(--bg);
      display: flex;
      flex-direction: column;
      align-items: center;
      padding: 28px 16px 48px;
    }
    header {
      width: 100%;
      max-width: 980px;
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      flex-wrap: wrap;
      margin-bottom: 24px;
    }
    .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; letter-spacing: 0.14em; font-size: 14px; }
    .dot { width: 10px; height: 10px; border-radius: 999px; background: var(--ok); box-shadow: 0 0 12px var(--ok); }
    .auth-bar { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
    .btn {
      appearance: none;
      border: 1px solid var(--border);
      background: rgba(15, 23, 42, 0.85);
      color: var(--text);
      border-radius: 999px;
      padding: 8px 14px;
      font-size: 12px;
      font-weight: 600;
      cursor: pointer;
      text-decoration: none;
      transition: border-color 0.2s, transform 0.15s;
    }
    .btn:hover { border-color: var(--accent); transform: translateY(-1px); }
    .btn-primary { background: linear-gradient(135deg, #0284c7, #7c3aed); border-color: transparent; }
    .btn-ok { border-color: rgba(52,211,153,0.45); color: var(--ok); }
    .btn-danger { border-color: rgba(248,113,113,0.45); color: var(--danger); }
    .stage {
      width: 100%;
      max-width: 980px;
      display: grid;
      grid-template-columns: minmax(280px, 360px) 1fr;
      gap: 28px;
      align-items: center;
    }
    @media (max-width: 780px) { .stage { grid-template-columns: 1fr; } }
    .watch-card {
      background: rgba(13, 19, 34, 0.86);
      border: 1px solid var(--border);
      border-radius: 28px;
      padding: 28px 20px;
      display: flex;
      flex-direction: column;
      align-items: center;
      gap: 16px;
      box-shadow: 0 24px 60px rgba(0, 0, 0, 0.5);
    }
    .dial {
      position: relative;
      width: 220px;
      height: 220px;
      border-radius: 50%;
      border: 2px solid rgba(56, 189, 248, 0.45);
      background: radial-gradient(circle, rgba(15,23,42,0.95) 55%, rgba(56,189,248,0.12) 100%);
      box-shadow: inset 0 0 28px rgba(56, 189, 248, 0.16);
    }
    .hand {
      position: absolute;
      left: 50%;
      bottom: 50%;
      transform-origin: bottom center;
      border-radius: 999px;
    }
    .hand.hour { width: 4px; height: 54px; background: var(--text); margin-left: -2px; }
    .hand.min { width: 3px; height: 78px; background: var(--accent); margin-left: -1.5px; }
    .hand.sec { width: 1.5px; height: 88px; background: var(--accent-2); margin-left: -0.75px; }
    .pivot { position: absolute; left: 50%; top: 50%; width: 10px; height: 10px; margin: -5px 0 0 -5px; border-radius: 50%; background: var(--accent); }
    .digital { font-variant-numeric: tabular-nums; font-size: 24px; font-weight: 700; letter-spacing: 0.08em; }
    .sub { font-size: 12px; color: var(--muted); text-align: center; }
    .constellations {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 14px;
    }
    .node {
      background: rgba(13, 19, 34, 0.86);
      border: 1px solid var(--border);
      border-radius: 18px;
      padding: 16px;
      cursor: pointer;
      transition: border-color 0.2s, transform 0.15s;
    }
    .node:hover, .node.active { border-color: var(--accent); transform: translateY(-2px); }
    .node-kicker { font-size: 10px; text-transform: uppercase; letter-spacing: 0.14em; color: var(--accent); }
    .node h3 { margin: 6px 0 6px; font-size: 15px; }
    .node p { margin: 0; font-size: 12px; color: var(--muted); line-height: 1.45; }
    .drawer {
      width: 100%;
      max-width: 980px;
      margin-top: 24px;
      background: rgba(13, 19, 34, 0.9);
      border: 1px solid var(--border);
      border-radius: 20px;
      padding: 20px;
    }
    .drawer h2 { margin: 0 0 8px; font-size: 16px; }
    .pill {
      display: inline-block;
      padding: 3px 9px;
      border-radius: 999px;
      font-size: 11px;
      border: 1px solid var(--border);
      color: var(--accent);
      margin-right: 6px;
    }
    .req-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 12px;
      flex-wrap: wrap;
      padding: 10px 0;
      border-top: 1px solid rgba(148, 163, 184, 0.14);
      font-size: 13px;
    }
    pre {
      background: #060913;
      border: 1px solid rgba(148,163,184,0.16);
      border-radius: 12px;
      padding: 12px;
      overflow-x: auto;
      font-size: 12px;
      color: #cbd5e1;
    }
  </style>
</head>
<body>
  <header>
    <div class="brand"><span class="dot"></span>ATAVERSE &middot; CLOUDFLARE EDGE</div>
    <div class="auth-bar" id="authBar">
      <span class="sub" id="authStatus">Not signed in</span>
      <a class="btn btn-primary" id="googleSignInBtn" href="${googleAuthUrl}">Sign in with Google (Supabase)</a>
    </div>
  </header>

  <main class="stage">
    <section class="watch-card">
      <div class="dial" aria-label="ATAVERSE Watch Face">
        <div class="hand hour" id="hHand"></div>
        <div class="hand min" id="mHand"></div>
        <div class="hand sec" id="sHand"></div>
        <div class="pivot"></div>
      </div>
      <div class="digital" id="digitalClock">--:--:--</div>
      <div class="sub" id="dateLabel">ATAVERSE Pure-Blood Stack</div>
      <div class="sub">Site: <strong>${cfg.siteId}</strong> &middot; Auth: <strong>Supabase Google OAuth</strong></div>
    </section>

    <section class="constellations" aria-label="Constellations Menu">
      <div class="node active" data-pane="remote">
        <div class="node-kicker">Constellation 01</div>
        <h3>Remote Google Auth</h3>
        <p>Sign in with Google via Supabase Auth and approve remote devices for ATAX MCP access.</p>
      </div>
      <div class="node" data-pane="karma">
        <div class="node-kicker">Constellation 02</div>
        <h3>Karma Compute Shard</h3>
        <p>Language-capable compute sites (Acorn JS) with Gravity placement and atomic admission.</p>
      </div>
      <div class="node" data-pane="indra">
        <div class="node-kicker">Constellation 03</div>
        <h3>Indra &amp; Poseidon</h3>
        <p>First-class model shards with canonical candidate keys and live health probing.</p>
      </div>
      <div class="node" data-pane="agora">
        <div class="node-kicker">Constellation 04</div>
        <h3>Agora Shards</h3>
        <p>Unified direct and group conversation shards with membership-enforced boundaries.</p>
      </div>
      <div class="node" data-pane="hydra">
        <div class="node-kicker">Constellation 05</div>
        <h3>Hydra Storage</h3>
        <p>Provider-independent Folder &rarr; Head &rarr; Shard storage integrity and backups.</p>
      </div>
      <div class="node" data-pane="techne">
        <div class="node-kicker">Constellation 06</div>
        <h3>Techne Workflows</h3>
        <p>Techne &rarr; Clev decomposition &rarr; Mycelium Beta ledger &rarr; Karma execution.</p>
      </div>
    </section>
  </main>

  <section class="drawer" id="drawer">
    <h2>Remote Google Auth &amp; MCP Approval</h2>
    <div style="margin-bottom:12px;">
      <span class="pill">${cfg.authContract}</span>
      <span class="pill">Supabase: ${cfg.supabaseConfigured ? "Connected" : "Auth Ready (Secret Key Pending)"}</span>
    </div>
    <div style="display:flex; gap:10px; flex-wrap:wrap; margin-bottom:14px;">
      <button class="btn btn-primary" id="requestMcpBtn" type="button">Request Remote MCP Access</button>
      <button class="btn" id="refreshReqsBtn" type="button">Refresh Requests</button>
      <button class="btn" id="checkHealthBtn" type="button">Inspect /health</button>
    </div>
    <div id="requestsList" class="sub" style="text-align:left;">Loading approval requests...</div>
    <pre id="debugOut" style="display:none;"></pre>
  </section>

  <script>
    function tick() {
      const now = new Date();
      const s = now.getSeconds();
      const m = now.getMinutes();
      const h = now.getHours();
      document.getElementById("sHand").style.transform = "rotate(" + (s * 6) + "deg)";
      document.getElementById("mHand").style.transform = "rotate(" + (m * 6 + s * 0.1) + "deg)";
      document.getElementById("hHand").style.transform = "rotate(" + ((h % 12) * 30 + m * 0.5) + "deg)";
      document.getElementById("digitalClock").textContent = now.toTimeString().slice(0, 8);
      document.getElementById("dateLabel").textContent = now.toDateString();
    }
    tick();
    setInterval(tick, 1000);

    // Capture Supabase OAuth hash fragment on redirect back from Google
    (function captureHashToken() {
      if (window.location.hash && window.location.hash.includes("access_token=")) {
        const params = new URLSearchParams(window.location.hash.slice(1));
        const token = params.get("access_token");
        if (token) {
          sessionStorage.setItem("ataverse_sb_token", token);
          history.replaceState(null, "", window.location.pathname + window.location.search);
        }
      }
    })();

    function getToken() { return sessionStorage.getItem("ataverse_sb_token") || ""; }
    function authHeaders() {
      const t = getToken();
      return t ? { "authorization": "Bearer " + t, "content-type": "application/json" } : { "content-type": "application/json" };
    }

    async function loadMe() {
      const t = getToken();
      if (!t) return;
      const res = await fetch("/v1/remote/auth/me", { headers: authHeaders() });
      if (!res.ok) return;
      const data = await res.json();
      if (data.user && data.user.email) {
        document.getElementById("authStatus").textContent = "Signed in as " + data.user.email + (data.mcp_authorized ? " (MCP Approved)" : " (Pending Approval)");
      }
    }

    async function loadRequests() {
      const box = document.getElementById("requestsList");
      try {
        const res = await fetch("/v1/remote/auth/requests", { headers: authHeaders() });
        const data = await res.json();
        const items = data.requests || [];
        if (!items.length) {
          box.textContent = "No remote Google approval requests yet. Sign in with Google above and click Request Remote MCP Access.";
          return;
        }
        box.innerHTML = "";
        for (const r of items) {
          const row = document.createElement("div");
          row.className = "req-row";
          row.innerHTML =
            "<div><strong>" + (r.email || r.google_sub) + "</strong> &middot; " + (r.device_label || "remote") +
            " <span class='pill'>" + r.status + "</span></div>" +
            "<div style='display:flex;gap:6px;'>" +
            "<button class='btn btn-ok' data-act='approve' data-id='" + r.request_id + "'>Approve</button>" +
            "<button class='btn btn-danger' data-act='deny' data-id='" + r.request_id + "'>Deny</button>" +
            "</div>";
          box.appendChild(row);
        }
        box.querySelectorAll("button[data-act]").forEach((btn) => {
          btn.addEventListener("click", async () => {
            const act = btn.getAttribute("data-act");
            const id = btn.getAttribute("data-id");
            await fetch("/v1/remote/auth/" + act, {
              method: "POST",
              headers: authHeaders(),
              body: JSON.stringify({ request_id: id })
            });
            await loadRequests();
            await loadMe();
          });
        });
      } catch (e) {
        box.textContent = "Failed to load requests: " + e.message;
      }
    }

    document.getElementById("requestMcpBtn").addEventListener("click", async () => {
      const res = await fetch("/v1/remote/auth/request", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ device_label: "ataverse-web-remote", platform: "web" })
      });
      const out = document.getElementById("debugOut");
      out.style.display = "block";
      out.textContent = JSON.stringify(await res.json(), null, 2);
      await loadRequests();
      await loadMe();
    });

    document.getElementById("refreshReqsBtn").addEventListener("click", loadRequests);
    document.getElementById("checkHealthBtn").addEventListener("click", async () => {
      const out = document.getElementById("debugOut");
      out.style.display = "block";
      const res = await fetch("/health");
      out.textContent = JSON.stringify(await res.json(), null, 2);
    });

    loadMe();
    loadRequests();
  </script>
</body>
</html>`;
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders() });
    }

    const cfg = getConfig(env);
    const url = new URL(request.url);
    const path = url.pathname;

    try {
      // Root Watch Face + Constellations Menu UI
      if (request.method === "GET" && (path === "/" || path === "/index.html")) {
        return new Response(renderWatchFaceHtml(cfg, url.origin), {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }

      // Direct Supabase Google OAuth redirect entrypoint
      if (request.method === "GET" && path === "/auth/google") {
        const redirectTo = url.searchParams.get("redirect_to") || `${url.origin}/`;
        const target = `${cfg.supabaseUrl}/auth/v1/authorize?provider=google&redirect_to=${encodeURIComponent(redirectTo)}`;
        return Response.redirect(target, 302);
      }

      // Health & contract status
      if (request.method === "GET" && path === "/health") {
        return json({
          status: "ok",
          service: "ataverse-cloud",
          site_id: cfg.siteId,
          contracts: {
            auth: cfg.authContract,
            karma: cfg.karmaContract,
            orchestration: cfg.orchestrationContract,
          },
          supabase: {
            url: cfg.supabaseUrl,
            google_oauth_entrypoint: `${url.origin}/auth/google`,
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

      // Verified Google user identity + MCP approval status
      if (request.method === "GET" && path === "/v1/remote/auth/me") {
        const token = extractBearerToken(request);
        const user = await verifySupabaseUser(token, cfg);
        if (!user) {
          return json({ error: "Missing or invalid Supabase Bearer token" }, 401);
        }
        const approved = await findApprovedRecord(cfg, {
          googleSub: user.google_sub,
          email: user.email,
        });
        return json({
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

        const googleSub = (user && user.google_sub) || body.google_sub || "";
        const email = (user && user.email) || body.email || "";
        if (!googleSub && !email) {
          return json(
            {
              error: "Sign in with Google via Supabase Auth first (Authorization: Bearer <token>) or supply google_sub/email.",
              google_auth_url: `${url.origin}/auth/google`,
            },
            401
          );
        }

        const requestId = body.request_id || `req_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
        const now = new Date().toISOString();
        const record = {
          request_id: requestId,
          google_sub: googleSub || email,
          email: email || googleSub,
          display_name: (user && user.display_name) || body.display_name || "",
          device_label: body.device_label || "ataverse-remote",
          platform: body.platform || "web",
          requested_scopes: Array.isArray(body.requested_scopes) ? body.requested_scopes : ["mcp:read", "mcp:execute"],
          approved_scopes: [],
          status: "pending",
          created_at: now,
          updated_at: now,
        };
        const saved = await upsertApprovalRecord(cfg, record);
        return json({
          ok: true,
          storage: cfg.supabaseConfigured ? "supabase_postgrest" : "memory_fallback",
          request: saved,
        }, 201);
      }

      // List approval requests
      if (request.method === "GET" && path === "/v1/remote/auth/requests") {
        const statusFilter = url.searchParams.get("status") || "";
        const requests = await listApprovalRecords(cfg, statusFilter);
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

        const token = extractBearerToken(request);
        const approver = await verifySupabaseUser(token, cfg);
        const status = path.endsWith("/approve") ? "approved" : path.endsWith("/deny") ? "denied" : "revoked";
        const patch = {
          status,
          approved_scopes:
            status === "approved"
              ? Array.isArray(body.approved_scopes)
                ? body.approved_scopes
                : ["mcp:read", "mcp:execute"]
              : [],
          decided_by: (approver && approver.email) || body.decided_by || "ataverse-owner",
          decision_note: body.decision_note || "",
        };

        const updated = await updateApprovalStatus(cfg, requestId, patch);
        if (!updated) return json({ error: "Approval request not found" }, 404);
        return json({ ok: true, request: updated });
      }

      // Authorize an incoming remote MCP request
      if (request.method === "GET" && path === "/v1/mcp/authorize") {
        const token = extractBearerToken(request);
        const user = await verifySupabaseUser(token, cfg);
        const googleSub = (user && user.google_sub) || url.searchParams.get("google_sub") || "";
        const email = (user && user.email) || url.searchParams.get("email") || "";
        if (!googleSub && !email) {
          return json({ authorized: false, reason: "missing_identity" }, 401);
        }
        const approved = await findApprovedRecord(cfg, { googleSub, email });
        if (!approved) {
          return json({ authorized: false, reason: "not_approved", contract: cfg.authContract }, 403);
        }
        return json({
          authorized: true,
          google_sub: approved.google_sub,
          email: approved.email,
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
        return json(receipt, 202);
      }

      return json({ error: "Not found", path }, 404);
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : String(err) }, 500);
    }
  },
};
