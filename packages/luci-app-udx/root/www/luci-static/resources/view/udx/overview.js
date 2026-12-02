'use strict';
'require view';
'require udx';
'require udx.network as networkUI';
'require udx.sim as simUI';
'require udx.advanced as advancedUI';

/* 数据看板：信号环 + 存储 + 原「移动网络 / SIM卡 / 高级」的全部功能卡片。
 * 按用户要求把三个子页合并进来并删掉它们的菜单项，因此这里不再只读：
 * 连接、频段、运营商、APN 表单与 AT 终端、IMEI 写入都可直接操作。
 * 构建逻辑在 udx/network.js / udx/sim.js / udx/advanced.js 三个模块里，
 * 本视图只负责装配卡片与统一轮询——构造一次，update() 刷新，不重建表单。 */
var BRANDS = {
    china_mobile : 'China Mobile',
    china_unicom : 'China Unicom',
    china_telecom : 'China Telecom',
    china_broadnet : 'China Broadnet'
};
var SIM_STATE = {
    READY : {text : 'Ready', tone : 'ok'},
    REFRESHING : {text : 'Reading', tone : 'warn'}
};
/* Most important volume first: a full overlay loses the configuration, a full
 * /tmp only the running state. Never merge them into one percentage. */
var MOUNT_ORDER = [ '/overlay', '/tmp', '/', '/rom' ];
/* The dashboard names a mount by what it is *for*; the path itself is printed
 * underneath, so nothing is hidden. `rootfs` / `overlay` / `tmpfs` are the
 * kernel's own words and stay on the hardware page, where the column header
 * literally reads "Mount point" and a reader is already in df territory. */
var MOUNT_LABEL = {
    '/' : _('System partition'),
    '/rom' : _('System partition, read-only image'),
    '/overlay' : _('Settings and installed packages'),
    '/tmp' : _('Temporary files')
};

