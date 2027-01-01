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
