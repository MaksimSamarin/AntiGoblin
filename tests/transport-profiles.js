// node tests/transport-profiles.js [contract.json [xray-old xray-new]]
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const root = path.resolve(__dirname, "../ui/xkeen-manager");
const app = path.join(root, "app.js");
const dummy = new Proxy({}, { get: () => () => {} });
let payload, requestBody, updateIntervalHours;
const ctx = {
  __ANTIGOBLIN_HEADLESS__: true,
  localStorage: dummy, window: dummy, AbortController, setTimeout, clearTimeout,
  document: { getElementById: () => dummy, querySelectorAll: () => [], documentElement: dummy },
  fetch: async (_, options) => {
    requestBody = JSON.parse(options.body);
    return { ok: true, json: async () => ({ ok: true, raw: payload, updateIntervalHours }) };
  }
};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(app, "utf8"), ctx);

const base = "vless://00000000-0000-0000-0000-000000000007@vpn.example.org:443?security=tls&type=xhttp&sni=vpn.example.org&path=%2Fdata&host=vpn.example.org";
const h2 = base + "&mode=stream-up&alpn=h2";
const h3 = base + "&mode=packet-up&alpn=h3";
const down = alpn => encodeURIComponent(JSON.stringify({ downloadSettings: {
  network: "xhttp", security: "tls", address: "down.example.org", port: 8443,
  tlsSettings: { serverName: "down.example.org", alpn: [alpn] },
  xhttpSettings: { path: "/data", host: "down.example.org" }
}}));
const headers = { Authorization: "Basic " + Buffer.from("test@example.org:Тест+1").toString("base64") };
const mq = "masque://vpn.example.org:8443?security=tls&sni=vpn.example.org&headers=" + encodeURIComponent(JSON.stringify(headers));
const legacy = [h2, h3, h3 + "&extra=" + down("h2"), h2 + "&extra=" + down("h3"), mq + "&alpn=h2", mq + "&alpn=h3"];
const links = legacy.map((s, i) => s + "&rimeId=k" + i + "#Вариант");
const parse = list => ctx.parseSubscriptionText(list.join("\n")).configs;
const profile = { id: "p", groups: [], proxies: [], muxConfig: { mode: "xudp" }, subscriptions: [{ id: "s", url: "https://example.org/", autoRefresh: true }] };
const state = { activeProfileId: "p", profiles: [profile] };
function build(config) {
  return ctx.buildOutboundsDocument({ proxyConfig: config, muxConfig: { mode: "off" } }).outbounds[0];
}
if (process.argv[2] === "--stdin") {
  const items = JSON.parse(fs.readFileSync(0, "utf8"));
  process.stdout.write(JSON.stringify(parse(items).map(build)));
} else main().catch(err => { console.error(err); process.exitCode = 1; });

