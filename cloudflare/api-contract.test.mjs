import assert from "node:assert/strict";
import test from "node:test";
import { handleSpaApiRequest } from "./api-routes.mjs";
import worker from "./worker.mjs";

function makeJson() {
  return (data, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
}

function makeCors() {
  return (headers = {}) => ({ ...headers });
}

async function callRoute(path, { method = "GET", body = null, sbRest = async () => [] } = {}) {
  const url = new URL(`https://ataverse.todadjp.workers.dev${path}`);
  const request = new Request(url.toString(), {
    method,
    headers: body ? { "content-type": "application/json" } : {},
    body: body ? JSON.stringify(body) : null,
  });
  const res = await handleSpaApiRequest({
    request,
    cfg: { supabaseConfigured: true },
    url,
    path: url.pathname,
    method,
    json: makeJson(),
    corsHeaders: makeCors(),
    sbRest,
  });
  assert.ok(res, `Expected non-null response for ${method} ${path}`);
  assert.notEqual(res.status, 404, `Expected non-404 for ${method} ${path}`);
  const ct = res.headers.get("content-type") || "";
  assert.match(ct, /application\/json/, `Expected JSON content-type for ${method} ${path}, got ${ct}`);
  return res.json();
}

test("TERRA overview empty state sets summary.usageState = unavailable", async () => {
  const data = await callRoute("/api/terra/overview");
  assert.equal(data.element, "terra");
  assert.ok(Array.isArray(data.burrows));
  assert.equal(data.summary.usageState, "unavailable");
});

test("TERRA overview synthetic burrow returns usage.activeShards and linkedCapabilities", async () => {
  const sbRest = async (_cfg, path) => {
    if (path.startsWith("terra_burrows")) return [{ id: "b1", name: "Demo Burrow" }];
    if (path.startsWith("terra_shards")) {
      return [
        { id: "s1", burrow_id: "b1", status: "active", requests_last_24h: 120 },
        { id: "s2", burrow_id: "b1", status: "offline" },
      ];
    }
    if (path.startsWith("terra_burrow_capabilities")) {
      return [{ id: "c1", burrow_id: "b1", slug: "demo-cap" }];
    }
    return [];
  };
  const data = await callRoute("/api/terra/overview", { sbRest });
  assert.equal(data.burrows.length, 1);
  assert.equal(data.burrows[0].usage.activeShards, 1);
  assert.equal(data.burrows[0].usage.totalShards, 2);
  assert.equal(data.burrows[0].usage.usageState, "measured");
  assert.equal(data.burrows[0].linkedCapabilities.length, 1);
  assert.equal(data.summary.usageState, "measured");
});

test("NEURA brains, visions-goals, systems, and domain-space fallback return non-404 JSON", async () => {
  const brains = await callRoute("/api/substrate/brains");
  assert.equal(brains.ok, true);
  assert.ok(Array.isArray(brains.brains));

  const rootBrains = await callRoute("/api/brains");
  assert.equal(rootBrains.ok, true);

  const vg = await callRoute("/api/substrate/visions-goals");
  assert.equal(vg.ok, true);
  assert.ok(Array.isArray(vg.visions));
  assert.ok(Array.isArray(vg.goals));

  const systems = await callRoute("/api/substrate/systems");
  assert.equal(systems.ok, true);
  assert.ok(Array.isArray(systems.systems));

  const ds = await callRoute("/api/domain-space/neura-constellation");
  assert.equal(ds.ok, true);
});

test("Intelligence models refresh returns modelsSeen and providersProbed", async () => {
  const sbRest = async (_cfg, path) => {
    if (path.startsWith("atax_intelligence_models")) {
      return [
        { id: "m1", provider: "google" },
        { id: "m2", provider: "google" },
        { id: "m3", provider: "anthropic" },
      ];
    }
    return [];
  };
  const data = await callRoute("/api/substrate/intelligence-models/refresh", { method: "POST", sbRest });
  assert.equal(data.ok, true);
  assert.equal(data.modelsSeen, 3);
  assert.equal(data.providersProbed, 2);
});

const SAMPLE_RELEASES = [
  {
    platform: "darwin",
    version: "1.3.0",
    filename: "ATAX-Remote-macOS-universal.zip",
    sha256: "abc123",
    download_url: "https://github.com/dinilsdesktopapps/apps/releases/download/macos-v1.3.0/ATAX-Remote-macOS-universal.zip",
    published_at: "2026-12-27T09:26:23Z",
  },
  {
    platform: "linux",
    version: "2.0.0",
    filename: "atax-remote-linux.tar.gz",
    sha256: "def456",
    download_url: "https://github.com/dinilsdesktopapps/apps/releases/download/linux-v2.0.0/atax-remote-linux.tar.gz",
    published_at: "2026-12-27T09:38:21Z",
  },
  {
    platform: "android",
    version: "1.4.0",
    filename: "atax-remote-android-v1.4.0.apk",
    sha256: "ghi789",
    download_url: "https://github.com/dinilsmobileapps/apps/releases/download/v1.4.0/atax-remote-android-v1.4.0.apk",
    published_at: "2026-12-27T09:16:04Z",
  },
  {
    platform: "ios",
    version: "1.0.26",
    filename: "AtaxRemoteiOS-1.0.26-b26-unsigned.ipa",
    sha256: "jkl012",
    download_url: "https://github.com/dinilsmobileapps/apps/releases/download/ios-v1.0.26-b26/AtaxRemoteiOS-1.0.26-b26-unsigned.ipa",
    published_at: "2026-12-27T08:55:05Z",
  },
];

test("Remote downloads maps darwin->macos, serves all 4 platforms, and redirects download/darwin", async () => {
  const sbRest = async (_cfg, path) => (path.startsWith("atax_remote_releases") ? SAMPLE_RELEASES : []);

  const latest = await callRoute("/api/ataverse-remote/latest", { sbRest });
  assert.equal(latest.ok, true);
  assert.equal(latest.available, true);
  assert.equal(latest.platforms.macos.available, true);
  assert.equal(latest.platforms.macos.version, "1.3.0");
  assert.equal(latest.platforms.linux.available, true);
  assert.equal(latest.platforms.android.available, true);
  assert.equal(latest.platforms.ios.available, true);

  const catalog = await callRoute("/api/remote/downloads", { sbRest });
  assert.equal(catalog.ok, true);
  assert.equal(catalog.downloads.length, 4);
  const macEntry = catalog.downloads.find((d) => d.platform === "macos");
  assert.ok(macEntry);
  assert.equal(macEntry.available, true);
  assert.match(macEntry.downloadUrl, /ATAX-Remote-macOS-universal\.zip$/);

  for (const plat of ["darwin", "macos"]) {
    const url = new URL(`https://ataverse.todadjp.workers.dev/api/ataverse-remote/download/${plat}`);
    const res = await handleSpaApiRequest({
      request: new Request(url.toString()),
      cfg: { supabaseConfigured: true },
      url,
      path: url.pathname,
      method: "GET",
      json: makeJson(),
      corsHeaders: makeCors(),
      sbRest,
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), SAMPLE_RELEASES[0].download_url);
  }
});

test("Worker serves robots.txt/favicon.ico/install.sh non-SPA, 404s unknown routes, and preserves SPA deep links", async () => {
  const env = {
    ASSETS: {
      async fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/index.html") {
          return new Response("<!doctype html><html><body>SPA</body></html>", {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          });
        }
        return new Response("Not Found", { status: 404 });
      },
    },
  };

  const robots = await worker.fetch(new Request("https://ataverse.todadjp.workers.dev/robots.txt"), env);
  assert.equal(robots.status, 200);
  assert.match(robots.headers.get("content-type") || "", /text\/plain/);
  assert.match(await robots.text(), /User-agent:/);

  const favicon = await worker.fetch(new Request("https://ataverse.todadjp.workers.dev/favicon.ico"), env);
  assert.equal(favicon.status, 200);
  assert.match(favicon.headers.get("content-type") || "", /image\/svg\+xml/);

  const installSh = await worker.fetch(new Request("https://ataverse.todadjp.workers.dev/install.sh"), env);
  assert.equal(installSh.status, 200);
  assert.match(installSh.headers.get("content-type") || "", /shellscript/);
  assert.match(await installSh.text(), /#!\/usr\/bin\/env sh/);

  const unknown = await worker.fetch(new Request("https://ataverse.todadjp.workers.dev/nonexistent-route-404"), env);
  assert.equal(unknown.status, 404);
  assert.doesNotMatch(unknown.headers.get("content-type") || "", /text\/html/);

  const deepLink = await worker.fetch(new Request("https://ataverse.todadjp.workers.dev/?tab=terra"), env);
  assert.equal(deepLink.status, 200);
  assert.match(deepLink.headers.get("content-type") || "", /text\/html/);
});

