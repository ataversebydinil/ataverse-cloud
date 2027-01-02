// ATAVERSE SPA API routes handler for Cloudflare Workers.
// Every handler returns JSON (or SSE for /api/substrate/events), never SPA HTML.
// TERRA & NEURA contract shapes mirror @ultrst-armada/kloks 3.0.40 and kloks_blood 0.3.1.

function asArray(val) {
  return Array.isArray(val) ? val : [];
}

function decodeSeg(s) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function isHealthyShard(s) {
  return Boolean(s && (s.status === "active" || s.status === "healthy" || s.status === "ready"));
}

// Mirrors @ultrst-armada/kloks 3.0.40 calculateBurrowUsage().
function calculateBurrowUsage(shardsInput) {
  const shards = asArray(shardsInput);
  const activeShards = shards.filter(isHealthyShard).length;
  const totalShards = shards.length;
  let requestsLast24h = 0;
  let memoryMb = 0;
  let storageMb = 0;
  let hasMeasured = false;

  for (const s of shards) {
    if (!s || typeof s !== "object") continue;
    const req = Number(s.requests_last_24h ?? s.requestsLast24h ?? NaN);
    const mem = Number(s.memory_mb ?? s.memoryMb ?? NaN);
    const sto = Number(s.storage_mb ?? s.storageMb ?? NaN);
    if (Number.isFinite(req) && req >= 0) {
      requestsLast24h += req;
      hasMeasured = true;
    }
    if (Number.isFinite(mem) && mem >= 0) {
      memoryMb += mem;
      hasMeasured = true;
    }
    if (Number.isFinite(sto) && sto >= 0) {
      storageMb += sto;
      hasMeasured = true;
    }
  }

  return {
    activeShards,
    totalShards: Math.max(totalShards, activeShards),
    requestsLast24h,
    memoryMb,
    storageMb,
    usagePercent: 0,
    usageState: hasMeasured || totalShards > 0 ? "measured" : "unavailable",
  };
}

function normalizeBrainRecord(raw, fallbackId = "brain-default") {
  const b = raw && typeof raw === "object" ? raw : {};
  const id = String(b.id || fallbackId);
  return {
    ...b,
    id,
    name: String(b.name || id),
    kind: String(b.kind || "long_term"),
    scopeKey: String(b.scopeKey || b.scope_key || `visions:brain:${id}`),
    description: String(b.description || ""),
    nodeCount: Math.max(0, Number(b.nodeCount ?? b.node_count ?? 0) || 0),
    edgeCount: Math.max(0, Number(b.edgeCount ?? b.edge_count ?? 0) || 0),
  };
}

async function sbRestSafe(cfg, sbRest, path, fallback = [], options = {}) {
  if (!cfg.supabaseConfigured) return fallback;
  try {
    const data = await sbRest(cfg, path, options);
    return data ?? fallback;
  } catch {
    return fallback;
  }
}

const directRemoteRegistry = new Map();
const REMOTE_HEARTBEAT_TTL_MS = 120_000;
const APPROVALS_TABLE = "ataverse_remote_approvals";

export function isAtaverseRemoteRecord(w) {
  if (!w || typeof w !== "object") return false;
  const rawId = w.worker_id || w.workerId || w.id || "";
  const id = String(rawId).trim().toLowerCase();
  if (rawId && directRemoteRegistry.has(rawId)) return true;
  if (id.startsWith("ataverse")) return true;
  const runtime = String(w.runtime || w.metadata?.runtime || "").toLowerCase();
  if (runtime.includes("ataverse")) return true;
  const product = String(w.metadata?.product || w.metadata?.app || w.product || "").toLowerCase();
  if (product === "ataverse" || w.metadata?.ataverse === true) return true;
  const protocols = asArray(w.metadata?.protocolVersions || w.protocolVersions);
  if (protocols.some((p) => String(p || "").toLowerCase().includes("ataverse"))) return true;
  const caps = Array.isArray(w.capabilities) ? w.capabilities : [];
  if (caps.some((c) => String(c || "").toLowerCase().includes("ataverse"))) return true;
  const hostname = String(w.hostname || w.device_label || w.deviceLabel || "").toLowerCase();
  if (hostname.includes("ataverse")) return true;
  return false;
}

// Event-driven availability: no periodic polling TTL.
// A worker is online once its isolated status service reports startup/online,
// and remains online until it reports shutdown/offline OR fails an on-demand liveness ping.
export function isRemoteRegisteredOnline(w) {
  if (!w || typeof w !== "object") return false;
  if (w.online === false) return false;
  const st = String(w.status || "").toLowerCase();
  const cs = String(w.connection_state || w.connectionState || "").toLowerCase();
  if (st === "offline" || st === "disconnected" || st === "stopped" || cs === "offline" || cs === "disconnected") {
    return false;
  }
  if (st === "online" || st === "idle" || st === "busy" || st === "degraded" || w.online === true) {
    return true;
  }
  return false;
}

// Backward-compatible export alias (zero-polling event-driven semantics)
export function isRemoteHeartbeatFresh(w, _nowMs = Date.now()) {
  return isRemoteRegisteredOnline(w);
}

export function normalizeAtaverseWorker(w, _nowMs = Date.now()) {
  const online = isRemoteRegisteredOnline(w);
  const id = w.worker_id || w.workerId || w.id || "worker";
  const meta = w.metadata && typeof w.metadata === "object" ? w.metadata : {};
  const statusEndpointUrl = w.statusEndpointUrl || w.status_endpoint_url || meta.statusEndpointUrl || null;
  const directEndpointUrl = w.directEndpointUrl || w.direct_endpoint_url || meta.directEndpointUrl || null;
  return {
    ...w,
    worker_id: id,
    workerId: id,
    online,
    status: online ? (w.status && w.status !== "offline" ? w.status : "online") : "offline",
    connection_state: online ? "connected" : "offline",
    statusMode: "event_driven_on_demand_ping",
    statusEndpointUrl,
    directEndpointUrl,
    last_heartbeat_at: w.last_heartbeat_at || w.lastHeartbeatAt || w.updated_at || null,
    lastHeartbeatAt: w.last_heartbeat_at || w.lastHeartbeatAt || w.updated_at || null,
  };
}

function deriveWorkerPingUrl(worker) {
  const meta = worker?.metadata && typeof worker.metadata === "object" ? worker.metadata : {};
  const rawStatus = String(worker?.statusEndpointUrl || worker?.status_endpoint_url || meta.statusEndpointUrl || "").trim();
  const rawDirect = String(worker?.directEndpointUrl || worker?.direct_endpoint_url || meta.directEndpointUrl || "").trim();
  const candidate = rawStatus || rawDirect;
  if (!candidate || !/^https?:\/\//i.test(candidate)) return null;
  try {
    const u = new URL(candidate);
    const host = u.hostname.toLowerCase();
    if (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "0.0.0.0") {
      return null;
    }
    if (rawStatus) {
      return rawStatus.endsWith("/ping") || rawStatus.endsWith("/health")
        ? rawStatus
        : `${rawStatus.replace(/\/+$/, "")}/ping`;
    }
    const base = candidate.replace(/\/mcp\/?$/i, "").replace(/\/+$/, "");
    return `${base}/ping`;
  } catch {
    return null;
  }
}

export async function probeRemoteWorker(worker, { timeoutMs = 2500, fetchImpl = fetch } = {}) {
  const pingUrl = deriveWorkerPingUrl(worker);
  if (!pingUrl) {
    return {
      probed: false,
      reachable: Boolean(worker?.online),
      reason: "no_public_endpoint",
      pingUrl: null,
    };
  }
  const started = Date.now();
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchImpl(pingUrl, {
        method: "GET",
        headers: { accept: "application/json", "x-ataverse-probe": "on-demand" },
        signal: controller.signal,
      });
      const latencyMs = Date.now() - started;
      if (res.ok) {
        const payload = await res.json().catch(() => ({}));
        return {
          probed: true,
          reachable: true,
          statusCode: res.status,
          latencyMs,
          pingUrl,
          workerProcessAlive: payload.workerProcessAlive ?? payload.worker_alive ?? true,
          statusServicePid: payload.statusServicePid ?? payload.pid ?? null,
        };
      }
      return { probed: true, reachable: false, statusCode: res.status, latencyMs, pingUrl, error: `HTTP ${res.status}` };
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    return {
      probed: true,
      reachable: false,
      latencyMs: Date.now() - started,
      pingUrl,
      error: String(err?.message || err || "probe_failed"),
    };
  }
}

export async function probeAtaverseRemotes({
  cfg,
  sbRest,
  workers = null,
  workerIds = null,
  timeoutMs = 2500,
  fetchImpl = fetch,
} = {}) {
  const list = Array.isArray(workers) ? workers : await listAtaverseRemotes({ cfg, sbRest });
  const idFilter = Array.isArray(workerIds) && workerIds.length > 0 ? new Set(workerIds) : null;
  const nowIso = new Date().toISOString();
  const updated = await Promise.all(
    list.map(async (w) => {
      if (idFilter && !idFilter.has(w.workerId)) return w;
      if (!w.online) return w;
      const probe = await probeRemoteWorker(w, { timeoutMs, fetchImpl });
      if (!probe.probed) {
        return { ...w, probe };
      }
      if (!probe.reachable) {
        const nextMeta = {
          ...(w.metadata && typeof w.metadata === "object" ? w.metadata : {}),
          lastProbedAt: nowIso,
          lastProbeResult: probe,
          lastOfflineReason: "on_demand_probe_unreachable",
        };
        const prevReg = directRemoteRegistry.get(w.workerId);
        if (prevReg) {
          prevReg.online = false;
          prevReg.status = "offline";
          prevReg.metadata = nextMeta;
          directRemoteRegistry.set(w.workerId, prevReg);
        }
        await sbRestSafe(cfg, sbRest, `atax_local_workers?worker_id=eq.${encodeURIComponent(w.workerId)}`, null, {
          method: "PATCH",
          body: { status: "offline", updated_at: nowIso, metadata: nextMeta },
        });
        return normalizeAtaverseWorker({ ...w, online: false, status: "offline", metadata: nextMeta, probe });
      }
      const nextStatus = probe.workerProcessAlive === false ? "degraded" : "online";
      return { ...w, status: nextStatus, online: true, lastProbedAt: nowIso, probe };
    })
  );
  return updated;
}

