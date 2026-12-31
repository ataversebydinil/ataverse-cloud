// ATAVERSE Cloudflare Worker Runtime Shim
// Serves the Blood-contract ATAVERSE Welcome Screen (Watch Face + Constellations Menu)
// and live HTTP/JSON endpoints mirroring `google_remote_approval.blood`,
// `cloudflare_karma_gateway.blood`, and `cloud_router.blood`.

const STATE = {
  records: [],
  auditLog: [],
  nextSeq: 1,
  remoteServers: [],
  receipts: [],
  nextReceiptSeq: 1,
  activeSlots: 0,
  cloudStatus: "Online",
  capableLanguages: ["blood", "javascript", "wasm"],
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET,POST,OPTIONS",
      "access-control-allow-headers": "content-type,authorization",
    },
  });
}

function pushAudit(eventKind, requestId, googleSub, remoteId, detail) {
  STATE.auditLog.push({
    seq: STATE.nextSeq++,
    event_kind: eventKind,
    request_id: requestId || "",
    google_sub: googleSub || "",
    remote_id: remoteId || "",
    at_ms: Date.now(),
    detail,
  });
}

function authorizeMcp(googleSub, remoteId, grantId, nowMs) {
  if (!googleSub || !remoteId || !grantId) {
    pushAudit("mcp.denied", "", googleSub, remoteId, "missing_credentials");
    return { status: 403, decision: "DeniedNotApproved" };
  }
  const rec = STATE.records.find((r) => r.google_sub === googleSub && r.remote_id === remoteId);
  if (!rec) {
    pushAudit("mcp.denied", "", googleSub, remoteId, "unknown_remote_or_account");
    return { status: 403, decision: "DeniedNotApproved" };
  }
  if (rec.status === "Revoked") {
    pushAudit("mcp.denied", rec.request_id, googleSub, remoteId, "grant_revoked");
    return { status: 403, decision: "DeniedRevoked" };
  }
  if (rec.status !== "Approved" || !rec.email_verified) {
    pushAudit("mcp.denied", rec.request_id, googleSub, remoteId, "not_approved");
    return { status: 403, decision: "DeniedNotApproved" };
  }
  if (rec.grant_id !== grantId) {
    pushAudit("mcp.denied", rec.request_id, googleSub, remoteId, "grant_mismatch");
    return { status: 401, decision: "DeniedGrantMismatch" };
  }
  if (nowMs >= rec.expires_at_ms) {
    pushAudit("mcp.denied", rec.request_id, googleSub, remoteId, "grant_expired");
    return { status: 401, decision: "DeniedExpired" };
  }
  return { status: 200, decision: "Authorized", record: rec };
}