test("Worker exposes domain, main_url, mcp_domain, and mcp_url on health, settings/status, well-known, and /mcp", async () => {
  const env = {};

  const healthRes = await worker.fetch(new Request("https://ataverse.todadjp.workers.dev/health"), env);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.domain, "ataverse.todadjp.workers.dev");
  assert.equal(health.main_url, "https://ataverse.todadjp.workers.dev");
  assert.equal(health.mcp_domain, "ataverse.todadjp.workers.dev");
  assert.equal(health.mcp_url, "https://ataverse.todadjp.workers.dev/mcp");
  assert.equal(health.urls.main, "https://ataverse.todadjp.workers.dev");
  assert.equal(health.urls.mcp, "https://ataverse.todadjp.workers.dev/mcp");

  const statusRes = await worker.fetch(new Request("https://ataverse.todadjp.workers.dev/api/settings/status"), env);
  assert.equal(statusRes.status, 200);
  const status = await statusRes.json();
  assert.equal(status.domain, "ataverse.todadjp.workers.dev");
  assert.equal(status.mainUrl, "https://ataverse.todadjp.workers.dev");
  assert.equal(status.mcpDomain, "ataverse.todadjp.workers.dev");
  assert.equal(status.mcpUrl, "https://ataverse.todadjp.workers.dev/mcp");
  assert.equal(status.backend.mcpUrl, "https://ataverse.todadjp.workers.dev/mcp");

  const prRes = await worker.fetch(
    new Request("https://ataverse.todadjp.workers.dev/.well-known/oauth-protected-resource"),
    env
  );
  assert.equal(prRes.status, 200);
  const pr = await prRes.json();
  assert.equal(pr.resource, "https://ataverse.todadjp.workers.dev/mcp");
  assert.equal(pr.domain, "ataverse.todadjp.workers.dev");
  assert.equal(pr.main_url, "https://ataverse.todadjp.workers.dev");
  assert.equal(pr.mcp_domain, "ataverse.todadjp.workers.dev");
  assert.equal(pr.mcp_url, "https://ataverse.todadjp.workers.dev/mcp");

  const asRes = await worker.fetch(
    new Request("https://ataverse.todadjp.workers.dev/.well-known/oauth-authorization-server"),
    env
  );
  assert.equal(asRes.status, 200);
  const asMeta = await asRes.json();
  assert.match(asMeta.issuer, /\/auth\/v1$/);
  assert.match(asMeta.authorization_endpoint, /\/oauth\/authorize$/);

  const mcpGetRes = await worker.fetch(new Request("https://ataverse.todadjp.workers.dev/mcp"), env);
  assert.equal(mcpGetRes.status, 200);
  const mcpGet = await mcpGetRes.json();
  assert.equal(mcpGet.ok, true);
  assert.equal(mcpGet.domain, "ataverse.todadjp.workers.dev");
  assert.equal(mcpGet.main_url, "https://ataverse.todadjp.workers.dev");
  assert.equal(mcpGet.mcp_domain, "ataverse.todadjp.workers.dev");
  assert.equal(mcpGet.mcp_url, "https://ataverse.todadjp.workers.dev/mcp");

  const mcpInitRes = await worker.fetch(
    new Request("https://ataverse.todadjp.workers.dev/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    }),
    env
  );
  assert.equal(mcpInitRes.status, 200);
  const mcpInit = await mcpInitRes.json();
  assert.equal(mcpInit.result.serverInfo.name, "ataverse-cloud");
  assert.equal(mcpInit.result.mcp_url, "https://ataverse.todadjp.workers.dev/mcp");

  const mcpCallRes = await worker.fetch(
    new Request("https://ataverse.todadjp.workers.dev/mcp", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ataverse_workflow", arguments: { operation: "operations.list" } } }),
    }),
    env
  );
  assert.equal(mcpCallRes.status, 200);
  const mcpCall = await mcpCallRes.json();
  assert.equal(mcpCall.result.structuredContent.ok, true);
  assert.equal(mcpCall.result.structuredContent.architecture, "atax-workflow-first-v1");
});

