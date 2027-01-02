import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import worker from "./worker.mjs";
import {
  createDualDbRestClient,
  createHydraMetadataClient,
  DEFAULT_ATAX_HOT_D1_ID,
  DEFAULT_HYDRA_D1_ACCOUNT_ID,
  DEFAULT_HYDRA_D1_DATABASE_ID,
  isD1HotStateEnabled,
  loadHotOwnerState,
  saveHotOwnerState,
} from "./d1-hot-state.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function createMockD1() {
  const ownerState = new Map();
  const localWorkers = new Map();
  const karmaReceipts = new Map();

  return {
    _stores: { ownerState, localWorkers, karmaReceipts },
    prepare(sql) {
      const normalized = sql.replace(/\s+/g, " ").trim();
      let bound = [];
      const stmt = {
        bind(...args) {
          bound = args;
          return stmt;
        },
        async run() {
          if (normalized.startsWith("CREATE TABLE IF NOT EXISTS")) {
            return { success: true };
          }
          if (normalized.startsWith("INSERT INTO ataverse_hot_owner_state")) {
            ownerState.set(bound[0], { owner_id: bound[0], state_json: bound[1], updated_at: bound[2] });
            return { success: true };
          }
          if (normalized.startsWith("INSERT INTO ataverse_hot_local_workers") || normalized.startsWith("INSERT OR IGNORE INTO ataverse_hot_local_workers")) {
            if (normalized.startsWith("INSERT OR IGNORE") && localWorkers.has(bound[0])) return { success: true };
            localWorkers.set(bound[0], { worker_id: bound[0], row_json: bound[1], updated_at: bound[2] });
            return { success: true };
          }
          if (normalized.startsWith("UPDATE ataverse_hot_local_workers")) {
            if (localWorkers.has(bound[2])) {
              localWorkers.set(bound[2], { worker_id: bound[2], row_json: bound[0], updated_at: bound[1] });
            }
            return { success: true };
          }
          if (normalized.startsWith("DELETE FROM ataverse_hot_local_workers")) {
            localWorkers.delete(bound[0]);
            return { success: true };
          }
          if (normalized.startsWith("INSERT OR REPLACE INTO ataverse_hot_karma_receipts")) {
            karmaReceipts.set(bound[0], { receipt_id: bound[0], receipt_json: bound[1], created_at: bound[2] });
            return { success: true };
          }
          throw new Error(`Unhandled mock D1 run SQL: ${normalized}`);
        },
        async first() {
          if (normalized.includes("FROM ataverse_hot_owner_state WHERE owner_id = ?")) {
            return ownerState.get(bound[0]) || null;
          }
          if (normalized.includes("FROM ataverse_hot_local_workers WHERE LOWER(worker_id) = LOWER(?)")) {
            const target = String(bound[0] || "").trim().toLowerCase();
            for (const [k, v] of localWorkers.entries()) {
              if (String(k).trim().toLowerCase() === target) return v;
            }
            return null;
          }
          if (normalized.includes("FROM ataverse_hot_local_workers WHERE worker_id = ?")) {
            return localWorkers.get(bound[0]) || null;
          }
          return null;
        },
        async all() {
          if (normalized.includes("FROM ataverse_hot_local_workers ORDER BY")) {
            const limit = Number(bound[0]) || 100;
            const results = [...localWorkers.values()]
              .sort((a, b) => String(b.updated_at).localeCompare(String(a.updated_at)))
              .slice(0, limit);
            return { results };
          }
          return { results: [] };
        },
      };
      return stmt;
    },
  };
}

