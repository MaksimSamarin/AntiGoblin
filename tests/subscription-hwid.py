"""Exercise the actual CGI and cron paths with curl and a local HTTPS feed."""
import base64
import http.server
import json
import os
from pathlib import Path
import shutil
import ssl
import subprocess
import tempfile
import threading
import uuid

ROOT = Path(__file__).resolve().parents[1]
UI = ROOT / "ui/xkeen-manager"
REQUESTS = []


class Feed(http.server.BaseHTTPRequestHandler):
    intervals = {"/identified": ["2"], "/plain": ["12"], "/redirect": ["1"]}

    def log_message(self, *_):
        pass

    def do_GET(self):
        REQUESTS.append((self.path, self.headers))
        if self.path == "/redirect":
            self.send_response(302)
            self.send_header("Location", "/unexpected")
        else:
            self.send_response(200)
        content = base64.b64encode(b"hy2://test@vpn.example.org:443/?sni=vpn.example.org")
        for value in self.intervals.get(self.path, []):
            self.send_header("PrOfIlE-UpDaTe-InTeRvAl", value)
        self.send_header("X-Unrelated", "not-for-the-ui")
        self.send_header("Content-Length", str(len(content)))
        self.end_headers()
        self.wfile.write(content)


def check(tmp):
    env = {k: v for k, v in os.environ.items() if k.lower() not in ("http_proxy", "https_proxy", "all_proxy")}
    env.update(NO_PROXY="*", no_proxy="*", REAL_CURL=shutil.which("curl"))
    opt = tmp / "opt"
    app = opt / "share/xkeen-manager"
    identity = opt / "etc/antigoblin-hwid"
    log = opt / "var/log/xkeen-subscription-refresh.log"
    for folder in (identity.parent, app / "api", opt / "bin", tmp / "work", log.parent):
        folder.mkdir(parents=True, exist_ok=True)

    def write(path, text):
        path.write_text(text, encoding="utf-8", newline="\n")
        path.chmod(0o755)

    def stage(path):
        src = path.read_text(encoding="utf-8")
        for cmd in ("awk", "base64", "jq"):
            src = src.replace("/opt/bin/" + cmd, cmd)
        return src.replace("/opt/", "./opt/").replace("/tmp/xkeen-", "./work/xkeen-")

    runtime = stage(UI / "backend/xkeen-runtime.sh")
    if os.name == "nt":
        runtime = runtime.replace("/proc/sys/kernel/random/uuid", "test-uuid")
        write(tmp / "test-uuid", str(uuid.uuid4()))
    write(app / "api/xkeen-runtime.sh", runtime)
    cgi = stage(UI / "backend/routing.cgi")
    write(tmp / "real-auth", cgi)
    write(tmp / "cgi", cgi.replace('case "$REQUEST_METHOD" in', 'require_router_session() { :; }\ncase "$REQUEST_METHOD" in'))
    cron = stage(ROOT / "scripts/xkeen/antigoblin-subscription-refresh.sh")
    # Include the runner's Node and jq paths for the QuickJS stand-in.
    write(tmp / "cron", cron.replace("/usr/sbin:/usr/bin\n", "/usr/sbin:/usr/bin:$PATH\n"))
    shutil.copy(UI / "app.js", app)
    shutil.copy(UI / "VERSION", app)
    for worker in ("subscription-refresh.js", "subscription-candidate.js"):
        shutil.copy(UI / "backend" / worker, app / "api")
    write(opt / "bin/qjs", '#!/bin/sh\nshift\nexec node "$@"\n')
    write(opt / "bin/netstat", "#!/bin/sh\necho 'tcp 0 0 0.0.0.0:61219 0.0.0.0:* LISTEN 22/xray'\n")
    write(opt / "bin/curl", """#!/bin/sh
printf '%s\\n' "$@" >> curl-args
exec "$REAL_CURL" "$@" --noproxy '*' --cacert ca.pem --resolve "provider.test:$PORT:127.0.0.1"
""")
    subprocess.run(["openssl", "req", "-newkey", "rsa:2048", "-nodes", "-x509", "-days", "1",
                    "-subj", "/CN=provider.test", "-addext", "subjectAltName=DNS:provider.test",
                    "-keyout", "server.key", "-out", "ca.pem"], cwd=tmp, env=env, check=True, capture_output=True)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.load_cert_chain(tmp / "ca.pem", tmp / "server.key")
    with http.server.ThreadingHTTPServer(("127.0.0.1", 0), Feed) as server:
        server.socket = ctx.wrap_socket(server.socket, server_side=True)
        env["PORT"] = str(server.server_port)
        url = f"https://provider.test:{server.server_port}"
        threading.Thread(target=server.serve_forever, daemon=True).start()

        def request(kind="subscription-fetch", script="cgi", path="/feed", **fields):
            body = json.dumps(dict(url=url + path, **fields))
            result = subprocess.run(["sh", script], cwd=tmp, input=body, capture_output=True,
                                    text=True, timeout=15, check=True,
                                    env=dict(env, REQUEST_METHOD="POST", QUERY_STRING="kind=" + kind,
                                             CONTENT_LENGTH=str(len(body)), HTTP_COOKIE=""))
            return json.loads(result.stdout.split("\n\n")[-1])

        assert not request("subscription-hwid", "real-auth")["ok"]
        assert request()["ok"] and not identity.exists()
        assert not REQUESTS[-1][1].get("X-HWID")
        assert request(sendHwid="true", hwid="other")["ok"] and not identity.exists()
        assert request(sendHwid=True, hwid="other")["ok"]
        hwid = identity.read_text().strip()
        assert uuid.UUID(hwid).version == 4 and request("subscription-hwid")["hwid"] == hwid
        headers = REQUESTS[-1][1]
        assert headers.get_all("X-HWID") == [hwid]
        assert headers["User-Agent"] == "AntiGoblin/" + (app / "VERSION").read_text().strip() + " (Linux)" and headers["X-Device-OS"] == "Linux"
        assert not request(path="/redirect", sendHwid=True)["ok"]
        assert all(path != "/unexpected" for path, _ in REQUESTS)
        redirected = request(path="/redirect", sendHwid=False)
        assert redirected["ok"] and redirected["updateIntervalHours"] == 0
        assert REQUESTS[-1][0] == "/unexpected" and not REQUESTS[-1][1].get("X-HWID")

        for values, expected in [([" 012 "], 12), (["720"], 720), (["721"], 720), (["0"], 0),
                                 (["-1"], 0), (["2.5"], 0), (["6h"], 0), (["2", "3"], 0)]:
            Feed.intervals["/feed"] = values
            response = request()
            assert response["updateIntervalHours"] == expected
            assert "not-for-the-ui" not in json.dumps(response)
        assert not list((tmp / "work").glob("xkeen-sub-fetch-*"))

        state = app / "xkeen-ui-state.json"
        subs = [{"id": name, "url": url + "/" + name, "autoRefresh": False, "sendHwid": enabled}
                for name, enabled in (("identified", True), ("plain", False))]
        subs.append(dict(id="off", url=url + "/off", autoRefresh=False, updateIntervalHours=0))
        state.write_text(json.dumps({"activeProfileId": "p", "profiles": [{"id": "p", "subscriptions": subs}]}))
        subprocess.run(["sh", "cron"], cwd=tmp, env=env, timeout=25, check=True)
        assert [(p, h.get("X-HWID")) for p, h in REQUESTS[-2:]] == [("/identified", hwid), ("/plain", None)]
        saved = json.loads(state.read_text())
        assert len(saved["profiles"][0]["proxies"]) == 2
        subs = saved["profiles"][0]["subscriptions"]
        assert [s["updateIntervalHours"] for s in subs] == [2, 12, 0]

        # Three hours after the last fetch only the two-hour subscription is due.
        now = subs[0]["lastFetched"]
        for sub in subs[:2]:
            sub["lastFetched"] = sub["lastRefreshAttempt"] = now - 3 * 3600000
        Feed.intervals["/identified"] = ["24"]
        state.write_text(json.dumps(saved))
        before = len(REQUESTS)
        subprocess.run(["sh", "cron"], cwd=tmp, env=env, timeout=25, check=True)
        assert [p for p, _ in REQUESTS[before:]] == ["/identified"]
        assert json.loads(state.read_text())["profiles"][0]["subscriptions"][0]["updateIntervalHours"] == 24
        saved = json.loads(state.read_text())
        sub = saved["profiles"][0]["subscriptions"][0]
        sub.update(url=url + "/redirect", lastFetched=0, lastRefreshAttempt=0)
        state.write_text(json.dumps(saved))
        before = len(REQUESTS)
        for _ in range(2):
            subprocess.run(["sh", "cron"], cwd=tmp, env=env, timeout=25, check=True)
        assert [p for p, _ in REQUESTS[before:]] == ["/redirect"]
        failed = json.loads(state.read_text())["profiles"][0]["subscriptions"][0]
        assert failed["lastError"] and failed["updateIntervalHours"] == 24 and failed["lastFetched"] == 0
        assert "not-for-the-ui" not in log.read_text() + state.read_text()
        assert all(hwid not in file.read_text() for file in (log, state, tmp / "curl-args"))
        identity.write_text("invalid\nX-Other: example\n")
        before = len(REQUESTS)
        assert not request(sendHwid=True)["ok"] and len(REQUESTS) == before
        assert request()["ok"] and not REQUESTS[-1][1].get("X-HWID")
        server.shutdown()


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as folder:
        check(Path(folder))
    print("PASS HTTPS router ID opt-in, auth, persistence, redirect protection, cron isolation and invalid identity")
