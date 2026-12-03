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
5. The 实时监控 chart had two producers writing into one series.  Device mode
   starts the poller in `Dt()` (1 s), but the browser-side counter `N()` was
   registered unconditionally right after, and it computed the rate from a byte
   counter that only moves when the poller lands.  On alternate ticks the delta
   was zero, so the plot alternated between a doubled rate and zero - an even
   triangle wave that says nothing about the link.  Drop `N()` in device mode,
   plot the `speed_now` bucket instead of the cumulative average, and stop
   smoothing the line.
6. `udx-speedtestd` reports bits/s; the page treated them as bytes/s and then
   multiplied by 8 again, so every figure was 8x high ("3.1 MB/s" on a link
   doing 3.1 Mbps).  Convert once where the device numbers enter the page.
7. Device mode never sent a node id (the node list has no `id` field), so the
   backend ranked by TCP connect time and always picked 和彩云 - a 1.1 MB PNG
   that finishes in 4 s and then reads zero.  Pin the 4 GB domestic mirror.
8. Default the concurrency to 4: measured 27.1 Mbps at 4 threads against
   16.8 Mbps at 8 on the reference unit.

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


def patch_sampling(path):
    """One producer per point, real instantaneous rate, no smoothing.

    Device mode already has its own producer: `O(0)` calls fl_speed_start and
    then `Dt()`, which polls fl_speed_status once a second and pushes
    addDataPoint(total_bytes/elapsed, latency).  The browser-side counter `N()`
    is registered unconditionally after the thread spawn, so it kept running and
    pushed a second series from `(bytesUsed-rt)/(now-it)`.  bytesUsed only moves
    when `Dt()` lands a poll, so on alternate ticks `N()` divided by a zero
    delta: the chart alternated between a doubled value and zero, which is the
    even triangle wave users saw.  Dropping `N()` in device mode leaves the
    poller as the single producer.

    The poller's own rate was the cumulative average (total/elapsed), which
    starts high and decays monotonically - it cannot show a dip, and it is the
    number already shown as 平均速度.  The status reply carries `speed_now`
    (the last 1 s bucket), so use that for the curve: same cadence, but it is
    the instantaneous value the chart is supposed to plot.

    `smooth:.3` drew cubic arcs through those points; turn it off so the line
    reports what was measured.
    """
    s = read(path)
    before = s
    s = s.replace("N(),lt.push(window.setInterval(N,1e3)),d.start()", "d.start()")
    s = s.replace("o=Number(t.elapsed||0),s=o>0?r/o:0;",
                  "o=Number(t.elapsed||0),s=Number(t.speed_now||0);")
    s = s.replace("smooth:.3", "smooth:0")
    # 6) udx-speedtestd reports bits/s (bucket_bytes * 8 / span).  The panel feeds
    #    that straight into m(), which treats its argument as BYTES/s and then
    #    multiplies by 8 again for the bit figure.  Every speed on the page was
    #    therefore 8x too high: a 3.1 Mbps link printed "3.1 MB/s" next to
    #    "25 Mbps", and 2.4 MB downloaded in 18 s was reported as 3.1 MB/s.
    #    Convert once, at the only place the device figures enter the page.
    if "Number(t.speed_now||0)/8" not in s:
        s = s.replace("Number(t.speed_now||0)", "Number(t.speed_now||0)/8")
    # 7) The device-side test sends no usable node id: the node list has no `id`
    #    field, so `e.id` is always undefined and the backend falls back to
    #    rank_nodes(), i.e. the node with the lowest TCP connect time.  That is
    #    always 和彩云 - a 1.1 MB PNG, which finishes in 4 s and then sits at
    #    zero for the rest of the run.  Pin the big domestic file instead; it is
    #    also the first entry in nodes.json, so the selector agrees with what is
    #    actually measured.
    s = s.replace("n.urlValue||n.groupMode?e&&`id`in e&&e.id||``:`hecaiyun`",
                  "`tsinghua_iso`")
    if s != before:
        write(path, s)
        print("  sampling patched:", os.path.relpath(path, ROOT))


def patch_threads(path):
    """Default to 4 concurrent downloads instead of 8.

    Measured on the reference unit (n28, RSRP -86, SINR +1.5), 10 s each,
    against the 4 GB清华大学 ISO: 1 thread 22.2 Mbps, 2 threads 21.0,
    4 threads 27.1, 8 threads 16.8.  Eight TLS streams outrun what this
    category of link can schedule and the aggregate falls; four is the peak and
    also the value the daemon's own config carries.
    """
    s = read(path)
    before = s
    s = s.replace("Number.isFinite(e)?Math.trunc(e):8));r.value=d(r.value)",
                  "Number.isFinite(e)?Math.trunc(e):4));r.value=d(r.value)")
    if s != before:
        write(path, s)
        print("  threads default:", os.path.relpath(path, ROOT))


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
            patch_sampling(p)
            patch_threads(p)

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