test("ATAVERSE D1 hot state persists MCP owner workflow state and heartbeats without hitting Supabase", async () => {
  const mockDb = createMockD1();
  const env = {
    ATAVERSE_DB: mockDb,
    ATAVERSE_HOT_STATE_TRANSPORT: "cloudflare-d1",
    ATAVERSE_RECONCILE_COLD_WORKERS: "0",
  };

  assert.equal(isD1HotStateEnabled(env), true);
  assert.equal(await saveHotOwnerState(env, "owner_1", { workflows: [{ workflowId: "wf_1" }], runs: [] }), true);
  const loaded = await loadHotOwnerState(env, "owner_1");
  assert.equal(loaded.workflows[0].workflowId, "wf_1");

  const coldCalls = [];
  const rest = createDualDbRestClient({
    cfg: { supabaseConfigured: true },
    env,
    coldSbRest: async (_cfg, p, opts) => {
      coldCalls.push({ p, method: opts?.method || "GET" });
      return [{ id: "cold_row" }];
    },
  });

  const inserted = await rest(null, "atax_local_workers", {
    method: "POST",
    body: { worker_id: "linux-debianhunter", hostname: "debianhunter", platform: "linux", status: "online" },
  });
  assert.equal(inserted[0].worker_id, "linux-debianhunter");

  const patched = await rest(null, "atax_local_workers?worker_id=eq.linux-debianhunter", {
    method: "PATCH",
    body: { metadata: { pending_power_action: { action: "shutdown" } } },
  });
  assert.equal(patched[0].metadata.pending_power_action.action, "shutdown");

  const queried = await rest(null, "atax_local_workers?worker_id=eq.linux-debianhunter&limit=1", { method: "GET" });
  assert.equal(queried.length, 1);
  assert.equal(queried[0].worker_id, "linux-debianhunter");
  assert.equal(coldCalls.length, 0, "Hot local worker traffic must never hit Supabase");

  const brains = await rest(null, "atax_brains?limit=10", { method: "GET" });
  assert.equal(brains[0].id, "cold_row");
  assert.equal(coldCalls.length, 1);
  assert.equal(coldCalls[0].p, "atax_brains?limit=10");
});

test("Hydra metadata D1 client enforces strict isolation from ATAX/ATAVERSE hot-state D1", () => {
  const client = createHydraMetadataClient({});
  assert.equal(client.isolated, true);
  assert.equal(client.accountId, DEFAULT_HYDRA_D1_ACCOUNT_ID);
  assert.equal(client.databaseId, DEFAULT_HYDRA_D1_DATABASE_ID);
  assert.equal(client.configured, false);

  assert.throws(
    () => createHydraMetadataClient({ HYDRA_D1_DATABASE_ID: DEFAULT_ATAX_HOT_D1_ID }),
    /must remain isolated/i
  );
});

test("wrangler.toml binds ATAVERSE_DB to atax-state D1 and has zero direct R2 bindings", () => {
  const toml = fs.readFileSync(path.join(__dirname, "..", "wrangler.toml"), "utf8");
  assert.match(toml, /ATAVERSE_HOT_STATE_TRANSPORT\s*=\s*"cloudflare-d1"/);
  assert.match(toml, /binding\s*=\s*"ATAVERSE_DB"/);
  assert.match(toml, /database_name\s*=\s*"atax-state"/);
  assert.match(toml, /database_id\s*=\s*"6c2e7da4-196b-4167-acac-1c260bd11a7f"/);
  assert.doesNotMatch(toml, /\[\[r2_buckets\]\]/i, "Direct R2 bindings are forbidden; Hydra abstracts asset storage");
});

test("/health reports dual-database transport and isolated Hydra metadata when ATAVERSE_DB is bound", async () => {
  const mockDb = createMockD1();
  const env = {
    ATAVERSE_DB: mockDb,
    ATAVERSE_SUPABASE_URL: "https://vcaerawuwffziufvpbvw.supabase.co",
    ATAVERSE_SUPABASE_SECRET: "sb_test_secret",
    ATAVERSE_HOT_STATE_TRANSPORT: "cloudflare-d1",
  };
  const res = await worker.fetch(new Request("https://ataverse.todadjp.workers.dev/health"), env);
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.databaseTransport, "dual-supabase-cold+cloudflare-d1-hot");
  assert.equal(body.hotState.provider, "cloudflare-d1");
  assert.equal(body.hotState.binding, "ATAVERSE_DB");
  assert.equal(body.hotState.database, "atax-state");
  assert.equal(body.hydraMetadata.isolated, true);
  assert.equal(body.hydraMetadata.database, "hydra-metadata");
});

