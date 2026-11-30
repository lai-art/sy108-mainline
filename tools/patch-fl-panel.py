#!/usr/bin/env python3
"""Patch the vendored FlowLoss bundle under packages/luci-app-udx/root/www/fl.

Why this exists
---------------
/fl is a prebuilt Vue bundle (built from the MIT upstream in .fl/src, which is
NOT in this repo).  Three behaviours have to be changed for SY108 and they can
only be changed in the built artifact:

1. Device mode was gated on `location.hostname` matching 192.168.*.  SY108 has
   exactly one management address, so the gate adds nothing but a silent
   fallback to in-browser measurement (traffic leaving through the PC's WAN).
   Force it on.
2. `出口地址` used the cellular interface address.  In a mobile network the IPv4
   PDP address is CGNAT (e.g. 10.235.70.195), so it can never be the address the
   outside world sees.  Prefer the egress addresses the backend probes from the
   device itself through wwan0.
3. Asset filenames must follow content.  A rebuild that keeps the old hashed
   names (already happened: two different index-Df7mBekb.js, 134099 vs 134110
   bytes) leaves browsers running the previous panel from cache - which is the
   old browser-side speed test.

Run after any rebuild of .fl/src:  python tools/patch-fl-panel.py
Idempotent: re-running on an already patched tree only re-hashes names.
"""
import hashlib
import os
import re

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.normpath(os.path.join(HERE, "..", "packages/luci-app-udx/root/www/fl"))
ASSET_DIRS = ("assets/js", "assets/css")
NAME_RE = re.compile(r"^(?P<base>.+)-(?P<hash>[A-Za-z0-9_-]{8})(?P<ext>\.(?:js|css))$")


def read(p):
    with open(p, encoding="utf-8") as f:
        return f.read()


def write(p, s):
    with open(p, "w", encoding="utf-8", newline="") as f:
        f.write(s)


def patch_logic(path):
    s = read(path)
    before = s
    # 1) device mode: drop the 192.168.* hostname gate
    s = s.replace("&&/^192\\.168\\./.test(location.hostname)", "&&!0")
    # 2) egress address: prefer what the device itself reports as its public IP
    s = s.replace("t?.ipv6||t?.ipv4", "t?.egress_ipv4||t?.egress_ipv6||t?.ipv6||t?.ipv4")
    if s != before:
        write(path, s)
        print("  logic patched:", os.path.relpath(path, ROOT))
    return s != before


def strip_analytics(path):
    s = read(path)
    before = s
    s = re.sub(r"\n\s*<script type=\"text/javascript\">\s*\(function\(c,l,a,r,i,t,y\).*?</script>",
               "", s, flags=re.S)
    if s != before:
        write(path, s)
        print("  analytics stripped:", os.path.relpath(path, ROOT))


def main():
    html = os.path.join(ROOT, "index.html")
    strip_analytics(html)

    assets = []
    for d in ASSET_DIRS:
        full = os.path.join(ROOT, d)
        for fn in sorted(os.listdir(full)):
            p = os.path.join(full, fn)
            if os.path.isfile(p):
                assets.append(p)

    for p in [html] + assets:
        if p.endswith((".js", ".css")):
            patch_logic(p)

    # re-hash every hashed asset name from its current content
    rename = {}
    for p in assets:
        fn = os.path.basename(p)
        m = NAME_RE.match(fn)
        if not m:
            continue
        digest = hashlib.md5(open(p, "rb").read()).hexdigest()[:8]
        new = "%s-%s%s" % (m.group("base"), digest, m.group("ext"))
        if new != fn:
            rename[fn] = new

    for old, new in rename.items():
        d = "assets/js" if old.endswith(".js") else "assets/css"
        os.replace(os.path.join(ROOT, d, old), os.path.join(ROOT, d, new))
        print("  renamed:", old, "->", new)

    if rename:
        targets = [html] + [os.path.join(ROOT, d, fn) for d in ASSET_DIRS
                            for fn in os.listdir(os.path.join(ROOT, d))]
        for p in targets:
            s = read(p)
            o = s
            for old, new in rename.items():
                s = s.replace(old, new)
            if s != o:
                write(p, s)
                print("  refs updated:", os.path.relpath(p, ROOT))


if __name__ == "__main__":
    main()