test("Worker honors ATAVERSE_DOMAIN, ATAVERSE_MAIN_URL, ATAVERSE_MCP_DOMAIN, and ATAVERSE_MCP_URL env overrides", async () => {
  const customEnv = {
    ATAVERSE_DOMAIN: "ataverse.example.com",
    ATAVERSE_MAIN_URL: "https://ataverse.example.com",
    ATAVERSE_MCP_DOMAIN: "mcp.ataverse.example.com",
    ATAVERSE_MCP_URL: "https://mcp.ataverse.example.com/mcp",
  };
  const healthRes = await worker.fetch(new Request("https://ataverse.todadjp.workers.dev/health"), customEnv);
  assert.equal(healthRes.status, 200);
  const health = await healthRes.json();
  assert.equal(health.domain, "ataverse.example.com");
  assert.equal(health.main_url, "https://ataverse.example.com");
  assert.equal(health.mcp_domain, "mcp.ataverse.example.com");
  assert.equal(health.mcp_url, "https://mcp.ataverse.example.com/mcp");

  const prRes = await worker.fetch(
    new Request("https://ataverse.todadjp.workers.dev/.well-known/oauth-protected-resource"),
    customEnv
  );
  const pr = await prRes.json();
  assert.equal(pr.resource, "https://mcp.ataverse.example.com/mcp");
  assert.equal(pr.mcp_domain, "mcp.ataverse.example.com");
});


