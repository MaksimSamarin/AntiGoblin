#!/bin/sh
# Smoke-test exactly the release archive used by the updater on native ARM64.
set -eu
[ "$(uname -m)" = aarch64 ]
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
awk '/^release\(\) \{/ {p=1} p {print} p && /^}/ {exit}' scripts/xkeen/antigoblin-xray.sh > "$work/release.sh"
. "$work/release.sh"
release
curl -fsSL --retry 2 --proto '=https' --proto-redir '=https' --max-time 120 \
  -o "$work/core.zip" "https://github.com/XTLS/Xray-core/releases/download/v$VERSION/$ARCHIVE"
printf '%s  %s\n' "$ZIP_SHA" "$work/core.zip" | sha256sum -c -
unzip -p "$work/core.zip" xray > "$work/xray"
printf '%s  %s\n' "$BIN_SHA" "$work/xray" | sha256sum -c -
chmod 700 "$work/xray"
"$work/xray" version
node tests/transport-profiles.js --pinned "$work/xray"
node tests/native-hy2.js "$work/xray"
python3 - "$work/xray" <<'PY'
import json, socket, subprocess, sys, time
cfg = {"inbounds": []}
for part in ("02_relay", "03_inbounds"):
    with open("configs/xkeen/" + part + ".sample.json") as f:
        cfg["inbounds"].extend(json.load(f)["inbounds"])
for item in cfg["inbounds"]:
    item["listen"] = "127.0.0.1"
cfg["outbounds"] = [{"protocol":"blackhole","tag":"vless-reality"}]
with subprocess.Popen([sys.argv[1], "run", "-c", "stdin:"], stdin=subprocess.PIPE) as proc:
    try:
        proc.stdin.write(json.dumps(cfg).encode())
        proc.stdin.close()
        for _ in range(80):
            assert proc.poll() is None
            try:
                with socket.create_connection(("127.0.0.1", 61080), timeout=1) as sock:
                    sock.sendall(bytes.fromhex("050100"))
                    assert sock.recv(2) == bytes.fromhex("0500")
                break
            except ConnectionRefusedError:
                time.sleep(.1)
        else:
            raise RuntimeError("Xray failed to start")
        print("PASS native ARM64 Xray startup and SOCKS handshake")
    finally:
        proc.terminate()
PY
