// node tests/proxy-route-pin.js
// Group -> specific proxy pinning: a group whose outboundTag is a proxy id
// gets its own xray outbound (tag = proxy id) next to the active proxy's
// "vless-reality", and normalization drops pins to missing/unsupported keys.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");

const root = path.resolve(__dirname, "../ui/xkeen-manager");
const app = path.join(root, "app.js");
const dummy = new Proxy({}, { get: () => () => {} });
const ctx = {
  __ANTIGOBLIN_HEADLESS__: true,
  localStorage: dummy, window: dummy, AbortController, setTimeout, clearTimeout,
  document: { getElementById: () => dummy, querySelectorAll: () => [], documentElement: dummy },
  fetch: async () => ({ ok: true, json: async () => ({ ok: true }) })
};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(app, "utf8"), ctx);

const UUID = "11111111-1111-1111-1111-111111111111";
const vlessProxy = (id, address, port) => ({
  id, name: id, config: {
    protocol: "vless", address, port, uuid: UUID, flow: "xtls-rprx-vision",
    network: "tcp", security: "reality", serverName: "www.example.org",
    fingerprint: "chrome", publicKey: "A".repeat(43), shortId: "0123abcd", spiderX: "/"
  }
});
const vmessProxy = (id, address, port) => ({
  id, name: id, config: {
    protocol: "vmess", address, port, uuid: UUID, alterId: 0, network: "tcp", security: "none"
  }
});

const active = vlessProxy("proxy-active", "active.example.org", 443);
const pinned = vlessProxy("proxy-pinned", "pinned.example.org", 8443);
const pinned2 = vmessProxy("proxy-vmess", "vmess.example.org", 8443);
const hysteria = {
  id: "proxy-hy", name: "hy",
  config: { protocol: "hysteria2", address: "hy.example.org", port: 443, password: "secret", network: "tcp", security: "tls" }
};

const profile = (groups) => ({
  id: "p", name: "P", activeProxyId: active.id,
  proxies: [active, pinned, pinned2, hysteria],
  groups,
  muxConfig: { mode: "off" }
});

// 1. Pinned group gets its own outbound before "direct"; the active proxy
// keeps the shared "vless-reality" tag.
const doc = ctx.buildOutboundsDocument(profile([
  { id: "g1", name: "Claude", enabled: true, outboundTag: pinned.id, domains: ["claude.ai"], cidrs: [] }
]));
assert.equal(JSON.stringify(doc.outbounds.map((o) => o.tag)), JSON.stringify(["vless-reality", pinned.id, "direct"]));
assert.equal(doc.outbounds[0].settings.vnext[0].address, "active.example.org");
const extra = doc.outbounds[1];
assert.equal(extra.protocol, "vless");
assert.equal(extra.settings.vnext[0].address, "pinned.example.org");
assert.equal(extra.settings.vnext[0].port, 8443);
assert.equal(extra.settings.vnext[0].users[0].id, UUID);
assert.equal(extra.settings.vnext[0].users[0].flow, "xtls-rprx-vision");
assert.equal(extra.streamSettings.realitySettings.serverName, "www.example.org");
assert.ok(extra.mux && extra.mux.enabled === false);

// 2. Routing keeps the pinned tag for the group's domain rule.
const routing = ctx.buildRoutingDocument({
  domainStrategy: "IPIfNonMatch", fallbackOutbound: "direct",
  groups: [{ id: "g1", name: "Claude", enabled: true, outboundTag: pinned.id, domains: ["claude.ai"], cidrs: [] }]
});
const rule = routing.routing.rules.find((r) => Array.isArray(r.domain) && r.domain.includes("claude.ai"));
assert.ok(rule);
assert.equal(rule.outboundTag, pinned.id);

// 3. Same proxy pinned by two groups -> a single outbound.
const dup = ctx.buildOutboundsDocument(profile([
  { id: "g1", name: "a", enabled: true, outboundTag: pinned.id, domains: ["a.example"], cidrs: [] },
  { id: "g2", name: "b", enabled: true, outboundTag: pinned.id, domains: ["b.example"], cidrs: [] }
]));
assert.equal(dup.outbounds.filter((o) => o.tag === pinned.id).length, 1);

// 4. Disabled group and unsupported protocol (hysteria2) add no outbound.
const off = ctx.buildOutboundsDocument(profile([
  { id: "g1", name: "off", enabled: false, outboundTag: pinned.id, domains: ["claude.ai"], cidrs: [] },
  { id: "g2", name: "hy", enabled: true, outboundTag: hysteria.id, domains: ["hy.example"], cidrs: [] }
]));
assert.equal(JSON.stringify(off.outbounds.map((o) => o.tag)), JSON.stringify(["vless-reality", "direct"]));

// 5. VMess pin keeps the vmess user block.
const vmDoc = ctx.buildOutboundsDocument(profile([
  { id: "g1", name: "vm", enabled: true, outboundTag: pinned2.id, domains: ["vm.example"], cidrs: [] }
]));
const vmOut = vmDoc.outbounds.find((o) => o.tag === pinned2.id);
assert.equal(vmOut.protocol, "vmess");
assert.equal(vmOut.settings.vnext[0].users[0].security, "auto");
assert.equal(vmOut.settings.vnext[0].port, 8443);

// 6. normalizeState: a pin to a deleted or unsupported proxy falls back to
// "vless-reality" instead of leaving a dangling routing tag.
const normalized = ctx.normalizeState({
  activeProfileId: "p",
  profiles: [{
    id: "p", name: "P", activeProxyId: active.id, proxies: [active, pinned, hysteria],
    groups: [
      { id: "g1", name: "ok", enabled: true, outboundTag: pinned.id, domains: ["claude.ai"], cidrs: [] },
      { id: "g2", name: "gone", enabled: true, outboundTag: "proxy-deleted", domains: ["x.example"], cidrs: [] },
      { id: "g3", name: "hy", enabled: true, outboundTag: hysteria.id, domains: ["hy.example"], cidrs: [] }
    ]
  }]
}).profiles[0];
assert.equal(normalized.groups[0].outboundTag, pinned.id);
assert.equal(normalized.groups[1].outboundTag, "vless-reality");
assert.equal(normalized.groups[2].outboundTag, "vless-reality");

// 7. pruneGroupProxyPins is the shared cleanup used after proxy removal
// (deleteProxy / deleteSubscription / subscription merge) and at load.
const dirty = { proxies: [active], groups: [
  { outboundTag: pinned.id }, { outboundTag: "bypass" }, { outboundTag: "vless-reality" }
] };
ctx.pruneGroupProxyPins(dirty);
assert.equal(dirty.groups[0].outboundTag, "vless-reality");
assert.equal(dirty.groups[1].outboundTag, "bypass");
assert.equal(dirty.groups[2].outboundTag, "vless-reality");

console.log("PASS: group -> specific proxy pinning (outbound, routing, dedupe, fallback)");
