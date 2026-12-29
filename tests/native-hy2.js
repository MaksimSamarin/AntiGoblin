// node tests/native-hy2.js [path-to-xray ...]
const assert = require("node:assert/strict");
const fs = require("node:fs");
const vm = require("node:vm");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const root = path.resolve(__dirname, "../ui/xkeen-manager");
const app = path.join(root, "app.js");
const dummy = new Proxy({}, { get: () => () => {} });
let supported = true;
let requests = 0;
const ctx = {
  __ANTIGOBLIN_HEADLESS__: true, localStorage: dummy, window: dummy,
  AbortController, setTimeout, clearTimeout,
  document: { getElementById: () => dummy, querySelectorAll: () => [], documentElement: dummy },
  fetch: async url => {
    requests++;
    assert.equal(url, "./api/routing.cgi?kind=hy2-support");
    return { ok: true, text: async () => JSON.stringify({ ok: true, supported }) };
  }
};
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(app, "utf8"), ctx);

async function test() {
  const pin = Buffer.alloc(32, 0x7f);
  const uri = "hy2://test@hy.example:443/?sni=server.example&obfs=salamander&obfs-password=example&pinSHA256=";
  const config = ctx.parseSubscriptionText(uri + encodeURIComponent(pin.toString("base64"))).configs[0];
  const profile = { id: "p", activeProxyId: "k", proxies: [{ id: "k", config }], groups: [], muxConfig: { mode: "on" } };
  const docs = await ctx.prepareProxyDocuments(profile);
  const out = docs.outbounds.outbounds[0];
  assert.equal(out.protocol, "hysteria");
  assert.equal(out.tag, "vless-reality");
  assert.equal(out.settings.version, 2);
  assert.equal(out.streamSettings.hysteriaSettings.auth, "test");
  assert.equal(out.streamSettings.tlsSettings.serverName, "server.example");
  assert.equal(out.streamSettings.tlsSettings.pinnedPeerCertSha256, pin.toString("hex"));
  assert.equal(out.streamSettings.finalmask.udp[0].type, "salamander");
  assert.equal(out.mux, undefined);
  assert(!docs.singbox.inbounds.some(i => i.listen_port === 61225));
  assert.equal(docs.singbox.outbounds[0].server_port, 62640);
  assert.equal(ctx.hy2PinHex(pin.toString("hex").match(/../g).join(":")), pin.toString("hex"));
  assert.throws(() => ctx.hy2PinHex("broken"), /pinSHA256/);
  const imported = ctx.extractProxyConfig(docs.outbounds);
  assert.equal(JSON.stringify(ctx.buildHysteriaOutbound(imported)), JSON.stringify(out));
  for (const bin of process.argv.slice(2)) {
    const run = spawnSync(bin, ["run", "-test", "-c", "stdin:"], { input: JSON.stringify(docs.outbounds), timeout: 10000 });
    assert.equal(run.status, 0, "Xray rejected native Hy2");
  }

  const dir = fs.mkdtempSync(path.join(require("os").tmpdir(), "native-hy2-"));
  try {
    const state = path.join(dir, "state.json");
    fs.writeFileSync(state, JSON.stringify({ activeProfileId: "p", profiles: [profile] }));
    const result = spawnSync(process.execPath, [path.join(root, "backend/subscription-candidate.js"), state, "k", dir, app],
      { env: { ...process.env, XKEEN_NATIVE_HY2: "1" } });
    assert.equal(result.status, 0);
    const read = name => JSON.parse(fs.readFileSync(path.join(dir, name + ".json")));
    assert.equal(read("candidate").testVia, "xray");
    for (const name of ["outbounds", "singbox"]) assert.equal(JSON.stringify(read(name)), JSON.stringify(docs[name]));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }

  supported = false;
  const legacy = await ctx.prepareProxyDocuments(profile);
  assert.equal(legacy.outbounds.outbounds[0].protocol, "socks");
  assert.equal(legacy.singbox.outbounds[0].type, "hysteria2");
  assert(legacy.singbox.inbounds.some(i => i.listen_port === 61225));
  supported = true;
  config.insecure = true;
  const insecure = await ctx.prepareProxyDocuments(profile);
  assert.equal(insecure.outbounds.outbounds[0].protocol, "socks");
  assert.equal(insecure.singbox.outbounds[0].tls.insecure, true);
  assert.equal(requests, 2);
  console.log("PASS native Hy2, UDP relay, subscription worker, TLS pins and compatibility");
}
test().catch(error => { console.error(error); process.exitCode = 1; });