test("Remotes list excludes ATAX-only workers and uses event-driven status (no heartbeat polling TTL)", async () => {
  const nowIso = new Date().toISOString();
  const olderStartupIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
  const sbRest = async (_cfg, path) => {
    if (path.startsWith("atax_local_workers")) {
      return [
        {
          worker_id: "A33f-legacy-api22",
          hostname: "A33f",
          platform: "android",
          status: "idle",
          last_heartbeat_at: nowIso,
          capabilities: ["android", "atax-workflow-execution-v1"],
          metadata: { protocolVersions: ["atax-workflow-execution-v1"] },
        },
        {
          worker_id: "ataverse-shutdown-mac",
          hostname: "Mac mini (shutdown)",
          platform: "macos",
          status: "offline",
          last_heartbeat_at: olderStartupIso,
          capabilities: ["ataverse-remote", "ataverse.remote.direct-mcp.v1"],
          metadata: { product: "ataverse", lastLifecycleEvent: "shutdown" },
        },
        {
          worker_id: "ataverse-live-mac",
          hostname: "Mac mini (live, zero polling)",
          platform: "macos",
          status: "online",
          last_heartbeat_at: olderStartupIso,
          capabilities: ["ataverse-remote", "ataverse.remote.direct-mcp.v1"],
          metadata: { product: "ataverse", lastLifecycleEvent: "startup" },
        },
      ];
    }
    return [];
  };

  const data = await callRoute("/api/substrate/workers", { sbRest });
  assert.equal(data.workers.length, 2);
  assert.equal(data.onlineCount, 1);
  assert.equal(data.statusMode, "event_driven_on_demand_ping");
  assert.equal(data.workers.some((w) => w.workerId === "A33f-legacy-api22"), false);
  const off = data.workers.find((w) => w.workerId === "ataverse-shutdown-mac");
  const live = data.workers.find((w) => w.workerId === "ataverse-live-mac");
  assert.equal(off.online, false);
  assert.equal(off.status, "offline");
  assert.equal(live.online, true);
  assert.equal(live.status, "online");
});

