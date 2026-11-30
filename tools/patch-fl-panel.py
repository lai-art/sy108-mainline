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
3. Cached copies of the panel must never outlive a rebuild.  A rebuild that
   keeps the old file names (already happened: two different
   index-Df7mBekb.js, 134099 vs 134110 bytes) leaves the browser running the
   previous panel - which was the browser-side speed test.  Cache keys are
   content hashes appended as `?v=`, so file names stay stable.
4. The latency next to 出口地址 was a browser fetch timed with Date.now(), so it
   measured the PC's round trip to hicloud.  Take the device-side sample from
   device_netinfo (udx-deviced pings 223.5.5.5 / 2400:3200::1 over wwan0).

Run after any rebuild of .fl/src:  python tools/patch-fl-panel.py
Idempotent: the hashes are computed over the key-less text, so a second run
rewrites nothing.
"""
import hashlib
import os
import re

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.normpath(os.path.join(HERE, "..", "packages/luci-app-udx/root/www/fl"))
ASSET_DIRS = ("assets/js", "assets/css")
KEYED_RE = re.compile(r"(?P<name>[A-Za-z0-9_.\-]+\.(?:js|css))\?v=[0-9a-f]{8}")
REF_RE = re.compile(r"(?P<name>[A-Za-z0-9_.\-]+\.(?:js|css))(?:\?v=[0-9a-f]{8})?")


def read(p):
    with open(p, encoding="utf-8") as f:
        return f.read()


# The 国内-row latency probe is an anonymous async function in the bundle:
#   async function O(){ if(g.value) try{ ...fetch(hicloud)... }catch{...} _.push(...) }
# Match it through to its own reschedule call so the whole body can be swapped.
HICLOUD_RE = re.compile(r"async function O\(\)\{.*?setTimeout\(O,1e3\)\)\}", re.S)
HICLOUD_NEW = (
    "async function O(){if(g.value)try{"
    "let e=await(await fetch(`/cgi-bin/luci/admin/fancontrol/device_netinfo`,"
    "{cache:`no-store`})).json(),"
    "p=String(e&&(e.egress_ipv4||e.egress_ipv6||e.ipv6||e.ipv4)||``),"
    "t=Number(e&&(p.indexOf(`:`)>=0?e.lat_v6:e.lat_v4));"
    "t>0&&isFinite(t)?(u.value={ms:Math.round(t),level:y(t)},o.setLocalLatency(t)):"
    "(u.value={ms:`-`,level:``},o.setLocalLatency(0))}"
    "catch{u.value={ms:`-`,level:``},o.setLocalLatency(0)}"
    "_.push(window.setTimeout(O,3e4))}"
)


def write(p, s):
    with open(p, "w", encoding="utf-8", newline="") as f:
        f.write(s)


def patch_logic(path):
    s = read(path)
    before = s
    # 1) device mode: drop the 192.168.* hostname gate
    if "&&!0" not in s:
        s = s.replace("&&/^192\\.168\\./.test(location.hostname)", "&&!0")
    # 2) egress address: prefer what the device itself reports as its public IP
    if "egress_ipv4" not in s:
        s = s.replace("t?.ipv6||t?.ipv4", "t?.egress_ipv4||t?.egress_ipv6||t?.ipv6||t?.ipv4")
    # 3) 国内 row latency: the panel timed a browser fetch to hicloud, which is the
    #    PC's round trip, not the module's.  On SY108 that number is identical on
    #    broadband and on cellular, so it measures nothing.  Read the device-side
    #    sample instead (udx-deviced pings 223.5.5.5 / 2400:3200::1 over wwan0).
    if "connectivitycheck.platform.hicloud.com" in s:
        s = HICLOUD_RE.sub(lambda m: HICLOUD_NEW, s, count=1)
    if s != before:
        write(path, s)
        print("  logic patched:", os.path.relpath(path, ROOT))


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

    for p in assets:
        if p.endswith(".js"):
            patch_logic(p)

    # hash the key-less text, otherwise the key would hash itself
    keys = {}
    for p in assets:
        bare = KEYED_RE.sub(lambda m: m.group("name"), read(p))
        keys[os.path.basename(p)] = hashlib.md5(bare.encode("utf-8")).hexdigest()[:8]

    for p in [html] + assets:
        if not p.endswith((".html", ".js", ".css")):
            continue
        s = read(p)
        o = s

        def repl(m):
            name = m.group("name")
            return f"{name}?v={keys[name]}" if name in keys else m.group(0)

        s = REF_RE.sub(repl, s)
        if s != o:
            write(p, s)
            print("  cache keys:", os.path.relpath(p, ROOT))


if __name__ == "__main__":
    main()
