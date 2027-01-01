import assert from "node:assert/strict";
import test from "node:test";
import { handleSpaApiRequest } from "./api-routes.mjs";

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
