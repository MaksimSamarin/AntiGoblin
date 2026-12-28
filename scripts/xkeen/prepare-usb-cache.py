#!/usr/bin/env python3
"""Build an offline Entware feed from the published package indexes for a USB image."""
import argparse
import concurrent.futures
import gzip
import hashlib
import re
import subprocess
import time
from pathlib import Path

# Base Entware runtime plus the utilities used by install.sh. No second SSH
# server or separate default login is needed on a router with NDMS accounts.
BASE = """libgcc libc libpthread librt entware-release findutils grep ldconfig
locales opkg zoneinfo-asia zoneinfo-europe opt-ndmsv2 poorbox busybox""".split()
APP = """xray uhttpd_kn iptables ipset conntrack jq gawk ca-bundle quickjs curl
coreutils-base64 cron wget-ssl tar gzip coreutils-timeout net-tools-netstat
unzip coreutils-sha256sum""".split()


def download(url):
    for attempt in range(3):
        try:
            return subprocess.check_output([
                "curl", "--proto", "=https", "--proto-redir", "=https",
                "--connect-timeout", "15", "--max-time", "360", "-4fsSL", url
            ])
        except subprocess.CalledProcessError:
            if attempt == 2:
                raise
            time.sleep(2 ** attempt)


def resolve(feeds):
    packages = {}
    for url, index in feeds:
        for block in gzip.decompress(index).decode("utf8", "replace").split("\n\n"):
            fields = dict(s.split(": ", 1) for s in block.splitlines()
                          if s and s[0].isalpha() and ": " in s)
            if "Package" in fields:
                # The Keenetic feed overrides the generic build, as in opkg.conf.
                packages[fields["Package"]] = (url, fields)
    ordered = {}
    visiting = set()

    def include(name):
        if name in ordered:
            return
        if name in visiting or name not in packages:
            raise ValueError("Unsupported dependency: " + name)
        visiting.add(name)
        url, pkg = packages[name]
        for dependency in pkg.get("Depends", "").split(","):
            if dependency.strip():
                include(dependency.strip())
        visiting.remove(name)
        filename = pkg["Filename"]
        if not re.fullmatch(r"[A-Za-z0-9+_.~-]+[.]ipk", filename):
            raise ValueError("Unexpected filename: " + name)
        if not re.fullmatch("[0-9a-f]{64}", pkg["SHA256sum"]):
            raise ValueError("Missing checksum: " + name)
        ordered[name] = (url, pkg)

    for package in BASE + APP:
        include(package)
    return ordered


def build(directory, url):
    directory.mkdir(parents=True, exist_ok=True)
    feeds = [(base, download(base + "/Packages.gz")) for base in (url, url + "/keenetic")]
    packages = resolve(feeds)

    def fetch(entry):
        base, pkg = entry
        file = directory / pkg["Filename"]
        digest = pkg["SHA256sum"]
        if not file.is_file() or hashlib.sha256(file.read_bytes()).hexdigest() != digest:
            data = download(base + "/" + file.name)
            if len(data) != int(pkg["Size"]) or hashlib.sha256(data).hexdigest() != digest:
                raise ValueError("Invalid package: " + file.name)
            file.write_bytes(data)
        return digest + "  " + file.name + "\n"

    with concurrent.futures.ThreadPoolExecutor(max_workers=5) as pool:
        checks = list(pool.map(fetch, packages.values()))
    (directory / "SHA256SUMS").write_bytes("".join(checks).encode("ascii"))
    print(f"USB cache: verified {len(checks)} packages")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("directory", type=Path)
    parser.add_argument("url")
    args = parser.parse_args()
    build(args.directory, args.url.rstrip("/"))