return view.extend({
    load : function() {
        return Promise.all([
            udx.getStatus(),
            L.resolveDefault(udx.getAPN(), {})
        ]).then(function(rows) {
            return networkUI.build(rows[0], rows[1]);
        }).then(function(parts) {
            parts.sim = simUI.build();
            parts.advanced = advancedUI.build();
            return parts;
        });
    },
    render : function(initial) {
        udx.injectStyles();
        /* initial 是 load() 组装好的对象；状态轮询只认 parts.status，
           把整个对象传给 udx.cellular() 会得到空状态。 */
        var parts = initial;
        var snapshot = parts.status || {};

        function c(d) {
            return udx.cellular(d);
        }
        function operatorText(d) {
            var op = c(d).operator || {};
            return BRANDS[op.brand] ? _(BRANDS[op.brand])
                                    : (op.name || op.short_name || null);
        }
        function ratText(d) {
            var cell = udx.servingCell(d) || {};
            if (!cell.rat)
                return null;
            if (cell.rat === 'nr')
                return ((c(d).nr_capability || {}).mode === 'nsa_only') ? _('5G NSA')
                                                                        : _('5G NR');
            return (cell.rat === 'lte') ? _('4G LTE') : String(cell.rat).toUpperCase();
        }
        /* Signal ring: an SVG gauge drawn with udx.svgEl (SVG namespace) so it
         * paints correctly. The arc is a stroked <circle> whose dash is set to
         * score/100 of the circumference; the centre holds the RSRP value and
         * level. Everything is styled through CSS custom properties so the two
         * themes (light / dark) drive the colours and no literal is hardcoded. */
        function buildSignalRing() {
            var R = 78, C = 2 * Math.PI * R, GAP = 20;
            var cx = 96, cy = 96;
            var track = udx.svgEl('circle',
                { cx : cx, cy : cy, r : R, class : 'udx-ring-track',
                  'stroke-width' : 14, fill : 'none' });
            var arc = udx.svgEl('circle',
                { cx : cx, cy : cy, r : R, class : 'udx-ring-arc',
                  'stroke-width' : 14, fill : 'none',
                  'stroke-linecap' : 'round',
                  'stroke-dasharray' : '0 ' + C,
                  'stroke-dashoffset' : C * 0.25,
                  transform : 'rotate(-90 ' + cx + ' ' + cy + ')' });
            var value = E('span', {class : 'udx-ring-value'}, '—');
            var unit = E('span', {class : 'udx-ring-unit'}, 'dBm');
            var level = E('span', {class : 'udx-ring-level'}, '');
            var sub = E('span', {class : 'udx-ring-sub'}, 'RSRP');
            var svg = udx.svgEl('svg',
                { viewBox : '0 0 192 192', class : 'udx-ring-svg', role : 'img' },
                track, arc);
            var node = E('div', {class : 'udx-ring'}, [
                svg,
                E('div', {class : 'udx-ring-center'}, [
                    E('div', {class : 'udx-ring-val'}, [ value, unit ]),
                    level, sub
                ])
            ]);
            return {
                node : node,
                set : function(score, text, levelText, levelColor) {
                    var s = Math.max(0, Math.min(100, Number(score) || 0));
                    var len = C * s / 100;
                    /* Cap a full ring at slightly less than 360° so the rounded
                     * caps don't overlap into a solid circle. */
                    if (s >= 99.5)
                        len = C - GAP;
                    arc.setAttribute('stroke-dasharray', len + ' ' + C);
                    arc.style.stroke = levelColor || 'var(--udx-ring-ok)';
                    value.textContent = (text === null || text === undefined) ? '—' : String(text);
                    level.textContent = levelText || '';
                    level.style.color = levelColor || '';
                }
            };
        }
        function ipv6List(d) {
            var list = (d.cellular_kernel || {}).ipv6_global_addresses || [];
            return list.map(function(x) {
                return (x && x.address) ? x.address : x;
            }).filter(function(x) {
                return typeof x === 'string' && x.length > 0;
            });
        }
        /* Two `mono()` seconds in the same clock domain: the snapshot time minus
         * the moment the PDP came up. netifd's wan.uptime is only a fallback for
         * old firmware that has no connected_uptime yet. */
        function sessionUptime(d) {
            var cellular = c(d), session = cellular.data_session || {},
                wan = ((d.cellular_netifd || {}).wan || {});
            if (session.connected_uptime !== undefined && session.connected_uptime !== null &&
                cellular.uptime !== undefined && cellular.uptime !== null)
                return Math.max(0, Number(cellular.uptime) - Number(session.connected_uptime));
            if (session.uptime !== undefined && session.uptime !== null)
                return Number(session.uptime);
            if (cellular.state === 'pdp_active' && wan.uptime !== undefined && wan.uptime !== null)
                return Number(wan.uptime);
            return null;
        }
        /* A pill coloured by an arbitrary signal colour rather than by a token. */
        function setSignalPill(node, quality, fallback) {
            udx.setPill(node, quality ? quality.label : fallback, 'neutral');
            if (quality) {
                node.style.color = quality.color;
                node.style.background = 'transparent';
                node.style.borderColor = quality.color;
            }
            return node;
        }
        /* `error` describes the whole probe object and is populated in perfectly
         * healthy states: "No IPv6 address" on every v4-only session, and
         * "Not sampled yet" for the first second after boot. Painting the row
         * red on a non-empty error turns every v4-only user into a fake alarm,
         * so the message is only ever used as the reason text; red is reserved
         * for a probe that actually failed.
         *
         * Freshness comes from `age_seconds`, never from subtracting `at`
         * against the browser clock (the device RTC can jump). */
        function latency(d, family) {
            var value = d.latency;
            if (!value)
                return {text : _('Not enabled'), tone : null, reason : null};

            var error = String(value.error || '');
            /* No `ping` in the image: nothing will ever fill these rows in, so
             * they must not sit on "Measuring" forever and must not go red —
             * the link is fine, the probe simply cannot run. Grey, with the
             * reason stated once underneath. */
            if (/ping is not installed/i.test(error))
                return {text : _('No ping tool'), tone : null,
                        reason : _('This firmware has no ping tool installed, so latency cannot be measured.')};
            var age = (value.age_seconds === null || value.age_seconds === undefined ||
                       !isFinite(Number(value.age_seconds))) ? null
                                                                : Number(value.age_seconds);
            var reason = error || null;
            if (age !== null && age >= 60)
                reason = (reason ? reason + ' · ' : '') + _('last sample: %s')
                                                             .replace('%s', udx.ageText(age) || '');

            if (family === 'ipv6' && !ipv6List(d).length)
                return {text : _('No IPv6 address'), tone : null, reason : reason};

            var ms = value[family + '_ms'];
            if (ms !== null && ms !== undefined && isFinite(Number(ms)))
                return {text : Math.round(Number(ms)) + ' ms',
                        /* A number nobody refreshed is not a fresh measurement. */
                        tone : (age !== null && age >= 60) ? null : udx.level('latency', ms),
                        reason : reason};

            if (value.at === null || value.at === undefined)
                return {text : _('Measuring'), tone : null, reason : reason};
            if (/not sampled/i.test(error))
                return {text : _('Measuring'), tone : null, reason : reason};
            if (/no ipv6/i.test(error))
                return {text : _('No IPv6 address'), tone : null, reason : reason};
            if (new RegExp(family, 'i').test(error))
                return {text : (age !== null && age >= 60) ? _('Not available') : _('Timed out'),
                        tone : (age !== null && age >= 60) ? null : 'bad',
                        reason : reason};
            return {text : _('Not available'), tone : null, reason : reason};
        }

        /* ---------------- card 1: signal ring (hero hub) ----------------
         * A round gauge is the focal point. Around it sit three dense panels:
         *   left  — identity / connection (carrier, RAT, SIM, APN, IMEI)
         *   right — performance (throughput, temperature, QoS class, RAM)
         *   below — two metric strips (RF params, then addressing / latency /
         *           session / device). This folds network / sim / data / rate /
         *           thermal cards into one hero; disk space stays its own card. */
        var ring = buildSignalRing();

        /* Left panel: connection / identity (key-value rows). */
        var lOperator = udx.row(_('Carrier'));
        var lRat = udx.row(_('Network mode'));
        var lSim = udx.row(_('SIM'));
        var lApn = udx.row(_('APN'));
        var lImei = udx.row('IMEI');
        var lImsi = udx.row('IMSI');
        var blockLeft = E('div', {class : 'udx-ring-panel'},
            [ lOperator.node, lRat.node, lSim.node, lApn.node, lImei.node, lImsi.node ]);

        /* Right panel: performance / system (key-value rows). */
        var rDown = udx.row('↓ ' + _('Downlink'));
        var rUp = udx.row('↑ ' + _('Uplink'));
        var rTemp = udx.row(_('Temperature'));
        var rQci = udx.row(_('QoS class'));
        var rRam = udx.row(_('RAM used'));
        var rCpu = udx.row(_('CPU'));
        var blockRight = E('div', {class : 'udx-ring-panel'},
            [ rDown.node, rUp.node, rTemp.node, rQci.node, rRam.node, rCpu.node ]);

        /* Bottom strip #1: RF / cell params. */
        var ringRsrq = udx.row('RSRQ'), ringSinr = udx.row('SINR');
        var ringBand = udx.row(_('Band')), ringPci = udx.row(_('PCI / ARFCN'));
        var ringCell = udx.row(_('TAC / Cell'));
        var metricStrip1 = E('div', {class : 'udx-hub-strip'},
            [ ringRsrq.node, ringSinr.node, ringBand.node, ringPci.node, ringCell.node ]);

        /* Bottom strip #2: addressing / latency / session / device. */
        var ringIp4 = udx.row('IPv4'), ringIp6 = udx.row('IPv6');
        var ringDns = udx.row('DNS');
        var ringLat4 = udx.row(_('Ping v4')), ringLat6 = udx.row(_('Ping v6'));
        var ringSession = udx.row(_('Session')), ringDevice = udx.row(_('Device'));
        var metricStrip2 = E('div', {class : 'udx-hub-strip udx-hub-strip-2'},
            [ ringIp4.node, ringIp6.node, ringDns.node, ringLat4.node, ringLat6.node,
              ringSession.node, ringDevice.node ]);

        var signal = udx.card(_('Signal'), {wide : true});
        signal.node.classList.add('udx-ring-card');
        signal.body.appendChild(E('div', {class : 'udx-ring-cell'},
            [ blockLeft, ring.node, blockRight ]));
        signal.body.appendChild(metricStrip1);
        signal.body.appendChild(metricStrip2);

        /* ---------------- card 2: storage (wide, horizontal) ---------------- */
        var storage = udx.card(_('Disk space'), {wide : true});
        storage.node.classList.add('udx-disk-card');

        /* ---------------- 合并进来的功能卡片 ----------------
         * 原移动网络/SIM卡/高级三个子页的 panel 全部转成 udx.card。
         * appendChild 是移动节点，事件与闭包引用不会丢；不要再挂 p.node，
         * 否则会出现双重边框与双重内边距。 */
        function featureCard(title, id) {
            var card = udx.card(title, {wide : true});
            card.node.classList.add('udx-feature-card');
            if (id)
                card.node.id = id;
            return card;
        }
        function panelCard(title, p, id) {
            var card = featureCard(title, id);
            var hint = p.head && p.head.children[1];
            if (hint && hint.textContent)
                card.body.appendChild(E('div', {class : 'udx-note udx-feature-hint'}, hint.textContent));
            card.body.appendChild(p.body);
            card.body.appendChild(p.foot);
            return card.node;
        }

        /* 表单在 load() 里已 render 成 Promise，这里一次性塞进各自的面板 */
        parts.connection.panel.body.appendChild(parts.forms[0]);
        parts.bands.panel.body.appendChild(parts.forms[1]);
        parts.bands.panel.body.appendChild(parts.bands.applied.node);
        parts.apn.panel.body.appendChild(parts.forms[2]);

        var lockPanel = udx.panel(_('Cell locks'));
        lockPanel.body.appendChild(parts.bands.locks.node);

        var networkCards = [
            panelCard(_('Connection'), parts.connection.panel, 'udx-connection'),
            panelCard(_('Band locking'), parts.bands.panel, 'udx-band-locking'),
            panelCard(_('Serving and neighbouring cells'), parts.bands.cellPanel, 'udx-serving-cells'),
            panelCard(_('Cell locks'), lockPanel, 'udx-cell-locks'),
            panelCard(_('Registration'), parts.operators.panel, 'udx-registration'),
            panelCard(_('Operator scan'), parts.operators.scanPanel, 'udx-operator-scan'),
            panelCard(_('Manual registration'), parts.operators.manualPanel, 'udx-manual-registration'),
            panelCard(_('Current APN'), parts.apn.panel, 'udx-current-apn'),
            panelCard(_('Templates'), parts.apn.templatePanel, 'udx-apn-templates'),
            panelCard(_('Carrier APNs'), parts.apn.providerPanel, 'udx-carrier-apns')
        ];

        var simIdentity = featureCard(_('Identification result'), 'udx-sim-identification');
        simIdentity.body.appendChild(parts.sim.rows.node);
        simIdentity.body.appendChild(parts.sim.empty);
        var simCards = [
            simIdentity.node,
            panelCard(_('Recent card activity'), parts.sim.records, 'udx-sim-activity'),
            panelCard(_('Re-identify'), parts.sim.actions, 'udx-sim-reidentify')
        ];
        var advancedCards = [
            panelCard(_('AT terminal'), parts.advanced.at, 'udx-at-terminal'),
            panelCard(_('IMEI'), parts.advanced.imeiPanel, 'udx-imei')
        ];

        /* ---------------- recent events + actions ---------------- */
        var events = udx.panel(_('Recent events'), _('Last 20, this session only'));
        var eventBody = E('div', {});
        events.body.appendChild(eventBody);
        events.foot.hidden = false;
        var refresh = udx.button(_('Refresh'), function() {
            return udx.getStatus().then(function(d) {
                update(d);
                return d;
            });
        });
        var reconnect = udx.button(_('Reconnect data'), function() {
            return udx.execute('disconnect', {}).then(function() {
                return udx.execute('connect', {automatic : false});
            });
        });
        /* SIM 页已并入看板，诊断卡片就在本页，改用锚点而非已删除的路由 */
        var diagnose = E('a', {class : 'cbi-button cbi-button-action', href : '#udx-sim-identification'},
                         _('SIM problem? Go to diagnostics'));
        events.foot.appendChild(refresh);
        events.foot.appendChild(reconnect);
        events.foot.appendChild(E('span', {class : 'udx-right'}, diagnose));

        var banner = udx.banner();

        function storageRows(d) {
            var rows = (d.storage || []).slice();
            rows.sort(function(a, b) {
                var ai = MOUNT_ORDER.indexOf(a.mount), bi = MOUNT_ORDER.indexOf(b.mount);
                return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
            });
            return rows;
        }

        function updateEvents(list) {
            eventBody.textContent = '';
            if (!list.length) {
                eventBody.appendChild(E('div', {class : 'udx-empty'},
                                        _('No events yet. Network, SIM and cell changes will be listed here.')));
                return;
            }
            list.forEach(function(e) {
                eventBody.appendChild(E('div', {class : 'udx-evt'}, [
                    E('time', {}, e.time || '--:--'), E('span', {}, e.text)
                ]));
            });
        }

        /* Top banner, in priority order: a card being read, a card that cannot
         * be read, an uncertain modem state, a speed test in progress, a stale
         * snapshot. The first three are real problems and stay loud. A speed
         * test makes the telemetry lag by design, so during a run the stale
         * warning drops to a grey line instead of an amber alarm — and it is
         * not simply hidden, because "the numbers are a bit old" is still
         * information the user needs. */
        function paintBanner(d) {
            if (!d)
                return;
            var cellular = c(d), simState = (cellular.sim || {}).state;
            if (simState === 'REFRESHING')
                banner.show('warn', _('The card is being read. Identity fields stay blank until the modem answers.'));
            else if (simState !== 'READY')
                banner.show('bad',
                            _('The SIM card is not readable. Check that the card is seated the right way round and in the right slot; if it is, the card itself may have failed.'));
            else if (cellular.state === 'uncertain')
                banner.show('warn', udx.uncertainText({}));
            else if (udx.speedRunning())
                banner.show('neutral', _('A speed test is running, so status refresh may lag.'));
            else if (cellular.stale) {
                var age = udx.ageText(cellular.snapshot_age_seconds);
                banner.show('warn', age ? _('The data may be out of date; last updated') + ' ' + age
                                        : _('The data may be out of date; refresh to update it.'));
            }
            else
                banner.hide();
        }

        function update(d) {
            snapshot = d;
            var cellular = c(d), cell = udx.servingCell(d) || {}, simState = (cellular.sim || {}).state;
            var live = cellular.state === 'pdp_active';

            paintBanner(d);

            /* ---- 1 signal ring hub ---- */
            var quality = udx.signalQuality('rsrp', cell.rsrp);
            setSignalPill(signal.badge, quality, live ? _('Not available') : _('Searching'));
            var rq = udx.signalQuality('rsrq', cell.rsrq),
                sq = udx.signalQuality('sinr', cell.sinr);
            if (quality) {
                ring.set(quality.score, String(cell.rsrp), _(quality.label), quality.color);
            }
            else {
                ring.set(0, live ? _('Not available') : _('Searching'),
                         live ? _('Not available') : _('Searching'), null);
            }

            /* Left panel: carrier + RAT + SIM + APN + IMEI + IMSI. */
            var op = operatorText(d), rat = ratText(d);
            lOperator.set(op || (live ? _('Unknown') : _('Searching')));
            lRat.set(rat || _('Not available'));
            var physical = cellular.physical_sim || {}, slot = physical.slot;
            var simInfo = SIM_STATE[simState] || {text : simState, tone : 'bad'};
            lSim.set((slot === undefined || slot === null)
                         ? (simState ? _(simInfo.text) : _('No card'))
                         : 'SIM ' + (slot + 1) + ' · ' + (simState ? _(simInfo.text) : ''));
            lSim.value.style.color = simState === 'READY' ? udx.tone('ok').fg : '';
            var session = cellular.data_session || {};
            lApn.set(session.network_apn || session.apn || _('Not available'));
            lImei.set(cellular.imei || _('Not available'));
            lImsi.set(cellular.imsi || _('Not available'));

            /* Right panel: throughput + temperature + QoS + RAM + CPU. */
            var qos = cellular.qos || {};
            rDown.set(udx.rateText(qos.ambr_downlink_kbps));
            rUp.set(udx.rateText(qos.ambr_uplink_kbps));
            var temps = (d.thermal || []).filter(function(r) {
                return r.temperature_c !== null && r.temperature_c !== undefined &&
                       isFinite(Number(r.temperature_c));
            });
            if (temps.length) {
                var hottest = temps.reduce(function(a, b) {
                    return Number(a.temperature_c) >= Number(b.temperature_c) ? a : b;
                });
                var peak = Number(hottest.temperature_c), tkey = udx.level('temperature', peak);
                rTemp.set(peak.toFixed(1) + ' ℃', tkey);
            }
            else {
                rTemp.set(_('Not available'));
            }
            var qci = udx.qciInfo(qos.qci, qos.kind);
            rQci.set(qci.badge, qci.tone);
            rQci.node.title = qci.text || '';
            var mem = d.memory || {};
            var ramUsed = (mem.total && (mem.total - (mem.available || mem.free) > 0))
                              ? udx.bytesText(mem.total - (mem.available || mem.free)) : null;
            rRam.set(ramUsed
                         ? ramUsed + ' / ' + (udx.bytesText(mem.total) || '—')
                         : (udx.bytesText(mem.total) || _('Not available')));
            /* CPU: the hottest policy's current frequency. */
            var cpuRows = (d.cpu || []);
            var cpuTxt = null;
            if (cpuRows.length) {
                var mhz = Number(cpuRows[0].current_khz) / 1000;
                cpuTxt = (isFinite(mhz) ? mhz.toFixed(0) + ' MHz' : null);
            }
            rCpu.set(cpuTxt || _('Not available'));

            /* Bottom strip #1: RF / cell params. */
            ringRsrq.set((cell.rsrq === undefined || cell.rsrq === null)
                             ? _('Not available') : String(cell.rsrq) + ' dB');
            ringRsrq.value.style.color = rq ? rq.color : '';
            ringSinr.set((cell.sinr === undefined || cell.sinr === null)
                             ? _('Not available') : String(cell.sinr) + ' dB');
            ringSinr.value.style.color = sq ? sq.color : '';
            var bandwidth = (cell.bandwidth_mhz === undefined || cell.bandwidth_mhz === null)
                                ? null : cell.bandwidth_mhz + ' MHz';
            ringBand.set([ cell.band || cell.band_candidates, bandwidth ]
                             .filter(function(x) {
                                 return x !== null && x !== undefined && x !== '';
                             }).join(' · ') || _('Not available'));
            ringPci.set([ (cell.pci === undefined || cell.pci === null) ? null : 'PCI ' + cell.pci,
                          (cell.arfcn === undefined || cell.arfcn === null) ? null
                                                                           : 'ARFCN ' + cell.arfcn ]
                            .filter(Boolean).join(' · ') || _('Not available'));
            ringCell.set([ cell.tac || null, cell.cell_id || null ]
                             .filter(Boolean).join(' / ') || _('Not available'));

            /* Bottom strip #2: addressing / latency / session / device. */
            ringIp4.set(session.ipv4 || _('Not available'));
            var v6 = ipv6List(d);
            ringIp6.set(v6.length ? v6[0] : _('Not available'));
            ringIp6.node.title = v6.length > 1 ? v6.join('\n') : '';
            var dns = (session.dns || []);
            ringDns.set(dns.length ? dns[0] : _('Not available'));
            ringDns.node.title = dns.length > 1 ? dns.join('\n') : '';
            var l4 = latency(d, 'ipv4'), l6 = latency(d, 'ipv6');
            ringLat4.set(l4.text, l4.tone);
            ringLat4.node.title = l4.reason || '';
            ringLat6.set(l6.text, l6.tone);
            ringLat6.node.title = l6.reason || '';
            ringSession.set(udx.durationText(sessionUptime(d)));
            ringDevice.set(udx.durationText(cellular.uptime));

            /* ---- 2 storage: horizontal grid, one tile per volume ---- */
            var rows = storageRows(d);
            storage.body.textContent = '';
            if (!rows.length) {
                storage.body.appendChild(E('div', {class : 'udx-empty'},
                                           _('No filesystem information available.')));
            }
            var diskGrid = E('div', {class : 'udx-disk-grid'});
            rows.forEach(function(volume) {
                var total = volume.total_bytes, free = volume.free_bytes;
                var used = (total === null || total === undefined || free === null ||
                            free === undefined)
                               ? null
                               : Number(total) - Number(free);
                var pct = (used === null || !Number(total)) ? null : used / Number(total) * 100;
                var key2 = volume.readonly ? 'neutral' : udx.level('storage', pct);
                var volumeBar = udx.bar();
                volumeBar.set(volume.readonly ? 100 : (pct === null ? 0 : pct),
                              volume.readonly ? 'neutral' : (key2 || 'neutral'));
                var valueText, pctText, freeText;
                if (volume.readonly) {
                    valueText = E('span', {}, [
                        E('b', {}, udx.bytesText(total) || '—'), ' · ' + _('Read only')
                    ]);
                    pctText = '';
                    freeText = _('Read only');
                }
                else if (used === null) {
                    valueText = E('span', {}, _('Not available'));
                    pctText = '';
                    freeText = _('Not available');
                }
                else {
                    valueText = E('span', {}, [
                        E('b', {style : 'color:' + udx.tone(key2).fg}, udx.bytesText(used)),
                        ' / ' + (udx.bytesText(total) || '—')
                    ]);
                    pctText = (pct === null ? '' : pct.toFixed(0) + '%');
                    freeText = _('Free') + ' ' + (udx.bytesText(free) || '—');
                }
                /* File-system type + backing source give the tile real density. */
                var fsLine = [ volume.type || null, volume.source || null ]
                                 .filter(Boolean).join(' · ');
                var tile = E('div', {class : 'udx-disk-tile'}, [
                    E('div', {class : 'udx-disk-nm'}, [
                        E('b', {}, MOUNT_LABEL[volume.mount] || volume.mount),
                        E('span', {}, volume.mount)
                    ]),
                    E('div', {class : 'udx-disk-fs'}, fsLine || ''),
                    E('div', {class : 'udx-disk-bd'}, volumeBar.node),
                    E('div', {class : 'udx-disk-vl'}, valueText),
                    E('div', {class : 'udx-disk-free'}, freeText),
                    E('div', {class : 'udx-disk-pct'}, pctText)
                ]);
                if (key2 === 'bad' || key2 === 'warn')
                    tile.classList.add('udx-disk-' + key2);
                diskGrid.appendChild(tile);
            });
            storage.body.appendChild(diskGrid);
            storage.body.appendChild(E('div', {class : 'udx-note', style : 'margin-top:8px'},
                                       _('Below 70% is normal, 70-85% is filling up, above 85% needs attention. Read-only volumes are listed but not coloured.')));

            /* 事件只算一次，同时喂给最近事件与 SIM 活动卡，避免重复插入 */
            var eventList = udx.accumulateEvents(d);
            updateEvents(eventList);
            parts.connection.update(d);
            parts.bands.update(d);
            parts.operators.update(d);
            parts.apn.update(d);
            parts.sim.update(d, eventList);

            /* ---- action availability: fail-open on stale snapshots ---- */
            var reason = udx.readonlyReason(d, 'connect');
            reconnect.disabled = !!reason;
            reconnect.title = reason || '';
            refresh.disabled = false;
        }

        var error = udx.watch(udx.getStatus, update, parts.status);
        /* 测速开始/结束会让状态快照滞后；banner 与连接页按钮都依赖测速态。
           整个页面只订阅一次 speedWatch，避免重复回调。 */
        udx.speedWatch(function(state) {
            parts.connection.onSpeed(state);
            paintBanner(snapshot);
        });

        /* 旧 cellular 入口带 ?tab=radio 等参数，现在没有 tab 了。
           只做滚动定位，绝不隐藏卡片——所有卡片都必须可见。 */
        (function() {
            var raw = String((window.location.search || '') + (window.location.hash || ''));
            var found = /[?&#]tab=([a-z]+)/i.exec(raw);
            if (!found)
                return;
            var targets = {
                connect : 'udx-connection', radio : 'udx-band-locking',
                bands : 'udx-band-locking', cells : 'udx-serving-cells',
                ops : 'udx-registration', operator : 'udx-registration',
                operators : 'udx-registration', apn : 'udx-current-apn'
            };
            var id = targets[found[1].toLowerCase()];
            if (!id)
                return;
            window.setTimeout(function() {
                var node = document.getElementById(id);
                if (node)
                    node.scrollIntoView();
            }, 0);
        })();

        var cards = [ signal.node, storage.node ]
            .concat(networkCards).concat(simCards).concat(advancedCards);
        return E('div', {class : 'udx-page'}, [
            banner.node, error,
            E('div', {class : 'udx-cards'}, cards),
            events.node
        ]);
    },
    handleSaveApply : null,
    handleSave : null,
    handleReset : null
});