test("Pending Mac mini remote approval surfaces in enroll/pending and agora/approvals and can be approved", async () => {
  const approvals = [
    {
      request_id: "req_macmini_test_1",
      google_sub: "owner@example.com",
      email: "owner@example.com",
      display_name: "Owner",
      device_label: "ataverse-remote-macOS",
      platform: "desktop",
      requested_scopes: ["mcp:read", "mcp:execute", "mcp:direct", "device:control"],
      approved_scopes: [],
      status: "pending",
      created_at: new Date().toISOString(),
    },
  ];
  const sbRest = async (_cfg, path, opts = {}) => {
    if (path.startsWith("ataverse_remote_approvals")) {
      if (opts.method === "PATCH") {
        approvals[0] = { ...approvals[0], ...opts.body };
        return [approvals[0]];
      }
      if (path.includes("status=eq.pending")) {
        return approvals.filter((r) => r.status === "pending");
      }
      return approvals;
    }
    return [];
  };

  const pending = await callRoute("/api/local-workers/enroll/pending", { sbRest });
  assert.equal(pending.ok, true);
  assert.equal(pending.enrollments.length, 1);
  assert.equal(pending.enrollments[0].request_id, "req_macmini_test_1");
  assert.equal(pending.enrollments[0].deviceName, "ataverse-remote-macOS");

  const agora = await callRoute("/api/agora/approvals", { sbRest });
  assert.equal(agora.ok, true);
  assert.equal(agora.approvals.some((a) => a.id === "req_macmini_test_1"), true);

  const approved = await callRoute("/api/local-workers/enroll/approve", {
    method: "POST",
    body: { requestId: "req_macmini_test_1" },
    sbRest,
  });
  assert.equal(approved.ok, true);
  assert.equal(approved.status, "approved");
  assert.equal(approvals[0].status, "approved");
});