async function main() {
  assert.equal(parse(legacy).length, 6);
  const slash = legacy.map(uri => uri.replace("?", "/?"));
  assert.equal(parse(slash).length, 6);
  assert.equal(parse([...legacy, ...slash]).length, 6);
  for (const suffix of ["bad", "//", "/path", "/path:8443", "e1", ".5"]) {
    assert.equal(parse(["hy2://user@a.example:443" + suffix + "?sni=a.example"]).length, 0);
  }
  const [custom] = parse([mq + "&alpn=h2&host=alt.test&path=%2Ftunnel"]);
  assert.equal(build(custom).streamSettings.masqueSettings.path, "/tunnel");
  assert.equal(build(custom).streamSettings.masqueSettings.host, "alt.test");
  assert.equal(parse([h3 + "&rimeId=k", mq + "&alpn=h3&rimeId=k"]).length, 0);
  assert.equal(parse([h2 + "&rimeId=k", h2 + "&rimeId=K"]).length, 2);
  assert.equal(parse([mq + "&alpn=h2&warp=1"]).length, 0);
  assert.equal(parse([h3 + "&rimeId=m&extra=" + down("h3")]).length, 0);
  assert.equal(parse([links[0], links[0]]).length, 0);
  for (const bad of [mq + "&alpn=http", mq.replace("vpn.", "user@vpn.") + "&alpn=h3",
    h3 + "&extra=%7B", h3 + "&extra=%5B%5D", h3 + "&rimeId=a.b", h3 + "&rimeId=",
    h3 + "&extra=" + down("h2").replace("8443", "65536"), h2 + "&rimeId=a&rimeId=b"]) {
    assert.equal(parse([bad]).length, 0);
    assert(!JSON.stringify(ctx.parseSubscriptionText(bad)).includes("Basic"));
  }
  ctx.mergeSubscription(profile, "s", parse(legacy), () => "key");
  profile.activeProxyId = profile.proxies[2].id;
  const chosen = () => profile.proxies.find(p => p.id === profile.activeProxyId);
  ctx.mergeSubscription(profile, "s", parse(links.slice().reverse()), () => "new");
  assert.equal(chosen().config.rimeId, "k2");
  ctx.mergeSubscription(profile, "other", parse(links), () => "other");
  const changed = links.map(s => s.replace("vpn.example.org", "new.example.org"));
  payload = Buffer.from(Buffer.from(changed.join("\n")).toString("base64")).toString("base64");
  const renderList = ctx.renderSubscriptionsList;
  const renderCard = sub => {
    let card;
    ctx.document.createElement = () => (card = { dataset: {} });
    renderList({ subscriptions: [sub] });
    return card.innerHTML;
  };
  ctx.stateForTest = state;
  vm.runInContext("state = stateForTest; renderProxiesPanel = renderSubscriptionsList = persistState = () => {}; showToast = () => ({update(){}})", ctx);
  updateIntervalHours = 12;
  await ctx.refreshSubscription("s");
  assert.equal(requestBody.sendHwid, false);
  const opted = ctx.normalizeSubscriptionEntry({ ...profile.subscriptions[0], sendHwid: true, hwid: "other" });
  assert.equal(opted.sendHwid, true);
  assert(!("hwid" in opted));
  assert.equal(ctx.normalizeSubscriptionEntry({ ...opted, sendHwid: "true" }).sendHwid, false);
  assert.equal(opted.updateIntervalHours, 12);
  opted.autoRefresh = false;
  profile.subscriptions[0] = opted;
  assert(ctx.subscriptionSchedule(opted).managed && ctx.subscriptionSchedule(opted).enabled);
  ctx.toggleSubscriptionAutoFailover("s", true);
  assert(opted.autoFailover);
  assert.match(ctx.subscriptionSchedule(opted).label, /12/);
  assert(ctx.subscriptionSchedule(opted).next);
  assert(!renderCard(opted).includes('data-act="toggle-auto-refresh"'));
  assert(renderCard(opted).includes('data-act="toggle-auto-failover"'));
  ctx.toggleSubscriptionAutoRefresh("s", true);
  assert.equal(opted.autoRefresh, false);
  assert.equal(opted.updateIntervalHours, 12);
  updateIntervalHours = 0;
  await ctx.refreshSubscription("s");
  assert.equal(opted.autoRefresh, false);
  assert.equal(opted.updateIntervalHours, 0);
  assert(!ctx.subscriptionSchedule(opted).managed && !opted.autoFailover);
  assert.equal(ctx.subscriptionSchedule(opted).next, "");
  assert(renderCard(opted).includes('data-act="toggle-auto-refresh"'));
  assert.match(ctx.subscriptionSchedule(opted).label, /6/);
  ctx.toggleSubscriptionAutoRefresh("s", true);
  updateIntervalHours = 2;
  await ctx.refreshSubscription("s");
  assert.deepEqual(requestBody, { url: opted.url, sendHwid: true });
  assert.equal(chosen().config.address, "new.example.org");
  assert.equal(chosen().name, "Вариант");
  assert.equal(profile.proxies.length, 12);
  assert.equal(profile.proxies.filter(p => p.source === "other" && p.config.address === "vpn.example.org").length, 6);
  assert.equal(opted.updateIntervalHours, 2);
  updateIntervalHours = 48;
  const snapshot = JSON.stringify(profile.proxies);
  payload = Buffer.from([links[0], links[0]].join("\n")).toString("base64");
  await ctx.refreshSubscription("s");
  assert.equal(JSON.stringify(profile.proxies), snapshot);
  const beforeRefresh = profile.subscriptions[0].lastFetched;
  payload = Buffer.from([h2, "hysteria2://example@hy.example:443xyz/"].join("\n")).toString("base64");
  await ctx.refreshSubscription("s");
  assert.equal(JSON.stringify(profile.proxies), snapshot);
  assert.equal(profile.subscriptions[0].lastFetched, beforeRefresh);
  assert(profile.subscriptions[0].lastError);
  assert.equal(opted.updateIntervalHours, 2);
  const m = profile.proxies.find(p => p.config.protocol === "masque");
  ctx.setActiveProxy(m.id);
  assert.notEqual(profile.activeProxyId, m.id);
  vm.runInContext("masqueAvailable = true; renderActiveProxyList = () => {}", ctx);
  ctx.setActiveProxy(m.id);
  assert.equal(profile.activeProxyId, m.id);
  assert.equal(ctx.normalizeState(state).profiles[0].proxies.length, 12);
  ctx.mergeSubscription(profile, m.source, parse([links[0]]), () => "added");
  assert.equal(chosen().stale, true);
  const pinned = process.argv[2] === "--pinned";
  const contract = !pinned && process.argv[2] && JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
  const body = contract ? contract.base64 : Buffer.from(links.join("\n")).toString("base64");
  payload = Buffer.from(body).toString("base64");
  const parsed = await ctx.fetchSubscriptionViaBackend("https://example.org/");
  assert.equal(parsed.configs.length, contract ? contract.links.length : 6);
  const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "ag-transport-"));
  const file = name => path.join(dir, name);
  const read = name => JSON.parse(fs.readFileSync(file(name)));
  const run = (worker, ...args) => {
    const p = spawnSync(process.execPath, [path.join(root, "backend", worker), ...args, app]);
    assert.equal(p.status, 0, p.stderr.toString());
    assert(!p.stdout.toString().includes("Basic"));
  };
  fs.writeFileSync(file("before"), JSON.stringify(state));
  fs.writeFileSync(file("job"), JSON.stringify({ ok: true, profileId: "p", subId: "s", now: 12, bodyBase64: payload }));
  run("subscription-refresh.js", file("before"), file("job"), file("after"));
  const updated = read("after").profiles[0].proxies.filter(p => p.source === "s" && !p.stale);
  assert.equal(updated.length, parsed.configs.length);
  for (const [i, entry] of updated.entries()) {
    assert.equal(JSON.stringify(entry.config), JSON.stringify(parsed.configs[i]));
    run("subscription-candidate.js", file("after"), entry.id, dir);
    const doc = read("outbounds.json");
    const out = doc.outbounds[0];
    const isMasque = out.protocol === "masque";
    assert.equal(out.mux?.enabled, isMasque ? undefined : true);
    assert.equal(read("singbox.json").outbounds[0].server_port, 62640);
    assert.equal(JSON.stringify(build(ctx.extractProxyConfig(doc)).streamSettings), JSON.stringify(out.streamSettings));
    for (const [idx, bin] of process.argv.slice(3).entries()) {
      const cfg = { ...doc, ...read("routing.json"), ...JSON.parse(fs.readFileSync("configs/xkeen/02_relay.sample.json")) };
      cfg.inbounds.push(...JSON.parse(fs.readFileSync("configs/xkeen/03_inbounds.sample.json")).inbounds);
      const test = spawnSync(bin, ["run", "-test", "-c", "stdin:"], { input: JSON.stringify(cfg), timeout: 10000 });
      assert(!test.error);
      assert.equal(test.status === 0, !isMasque || pinned || idx > 0, "Xray config " + idx + "/" + i);
    }
  }
  fs.rmSync(dir, { recursive: true });
  console.log("PASS transport imports, UI refresh, migration, recovery, workers, " + updated.length + " profiles x " + process.argv.slice(3).length + " cores");
}