test("D1 GET reconciles newer Supabase worker rows over stale D1 rows and matches worker_id case-insensitively", async () => {
  const mockDb = createMockD1();
  const env = { ATAVERSE_DB: mockDb, ATAVERSE_HOT_STATE_TRANSPORT: "cloudflare-d1" };
  const staleIso = "2027-01-02T08:54:11.066Z";
  const freshIso = "2027-01-02T11:53:32.458Z";

  const rest = createDualDbRestClient({
    cfg: { supabaseConfigured: true },
    env,
    coldSbRest: async () => [
      {
        worker_id: "Monking-MacMini-1-darwin-x64",
        hostname: "Monking-MacMini-1.local",
        platform: "darwin",
        status: "idle",
        last_heartbeat_at: freshIso,
        updated_at: freshIso,
      },
    ],
  });

  await rest(null, "atax_local_workers", {
    method: "POST",
    body: {
      worker_id: "ataverse-remote",
      hostname: "ataverse-remote",
      platform: "desktop",
      status: "offline",
      last_heartbeat_at: staleIso,
      updated_at: staleIso,
    },
  });

  const rows = await rest(null, "atax_local_workers?limit=20", { method: "GET" });
  assert.equal(rows.length, 2);
  assert.equal(rows[0].worker_id, "Monking-MacMini-1-darwin-x64");
  assert.equal(rows[0].last_heartbeat_at, freshIso);

  const patched = await rest(null, "atax_local_workers?worker_id=eq.monking-macmini-1-darwin-x64", {
    method: "PATCH",
    body: { status: "online" },
  });
  assert.equal(patched.length, 1);
  assert.equal(patched[0].worker_id, "Monking-MacMini-1-darwin-x64");
  assert.equal(patched[0].status, "online");
});

test("Worker /ping returns 200 and approval flow persists canonical worker_id, deduplicates, mints grant_id and checks expiry", async () => {
  const pingRes = await worker.fetch(new Request("https://ataverse.todadjp.workers.dev/ping"), {});
  assert.equal(pingRes.status, 200);
  const pingBody = await pingRes.json();
  assert.equal(pingBody.ok, true);

  const req1Res = await worker.fetch(
    new Request("https://ataverse.todadjp.workers.dev/v1/remote/auth/request", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        google_sub: "Tester@Example.com",
        email: "Tester@Example.com",
        worker_id: "Monking-MacMini-1-darwin-x64",
        platform: "macos",
      }),
    }),
    {}
  );
  assert.equal(req1Res.status, 201);
  const req1 = await req1Res.json();
  assert.equal(req1.worker_id, "Monking-MacMini-1-darwin-x64");
  assert.equal(req1.remote_id, "Monking-MacMini-1-darwin-x64");

  const dupRes = await worker.fetch(
    new Request("https://ataverse.todadjp.workers.dev/v1/remote/auth/request", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        google_sub: "tester@example.com",
        email: "tester@example.com",
        remote_id: "monking-macmini-1-darwin-x64",
        platform: "macos",
      }),
    }),
    {}
  );
  assert.equal(dupRes.status, 200);
  const dup = await dupRes.json();
  assert.equal(dup.deduplicated, true);
  assert.equal(dup.request.request_id, req1.request.request_id);

  const statusRes = await worker.fetch(
    new Request(
      "https://ataverse.todadjp.workers.dev/v1/remote/auth/status?email=tester%40example.com&worker_id=monking-macmini-1-darwin-x64"
    ),
    {}
  );
  assert.equal(statusRes.status, 200);
  const statusBody = await statusRes.json();
  assert.equal(statusBody.found, true);
  assert.equal(statusBody.status, "pending");
  assert.equal(statusBody.worker_id, "Monking-MacMini-1-darwin-x64");

  const approveRes = await worker.fetch(
    new Request("https://ataverse.todadjp.workers.dev/v1/remote/auth/approve", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ request_id: req1.request.request_id }),
    }),
    {}
  );
  assert.equal(approveRes.status, 200);
  const approved = await approveRes.json();
  assert.equal(approved.ok, true);
  assert.equal(approved.worker_id, "Monking-MacMini-1-darwin-x64");
  assert.ok(approved.grant_id && approved.grant_id.startsWith("grant_"));
  assert.ok(approved.expires_at_ms > Date.now());

  const authOkRes = await worker.fetch(
    new Request(
      `https://ataverse.todadjp.workers.dev/v1/mcp/authorize?email=TESTER%40EXAMPLE.COM&worker_id=monking-macmini-1-darwin-x64&grant_id=${encodeURIComponent(approved.grant_id)}`
    ),
    {}
  );
  assert.equal(authOkRes.status, 200);
  const authOk = await authOkRes.json();
  assert.equal(authOk.authorized, true);
  assert.equal(authOk.grant_id, approved.grant_id);

  const authBadGrantRes = await worker.fetch(
    new Request(
      "https://ataverse.todadjp.workers.dev/v1/mcp/authorize?email=tester%40example.com&worker_id=monking-macmini-1-darwin-x64&grant_id=grant_wrong"
    ),
    {}
  );
  assert.equal(authBadGrantRes.status, 401);
});