export async function listAtaverseRemotes({ cfg, sbRest, nowMs = Date.now(), probe = false, fetchImpl = fetch }) {
  const rawWorkers = asArray(await sbRestSafe(cfg, sbRest, "atax_local_workers?limit=100", []));
  const merged = new Map();
  for (const w of rawWorkers) {
    if (!isAtaverseRemoteRecord(w)) continue;
    const norm = normalizeAtaverseWorker(w, nowMs);
    merged.set(norm.workerId, norm);
  }
  for (const [id, reg] of directRemoteRegistry.entries()) {
    const existing = merged.get(id) || {};
    const combined = normalizeAtaverseWorker({ ...existing, ...reg, worker_id: id, workerId: id }, nowMs);
    merged.set(id, combined);
  }
  const workers = Array.from(merged.values());
  if (probe) {
    return probeAtaverseRemotes({ cfg, sbRest, workers, fetchImpl });
  }
  return workers;
}

const ALLOWED_POWER_ACTIONS = new Set(["shutdown", "restart", "sleep", "lock"]);

export async function queueRemotePowerAction({
  cfg,
  sbRest,
  workerId = "",
  workerIds = [],
  allOnline = false,
  action = "shutdown",
  delaySeconds = 0,
  reason = "",
  requestedBy = "ataverse-owner",
}) {
  const act = String(action || "shutdown").trim().toLowerCase();
  if (!ALLOWED_POWER_ACTIONS.has(act)) {
    return { ok: false, error: `Unsupported power action: ${act}. Allowed: shutdown, restart, sleep, lock` };
  }
  const nowIso = new Date().toISOString();
  const remotes = await listAtaverseRemotes({ cfg, sbRest });
  let targets = [];
  if (allOnline) {
    targets = remotes.filter((r) => r.online);
  } else {
    const requestedIds = [
      ...(workerId ? [String(workerId).trim()] : []),
      ...asArray(workerIds).map((x) => String(x || "").trim()).filter(Boolean),
    ];
    if (requestedIds.length === 0) {
      return { ok: false, error: "Provide workerId, workerIds, or allOnline=true" };
    }
    for (const id of requestedIds) {
      const found = remotes.find((r) => r.workerId === id) || { workerId: id, online: false, metadata: { product: "ataverse" } };
      targets.push(found);
    }
  }
  if (targets.length === 0) {
    return { ok: false, error: "No matching online Ataverse remotes found" };
  }

  const delay = Math.max(0, Math.min(3600, Number(delaySeconds) || 0));
  const queued = [];
  for (const target of targets) {
    // On-demand liveness ping + direct push delivery (no polling required)
    let deliveredDirectly = false;
    let deliveryError = null;
    const probe = await probeRemoteWorker(target);
    if (probe.probed && !probe.reachable) {
      await probeAtaverseRemotes({ cfg, sbRest, workers: remotes, workerIds: [target.workerId] });
      target.online = false;
    } else if (probe.probed && probe.reachable && probe.pingUrl) {
      const pushUrl = probe.pingUrl.replace(/\/(ping|health)$/i, "/api/remote/power");
      try {
        const pushCtrl = new AbortController();
        const pushTimer = setTimeout(() => pushCtrl.abort(), 2500);
        try {
          const pushRes = await fetch(pushUrl, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ action: act, delaySeconds: delay, reason: String(reason || ""), requestedBy }),
            signal: pushCtrl.signal,
          });
          deliveredDirectly = pushRes.ok;
          if (!pushRes.ok) deliveryError = `HTTP ${pushRes.status}`;
        } finally {
          clearTimeout(pushTimer);
        }
      } catch (e) {
        deliveryError = String(e?.message || e);
      }
    }
    const tid = target.workerId;
    const cmd = {
      id: `cmd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
      workerId: tid,
      action: act,
      delaySeconds: delay,
      reason: String(reason || ""),
      requestedBy,
      requestedAt: nowIso,
      status: "pending",
    };
    const existingRows = asArray(
      await sbRestSafe(cfg, sbRest, `atax_local_workers?worker_id=eq.${encodeURIComponent(tid)}&limit=1`, [])
    );
    const existingRow = existingRows[0] || null;
    const prevReg = directRemoteRegistry.get(tid) || null;
    const prevCmds = asArray(existingRow?.metadata?.pendingCommands || prevReg?.metadata?.pendingCommands || []);
    const nextMeta = {
      ...(existingRow?.metadata || prevReg?.metadata || { product: "ataverse" }),
      product: "ataverse",
      pendingCommands: [...prevCmds, cmd].slice(-20),
    };
    if (prevReg) {
      prevReg.metadata = nextMeta;
      directRemoteRegistry.set(tid, prevReg);
    }
    if (existingRow) {
      await sbRestSafe(cfg, sbRest, `atax_local_workers?worker_id=eq.${encodeURIComponent(tid)}`, null, {
        method: "PATCH",
        body: { updated_at: nowIso, metadata: nextMeta },
      });
    }
    if (deliveredDirectly) {
      cmd.status = "delivered";
    }
    queued.push({
      ...cmd,
      platform: target.platform || null,
      workerOnline: Boolean(target.online),
      deliveredDirectly,
      ...(deliveryError ? { deliveryError } : {}),
    });
  }
  return { ok: true, action: act, count: queued.length, queued };
}

function mapApprovalToEnrollment(r, nowIso) {
  return {
    sessionId: r.request_id,
    requestId: r.request_id,
    request_id: r.request_id,
    userCode: r.request_id,
    workerId: r.device_label || r.request_id,
    deviceName: r.device_label || r.email || "ATAVERSE Remote",
    deviceLabel: r.device_label || "ataverse-remote",
    device_label: r.device_label || "ataverse-remote",
    platform: r.platform || "desktop",
    email: r.email || "",
    googleSub: r.google_sub || "",
    displayName: r.display_name || r.email || "",
    requestedScopes: asArray(r.requested_scopes),
    approvedScopes: asArray(r.approved_scopes),
    status: r.status || "pending",
    createdAt: r.created_at || nowIso,
    updatedAt: r.updated_at || r.created_at || nowIso,
    source: APPROVALS_TABLE,
  };
}

function mapApprovalToAgoraItem(r, nowIso) {
  const device = r.device_label || r.email || r.request_id;
  return {
    id: r.request_id,
    request_id: r.request_id,
    owner_subject: "ataverse-owner",
    action_type: "remote_device_approval",
    title: `Approve ATAVERSE Remote: ${device}`,
    description: `Remote approval request from ${r.email || r.google_sub || "unknown"} (${r.platform || "desktop"})`,
    target_resource: device,
    status: r.status || "pending",
    requested_by: r.email || r.google_sub || "ataverse-remote",
    reason: `Requested scopes: ${asArray(r.requested_scopes).join(", ") || "mcp:read, mcp:execute"}`,
    created_at: r.created_at || nowIso,
    updated_at: r.updated_at || r.created_at || nowIso,
    decision_by: r.decided_by || null,
    decision_note: r.decision_note || null,
    source: APPROVALS_TABLE,
    payload: r,
  };
}

async function signDirectSessionToken(secret, payloadObj) {
  const payloadJson = JSON.stringify(payloadObj);
  const payloadB64 = btoa(payloadJson).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  const keyData = new TextEncoder().encode(secret || "ataverse-direct-mcp-ephemeral");
  const key = await crypto.subtle.importKey("raw", keyData, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64));
  const sigHex = Array.from(new Uint8Array(sigBuf)).map((b) => b.toString(16).padStart(2, "0")).join("");
  return `${payloadB64}.${sigHex}`;
}

async function verifyDirectSessionToken(secret, token) {
  if (typeof token !== "string" || !token.includes(".")) return { valid: false, reason: "malformed_token" };
  const [payloadB64, sigHex] = token.split(".");
  if (!payloadB64 || !sigHex) return { valid: false, reason: "malformed_token" };
  const keyData = new TextEncoder().encode(secret || "ataverse-direct-mcp-ephemeral");
  const key = await crypto.subtle.importKey("raw", keyData, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sigBuf = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(payloadB64));
  const expectedHex = Array.from(new Uint8Array(sigBuf)).map((b) => b.toString(16).padStart(2, "0")).join("");
  if (sigHex !== expectedHex) return { valid: false, reason: "invalid_signature" };
  try {
    const b64 = payloadB64.replace(/-/g, "+").replace(/_/g, "/");
    const padded = b64 + "=".repeat((4 - (b64.length % 4)) % 4);
    const payload = JSON.parse(atob(padded));
    if (payload.exp && Date.now() > Number(payload.exp)) {
      return { valid: false, reason: "expired", payload };
    }
    return { valid: true, payload };
  } catch {
    return { valid: false, reason: "invalid_payload" };
  }
}

export async function handleSpaApiRequest({ request, cfg, url, path, method, json, corsHeaders, sbRest }) {
  const nowIso = new Date().toISOString();

  // --- Deployments ---
  if (method === "GET" && (path === "/api/atax-deployments" || path === "/api/atax-deployments/active")) {
    const [releases, triggers, workerList] = await Promise.all([
      sbRestSafe(cfg, sbRest, "atax_remote_releases?limit=50", []),
      sbRestSafe(cfg, sbRest, "atax_work_triggers?limit=25", []),
      listAtaverseRemotes({ cfg, sbRest }),
    ]);
    const deployments = asArray(releases);
    const recentTriggers = asArray(triggers);
    const fleetBalance = {
      totalWorkers: workerList.length,
      onlineWorkers: workerList.filter((w) => w.online).length,
      totalDeployments: deployments.length,
    };
    return json(
      path.endsWith("/active")
        ? { deployments, items: deployments, recentTriggers, fleetBalance }
        : { deployments, recentTriggers, fleetBalance }
    );
  }

  // --- Substrate: SSE events ---
  if (method === "GET" && path === "/api/substrate/events") {
    const body = `event: connected\ndata: ${JSON.stringify({ ok: true, ts: nowIso })}\n\n`;
    return new Response(body, {
      status: 200,
      headers: corsHeaders({
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache, no-transform",
      }),
    });
  }

  // --- Substrate: workers (event-driven status + on-demand liveness ping when UI checks availability) ---
  if (method === "GET" && path === "/api/substrate/workers") {
    const shouldProbe = url.searchParams.get("probe") !== "0";
    const workers = await listAtaverseRemotes({ cfg, sbRest, probe: shouldProbe });
    return json({
      workers,
      onlineCount: workers.filter((w) => w.online).length,
      statusMode: "event_driven_on_demand_ping",
      probed: shouldProbe,
    });
  }

  if (method === "POST" && (path === "/api/substrate/workers/ping" || path === "/api/substrate/workers/probe")) {
    const body = await request.json().catch(() => ({}));
    const workerIds = Array.isArray(body.workerIds || body.worker_ids)
      ? (body.workerIds || body.worker_ids)
      : (body.workerId || body.worker_id ? [String(body.workerId || body.worker_id)] : null);
    const workers = await probeAtaverseRemotes({ cfg, sbRest, workerIds });
    return json({
      ok: true,
      workers,
      onlineCount: workers.filter((w) => w.online).length,
      statusMode: "event_driven_on_demand_ping",
      probedAt: nowIso,
    });
  }

  // --- Substrate: worksockets ---
  if (method === "GET" && path === "/api/substrate/worksockets") {
    const rows = asArray(await sbRestSafe(cfg, sbRest, "atax_work_sockets?limit=100", []));
    return json({ worksockets: rows, sockets: rows });
  }

  // --- Substrate: capabilities (list / create / update / delete) ---
  if (method === "GET" && path === "/api/substrate/capabilities") {
    const [caps, endpoints] = await Promise.all([
      sbRestSafe(cfg, sbRest, "capabilities?limit=200", []),
      sbRestSafe(cfg, sbRest, "capability_endpoints?limit=500", []),
    ]);
    const epByCap = new Map();
    for (const ep of asArray(endpoints)) {
      const cid = ep && (ep.capability_id || ep.capabilityId);
      if (!cid) continue;
      if (!epByCap.has(cid)) epByCap.set(cid, []);
      epByCap.get(cid).push(ep);
    }
    const merged = asArray(caps).map((c) => {
      const existing = Array.isArray(c.endpoints) ? c.endpoints : [];
      const joined = c.id ? epByCap.get(c.id) || [] : [];
      return {
        ...c,
        endpoints: existing.length > 0 ? existing : joined,
      };
    });
    return json({ capabilities: merged });
  }

  if (method === "POST" && path === "/api/substrate/capabilities") {
    const body = await request.json().catch(() => ({}));
    const name = typeof body.name === "string" ? body.name.trim() : "";
    if (!name) return json({ error: "Capability name is required." }, 400);
    const slug = (body.slug || name).toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-|-$/g, "") || `cap-${Date.now()}`;
    const record = {
      id: body.id || `cap_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`,
      name,
      slug,
      description: body.description || name,
      status: body.status || "active",
      category: body.category || "custom",
      created_at: nowIso,
      updated_at: nowIso,
    };
    const inserted = await sbRestSafe(cfg, sbRest, "capabilities", null, {
      method: "POST",
      body: record,
      prefer: "return=representation",
    });
    const capability = Array.isArray(inserted) && inserted[0]
      ? { ...record, ...inserted[0], endpoints: body.endpoints || [] }
      : { ...record, endpoints: body.endpoints || [] };
    return json({ ok: true, capability }, 201);
  }

  const capMatch = path.match(/^\/api\/substrate\/capabilities\/([^/]+)$/);
  if (capMatch && (method === "PUT" || method === "PATCH")) {
    const capId = decodeSeg(capMatch[1]);
    const body = await request.json().catch(() => ({}));
    const patch = {
      ...(body.name !== undefined ? { name: body.name } : {}),
      ...(body.slug !== undefined ? { slug: body.slug } : {}),
      ...(body.description !== undefined ? { description: body.description } : {}),
      ...(body.status !== undefined ? { status: body.status } : {}),
      updated_at: nowIso,
    };
    const updated = await sbRestSafe(cfg, sbRest, `capabilities?id=eq.${encodeURIComponent(capId)}`, null, {
      method: "PATCH",
      body: patch,
      prefer: "return=representation",
    });
    const capability = Array.isArray(updated) && updated[0]
      ? { ...updated[0], endpoints: body.endpoints || [] }
      : { ...body, id: capId, updated_at: nowIso };
    return json({ ok: true, capability });
  }

  if (capMatch && method === "DELETE") {
    const capId = decodeSeg(capMatch[1]);
    await sbRestSafe(cfg, sbRest, `capabilities?id=eq.${encodeURIComponent(capId)}`, null, { method: "DELETE" });
    return json({ ok: true, id: capId });
  }

  // --- Substrate: visual-state ---
  if (path === "/api/substrate/visual-state") {
    if (method === "GET") return json({ ok: true, state: {} });
    if (method === "POST" || method === "PUT") {
      const body = await request.json().catch(() => ({}));
      return json({ ok: true, state: body || {} });
    }
  }

  // --- Substrate: remote chat groups / compute envs / messages ---
  // Main Cloud owner sees all chats & group chats.
  // Remote participants (scope=remote / X-Ataverse-Remote-Role: participant) only see
  // direct chats and group chats they are a participant of.
  const isRemoteParticipantScope = (req, u) => {
    const scope = (u.searchParams.get("scope") || req.headers.get("x-ataverse-remote-role") || "").toLowerCase();
    return scope === "remote" || scope === "participant";
  };
  const groupMatchesParticipant = (g, pEmail, pWorker) => {
    if (!g || typeof g !== "object") return false;
    const norm = (v) => String(v || "").trim().toLowerCase();
    const targetEmail = norm(pEmail);
    const targetWorker = norm(pWorker);
    const listFields = [
      g.participant_emails,
      g.participantEmails,
      g.members,
      g.participants,
      g.worker_ids,
      g.workerIds,
      g.member_worker_ids,
      g.memberWorkerIds,
    ];
    for (const arr of listFields) {
      if (!Array.isArray(arr)) continue;
      for (const item of arr) {
        if (typeof item === "string") {
          const val = norm(item);
          if ((targetEmail && val === targetEmail) || (targetWorker && val === targetWorker)) return true;
        } else if (item && typeof item === "object") {
          const ie = norm(item.email || item.user_email);
          const iw = norm(item.workerId || item.worker_id || item.id);
          if ((targetEmail && ie === targetEmail) || (targetWorker && iw === targetWorker)) return true;
        }
      }
    }
    if (targetWorker && norm(g.worker_id || g.workerId) === targetWorker) return true;
    if (targetEmail && norm(g.email || g.participant_email) === targetEmail) return true;
    return false;
  };

  if (method === "GET" && path === "/api/substrate/remote-chat-groups") {
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 100, 1), 500);
    const allGroups = asArray(await sbRestSafe(cfg, sbRest, `atax_remote_chat_groups?limit=${limit}`, []));
    if (isRemoteParticipantScope(request, url)) {
      const pEmail = url.searchParams.get("participantEmail") || request.headers.get("x-ataverse-participant-email") || "";
      const pWorker = url.searchParams.get("participantWorkerId") || url.searchParams.get("workerId") || request.headers.get("x-ataverse-worker-id") || "";
      const groups = (pEmail || pWorker)
        ? allGroups.filter((g) => groupMatchesParticipant(g, pEmail, pWorker))
        : [];
      return json({ groups, visibilityScope: "remote_participant" });
    }
    return json({ groups: allGroups, visibilityScope: "main_cloud_owner" });
  }

  if (method === "GET" && path === "/api/substrate/remote-compute-environments") {
    const shouldProbe = url.searchParams.get("probe") !== "0";
    const workers = await listAtaverseRemotes({ cfg, sbRest, probe: shouldProbe });
    return json({ workers, onlineCount: workers.filter((w) => w.online).length, probed: shouldProbe });
  }

  if (method === "GET" && path === "/api/substrate/remote-worker-messages") {
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 4, 1), 200);
    const groupId = url.searchParams.get("groupId") || "";
    const workerId = url.searchParams.get("workerId") || "";
    let q = `atax_remote_messages?limit=${limit}`;
    if (groupId) q += `&group_id=eq.${encodeURIComponent(groupId)}`;
    else if (workerId) q += `&worker_id=eq.${encodeURIComponent(workerId)}`;
    let messages = await sbRestSafe(cfg, sbRest, q, null);
    if (!Array.isArray(messages)) {
      messages = await sbRestSafe(cfg, sbRest, `atax_remote_messages?limit=${limit}`, []);
    }
    let out = asArray(messages);
    if (isRemoteParticipantScope(request, url)) {
      const pEmail = (url.searchParams.get("participantEmail") || request.headers.get("x-ataverse-participant-email") || "").trim().toLowerCase();
      const pWorker = (url.searchParams.get("participantWorkerId") || workerId || request.headers.get("x-ataverse-worker-id") || "").trim().toLowerCase();
      const allGroups = asArray(await sbRestSafe(cfg, sbRest, "atax_remote_chat_groups?limit=200", []));
      const allowedGroupIds = new Set(
        allGroups.filter((g) => groupMatchesParticipant(g, pEmail, pWorker)).map((g) => String(g.id || g.group_id || ""))
      );
      out = out.filter((m) => {
        if (!m || typeof m !== "object") return false;
        const gid = String(m.group_id || m.groupId || "");
        if (gid) return allowedGroupIds.has(gid);
        const mw = String(m.worker_id || m.workerId || "").trim().toLowerCase();
        const se = String(m.sender_email || m.senderEmail || "").trim().toLowerCase();
        const re = String(m.recipient_email || m.recipientEmail || "").trim().toLowerCase();
        return (pWorker && mw === pWorker) || (pEmail && (se === pEmail || re === pEmail));
      });
      return json({ messages: out, visibilityScope: "remote_participant" });
    }
    return json({ messages: out, visibilityScope: "main_cloud_owner" });
  }

  // --- Substrate: NEURA Brains, Visions/Goals & Systems ---
  if ((path === "/api/substrate/brains" || path === "/api/brains") && method === "GET") {
    const rows = asArray(await sbRestSafe(cfg, sbRest, "atax_brains?limit=100", []));
    const brains = rows.map((r, i) => normalizeBrainRecord(r, `brain-${i}`));
    return json({ ok: true, brains, items: brains });
  }

  if ((path === "/api/substrate/brains" || path === "/api/brains") && method === "POST") {
    const body = await request.json().catch(() => ({}));
    const id = body.id || `brain_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
    const record = normalizeBrainRecord({ ...body, id, created_at: nowIso, updated_at: nowIso }, id);
    const inserted = await sbRestSafe(cfg, sbRest, "atax_brains", null, {
      method: "POST",
      body: { id: record.id, name: record.name, kind: record.kind, description: record.description, created_at: nowIso, updated_at: nowIso },
      prefer: "return=representation",
    });
    const brain = Array.isArray(inserted) && inserted[0] ? normalizeBrainRecord(inserted[0], id) : record;
    return json({ ok: true, brain }, 201);
  }

  const brainMatch = path.match(/^\/api\/(?:substrate\/)?brains\/([^/]+)$/);
  if (brainMatch) {
    const brainId = decodeSeg(brainMatch[1]);
    if (method === "GET") {
      const rows = asArray(await sbRestSafe(cfg, sbRest, `atax_brains?id=eq.${encodeURIComponent(brainId)}&limit=1`, []));
      const brain = normalizeBrainRecord(rows[0] || { id: brainId }, brainId);
      return json({ ok: true, brain });
    }
    if (method === "PUT" || method === "PATCH") {
      const body = await request.json().catch(() => ({}));
      const brain = normalizeBrainRecord({ ...body, id: brainId, updated_at: nowIso }, brainId);
      return json({ ok: true, brain });
    }
    if (method === "DELETE") {
      await sbRestSafe(cfg, sbRest, `atax_brains?id=eq.${encodeURIComponent(brainId)}`, null, { method: "DELETE" });
      return json({ ok: true, id: brainId });
    }
  }

  if (method === "GET" && (path === "/api/substrate/visions-goals" || path === "/api/substrate/visions" || path === "/api/substrate/goals")) {
    const [visions, goals, edges] = await Promise.all([
      sbRestSafe(cfg, sbRest, "atax_visions?limit=200", []),
      sbRestSafe(cfg, sbRest, "atax_goals?limit=200", []),
      sbRestSafe(cfg, sbRest, "atax_vision_edges?limit=500", []),
    ]);
    return json({ ok: true, visions: asArray(visions), goals: asArray(goals), edges: asArray(edges), items: [] });
  }

  if (method === "GET" && path === "/api/substrate/systems") {
    const systems = asArray(await sbRestSafe(cfg, sbRest, "atax_systems?limit=100", []));
    return json({ ok: true, systems, items: systems });
  }

  // --- Substrate: Neura / Intelligence Router ---
  if (method === "GET" && path === "/api/substrate/intelligence-models") {
    const models = asArray(await sbRestSafe(cfg, sbRest, "atax_intelligence_models?limit=200", []));
    return json({ models, notWorkingAccounts: [] });
  }

  if (method === "POST" && path === "/api/substrate/intelligence-models/profile") {
    const body = await request.json().catch(() => ({}));
    return json({ ok: true, profile: body || {} });
  }

  if (method === "POST" && path === "/api/substrate/intelligence-models/refresh") {
    const models = asArray(await sbRestSafe(cfg, sbRest, "atax_intelligence_models?limit=200", []));
    const providers = new Set(models.map((m) => m && (m.provider || m.provider_id || m.providerId)).filter(Boolean));
    return json({
      ok: true,
      models,
      modelsSeen: models.length,
      providersProbed: providers.size,
      notWorkingAccounts: [],
    });
  }

  if (method === "POST" && path === "/api/substrate/intelligence-models/readiness-test") {
    const models = asArray(await sbRestSafe(cfg, sbRest, "atax_intelligence_models?limit=200", []));
    return json({
      ok: true,
      readyCount: 0,
      unavailableCount: 0,
      totalTested: models.length,
      notWorkingAccounts: [],
    });
  }

  // --- Agora approvals (includes ATAVERSE remote device approval requests) ---
  if (method === "GET" && path === "/api/agora/approvals") {
    const statusFilter = url.searchParams.get("status") || "";
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 15, 1), 100);
    const q = statusFilter
      ? `agora_approval_requests?status=eq.${encodeURIComponent(statusFilter)}&order=created_at.desc&limit=${limit}`
      : `agora_approval_requests?order=created_at.desc&limit=${limit}`;
    const rq = statusFilter
      ? `${APPROVALS_TABLE}?status=eq.${encodeURIComponent(statusFilter)}&order=created_at.desc&limit=${limit}`
      : `${APPROVALS_TABLE}?order=created_at.desc&limit=${limit}`;
    const [agoraRows, remoteRows] = await Promise.all([
      sbRestSafe(cfg, sbRest, q, []),
      sbRestSafe(cfg, sbRest, rq, []),
    ]);
    const mappedRemotes = asArray(remoteRows).map((r) => mapApprovalToAgoraItem(r, nowIso));
    const approvals = [...mappedRemotes, ...asArray(agoraRows)].sort(
      (a, b) => Date.parse(b.created_at || 0) - Date.parse(a.created_at || 0)
    );
    return json({ ok: true, approvals });
  }

  const agoraDecMatch = path.match(/^\/api\/agora\/approvals\/([^/]+)\/(confirm|reject)$/);
  if (agoraDecMatch && method === "POST") {
    const id = decodeSeg(agoraDecMatch[1]);
    const decision = agoraDecMatch[2];
    const body = await request.json().catch(() => ({}));
    if (id.startsWith("req_")) {
      const nextStatus = decision === "confirm" ? "approved" : "denied";
      const rows = await sbRestSafe(cfg, sbRest, `${APPROVALS_TABLE}?request_id=eq.${encodeURIComponent(id)}`, null, {
        method: "PATCH",
        body: {
          status: nextStatus,
          approved_scopes: nextStatus === "approved"
            ? ["mcp:read", "mcp:execute", "mcp:direct", "agora:participant", "device:control"]
            : [],
          decided_by: body.decided_by || "ataverse-owner",
          decision_note: body.note || body.decision_note || "",
          updated_at: nowIso,
        },
        prefer: "return=representation",
      });
      const updated = Array.isArray(rows) && rows[0] ? mapApprovalToAgoraItem(rows[0], nowIso) : { id, status: nextStatus, updated_at: nowIso };
      return json({ ok: true, approval: updated });
    }
    const nextStatus = decision === "confirm" ? "executed" : "rejected";
    const rows = await sbRestSafe(cfg, sbRest, `agora_approval_requests?id=eq.${encodeURIComponent(id)}`, null, {
      method: "PATCH",
      body: { status: nextStatus, decision_at: nowIso },
      prefer: "return=representation",
    });
    const approval = Array.isArray(rows) && rows[0] ? rows[0] : { id, status: nextStatus, decision_at: nowIso };
    return json({ ok: true, approval });
  }

  // --- Hydra topology & mutations ---
  if (method === "GET" && path === "/api/hydra/topology") {
    const [foldersRaw, shardsRaw, lanesRaw] = await Promise.all([
      sbRestSafe(cfg, sbRest, "hydra_folders?limit=200", []),
      sbRestSafe(cfg, sbRest, "hydra_shards?limit=500", []),
      sbRestSafe(cfg, sbRest, "hydra_lanes?limit=200", []),
    ]);
    const folders = asArray(foldersRaw);
    const shards = asArray(shardsRaw);
    const lanes = asArray(lanesRaw);
    const totalHeads = folders.reduce((acc, f) => acc + (Array.isArray(f.heads) ? f.heads.length : 0), lanes.length);
    return json({
      ok: true,
      topology: {
        architecture: "folder_head_shard",
        ownerId: "ataverse-owner",
        folders,
        shards,
        recommendations: [],
        summary: {
          totalFolders: folders.length,
          totalHeads,
          totalShards: shards.length,
          staleOrFailedHeads: 0,
          diversificationWarnings: 0,
          pendingRecommendations: 0,
        },
      },
    });
  }

  if (path.startsWith("/api/hydra/") && (method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE")) {
    const body = method === "DELETE" ? {} : await request.json().catch(() => ({}));
    return json({ ok: true, path, result: body || {} });
  }

  // --- Ferna (Furnaces) ---
  if (method === "GET" && path === "/api/ferna/overview") {
    const [furnacesRaw, shardsRaw] = await Promise.all([
      sbRestSafe(cfg, sbRest, "ferna_furnaces?limit=100", []),
      sbRestSafe(cfg, sbRest, "ferna_shards?limit=500", []),
    ]);
    const shards = asArray(shardsRaw);
    const shardsByFurnace = new Map();
    for (const s of shards) {
      const fid = s && (s.furnace_id || s.furnaceId);
      if (!fid) continue;
      if (!shardsByFurnace.has(fid)) shardsByFurnace.set(fid, []);
      shardsByFurnace.get(fid).push(s);
    }
    const furnaces = asArray(furnacesRaw).map((f) => ({
      ...f,
      shards: Array.isArray(f.shards) ? f.shards : (shardsByFurnace.get(f.id) || []),
    }));
    const activeShards = shards.filter(isHealthyShard).length;
    return json({
      element: "ferna",
      unitName: "Furnace",
      fmrlPolicy: { mode: "cloud_first", enabled: true },
      furnaces,
      accounts: [],
      summary: {
        furnaceCount: furnaces.length,
        totalShards: shards.length,
        activeShards,
        connectedAccounts: 0,
        healthyShards: activeShards,
        byCategory: { ci: 0, container: 0, worker: 0 },
        usagePercent: 0,
        usageState: shards.length > 0 ? "measured" : "unavailable",
        availableAccountCount: 0,
      },
      fetchedAt: nowIso,
    });
  }

  const fernaActMatch = path.match(/^\/api\/ferna\/furnaces\/([^/]+)\/activity$/);
  if (method === "GET" && fernaActMatch) {
    const furnaceId = decodeSeg(fernaActMatch[1]);
    const rows = asArray(await sbRestSafe(cfg, sbRest, `ferna_furnaces?id=eq.${encodeURIComponent(furnaceId)}&limit=1`, []));
    const shards = asArray(await sbRestSafe(cfg, sbRest, `ferna_shards?furnace_id=eq.${encodeURIComponent(furnaceId)}&limit=200`, []));
    const f = rows[0] || {};
    return json({
      furnaceId,
      furnaceName: f.name || furnaceId,
      furnaceSlug: f.slug || furnaceId,
      status: f.status || "idle",
      loadedRepo: { url: f.repo_url || "", branch: f.branch || "main" },
      shardCount: shards.length,
      events: [],
      fetchedAt: nowIso,
    });
  }

  if (path.startsWith("/api/ferna/") && (method === "POST" || method === "PATCH" || method === "DELETE")) {
    const body = method === "DELETE" ? {} : await request.json().catch(() => ({}));
    return json({ ok: true, path, result: body || {}, fetchedAt: nowIso });
  }

  // --- Terra (Burrows / Deployments) ---
  if (method === "GET" && path === "/api/terra/overview") {
    const [burrowsRaw, shardsRaw, linksRaw] = await Promise.all([
      sbRestSafe(cfg, sbRest, "terra_burrows?limit=100", []),
      sbRestSafe(cfg, sbRest, "terra_shards?limit=500", []),
      sbRestSafe(cfg, sbRest, "terra_burrow_capabilities?limit=500", []),
    ]);
    const shards = asArray(shardsRaw);
    const links = asArray(linksRaw);
    const shardsByBurrow = new Map();
    for (const s of shards) {
      const bid = s && (s.burrow_id || s.burrowId);
      if (!bid) continue;
      if (!shardsByBurrow.has(bid)) shardsByBurrow.set(bid, []);
      shardsByBurrow.get(bid).push(s);
    }
    const capsByBurrow = new Map();
    for (const l of links) {
      const bid = l && (l.burrow_id || l.burrowId);
      if (!bid) continue;
      if (!capsByBurrow.has(bid)) capsByBurrow.set(bid, []);
      capsByBurrow.get(bid).push(l);
    }
    const burrows = asArray(burrowsRaw).map((b) => {
      const burrowShards = Array.isArray(b.shards) ? b.shards : (shardsByBurrow.get(b.id) || []);
      const linkedCapabilities = Array.isArray(b.linkedCapabilities)
        ? b.linkedCapabilities
        : (Array.isArray(b.capabilities) ? b.capabilities : (capsByBurrow.get(b.id) || []));
      const baseUsage = calculateBurrowUsage(burrowShards);
      const usage = b.usage && typeof b.usage === "object"
        ? {
            ...baseUsage,
            ...b.usage,
            activeShards: Math.max(0, Number(b.usage.activeShards ?? baseUsage.activeShards) || 0),
          }
        : baseUsage;
      return {
        ...b,
        shards: burrowShards,
        linkedCapabilities,
        capabilities: linkedCapabilities,
        usage,
      };
    });
    const activeShards = shards.filter(isHealthyShard).length;
    const anyMeasured = burrows.some((b) => b.usage && b.usage.usageState === "measured");
    return json({
      element: "terra",
      unitName: "Burrow",
      burrows,
      accounts: [],
      summary: {
        burrowCount: burrows.length,
        linkedCapabilityCount: links.length,
        totalShards: shards.length,
        activeShards,
        connectedAccounts: 0,
        healthyShards: activeShards,
        byCategory: { edge: 0, hosting: 0, container: 0, worker: 0 },
        usagePercent: 0,
        usageState: anyMeasured ? "measured" : "unavailable",
        availableAccountCount: 0,
      },
      fetchedAt: nowIso,
    });
  }

  if (path.startsWith("/api/terra/") && (method === "POST" || method === "PATCH" || method === "DELETE")) {
    const body = method === "DELETE" ? {} : await request.json().catch(() => ({}));
    return json({ ok: true, path, result: body || {}, fetchedAt: nowIso });
  }

  // --- Settings: accounts / providers / credentials ---
  if (method === "GET" && path === "/api/settings/status") {
    return json({ ok: true, supabaseConfigured: Boolean(cfg.supabaseConfigured), fetchedAt: nowIso });
  }

  if (method === "GET" && (path === "/api/settings/capabilities/overview" || path === "/api/settings/providers")) {
    return json({ ok: true, accounts: [] });
  }

  if (path.startsWith("/api/settings/providers")) {
    const body = method === "DELETE" || method === "GET" ? {} : await request.json().catch(() => ({}));
    return json({ ok: true, account: body || null, accounts: [] });
  }

  if (method === "GET" && path === "/api/settings/credentials/export") {
    return json({
      schemaVersion: "atax-credentials.v1",
      exportedAt: nowIso,
      credentials: [],
      skippedWithoutSecret: [],
    });
  }

  if (method === "POST" && path === "/api/settings/credentials/import") {
    return json({ ok: true, added: 0, skippedExisting: 0, invalid: 0 });
  }

  // --- Settings: local-workers pairing & tokens (backed by ataverse_remote_approvals + ATAVERSE remotes only) ---
  if (method === "GET" && path === "/api/local-workers/enroll/pending") {
    const pendingRows = asArray(
      await sbRestSafe(cfg, sbRest, `${APPROVALS_TABLE}?status=eq.pending&order=created_at.desc&limit=100`, [])
    );
    const enrollments = pendingRows.map((r) => mapApprovalToEnrollment(r, nowIso));
    return json({ ok: true, count: enrollments.length, enrollments, requests: pendingRows });
  }

  if (method === "POST" && (path === "/api/local-workers/enroll/approve" || path === "/api/local-workers/enroll/deny")) {
    const body = await request.json().catch(() => ({}));
    const requestId = String(body.request_id || body.requestId || body.sessionId || body.userCode || body.id || "").trim();
    const isApprove = path.endsWith("/approve");
    const status = isApprove ? "approved" : "denied";
    let updated = null;
    if (requestId) {
      const rows = await sbRestSafe(cfg, sbRest, `${APPROVALS_TABLE}?request_id=eq.${encodeURIComponent(requestId)}`, null, {
        method: "PATCH",
        body: {
          status,
          approved_scopes: isApprove
            ? (Array.isArray(body.approved_scopes) && body.approved_scopes.length > 0
                ? body.approved_scopes
                : ["mcp:read", "mcp:execute", "mcp:direct", "agora:participant", "device:control"])
            : [],
          decided_by: body.decided_by || "ataverse-owner",
          decision_note: body.decision_note || "",
          updated_at: nowIso,
        },
        prefer: "return=representation",
      });
      updated = Array.isArray(rows) && rows[0] ? rows[0] : null;
    }
    return json({
      ok: true,
      requestId: requestId || null,
      status,
      workerId: (updated && updated.device_label) || body.workerId || requestId || "remote",
      request: updated,
    });
  }

  if (method === "GET" && path === "/api/local-workers/tokens") {
    const [workers, approvedRows] = await Promise.all([
      listAtaverseRemotes({ cfg, sbRest }),
      sbRestSafe(cfg, sbRest, `${APPROVALS_TABLE}?status=eq.approved&order=updated_at.desc&limit=100`, []),
    ]);
    const byId = new Map();
    for (const w of workers) {
      byId.set(w.workerId, {
        tokenId: w.token_id || null,
        workerId: w.workerId,
        platform: w.platform || null,
        deviceName: w.hostname || w.name || w.workerId,
        approvedBy: w.approved_by || null,
        revokedAt: w.revoked_at || null,
        createdAt: w.created_at || null,
        lastUsedAt: w.lastHeartbeatAt || null,
        online: w.online,
        status: w.status,
        lastHeartbeatAt: w.lastHeartbeatAt || null,
        hostname: w.hostname || null,
        arch: w.arch || null,
      });
    }
    for (const r of asArray(approvedRows)) {
      const wid = r.device_label || r.request_id;
      if (!wid) continue;
      if (byId.has(wid)) {
        const cur = byId.get(wid);
        if (!cur.tokenId) cur.tokenId = r.request_id;
        if (!cur.approvedBy) cur.approvedBy = r.decided_by || "ataverse-owner";
        continue;
      }
      const lowerLabel = String(r.device_label || "").toLowerCase();
      const matched = Array.from(byId.values()).find((w) => {
        const wp = String(w.platform || "").toLowerCase();
        return (lowerLabel.includes("macos") && (wp === "macos" || wp === "darwin")) ||
               (lowerLabel.includes("linux") && wp === "linux");
      });
      if (matched) {
        if (!matched.tokenId) matched.tokenId = r.request_id;
        if (!matched.approvedBy) matched.approvedBy = r.decided_by || "ataverse-owner";
        continue;
      }
      byId.set(wid, {
        tokenId: r.request_id,
        workerId: wid,
        platform: r.platform || "desktop",
        deviceName: r.device_label || r.email || wid,
        approvedBy: r.decided_by || "ataverse-owner",
        revokedAt: null,
        createdAt: r.created_at || null,
        lastUsedAt: r.updated_at || null,
        online: false,
        status: "offline",
        lastHeartbeatAt: null,
        hostname: r.device_label || wid,
        arch: null,
      });
    }
    const pairedDevices = Array.from(byId.values());
    return json({ ok: true, tokens: pairedDevices, pairedDevices });
  }

  if (method === "POST" && (path === "/api/local-workers/tokens/revoke" || path === "/api/local-workers/workers/remove")) {
    const body = await request.json().catch(() => ({}));
    const workerId = String(body.workerId || body.worker_id || "").trim();
    const requestId = String(body.request_id || body.requestId || body.tokenId || "").trim();
    if (workerId) {
      directRemoteRegistry.delete(workerId);
      await sbRestSafe(cfg, sbRest, `atax_local_workers?worker_id=eq.${encodeURIComponent(workerId)}`, null, {
        method: "PATCH",
        body: { status: "offline", connection_state: "disconnected", updated_at: nowIso },
      });
    }
    if (requestId) {
      await sbRestSafe(cfg, sbRest, `${APPROVALS_TABLE}?request_id=eq.${encodeURIComponent(requestId)}`, null, {
        method: "PATCH",
        body: { status: "revoked", approved_scopes: [], updated_at: nowIso },
      });
    }
    return json({ ok: true, workerId: workerId || null, requestId: requestId || null });
  }

  // --- Settings: domain-space atax-github-account ---
  if (path === "/api/domain-space/atax-github-account") {
    if (method === "POST") {
      const body = await request.json().catch(() => ({}));
      if (body.clear) {
        return json({
          ok: true,
          account: {
            configured: false,
            alias: null,
            owner: null,
            skillsOnlyRepo: "atax-skills-capabilities",
            capabilitiesRepo: "atax-capabilities",
            updatedAt: nowIso,
          },
        });
      }
      return json({
        ok: true,
        account: {
          configured: Boolean(body.alias && body.owner),
          alias: body.alias || null,
          owner: body.owner || null,
          skillsOnlyRepo: body.skillsOnlyRepo || "atax-skills-capabilities",
          capabilitiesRepo: body.capabilitiesRepo || "atax-capabilities",
          updatedAt: nowIso,
        },
      });
    }
    return json({
      ok: true,
      account: {
        configured: false,
        alias: null,
        owner: null,
        skillsOnlyRepo: "atax-skills-capabilities",
        capabilitiesRepo: "atax-capabilities",
        updatedAt: null,
      },
    });
  }

  // --- Domain-space fallback (prevents NEURA HTTP 404 banners) ---
  if (path.startsWith("/api/domain-space/")) {
    return json({ ok: true, path, items: [], data: {} });
  }

  // --- Event-Driven ATAVERSE Remote Lifecycle (startup once, shutdown once, isolated status process) ---
  if (
    method === "POST" &&
    (path === "/api/remote/unregister" || path === "/v1/remote/unregister" || path === "/api/remote/status" || path === "/v1/remote/status")
  ) {
    const body = await request.json().catch(() => ({}));
    const workerId = String(body.workerId || body.worker_id || body.deviceId || "").trim();
    if (!workerId) {
      return json({ ok: false, error: "workerId is required" }, 400);
    }
    const event = String(body.event || (path.endsWith("/unregister") ? "shutdown" : "status_change")).trim().toLowerCase();
    const nextStatus = String(body.status || (event === "shutdown" || path.endsWith("/unregister") ? "offline" : "online")).trim().toLowerCase();
    const isOnline = nextStatus !== "offline" && nextStatus !== "disconnected" && nextStatus !== "stopped";
    const existingRows = asArray(
      await sbRestSafe(cfg, sbRest, `atax_local_workers?worker_id=eq.${encodeURIComponent(workerId)}&limit=1`, [])
    );
    const existingRow = existingRows[0] || null;
    const prevReg = directRemoteRegistry.get(workerId) || null;
    const nextMeta = {
      ...(existingRow?.metadata && typeof existingRow.metadata === "object" ? existingRow.metadata : {}),
      ...(prevReg?.metadata && typeof prevReg.metadata === "object" ? prevReg.metadata : {}),
      ...(body.metadata && typeof body.metadata === "object" ? body.metadata : {}),
      product: "ataverse",
      lastLifecycleEvent: event,
      lastLifecycleEventAt: nowIso,
      statusServicePid: body.statusServicePid ?? existingRow?.metadata?.statusServicePid ?? null,
      workerPid: body.workerPid ?? existingRow?.metadata?.workerPid ?? null,
      workerProcessAlive: body.workerProcessAlive ?? isOnline,
      ...(body.reason ? { lastStatusReason: String(body.reason) } : {}),
    };
    if (prevReg) {
      prevReg.online = isOnline;
      prevReg.status = nextStatus;
      prevReg.metadata = nextMeta;
      directRemoteRegistry.set(workerId, prevReg);
    } else if (existingRow) {
      directRemoteRegistry.set(workerId, {
        ...existingRow,
        workerId,
        online: isOnline,
        status: nextStatus,
        metadata: nextMeta,
      });
    }
    const patchBody = {
      status: nextStatus,
      updated_at: nowIso,
      ...(isOnline ? { last_heartbeat_at: nowIso } : {}),
      metadata: nextMeta,
    };
    let persisted = false;
    if (existingRow) {
      const patched = await sbRestSafe(cfg, sbRest, `atax_local_workers?worker_id=eq.${encodeURIComponent(workerId)}`, null, {
        method: "PATCH",
        prefer: "return=representation",
        body: patchBody,
      });
      persisted = Array.isArray(patched) && patched.length > 0;
    } else {
      const inserted = await sbRestSafe(cfg, sbRest, "atax_local_workers", null, {
        method: "POST",
        prefer: "return=representation",
        body: {
          worker_id: workerId,
          platform: String(body.platform || "linux").toLowerCase(),
          hostname: body.hostname || workerId,
          capabilities: ["ataverse-remote", "ataverse.remote.direct-mcp.v1", "power:shutdown"],
          ...patchBody,
        },
      });
      persisted = Array.isArray(inserted) && inserted.length > 0;
    }
    return json({
      ok: true,
      workerId,
      event,
      status: nextStatus,
      online: isOnline,
      persisted,
      statusMode: "event_driven_on_demand_ping",
      updatedAt: nowIso,
    });
  }

  if (
    method === "POST" &&
    (path === "/api/remote/register" || path === "/v1/remote/register" || path === "/api/local-workers/heartbeat")
  ) {
    const body = await request.json().catch(() => ({}));
    const workerId = String(body.workerId || body.worker_id || body.deviceId || "").trim();
    if (!workerId) {
      return json({ ok: false, error: "workerId is required" }, 400);
    }
    const directEndpointUrl =
      typeof (body.directEndpointUrl || body.direct_endpoint_url || body.endpointUrl) === "string"
        ? String(body.directEndpointUrl || body.direct_endpoint_url || body.endpointUrl).trim()
        : null;
    const directWsUrl =
      typeof (body.directWsUrl || body.direct_ws_url) === "string"
        ? String(body.directWsUrl || body.direct_ws_url).trim()
        : null;
    const statusEndpointUrl =
      typeof (body.statusEndpointUrl || body.status_endpoint_url) === "string"
        ? String(body.statusEndpointUrl || body.status_endpoint_url).trim()
        : null;
    const lifecycleEvent = String(body.event || "startup").trim().toLowerCase();
    const requestedStatus = String(body.status || (lifecycleEvent === "shutdown" ? "offline" : "online")).trim().toLowerCase();
    const isOnline = requestedStatus !== "offline" && requestedStatus !== "disconnected" && requestedStatus !== "stopped";

    // Preserve any queued pendingCommands already stored on this worker
    const existingRows = asArray(
      await sbRestSafe(cfg, sbRest, `atax_local_workers?worker_id=eq.${encodeURIComponent(workerId)}&limit=1`, [])
    );
    const existingRow = existingRows[0] || null;
    const prevReg = directRemoteRegistry.get(workerId) || null;
    const existingCommands = asArray(
      existingRow?.metadata?.pendingCommands || prevReg?.metadata?.pendingCommands || []
    );

    const entry = {
      workerId,
      platform: String(body.platform || existingRow?.platform || "linux").toLowerCase(),
      hostname: body.hostname || body.deviceLabel || existingRow?.hostname || workerId,
      arch: body.arch || existingRow?.metadata?.arch || null,
      appVersion: body.appVersion || body.version || "1.1.0",
      runtime: body.runtime || "ataverse-blood",
      directEndpointUrl,
      directWsUrl,
      localWorkflowExecution: body.localWorkflowExecution !== false,
      bypassesSupabaseLedger: true,
      capabilities: body.capabilities || {
        computerControl: true,
        uiAutomation: true,
        localWorkflowEngine: true,
        localMcpServer: true,
        powerControl: true,
        karmaLanguages: ["blood", "javascript", "python", "shell"],
      },
      statusEndpointUrl,
      status: requestedStatus,
      online: isOnline,
      lastHeartbeatAt: nowIso,
    };
    entry.metadata = {
      ...(existingRow?.metadata && typeof existingRow.metadata === "object" ? existingRow.metadata : {}),
      ...(body.metadata && typeof body.metadata === "object" ? body.metadata : {}),
      product: "ataverse",
      runtime: entry.runtime,
      arch: entry.arch,
      appVersion: entry.appVersion,
      directEndpointUrl,
      directWsUrl,
      statusEndpointUrl,
      statusMode: "event_driven_on_demand_ping",
      lastLifecycleEvent: lifecycleEvent,
      lastLifecycleEventAt: nowIso,
      statusServicePid: body.statusServicePid ?? null,
      workerPid: body.workerPid ?? null,
      workerProcessAlive: body.workerProcessAlive ?? isOnline,
      protocolVersions: ["ataverse.remote.direct-mcp.v1"],
      pendingCommands: existingCommands,
    };
    directRemoteRegistry.set(workerId, entry);

    const corePatch = {
      status: requestedStatus,
      last_heartbeat_at: nowIso,
      updated_at: nowIso,
      platform: entry.platform,
      hostname: entry.hostname,
      capabilities: ["ataverse-remote", "ataverse.remote.direct-mcp.v1", "power:shutdown"],
      metadata: entry.metadata,
    };
    let persisted = false;
    if (existingRow) {
      const patched = await sbRestSafe(cfg, sbRest, `atax_local_workers?worker_id=eq.${encodeURIComponent(workerId)}`, null, {
        method: "PATCH",
        prefer: "return=representation",
        body: corePatch,
      });
      persisted = Array.isArray(patched) && patched.length > 0;
    } else {
      const inserted = await sbRestSafe(cfg, sbRest, "atax_local_workers", null, {
        method: "POST",
        prefer: "return=representation",
        body: { worker_id: workerId, ...corePatch },
      });
      persisted = Array.isArray(inserted) && inserted.length > 0;
    }
    const pendingCommands = existingCommands.filter((c) => c && c.status === "pending");
    return json({
      ok: true,
      protocol: "ataverse.remote.direct-mcp.v1",
      persisted,
      worker: entry,
      pendingCommands,
      directConnectAvailable: Boolean(directEndpointUrl || directWsUrl),
    });
  }

  if (
    method === "POST" &&
    (path === "/api/remote/power" || path === "/v1/remote/power" || path === "/api/remote/shutdown" || path === "/v1/remote/shutdown")
  ) {
    const body = await request.json().catch(() => ({}));
    const action = String(body.action || (path.endsWith("/shutdown") ? "shutdown" : "shutdown")).trim().toLowerCase();
    const result = await queueRemotePowerAction({
      cfg,
      sbRest,
      workerId: body.workerId || body.worker_id || "",
      workerIds: Array.isArray(body.workerIds || body.worker_ids) ? (body.workerIds || body.worker_ids) : [],
      allOnline: Boolean(body.allOnline || body.all_online),
      action,
      delaySeconds: body.delaySeconds ?? body.delay_seconds ?? 0,
      reason: body.reason || "",
      requestedBy: body.requestedBy || "ataverse-owner",
    });
    return json(result, result.ok ? 200 : 400);
  }

  if (method === "POST" && (path === "/api/remote/commands/ack" || path === "/v1/remote/commands/ack")) {
    const body = await request.json().catch(() => ({}));
    const workerId = String(body.workerId || body.worker_id || "").trim();
    const commandId = String(body.commandId || body.command_id || "").trim();
    const status = String(body.status || "completed").trim().toLowerCase();
    const detail = String(body.detail || "");
    if (!workerId || !commandId) {
      return json({ ok: false, error: "workerId and commandId are required" }, 400);
    }
    const existingRows = asArray(
      await sbRestSafe(cfg, sbRest, `atax_local_workers?worker_id=eq.${encodeURIComponent(workerId)}&limit=1`, [])
    );
    const existingRow = existingRows[0] || null;
    const prevReg = directRemoteRegistry.get(workerId) || null;
    const cmds = asArray(existingRow?.metadata?.pendingCommands || prevReg?.metadata?.pendingCommands || []);
    let matched = null;
    const updatedCmds = cmds.map((c) => {
      if (c && c.id === commandId) {
        matched = { ...c, status, detail, ackedAt: nowIso };
        return matched;
      }
      return c;
    });
    const nextMeta = {
      ...(existingRow?.metadata || prevReg?.metadata || { product: "ataverse" }),
      pendingCommands: updatedCmds.slice(-20),
    };
    const isShuttingDown = matched && matched.action === "shutdown" && (status === "executing" || status === "completed");
    if (prevReg) {
      prevReg.metadata = nextMeta;
      if (isShuttingDown) {
        prevReg.online = false;
        prevReg.status = "offline";
      }
      directRemoteRegistry.set(workerId, prevReg);
    }
    if (existingRow) {
      await sbRestSafe(cfg, sbRest, `atax_local_workers?worker_id=eq.${encodeURIComponent(workerId)}`, null, {
        method: "PATCH",
        body: {
          ...(isShuttingDown ? { status: "offline" } : {}),
          updated_at: nowIso,
          metadata: nextMeta,
        },
      });
    }
    return json({ ok: true, workerId, commandId, status, command: matched });
  }

  if (method === "GET" && (path === "/api/remote/commands" || path === "/v1/remote/commands")) {
    const workerFilter = url.searchParams.get("workerId") || url.searchParams.get("worker_id") || "";
    const remotes = await listAtaverseRemotes({ cfg, sbRest });
    const commands = [];
    for (const r of remotes) {
      if (workerFilter && r.workerId !== workerFilter) continue;
      for (const c of asArray(r.metadata?.pendingCommands)) {
        commands.push({ ...c, workerId: r.workerId, platform: r.platform, workerOnline: r.online });
      }
    }
    return json({ ok: true, count: commands.length, commands });
  }

  if (method === "POST" && (path === "/api/remote/direct-connect/verify" || path === "/v1/remote/direct-connect/verify")) {
    const body = await request.json().catch(() => ({}));
    const token = String(body.sessionToken || body.token || "").trim();
    const result = await verifyDirectSessionToken(cfg.passkeySecret || cfg.supabaseSecretKey, token);
    return json({ ok: result.valid, protocol: "ataverse.remote.direct-mcp.v1", ...result }, result.valid ? 200 : 401);
  }

  const directGetMatch = path.match(/^\/(?:api|v1)\/remote\/direct-connect\/([^/]+)$/);
  if (
    (method === "POST" &&
      (path === "/api/remote/direct-connect" ||
        path === "/v1/remote/direct-connect" ||
        path === "/api/local-workers/direct-session")) ||
    (method === "GET" && (path === "/api/remote/direct-connect" || path === "/v1/remote/direct-connect" || Boolean(directGetMatch)))
  ) {
    const body = method === "POST" ? await request.json().catch(() => ({})) : {};
    const requestedWorkerId =
      (directGetMatch && decodeSeg(directGetMatch[1])) ||
      url.searchParams.get("workerId") ||
      body.workerId ||
      body.worker_id ||
      "";
    const ataverseWorkers = await listAtaverseRemotes({ cfg, sbRest });
    const allRemotes = ataverseWorkers.map((w) => ({
      workerId: w.workerId,
      platform: w.platform || null,
      hostname: w.hostname || w.name || w.workerId,
      arch: w.arch || null,
      online: w.online,
      status: w.status,
      lastHeartbeatAt: w.lastHeartbeatAt || null,
      directEndpointUrl: w.direct_endpoint_url || w.directEndpointUrl || null,
      directWsUrl: w.direct_ws_url || w.directWsUrl || null,
      localWorkflowExecution: true,
      bypassesSupabaseLedger: true,
      capabilities: w.capabilities || {
        computerControl: true,
        uiAutomation: true,
        localWorkflowEngine: true,
        localMcpServer: true,
      },
    }));
    if (method === "GET" && !requestedWorkerId) {
      return json({
        ok: true,
        protocol: "ataverse.remote.direct-mcp.v1",
        remotes: allRemotes,
        onlineCount: allRemotes.filter((r) => r.online).length,
        fetchedAt: nowIso,
      });
    }
    const target = requestedWorkerId
      ? allRemotes.find((r) => r.workerId === requestedWorkerId)
      : allRemotes.find((r) => r.online);
    if (!target) {
      return json(
        {
          ok: false,
          error: requestedWorkerId ? `Remote worker ${requestedWorkerId} not found` : "No online ATAVERSE Remote available",
          availableWorkers: allRemotes.map((r) => r.workerId),
        },
        404
      );
    }
    if (!target.online) {
      return json({ ok: false, error: `Remote worker ${target.workerId} is offline`, worker: target }, 503);
    }
    const liveProbe = await probeRemoteWorker(target);
    if (liveProbe.probed && !liveProbe.reachable) {
      await probeAtaverseRemotes({ cfg, sbRest, workers: ataverseWorkers, workerIds: [target.workerId] });
      return json(
        { ok: false, error: `Remote worker ${target.workerId} failed on-demand liveness ping`, probe: liveProbe, worker: { ...target, online: false, status: "offline" } },
        503
      );
    }
    const ttlSeconds = Math.min(Math.max(Number(body.ttlSeconds || 900) || 900, 30), 3600);
    const issuedAtMs = Date.now();
    const expiresAtMs = issuedAtMs + ttlSeconds * 1000;
    const sessionId = `dmcp_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const scopes = Array.isArray(body.scopes) && body.scopes.length > 0
      ? body.scopes
      : ["mcp:direct", "workflow:local", "device:control", "automation:execute"];
    const tokenPayload = {
      sid: sessionId,
      wid: target.workerId,
      cid: String(body.clientId || body.client_id || "mcp-client"),
      scopes,
      mode: "on_device_direct",
      iat: issuedAtMs,
      exp: expiresAtMs,
    };
    const sessionToken = await signDirectSessionToken(cfg.passkeySecret || cfg.supabaseSecretKey, tokenPayload);
    const transport = target.directEndpointUrl
      ? (target.directEndpointUrl.includes(".trycloudflare.com") ? "direct_tunnel" : "direct_http")
      : target.directWsUrl
      ? "direct_ws"
      : "unregistered_direct_endpoint";
    const directEndpoint = target.directEndpointUrl || target.directWsUrl || null;
    return json({
      ok: true,
      protocol: "ataverse.remote.direct-mcp.v1",
      sessionId,
      workerId: target.workerId,
      platform: target.platform,
      hostname: target.hostname,
      transport,
      directProxy: false,
      cloudInDataPath: false,
      directConnectAvailable: Boolean(directEndpoint),
      directEndpoint,
      directEndpointUrl: target.directEndpointUrl,
      directWsUrl: target.directWsUrl,
      executionMode: "on_device_direct",
      bypassesSupabaseLedger: true,
      capabilities: target.capabilities,
      scopes,
      sessionToken,
      issuedAt: new Date(issuedAtMs).toISOString(),
      expiresAt: new Date(expiresAtMs).toISOString(),
      verifyUrl: `${url.origin}/api/remote/direct-connect/verify`,
    });
  }

  // --- ATAVERSE Remote Downloads & Release Manifest ---
  if (method === "GET" && (
    path === "/api/remote/downloads" ||
    path === "/api/ataverse-remote/version" ||
    path === "/api/ataverse-remote/latest" ||
    path === "/api/ataverse-remote/manifest" ||
    path.startsWith("/api/ataverse-remote/download/")
  )) {
    const supportedPlatforms = ["macos", "linux", "android", "ios"];
    const normalizePlatform = (raw) => {
      const p = String(raw || "").trim().toLowerCase();
      if (p === "darwin" || p === "osx" || p === "mac" || p === "macos") return "macos";
      if (p === "win32" || p === "windows" || p === "win") return "windows";
      return p;
    };
    const rows = asArray(await sbRestSafe(cfg, sbRest, "atax_remote_releases?order=created_at.desc&limit=50", []));
    const normalizeRelease = (r) => {
      if (!r || typeof r !== "object") return null;
      const platform = normalizePlatform(r.platform || r.os || "");
      const rawUrl = r.download_url || r.downloadUrl || r.asset_url || r.assetUrl || r.url || "";
      const downloadUrl = typeof rawUrl === "string" && rawUrl.startsWith("https://") ? rawUrl : null;
      return {
        platform,
        version: r.version || r.tag || null,
        filename: r.filename || r.asset_name || r.assetName || null,
        sha256: r.sha256 || r.checksum || null,
        sizeBytes: Number.isFinite(Number(r.size_bytes ?? r.sizeBytes)) ? Number(r.size_bytes ?? r.sizeBytes) : null,
        downloadUrl,
        publishedAt: r.published_at || r.publishedAt || r.created_at || null,
      };
    };
    const releases = rows.map(normalizeRelease).filter((r) => r && supportedPlatforms.includes(r.platform));
    const platforms = {};
    for (const p of supportedPlatforms) {
      const match = releases.find((r) => r.platform === p && r.downloadUrl);
      platforms[p] = match
        ? {
            available: true,
            status: "available",
            version: match.version,
            filename: match.filename,
            sha256: match.sha256,
            sizeBytes: match.sizeBytes,
            downloadUrl: match.downloadUrl,
            endpoint: `/api/ataverse-remote/download/${p}`,
            publishedAt: match.publishedAt,
          }
        : {
            available: false,
            status: "unavailable",
            reason: "no_release_artifact_published",
            version: null,
            downloadUrl: null,
            endpoint: `/api/ataverse-remote/download/${p}`,
          };
    }

    if (path === "/api/remote/downloads") {
      const latestAvailable = releases.find((r) => r.downloadUrl) || null;
      const catalogMeta = {
        macos: {
          title: "ATAVERSE Remote for macOS",
          badge: "App Bundle .zip",
          subtitle: "Shared Blood backend + ATAVERSE React UI with on-device workflows, computer control & direct MCP",
          repository: "dinilsdesktopapps/apps",
          portalUrl: "https://github.com/dinilsdesktopapps/apps",
          releasesUrl: "https://github.com/dinilsdesktopapps/apps/releases",
          manifestUrl: "https://raw.githubusercontent.com/dinilsdesktopapps/apps/main/ataverse-macos-latest.json",
          cliCommand: null,
          steps: [
            "Download and unzip ATAVERSE-Remote-macOS-x86_64.zip",
            "Move ATAVERSE Remote.app to Applications and open",
            "Send approval request to ATAVERSE Cloud and enable direct MCP + on-device workflows",
          ],
        },
        linux: {
          title: "ATAVERSE Remote for Linux",
          badge: "Tarball + CLI",
          subtitle: "Shared Blood backend + ATAVERSE React UI with on-device workflows, computer control & direct MCP",
          repository: "dinilsdesktopapps/apps",
          portalUrl: "https://github.com/dinilsdesktopapps/apps",
          releasesUrl: "https://github.com/dinilsdesktopapps/apps/releases",
          manifestUrl: "https://raw.githubusercontent.com/dinilsdesktopapps/apps/main/ataverse-linux-latest.json",
          cliCommand: `curl -fsSL ${url.origin}/install.sh | sh`,
          steps: [
            "Run the install command in your terminal",
            "Send approval request to ATAVERSE Cloud from the shared ATAVERSE UI",
            "Run workflows directly on-device and accept direct MCP client connections",
          ],
        },
        android: {
          title: "ATAVERSE Remote for Android",
          badge: "APK",
          subtitle: "Shared Blood backend + ATAVERSE React UI with on-device workflows, device automation & direct MCP",
          repository: "dinilsmobileapps/apps",
          portalUrl: "https://github.com/dinilsmobileapps/apps",
          releasesUrl: "https://github.com/dinilsmobileapps/apps/releases",
          manifestUrl: "https://raw.githubusercontent.com/dinilsmobileapps/apps/main/ataverse-android-latest.json",
          cliCommand: null,
          steps: [
            "Download the ATAVERSE Remote APK on your Android device",
            "Allow installs from your browser when prompted",
            "Open ATAVERSE Remote, send approval request to ATAVERSE Cloud, and enable on-device execution",
          ],
        },
        ios: {
          title: "ATAVERSE Remote for iOS",
          badge: "IPA",
          subtitle: "Shared Blood backend + ATAVERSE React UI with on-device workflows & direct MCP (unsigned IPA)",
          repository: "dinilsmobileapps/apps",
          portalUrl: "https://github.com/dinilsmobileapps/apps",
          releasesUrl: "https://github.com/dinilsmobileapps/apps/releases",
          manifestUrl: "https://raw.githubusercontent.com/dinilsmobileapps/apps/main/ataverse-ios-latest.json",
          cliCommand: null,
          steps: [
            "Download the ATAVERSE Remote unsigned IPA package",
            "Sign and install with AltStore, Sideloadly, or Xcode",
            "Open ATAVERSE Remote and send approval request to ATAVERSE Cloud",
          ],
        },
      };
      const downloads = supportedPlatforms.map((p) => {
        const entry = platforms[p];
        const meta = catalogMeta[p];
        return {
          id: p,
          platform: p,
          title: meta.title,
          badge: meta.badge,
          subtitle: meta.subtitle,
          filename: entry.filename || null,
          downloadUrl: entry.downloadUrl || null,
          fallbackDownloadUrl: entry.available ? entry.endpoint : null,
          fallbackFilename: entry.filename || null,
          repository: meta.repository,
          portalUrl: meta.portalUrl,
          releasesUrl: meta.releasesUrl,
          manifestUrl: meta.manifestUrl,
          version: entry.version || null,
          sha256: entry.sha256 || null,
          sizeBytes: entry.sizeBytes ?? null,
          available: Boolean(entry.available),
          cliCommand: meta.cliCommand,
          steps: meta.steps,
        };
      });
      return json({
        ok: true,
        repository: "dinilsdesktopapps/apps",
        releasesUrl: "https://github.com/dinilsdesktopapps/apps/releases",
        mobileRepository: "dinilsmobileapps/apps",
        mobilePortalUrl: "https://github.com/dinilsmobileapps/apps",
        mobileReleasesUrl: "https://github.com/dinilsmobileapps/apps/releases",
        latestVersion: latestAvailable ? latestAvailable.version : null,
        publishedAt: latestAvailable ? latestAvailable.publishedAt : null,
        serverUrl: url.origin,
        downloads,
        platforms,
        fetchedAt: nowIso,
      });
    }

    if (path.startsWith("/api/ataverse-remote/download/")) {
      const rawPlat = decodeSeg(path.slice("/api/ataverse-remote/download/".length));
      const plat = normalizePlatform(rawPlat);
      if (!supportedPlatforms.includes(plat)) {
        return json({ ok: false, error: "Unsupported platform", platform: rawPlat, supported: supportedPlatforms }, 400);
      }
      const entry = platforms[plat];
      if (entry.available && entry.downloadUrl) {
        return Response.redirect(entry.downloadUrl, 302);
      }
      return json(
        {
          ok: false,
          available: false,
          status: "unavailable",
          reason: "no_release_artifact_published",
          platform: plat,
          message: `No published ATAVERSE Remote artifact is available for ${plat} yet.`,
          fetchedAt: nowIso,
        },
        404
      );
    }

    const latestAvailable = releases.find((r) => r.downloadUrl) || null;
    return json({
      ok: true,
      available: Boolean(latestAvailable),
      status: latestAvailable ? "available" : "unavailable",
      reason: latestAvailable ? null : "no_release_artifact_published",
      version: latestAvailable ? latestAvailable.version : null,
      latest: latestAvailable,
      platforms,
      releases,
      fetchedAt: nowIso,
    });
  }

  return null;
}