test("MCP workflow covers compose, compose_from_intent, nodes filter, search, suggest_handle, inspect, checkpoint, rerun, cancel, and fragments", async () => {
  const rpc = async (tool, args) => {
    const res = await worker.fetch(
      new Request("https://ataverse.todadjp.workers.dev/mcp", {
        method: "POST",
        headers: { "content-type": "application/json", "x-ataverse-owner-id": "test-owner-full" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: tool, arguments: args } }),
      }),
      {}
    );
    assert.equal(res.status, 200);
    return (await res.json()).result.structuredContent;
  };

  const ferna = await rpc("ataverse_workflow_nodes", { category: "ferna" });
  assert.equal(ferna.nodes.length, 1);
  assert.equal(ferna.nodes[0].category, "ferna");

  const explicit = await rpc("ataverse_workflow", {
    operation: "compose",
    input: {
      name: "explicit-smoke",
      nodes: [
        { id: "n1", nodeKind: "hydra.storage", config: { operation: "read" } },
        { id: "n2", nodeKind: "neura.working_brain", config: { operation: "summarise" } },
      ],
      edges: [{ from: "n1", to: "n2" }],
    },
  });
  assert.equal(explicit.ok, true);
  assert.equal(explicit.mode, "explicit_graph");
  assert.equal(explicit.definition.name, "explicit-smoke");
  assert.equal(explicit.definition.nodes[0].category, "hydra");

  const intent = await rpc("ataverse_workflow", {
    operation: "compose_from_intent",
    input: { intent: "Read project files from storage, run a remote build job, and summarize results" },
  });
  assert.equal(intent.ok, true);
  assert.equal(intent.definition.nodes.some((n) => n.category === "hydra"), true);
  assert.equal(intent.definition.nodes.some((n) => n.category === "ferna"), true);

  const saved = await rpc("ataverse_workflow", {
    operation: "save",
    input: { name: "explicit-smoke", definition: explicit.definition },
  });
  assert.equal(saved.ok, true);
  assert.equal(saved.revision, 1);

  const edited = await rpc("ataverse_workflow", {
    operation: "edit",
    input: { workflow_id: saved.workflowId, name: "explicit-smoke-v2", definition: explicit.definition },
  });
  assert.equal(edited.revision, 2);

  const found = await rpc("ataverse_workflow", { operation: "search", input: { query: "explicit-smoke" } });
  assert.equal(found.ok, true);
  assert.equal(found.count >= 1, true);

  const suggest = await rpc("ataverse_workflow", {
    operation: "suggest_handle",
    input: { workflow_id: saved.workflowId, node_id: "n1" },
  });
  assert.equal(suggest.ok, true);
  assert.ok(suggest.catalogSuggestions.length > 0);

  const wfInspect = await rpc("ataverse_workflow", { operation: "inspect", input: { workflow_id: saved.workflowId } });
  assert.equal(wfInspect.ok, true);
  assert.equal(wfInspect.workflow.workflowId, saved.workflowId);

  const run1 = await rpc("ataverse_workflow", { operation: "execute", input: { workflow_id: saved.workflowId } });
  assert.equal(run1.ok, true);

  const cp = await rpc("ataverse_workflow", { operation: "checkpoint", input: { run_id: run1.runId } });
  assert.equal(cp.ok, true);
  assert.equal(cp.checkpointCount, 2);

  const rerun = await rpc("ataverse_workflow", { operation: "rerun", input: { run_id: run1.runId } });
  assert.equal(rerun.ok, true);
  assert.equal(rerun.parentRunId, run1.runId);

  const cancelled = await rpc("ataverse_workflow", { operation: "cancel", input: { run_id: rerun.runId } });
  assert.equal(cancelled.ok, true);
  assert.equal(cancelled.status, "cancelled");

  const run2 = await rpc("ataverse_workflow", { operation: "execute", input: { workflow_id: "wf_other_2", definition: explicit.definition } });
  assert.equal(run2.ok, true);

  const mined = await rpc("ataverse_workflow", { operation: "fragments.discover", input: { window_days: 30 } });
  assert.equal(mined.ok, true);
  assert.equal(mined.count >= 1, true);
  const fragId = mined.fragments[0].fragmentId;
  assert.equal(fragId.startsWith("frag_frag_"), false);

  const finspect = await rpc("ataverse_workflow", { operation: "fragments.inspect", input: { fragment_id: fragId } });
  assert.equal(finspect.ok, true);
  assert.equal(finspect.fragment.fragmentId, fragId);

  const fmissing = await rpc("ataverse_workflow", { operation: "fragments.inspect", input: { fragment_id: "frag_does_not_exist" } });
  assert.equal(fmissing.ok, false);
  assert.equal(fmissing.error, "FRAGMENT_NOT_FOUND");
});