function renderHtml(env) {
  const siteId = env.ATAVERSE_SITE_ID || "cf-edge-karma-01";
  const authContract = env.ATAVERSE_AUTH_CONTRACT || "atax.google.remote.mcp.auth.v1";
  const karmaContract = env.ATAVERSE_KARMA_CONTRACT || "karma.server.v2";
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>ATAVERSE — Watch Face &amp; Constellations</title>
<style>
  :root {
    --bg: #050816;
    --panel: rgba(12, 18, 38, 0.78);
    --border: rgba(103, 200, 249, 0.24);
    --primary: #67c8f9;
    --accent: #e2f1ff;
    --text: #f1f5f9;
    --muted: #94a3b8;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body {
    font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Inter", system-ui, sans-serif;
    background: radial-gradient(circle at 50% 25%, #0d1b3e 0%, var(--bg) 68%);
    color: var(--text);
    min-height: 100vh;
    overflow-x: hidden;
  }
  .topbar {
    position: fixed; top: 16px; left: 16px; right: 16px; z-index: 20;
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
    pointer-events: none;
  }
  .topbar > * { pointer-events: auto; }
  .crest {
    display: inline-flex; align-items: center; gap: 10px;
    background: var(--panel); border: 1px solid var(--border);
    backdrop-filter: blur(14px); color: var(--accent);
    padding: 8px 14px; border-radius: 999px; cursor: pointer;
    font-weight: 600; letter-spacing: 0.08em; font-size: 13px;
  }
  .nav-pills {
    display: none; flex-wrap: wrap; gap: 6px;
    background: var(--panel); border: 1px solid var(--border);
    backdrop-filter: blur(14px); padding: 6px; border-radius: 999px;
  }
  .nav-pills.open { display: flex; }
  .pill {
    background: transparent; border: 1px solid transparent; color: var(--muted);
    padding: 6px 12px; border-radius: 999px; cursor: pointer; font-size: 12px; font-weight: 500;
  }
  .pill.active, .pill:hover { color: var(--text); border-color: var(--border); background: rgba(103,200,249,0.12); }
  .skins { display: flex; gap: 6px; }
  .skin-btn {
    background: var(--panel); border: 1px solid var(--border); color: var(--muted);
    padding: 6px 10px; border-radius: 999px; cursor: pointer; font-size: 11px;
  }
  .skin-btn.active { color: var(--primary); border-color: var(--primary); }
  main {
    min-height: 100vh; display: flex; flex-direction: column;
    align-items: center; justify-content: center; padding: 84px 20px 40px;
    position: relative;
  }
  .watch-face {
    text-align: center; user-select: none; margin-bottom: 24px;
  }
  .date-widget {
    font-size: 14px; letter-spacing: 0.24em; text-transform: uppercase;
    color: var(--accent); opacity: 0.85; margin-bottom: 8px;
  }
  .clock-digits {
    font-size: clamp(72px, 16vw, 188px); font-weight: 200; line-height: 0.95;
    letter-spacing: -0.04em; color: var(--accent);
    text-shadow: 0 0 42px rgba(103, 200, 249, 0.35);
  }
  .weather-widget {
    margin-top: 10px; display: inline-flex; align-items: center; gap: 10px;
    background: var(--panel); border: 1px solid var(--border);
    padding: 6px 14px; border-radius: 999px; font-size: 13px; cursor: pointer;
    color: var(--accent);
  }
  .constellations-wrap {
    width: min(1080px, 100%); margin: 12px auto 28px;
    background: rgba(6, 11, 28, 0.55); border: 1px solid var(--border);
    border-radius: 24px; padding: 16px; backdrop-filter: blur(12px);
  }
  svg.constellations { width: 100%; height: 300px; display: block; }
  .node-circle { cursor: pointer; transition: transform 0.15s ease; }
  .node-label { fill: #e2f1ff; font-size: 12px; font-weight: 600; text-anchor: middle; pointer-events: none; }
  .group-title { fill: var(--primary); font-size: 11px; letter-spacing: 0.22em; text-transform: uppercase; }
  .grid {
    width: min(1080px, 100%); display: grid;
    grid-template-columns: repeat(auto-fit, minmax(310px, 1fr)); gap: 16px;
  }
  .card {
    background: var(--panel); border: 1px solid var(--border);
    border-radius: 18px; padding: 18px; backdrop-filter: blur(14px);
  }
  .card h2 { font-size: 14px; letter-spacing: 0.08em; text-transform: uppercase; color: var(--primary); margin-bottom: 10px; }
  .meta { font-size: 12px; color: var(--muted); margin-bottom: 12px; line-height: 1.5; }
  .row { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }
  input, select {
    flex: 1; min-width: 120px; background: rgba(15, 23, 42, 0.9);
    border: 1px solid var(--border); color: var(--text);
    border-radius: 10px; padding: 8px 10px; font-size: 12px;
  }
  button.action {
    background: var(--primary); color: #04101f; border: none;
    border-radius: 10px; padding: 8px 14px; font-weight: 600; font-size: 12px; cursor: pointer;
  }
  button.secondary {
    background: transparent; color: var(--accent); border: 1px solid var(--border);
    border-radius: 10px; padding: 8px 12px; font-size: 12px; cursor: pointer;
  }
  pre.out {
    margin-top: 10px; background: rgba(2, 6, 23, 0.85); border: 1px solid rgba(148,163,184,0.2);
    border-radius: 10px; padding: 10px; font-size: 11px; color: #bae6fd;
    max-height: 170px; overflow: auto; white-space: pre-wrap;
  }
  .badge {
    display: inline-block; padding: 2px 8px; border-radius: 999px;
    font-size: 11px; border: 1px solid var(--border); color: var(--primary); margin-right: 6px;
  }
</style>
</head>
<body>
  <header class="topbar">
    <button class="crest" id="crestBtn" title="Toggle Navigation / Return to Watch Face">✦ ATAVERSE</button>
    <nav class="nav-pills" id="navPills">
      <button class="pill active" data-mod="Master">Watch Face</button>
      <button class="pill" data-mod="Techne">Techne</button>
      <button class="pill" data-mod="Neura">Neura</button>
      <button class="pill" data-mod="Hydra">Hydra</button>
      <button class="pill" data-mod="Terra">Terra</button>
      <button class="pill" data-mod="Ferna">Ferna</button>
      <button class="pill" data-mod="Agora">Agora</button>
    </nav>
    <div class="skins">
      <button class="skin-btn active" data-skin="cosmic">Cosmic</button>
      <button class="skin-btn" data-skin="forest">Forest</button>
      <button class="skin-btn" data-skin="aurora">Aurora</button>
      <button class="skin-btn" data-skin="ember">Ember</button>
    </div>
  </header>

  <main>
    <section class="watch-face">
      <div class="date-widget" id="dateWidget">LOADING DATE</div>
      <div class="clock-digits" id="clockDigits">00:00</div>
      <div class="weather-widget" id="weatherWidget" title="Click to toggle °C / °F">
        <span id="tempText">22°C</span> · <span>Clear</span> · <span>Cloudflare Edge</span>
      </div>
    </section>

    <section class="constellations-wrap">
      <svg class="constellations" viewBox="0 0 1000 300" id="constellationSvg">
        <text x="190" y="34" class="group-title">ATAX CONSTELLATION</text>
        <text x="720" y="34" class="group-title">TECHNE CONSTELLATION</text>
        <line x1="160" y1="110" x2="290" y2="95" stroke="var(--primary)" stroke-opacity="0.45" stroke-width="1.5" />
        <line x1="290" y1="95" x2="360" y2="195" stroke="var(--primary)" stroke-opacity="0.45" stroke-width="1.5" />
        <line x1="160" y1="110" x2="210" y2="220" stroke="var(--primary)" stroke-opacity="0.45" stroke-width="1.5" />
        <line x1="650" y1="115" x2="780" y2="95" stroke="var(--primary)" stroke-opacity="0.45" stroke-width="1.5" />
        <line x1="780" y1="95" x2="860" y2="205" stroke="var(--primary)" stroke-opacity="0.45" stroke-width="1.5" />
        <g class="node-circle" data-mod="Neura"><circle cx="160" cy="110" r="14" fill="#A855F7" fill-opacity="0.28" stroke="#A855F7" stroke-width="2" /><text x="160" y="142" class="node-label">Neura</text></g>
        <g class="node-circle" data-mod="Hydra"><circle cx="290" cy="95" r="14" fill="#22C55E" fill-opacity="0.28" stroke="#22C55E" stroke-width="2" /><text x="290" y="127" class="node-label">Hydra</text></g>
        <g class="node-circle" data-mod="Agora"><circle cx="210" cy="220" r="14" fill="#F43F5E" fill-opacity="0.28" stroke="#F43F5E" stroke-width="2" /><text x="210" y="252" class="node-label">Agora</text></g>
        <g class="node-circle" data-mod="Ferna"><circle cx="360" cy="195" r="14" fill="#F59E0B" fill-opacity="0.28" stroke="#F59E0B" stroke-width="2" /><text x="360" y="227" class="node-label">Ferna</text></g>
        <g class="node-circle" data-mod="Techne"><circle cx="650" cy="115" r="16" fill="#38BDF8" fill-opacity="0.32" stroke="#38BDF8" stroke-width="2" /><text x="650" y="149" class="node-label">Techne</text></g>
        <g class="node-circle" data-mod="Terra"><circle cx="780" cy="95" r="14" fill="#14B8A6" fill-opacity="0.28" stroke="#14B8A6" stroke-width="2" /><text x="780" y="127" class="node-label">Terra</text></g>
        <g class="node-circle" data-mod="Karma"><circle cx="860" cy="205" r="14" fill="#67C8F9" fill-opacity="0.28" stroke="#67C8F9" stroke-width="2" /><text x="860" y="237" class="node-label">Karma Shard</text></g>
      </svg>
    </section>

    <section class="grid">
      <div class="card">
        <h2>Google Remote Login &amp; MCP Approval</h2>
        <div class="meta">
          <span class="badge">${authContract}</span>
          Fail-closed Google Account approval gate for Blood ATAX Remotes.
        </div>
        <div class="row">
          <input id="reqEmail" value="dinil@example.com" placeholder="Google Email" />
          <input id="reqRemote" value="blood-remote-1" placeholder="Remote ID" />
        </div>
        <div class="row">
          <button class="action" id="btnSubmitReq">Request Approval</button>
          <button class="secondary" id="btnApproveReq">Approve Pending</button>
          <button class="secondary" id="btnCheckMcp">Verify MCP</button>
        </div>
        <pre class="out" id="authOut">Ready. Submit a Google remote approval request.</pre>
      </div>

      <div class="card">
        <h2>Cloudflare Karma Compute-Site Shard</h2>
        <div class="meta">
          <span class="badge">${karmaContract}</span>
          <span class="badge">${siteId}</span>
          Languages: <strong>blood</strong>, <strong>javascript</strong>, <strong>wasm</strong>
        </div>
        <div class="row">
          <select id="chunkLang">
            <option value="javascript">javascript</option>
            <option value="blood">blood</option>
            <option value="wasm">wasm</option>
            <option value="python">python (routed to remote)</option>
          </select>
          <input id="chunkCode" value="const ans = 40 + 2; ans;" placeholder="Script chunk" />
        </div>
        <div class="row">
          <button class="action" id="btnExecChunk">Execute Chunk</button>
          <button class="secondary" id="btnHealth">Health &amp; Capabilities</button>
        </div>
        <pre class="out" id="karmaOut">Ready. Approve a remote first to unlock Karma MCP execution.</pre>
      </div>
    </section>
  </main>

<script>
  const SKINS = {
    cosmic: { primary: "#67c8f9", accent: "#e2f1ff", bg: "radial-gradient(circle at 50% 25%, #0d1b3e 0%, #050816 68%)" },
    forest: { primary: "#4ade80", accent: "#ecfdf5", bg: "radial-gradient(circle at 50% 25%, #0f291e 0%, #040d09 68%)" },
    aurora: { primary: "#67e8f9", accent: "#cffafe", bg: "radial-gradient(circle at 50% 25%, #0c2a3a 0%, #040a14 68%)" },
    ember:  { primary: "#fb923c", accent: "#ffedd5", bg: "radial-gradient(circle at 50% 25%, #3b1708 0%, #120603 68%)" },
  };
  let isCelsius = true;
  let lastReqId = "";
  let lastGrantId = "";
  let lastSub = "google-sub-demo-1";

  function updateClock() {
    const now = new Date();
    const hh = String(now.getHours()).padStart(2, "0");
    const mm = String(now.getMinutes()).padStart(2, "0");
    document.getElementById("clockDigits").textContent = hh + ":" + mm;
    document.getElementById("dateWidget").textContent = now.toLocaleDateString("en-US", {
      weekday: "long", month: "long", day: "numeric"
    }).toUpperCase();
  }
  updateClock();
  setInterval(updateClock, 10000);

  document.getElementById("weatherWidget").onclick = () => {
    isCelsius = !isCelsius;
    document.getElementById("tempText").textContent = isCelsius ? "22°C" : "72°F";
  };
  document.getElementById("crestBtn").onclick = () => {
    document.getElementById("navPills").classList.toggle("open");
  };
  document.querySelectorAll(".skin-btn").forEach((btn) => {
    btn.onclick = () => {
      document.querySelectorAll(".skin-btn").forEach((b) => b.classList.remove("active"));
      btn.classList.add("active");
      const s = SKINS[btn.dataset.skin];
      document.documentElement.style.setProperty("--primary", s.primary);
      document.documentElement.style.setProperty("--accent", s.accent);
      document.body.style.background = s.bg;
    };
  });

  async function api(path, body) {
    const res = await fetch(path, body ? {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body)
    } : {});
    return { status: res.status, data: await res.json() };
  }

  document.getElementById("btnSubmitReq").onclick = async () => {
    lastReqId = "req-" + Date.now();
    const res = await api("/v1/remote/auth/request", {
      request_id: lastReqId,
      google_sub: lastSub,
      email: document.getElementById("reqEmail").value,
      email_verified: true,
      remote_id: document.getElementById("reqRemote").value,
      approval_target: "CloudflareApp",
      requested_scope: "atax:mcp:execute",
      advertised_languages: ["blood", "javascript", "wasm"]
    });
    document.getElementById("authOut").textContent = JSON.stringify(res, null, 2);
  };

  document.getElementById("btnApproveReq").onclick = async () => {
    lastGrantId = "grant-" + Date.now();
    const res = await api("/v1/remote/auth/approve", {
      request_id: lastReqId,
      operator_id: "operator-dinil",
      grant_id: lastGrantId,
      expires_at_ms: Date.now() + 3600000
    });
    document.getElementById("authOut").textContent = JSON.stringify(res, null, 2);
  };

  document.getElementById("btnCheckMcp").onclick = async () => {
    const res = await api("/v1/mcp/authorize", {
      google_sub: lastSub,
      remote_id: document.getElementById("reqRemote").value,
      grant_id: lastGrantId
    });
    document.getElementById("authOut").textContent = JSON.stringify(res, null, 2);
  };

  document.getElementById("btnExecChunk").onclick = async () => {
    const res = await api("/v1/karma/execute", {
      google_sub: lastSub,
      remote_id: document.getElementById("reqRemote").value,
      grant_id: lastGrantId,
      workflow_id: "wf-live-1",
      chunk_id: "chunk-" + Date.now(),
      language: document.getElementById("chunkLang").value,
      script_body: document.getElementById("chunkCode").value
    });
    document.getElementById("karmaOut").textContent = JSON.stringify(res, null, 2);
  };

  document.getElementById("btnHealth").onclick = async () => {
    const res = await api("/health");
    document.getElementById("karmaOut").textContent = JSON.stringify(res, null, 2);
  };
</script>
</body>
</html>`;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    const siteId = env.ATAVERSE_SITE_ID || "cf-edge-karma-01";
    const maxConcurrency = Number(env.ATAVERSE_MAX_CONCURRENCY || 16);
    const authContract = env.ATAVERSE_AUTH_CONTRACT || "atax.google.remote.mcp.auth.v1";
    const karmaContract = env.ATAVERSE_KARMA_CONTRACT || "karma.server.v2";
    const orchContract = env.ATAVERSE_ORCHESTRATION_CONTRACT || "techne.klev.beta.karma.v1";

    if (request.method === "OPTIONS") {
      return json({ ok: true }, 204);
    }

    if (request.method === "GET" && (path === "/" || path === "/index.html")) {
      return new Response(renderHtml(env), {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }

    if (request.method === "GET" && path === "/health") {
      const now = Date.now();
      return json({
        status: "ok",
        service: "ataverse-cloud",
        site_id: siteId,
        contracts: { auth: authContract, karma: karmaContract, orchestration: orchContract },
        capable_languages: STATE.capableLanguages,
        slots: { active: STATE.activeSlots, max: maxConcurrency },
        pending_approvals: STATE.records.filter((r) => r.status === "Pending").length,
        approved_remotes: STATE.records.filter((r) => r.status === "Approved" && r.email_verified && now < r.expires_at_ms).length,
      });
    }

    if (request.method === "GET" && path === "/v1/karma/capabilities") {
      return json({
        contract: karmaContract,
        orchestration_contract: orchContract,
        site_id: siteId,
        status: STATE.cloudStatus,
        capable_languages: STATE.capableLanguages,
        active_slots: STATE.activeSlots,
        max_concurrency: maxConcurrency,
        remote_servers: STATE.remoteServers,
      });
    }

    if (request.method === "GET" && path === "/v1/remote/auth/records") {
      return json({ contract: authContract, records: STATE.records, audit_count: STATE.auditLog.length });
    }

    if (request.method === "POST") {
      let body = {};
      try {
        body = await request.json();
      } catch {
        return json({ error: "invalid_json" }, 400);
      }
      const now = Date.now();

      if (path === "/v1/remote/auth/request") {
        if (!body.email_verified) {
          pushAudit("request.rejected", body.request_id, body.google_sub, body.remote_id, "unverified_google_email");
          return json({ contract: authContract, decision: "RejectedUnverifiedEmail" }, 403);
        }
        if (!body.request_id || !body.google_sub || !body.email || !body.remote_id) {
          return json({ contract: authContract, decision: "RejectedInvalidIdentity" }, 400);
        }
        const dup = STATE.records.find(
          (r) => r.google_sub === body.google_sub && r.remote_id === body.remote_id && r.status === "Pending"
        );
        if (dup) {
          return json({ contract: authContract, decision: "RejectedDuplicatePending" }, 409);
        }
        const record = {
          request_id: body.request_id,
          google_sub: body.google_sub,
          email: body.email,
          email_verified: true,
          remote_id: body.remote_id,
          approval_target: body.approval_target || "CloudflareApp",
          requested_scope: body.requested_scope || "atax:mcp:execute",
          advertised_languages: Array.isArray(body.advertised_languages) ? body.advertised_languages : ["blood"],
          status: "Pending",
          decided_by: "",
          decided_at_ms: 0,
          grant_id: "",
          expires_at_ms: 0,
        };
        STATE.records.push(record);
        pushAudit("request.submitted", record.request_id, record.google_sub, record.remote_id, "queued_for_operator_approval");
        return json({ contract: authContract, decision: "Accepted", record }, 201);
      }

      if (path === "/v1/remote/auth/approve") {
        if (!body.operator_id || !body.grant_id || !body.expires_at_ms || body.expires_at_ms <= now) {
          return json({ contract: authContract, decision: "RejectedInvalidIdentity" }, 400);
        }
        const rec = STATE.records.find((r) => r.request_id === body.request_id);
        if (!rec) return json({ contract: authContract, decision: "RejectedNotFound" }, 404);
        if (rec.status !== "Pending" || !rec.email_verified) {
          return json({ contract: authContract, decision: "RejectedInvalidState" }, 409);
        }
        rec.status = "Approved";
        rec.decided_by = body.operator_id;
        rec.decided_at_ms = now;
        rec.grant_id = body.grant_id;
        rec.expires_at_ms = body.expires_at_ms;
        pushAudit("request.approved", rec.request_id, rec.google_sub, rec.remote_id, "mcp_grant_issued");
        return json({ contract: authContract, decision: "Accepted", record: rec }, 200);
      }

      if (path === "/v1/remote/auth/deny") {
        const rec = STATE.records.find((r) => r.request_id === body.request_id);
        if (!rec) return json({ contract: authContract, decision: "RejectedNotFound" }, 404);
        if (rec.status !== "Pending") return json({ contract: authContract, decision: "RejectedInvalidState" }, 409);
        rec.status = "Denied";
        rec.decided_by = body.operator_id || "operator";
        rec.decided_at_ms = now;
        pushAudit("request.denied", rec.request_id, rec.google_sub, rec.remote_id, "operator_denied");
        return json({ contract: authContract, decision: "Accepted", record: rec }, 200);
      }

      if (path === "/v1/remote/auth/revoke") {
        const rec = STATE.records.find((r) => r.request_id === body.request_id);
        if (!rec) return json({ contract: authContract, decision: "RejectedNotFound" }, 404);
        rec.status = "Revoked";
        rec.grant_id = "";
        rec.expires_at_ms = 0;
        rec.decided_by = body.operator_id || "operator";
        rec.decided_at_ms = now;
        pushAudit("grant.revoked", rec.request_id, rec.google_sub, rec.remote_id, "operator_revoked");
        return json({ contract: authContract, decision: "Accepted", record: rec }, 200);
      }

      if (path === "/v1/mcp/authorize") {
        const res = authorizeMcp(body.google_sub, body.remote_id, body.grant_id, now);
        return json({ contract: authContract, decision: res.decision }, res.status);
      }

      if (path === "/v1/karma/register") {
        const auth = authorizeMcp(body.google_sub, body.remote_id, body.grant_id, now);
        if (auth.status !== 200) return json({ contract: karmaContract, decision: auth.decision }, auth.status);
        if (!body.site_id || !Array.isArray(body.capable_languages) || body.capable_languages.length === 0) {
          return json({ contract: karmaContract, decision: "RejectedInvalidIdentity" }, 400);
        }
        const entry = {
          remote_id: body.remote_id,
          google_sub: body.google_sub,
          site_id: body.site_id,
          compute_provider: body.compute_provider || "remote",
          capable_languages: body.capable_languages,
          max_concurrency: Math.max(1, Number(body.max_concurrency || 1)),
          active_slots: 0,
          status: "Online",
          contract_version: karmaContract,
        };
        const idx = STATE.remoteServers.findIndex((s) => s.remote_id === body.remote_id);
        if (idx >= 0) STATE.remoteServers[idx] = entry;
        else STATE.remoteServers.push(entry);
        return json({ contract: karmaContract, decision: "Authorized", server: entry }, 200);
      }

      if (path === "/v1/karma/execute") {
        const auth = authorizeMcp(body.google_sub, body.remote_id, body.grant_id, now);
        if (auth.status !== 200) {
          return json({ contract: orchContract, decision: "DeniedUnauthorized", auth: auth.decision }, 403);
        }
        if (!body.workflow_id || !body.chunk_id || !body.script_body) {
          return json({ contract: orchContract, decision: "DeniedInvalidChunk" }, 400);
        }
        if (!STATE.capableLanguages.includes(body.language)) {
          return json({
            contract: orchContract,
            decision: "DeniedUnsupportedLanguage",
            capable_languages: STATE.capableLanguages,
          }, 400);
        }
        if (STATE.activeSlots >= maxConcurrency) {
          return json({ contract: orchContract, decision: "DeniedCapacityExhausted" }, 429);
        }
        STATE.activeSlots += 1;
        const receipt = {
          receipt_id: "rcpt-" + STATE.nextReceiptSeq++,
          workflow_id: body.workflow_id,
          chunk_id: body.chunk_id,
          target_site_id: siteId,
          language: body.language,
          decision: "Executed",
          output_summary: "chunk_executed_ok",
          executed_at_ms: now,
        };
        STATE.receipts.push(receipt);
        STATE.activeSlots = Math.max(0, STATE.activeSlots - 1);
        return json({ contract: orchContract, receipt }, 200);
      }
    }

    return json({ contract: "atax.cloud.v1", error: "route_not_found", path }, 404);
  },
};
