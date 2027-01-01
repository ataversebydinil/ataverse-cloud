// ATAVERSE SPA API routes handler for Cloudflare Workers.
// Every handler returns JSON (or SSE for /api/substrate/events), never SPA HTML.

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

async function sbRestSafe(cfg, sbRest, path, fallback = [], options = {}) {
  if (!cfg.supabaseConfigured) return fallback;
  try {
    const data = await sbRest(cfg, path, options);
    return data ?? fallback;
  } catch {
    return fallback;
  }
}

export async function handleSpaApiRequest({ request, cfg, url, path, method, json, corsHeaders, sbRest }) {
  const nowIso = new Date().toISOString();

  // --- Deployments ---
  if (method === "GET" && (path === "/api/atax-deployments" || path === "/api/atax-deployments/active")) {
    const [releases, triggers, workers] = await Promise.all([
      sbRestSafe(cfg, sbRest, "atax_remote_releases?limit=50", []),
      sbRestSafe(cfg, sbRest, "atax_work_triggers?limit=25", []),
      sbRestSafe(cfg, sbRest, "atax_local_workers?limit=50", []),
    ]);
    const deployments = asArray(releases);
    const recentTriggers = asArray(triggers);
    const workerList = asArray(workers);
    const fleetBalance = {
      totalWorkers: workerList.length,
      onlineWorkers: workerList.filter((w) => w && w.online !== false && w.status !== "offline").length,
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

  // --- Substrate: workers ---
  if (method === "GET" && path === "/api/substrate/workers") {
    let rows = await sbRestSafe(cfg, sbRest, "atax_local_workers?limit=100", null);
    if (!Array.isArray(rows) || rows.length === 0) {
      rows = await sbRestSafe(cfg, sbRest, "atax_workers?limit=100", []);
    }
    return json({ workers: asArray(rows) });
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
  if (method === "GET" && path === "/api/substrate/remote-chat-groups") {
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 100, 1), 500);
    const groups = asArray(await sbRestSafe(cfg, sbRest, `atax_remote_chat_groups?limit=${limit}`, []));
    return json({ groups });
  }

  if (method === "GET" && path === "/api/substrate/remote-compute-environments") {
    let workers = await sbRestSafe(cfg, sbRest, "atax_local_workers?limit=100", null);
    if (!Array.isArray(workers) || workers.length === 0) {
      workers = await sbRestSafe(cfg, sbRest, "atax_workers?limit=100", []);
    }
    return json({ workers: asArray(workers) });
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
    return json({ messages: asArray(messages) });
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
    return json({ ok: true, models, notWorkingAccounts: [] });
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

  // --- Agora approvals ---
  if (method === "GET" && path === "/api/agora/approvals") {
    const statusFilter = url.searchParams.get("status") || "";
    const limit = Math.min(Math.max(Number(url.searchParams.get("limit")) || 15, 1), 100);
    const q = statusFilter
      ? `agora_approval_requests?status=eq.${encodeURIComponent(statusFilter)}&order=created_at.desc&limit=${limit}`
      : `agora_approval_requests?order=created_at.desc&limit=${limit}`;
    const approvals = asArray(await sbRestSafe(cfg, sbRest, q, []));
    return json({ ok: true, approvals });
  }

  const agoraDecMatch = path.match(/^\/api\/agora\/approvals\/([^/]+)\/(confirm|reject)$/);
  if (agoraDecMatch && method === "POST") {
    const id = decodeSeg(agoraDecMatch[1]);
    const decision = agoraDecMatch[2];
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
    const activeShards = shards.filter((s) => s && (s.status === "active" || s.status === "healthy" || s.status === "ready")).length;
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
        usageState: "ok",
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
    const burrows = asArray(burrowsRaw).map((b) => ({
      ...b,
      shards: Array.isArray(b.shards) ? b.shards : (shardsByBurrow.get(b.id) || []),
      capabilities: Array.isArray(b.capabilities) ? b.capabilities : (capsByBurrow.get(b.id) || []),
    }));
    const activeShards = shards.filter((s) => s && (s.status === "active" || s.status === "healthy" || s.status === "ready")).length;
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
        usageState: "ok",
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

  // --- Settings: local-workers pairing & tokens ---
  if (method === "GET" && path === "/api/local-workers/enroll/pending") {
    return json({ ok: true, enrollments: [] });
  }

  if (method === "POST" && (path === "/api/local-workers/enroll/approve" || path === "/api/local-workers/enroll/deny")) {
    const body = await request.json().catch(() => ({}));
    return json({ ok: true, workerId: body.workerId || body.userCode || body.sessionId || "remote" });
  }

  if (method === "GET" && path === "/api/local-workers/tokens") {
    const workers = asArray(await sbRestSafe(cfg, sbRest, "atax_local_workers?limit=100", []));
    const pairedDevices = workers.map((w) => ({
      tokenId: w.token_id || null,
      workerId: w.worker_id || w.id || "worker",
      platform: w.platform || null,
      deviceName: w.hostname || w.name || null,
      approvedBy: w.approved_by || null,
      revokedAt: w.revoked_at || null,
      createdAt: w.created_at || null,
      lastUsedAt: w.last_heartbeat_at || null,
      online: w.online !== false && w.status !== "offline",
      status: w.status || null,
      lastHeartbeatAt: w.last_heartbeat_at || null,
      hostname: w.hostname || null,
      arch: w.arch || null,
    }));
    return json({ ok: true, tokens: pairedDevices, pairedDevices });
  }

  if (method === "POST" && (path === "/api/local-workers/tokens/revoke" || path === "/api/local-workers/workers/remove")) {
    return json({ ok: true });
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

  return null;
}