test("Remote register/heartbeat persists via POST/PATCH and supports remote shutdown queue, delivery, ack, and MCP ataverse_remote_power", async () => {
  const workersDb = new Map();
  const sbRest = async (_cfg, path, opts = {}) => {
    const method = (opts.method || "GET").toUpperCase();
    if (path.startsWith("atax_local_workers")) {
      const m = path.match(/worker_id=eq\.([^&]+)/);
      const wid = m ? decodeURIComponent(m[1]) : null;
      if (method === "GET") {
        if (wid) return workersDb.has(wid) ? [workersDb.get(wid)] : [];
        return Array.from(workersDb.values());
      }
      if (method === "POST") {
        const body = typeof opts.body === "string" ? JSON.parse(opts.body || "{}") : (opts.body || {});
        assert.equal("connection_state" in body, false, "must not send nonexistent connection_state column");
        assert.equal("arch" in body, false, "must not send nonexistent arch column");
        workersDb.set(body.worker_id, { ...body });
        return [body];
      }
      if (method === "PATCH") {
        const body = typeof opts.body === "string" ? JSON.parse(opts.body || "{}") : (opts.body || {});
        const cur = workersDb.get(wid) || { worker_id: wid };
        const merged = { ...cur, ...body };
        workersDb.set(wid, merged);
        return [merged];
      }
    }
    return [];
  };

  const cfg = { supabaseConfigured: true, supabaseUrl: "https://example.supabase.co", supabaseKey: "test-key" };
  const callApi = async (method, path, body) => {
    const req = new Request(`https://ataverse.todadjp.workers.dev${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
    });
    const res = await handleSpaApiRequest({
      request: req,
      cfg,
      url: new URL(req.url),
      path: new URL(req.url).pathname,
      method,
      json: (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { "content-type": "application/json" } }),
      corsHeaders: () => ({}),
      sbRest,
    });
    return { status: res.status, data: await res.json() };
  };

  const regMac = await callApi("POST", "/api/remote/register", {
    workerId: "ataverse-macos-mini",
    platform: "macos",
    hostname: "Mac-mini.local",
    capabilities: ["local_execute", "shutdown"],
  });
  assert.equal(regMac.status, 200);
  assert.equal(regMac.data.ok, true);
  assert.equal(regMac.data.persisted, true);
  assert.equal(regMac.data.worker.workerId, "ataverse-macos-mini");

  const regLin = await callApi("POST", "/api/remote/register", {
    workerId: "ataverse-linux-debianhunter",
    platform: "linux",
    hostname: "debianhunter",
    capabilities: ["local_execute", "shutdown"],
  });
  assert.equal(regLin.status, 200);
  assert.equal(regLin.data.persisted, true);
  assert.equal(regLin.data.worker.workerId, "ataverse-linux-debianhunter");

  const listRes = await callApi("GET", "/api/substrate/workers");
  assert.equal(listRes.data.onlineCount, 2);

  const sdRes = await callApi("POST", "/api/remote/shutdown", {
    workerId: "ataverse-macos-mini",
    reason: "User requested remote shutdown",
  });
  assert.equal(sdRes.status, 200);
  assert.equal(sdRes.data.ok, true);
  assert.equal(sdRes.data.queued.length, 1);
  const cmdId = sdRes.data.queued[0].id;

  const hbRes = await callApi("POST", "/api/local-workers/heartbeat", {
    workerId: "ataverse-macos-mini",
    platform: "macos",
    hostname: "Mac-mini.local",
  });
  assert.equal(hbRes.status, 200);
  assert.equal(hbRes.data.pendingCommands.length, 1);
  assert.equal(hbRes.data.pendingCommands[0].id, cmdId);
  assert.equal(hbRes.data.pendingCommands[0].action, "shutdown");

  const ackRes = await callApi("POST", "/api/remote/commands/ack", {
    workerId: "ataverse-macos-mini",
    commandId: cmdId,
    status: "executed",
    output: "shutdown scheduled",
  });
  assert.equal(ackRes.status, 200);
  assert.equal(ackRes.data.ok, true);
  assert.equal(ackRes.data.command.status, "executed");
  const remCmds = await callApi("GET", "/api/remote/commands?workerId=ataverse-macos-mini");
  assert.equal(remCmds.data.commands.filter((c) => c.status === "pending").length, 0);

  const mcpReq = new Request("https://ataverse.todadjp.workers.dev/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 99,
      method: "tools/call",
      params: {
        name: "ataverse_remote_power",
        arguments: { action: "shutdown", all_online: true, reason: "End of day" },
      },
    }),
  });
  const { handleMcpJsonRpc } = await import("./mcp-workflow.mjs");
  const { queueRemotePowerAction, listAtaverseRemotes } = await import("./api-routes.mjs");
  const mcpRes = await handleMcpJsonRpc(mcpReq, {}, "https://ataverse.todadjp.workers.dev", {
    listAtaverseRemotes: () => listAtaverseRemotes({ cfg, sbRest }),
    queueRemotePowerAction: (args) => queueRemotePowerAction({ cfg, sbRest, ...(args || {}) }),
  });
  const mcpJson = await mcpRes.json();
  assert.equal(mcpJson.result.structuredContent.ok, true);
  assert.equal(mcpJson.result.structuredContent.queued.length, 2);
});
