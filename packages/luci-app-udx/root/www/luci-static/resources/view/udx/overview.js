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
    REFRESHING : {text : 'Reading', tone : 'warn'},
    /* 合并「识别结果」卡后，这里要覆盖全部状态，否则缺卡会显示成 undefined */
    ABSENT : {text : 'No card', tone : 'bad'},
    BLOCKED : {text : 'Card blocked', tone : 'bad'},
    ERROR : {text : 'Card error', tone : 'bad'}
};
/* USB 协商速度等级 → 版本名 + 理论带宽。设备作为 USB 从设备工作，
 * 速度由 UDC 协商（current_speed），udx status 的 usb.speed 就是它。 */
var USB_SPEED = {
    'low-speed' : {ver : 'USB 1.0', mbps : 1.5},
    'full-speed' : {ver : 'USB 1.1', mbps : 12},
    'high-speed' : {ver : 'USB 2.0', mbps : 480},
    'super-speed' : {ver : 'USB 3.0', mbps : 5000},
    'super-speed-plus' : {ver : 'USB 3.1', mbps : 10000}
};
var USB_MODE = {
    'ncm' : 'NCM 网卡',
    'ncm-software' : 'NCM 网卡(软件)',
    'rndis' : 'RNDIS 网卡',
    'rndis-software' : 'RNDIS 网卡(软件)',
    'ecm' : 'ECM 网卡'
};
/* USB 角色：Device(gadget，插电脑) / Host(OTG，接网卡、U 盘)。
 * 后端现在只有 UDC 这一套字段，没有 role 时按「有 UDC 就是 Device」推断；
 * 以后 OTG 切 host，udx status 补 usb.role / usb.peer 即可直接用上。
 * 看板那一格用英文 Device/Host（用户 2026-12-09 要求），这是 USB 规范里的
 * 原词，比「设备模式」短，也不会跟整机工作模式混。 */
var USB_ROLE = {device : 'USB Device', host : 'USB Host'};
var USB_STATE = {
    'not attached' : '未连接',
    'attached' : '已接入',
    'powered' : '枚举中',
    'default' : '枚举中',
    'addressed' : '枚举中',
    'configured' : '已连接',
    'suspended' : '已挂起'
};
function usbRoleOf(usb) {
    if (!usb)
        return null;
    if (usb.role === 'host' || usb.role === 'device')
        return usb.role;
    if (usb.udc || usb.state)
        return 'device';
    return null;
}
function usbPeerName(peer) {
    if (!peer)
        return null;
    return peer.name || peer.product ||
           (peer.vid && peer.pid ? String(peer.vid) + ':' + String(peer.pid) : null);
}
/* 看板这格：名称槽「USB 模式」，数值槽一行写全 角色 · 链路 · 网卡类型，
 * 例如 Device · USB 3.0 · NCM。用户 2026-12-09 定的口径；RNDIS/ECM 时
 * 第三段自动换成对应名字（ncm-software / rndis-software 标「软」）。
 * 保持两行结构和旁边六格一致，才不会出现上一版那种对不齐。 */
var USB_PROFILE_SHORT = {
    'ncm' : 'NCM',
    'ncm-software' : 'NCM(软)',
    'rndis' : 'RNDIS',
    'rndis-software' : 'RNDIS(软)',
    'ecm' : 'ECM'
};
function usbCell(usb) {
    var role = usbRoleOf(usb), link, tone = null;
    if (!role)
        return {link : '未启用', tone : null};
    if (role === 'host') {
        var peer = usbPeerName(usb.peer);
        var ps = usb.peer && usb.peer.speed && USB_SPEED[usb.peer.speed]
                     ? USB_SPEED[usb.peer.speed].ver : null;
        link = [ 'Host', ps || (peer ? null : '未接入'), peer ].filter(Boolean).join(' · ');
        tone = peer ? 'ok' : null;
        return {link : link, tone : tone};
    }
    var m = usb.speed ? USB_SPEED[usb.speed] : null;
    var bits = [ 'Device' ];
    if (usb.state === 'configured' && m) {
        bits.push(m.ver);
        tone = 'ok';
    }
    else {
        bits.push('未连接');
    }
    if (usb.profile)
        bits.push(USB_PROFILE_SHORT[usb.profile] || usb.profile);
    return {link : bits.join(' · '), tone : tone};
}
/* 控制器能力上限：SY108 的 dwc3 是 super-speed（USB 3.0）。后端以后若给
 * usb.maximum_speed 就用它，没给就按这颗 SoC 的固定能力算。 */
var USB_MAX_SPEED = 'super-speed';
var USB_VER_RANK = {
    'USB 1.0' : 1,
    'USB 1.1' : 2,
    'USB 2.0' : 3,
    'USB 3.0' : 4,
    'USB 3.1' : 5
};
/* HOST 侧对端明细：product 字符串经常是空的，回退 VID:PID；
 * 网卡再补驱动名与实际 link speed（1000M/100M 比 "USB 3.0" 更能定位问题）。 */
function usbPeerDetail(peer) {
    if (!peer)
        return null;
    var bits = [];
    var name = usbPeerName(peer);
    if (name)
        bits.push(name);
    if (peer.vid && peer.pid)
        bits.push(String(peer.vid) + ':' + String(peer.pid));
    if (peer.driver)
        bits.push(peer.driver);
    if (peer.speed && USB_SPEED[peer.speed])
        bits.push(USB_SPEED[peer.speed].ver);
    if (peer.link_mbps)
        bits.push(peer.link_mbps + ' Mbps 链路');
    return bits.length ? bits.join(' · ') : null;
}
/* 鼠标悬停看明细：状态、协商带宽、网卡类型、UDC 名 */
function usbModeTitle(usb) {
    if (!usb)
        return '';
    var role = usbRoleOf(usb);
    var parts = [USB_ROLE[role] || '未知'];
    var st = USB_STATE[usb.state];
    if (st)
        parts.push(st);
    var m = usb.speed ? USB_SPEED[usb.speed] : null;
    if (usb.state === 'configured' && usb.speed)
        parts.push(m ? (m.mbps + ' Mbps ' + m.ver) : String(usb.speed));
    if (usb.profile)
        parts.push(USB_MODE[usb.profile] || usb.profile);
    var peer = usbPeerDetail(usb.peer);
    if (peer)
        parts.push(peer);
    var text = parts.join(' · ');
    if (usb.udc)
        text += '\nUDC ' + usb.udc;
    /* 硬件是 3.0、只协商到 2.0/1.1：基本是线或电脑口的问题，直接说出来 */
    var cap = USB_SPEED[usb.maximum_speed || USB_MAX_SPEED];
    if (role === 'device' && usb.state === 'configured' && m && cap &&
        (USB_VER_RANK[m.ver] || 0) < (USB_VER_RANK[cap.ver] || 0))
        text += '\n协商速率低于控制器上限（' + cap.ver + '），建议换 3.0 线或换电脑上的 3.0 口';
    if (role === 'host')
        text += '\nHOST 模式下 br-usb 管理口不可用，改用 Wi-Fi 或串口登录';
    return text + '\n点击进入「硬件 → USB」修改 USB 网卡类型';
}

/* 磁盘卡的排序与命名。删归属网络那段代码时误删过这两个常量，
 * 导致 "MOUNT_ORDER is not defined" 整页报错，这里补回。 */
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
        /* 5G NSA / 5G NR / 4G LTE：按「LTE 服务小区 + NR 服务小区是否同时存在」
         * 判（udx.networkType），不看 nr_capability 配置——配置只是允许什么，
         * 不代表当前真连上了。双连接时 LTE 锚点和 NR 辅载波同时 serving。 */
        function ratText(d) {
            var nt = udx.networkType(d);
            if (nt.label)
                return nt.label;
            var cell = udx.servingCell(d) || {};
            return cell.rat ? String(cell.rat).toUpperCase() : null;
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
        /* Carrier 的 msgid 被 po 译成「链路状态」，与下面「网络模式」等并列时
           叫「运营商」更准，直接写中文避开那条翻译。 */
        var lOperator = udx.row('运营商');
        var lRat = udx.row(_('Network mode'));
        var lSim = udx.row(_('SIM'));
        var lApn = udx.row(_('APN'));
        var lImei = udx.row('IMEI');
        var lImsi = udx.row('IMSI');
        /* 原「识别结果」卡的四行并进来：卡状态 / ICCID / 最近识别。
           归属网络已去掉——不漫游时它与「运营商」永远是同一个网络，纯重复；
           漫游状态由右侧「漫游」一行表达。
           ICCID 用 udx.reveal 保留点击显隐，IMSI 已在上面。 */
        var lCardState = udx.row(_('Card state'));
        var lIccid = udx.row('ICCID');
        var lIdentified = udx.row(_('Last identified'));
        /* 左右面板同样沿用原生 .cbi-section 的规格，只是内边距收一档，
           否则 20px 内边距会把 10 行 KV 撑得很高 */
        var PANEL_BOX = 'border:1px solid var(--hairline);' +
                        'border-radius:calc(var(--radius-base) * 2);' +
                        'padding:calc(var(--spacing) * 3) calc(var(--spacing) * 4);' +
                        'background:var(--surface);box-shadow:var(--app-shadow-sm);min-width:0';
        var blockLeft = E('div', {class : 'udx-ring-panel'});
        blockLeft.style.cssText = PANEL_BOX;
        [ lOperator.node, lRat.node, lSim.node, lCardState.node, lApn.node,
          lImei.node, lImsi.node, lIccid.node, lIdentified.node ]
            .forEach(function(n) { blockLeft.appendChild(n); });

        /* Right panel: performance / system (key-value rows). */
        /* 下面这批标签直接写中文：po 里缺这几条 msgid，而热推没法重编 .lmo，
           走 _() 只会原样显示英文。 */
        var rDown = udx.row('↓ ' + _('Downlink'));
        var rUp = udx.row('↑ ' + _('Uplink'));
        var rTemp = udx.row('温度');
        var rQci = udx.row('QoS 等级');
        var rRam = udx.row('内存占用');
        var rCpu = udx.row('CPU 频率');
        /* 原「注册状态」卡的两行并进来：注册状态 / 漫游（运营商与归属网络
           已在左面板，不重复） */
        var rReg = udx.row('注册状态');
        var rRoam = udx.row('漫游');
        /* 左面板 9 行，这里也凑到 9 行：注册是「网络附着」，
           数据连接是「PDP 是否激活」，两者不是一回事，都有排查价值。 */
        var rData = udx.row('数据连接');
        var blockRight = E('div', {class : 'udx-ring-panel'});
        blockRight.style.cssText = PANEL_BOX;
        [ rDown.node, rUp.node, rReg.node, rRoam.node, rData.node, rTemp.node,
          rQci.node, rRam.node, rCpu.node ]
            .forEach(function(n) { blockRight.appendChild(n); });

        /* Bottom strip #1: RF / cell params. */
        var ringRsrq = udx.row('RSRQ'), ringSinr = udx.row('SINR');
        /* 这行的值是「频段 · 带宽」（如 n41 · 20 MHz），原标签 _('Band') 被译成
           「带宽」，与显示内容对不上，改成「频段」。 */
        var ringBand = udx.row('频段'), ringPci = udx.row(_('PCI / ARFCN'));
        var ringCell = udx.row('TAC / 小区');
        var metricStrip1 = E('div', {class : 'udx-hub-strip'},
            [ ringRsrq.node, ringSinr.node, ringBand.node, ringPci.node, ringCell.node ]);

        /* Bottom strip #2: addressing / latency / session / device. */
        /* 名称写具体：原来的 IPv4 / Ping v4 / Session / 设备 太含糊，
           看不出是地址、延时还是时长（用户 2026-12-02 要求）。 */
        var ringIp4 = udx.row('IPv4 地址'), ringIp6 = udx.row('IPv6 地址');
        var ringDns = udx.row('DNS 服务器');
        var ringLat4 = udx.row('IPv4 延时'), ringLat6 = udx.row('IPv6 延时');
        /* 只留「会话时长」：设备运行时间与会话时长在未断线时几乎相同
           （开机 20 余秒即联网，此后一直连着），首页也已有「运行时间」磁贴。 */
        var ringSession = udx.row('会话时长');
        var ringUsb = udx.row('USB 模式');
        var metricStrip2 = E('div', {class : 'udx-hub-strip udx-hub-strip-2'},
            [ ringIp4.node, ringIp6.node, ringDns.node, ringLat4.node, ringLat6.node,
              ringSession.node, ringUsb.node ]);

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
            /* 不设 wide：让合并进来的功能卡片走两列网格。
               信号环与磁盘卡仍保留 wide，它们是横向布局，压进半屏会破。 */
            var card = udx.card(title);
            card.node.classList.add('udx-feature-card');
            if (id)
                card.node.id = id;
            return card;
        }
        /* 数据区圆角内框：用内联样式而不是纯 CSS 选择器。
           卡片结构是 .udx-card-b > .udx-panel-b > 数据区，层级会随合并变化，
           靠 CSS 后代选择器容易在某些分支上失效；内联样式不挑层级。 */
        /* 与 main.css 里原有 .cbi-section 的规格逐项对齐：
         *   border:1px solid var(--hairline)
         *   border-radius: calc(var(--radius-base) * 2)
         *   padding: calc(var(--spacing) * 5)
         *   background: var(--surface)
         *   box-shadow: var(--app-shadow-sm)
         * 这样新加的框与「当前频段限制」那张原生框看起来是同一套。 */
        var FRAME_STYLE = [
            'border:1px solid var(--hairline)',
            'border-radius:calc(var(--radius-base) * 2)',
            'padding:calc(var(--spacing) * 5)',
            'background:var(--surface)',
            'box-shadow:var(--app-shadow-sm)',
            'margin:0',
            'min-width:0'
        ].join(';');
        function frameBox(nodes) {
            var box = E('div', {class : 'udx-frame'});
            box.style.cssText = FRAME_STYLE;
            (nodes || []).forEach(function(n) {
                if (n)
                    box.appendChild(n);
            });
            return box;
        }
        function panelCard(title, p, id) {
            var card = featureCard(title, id);
            var hint = p.head && p.head.children[1];
            if (hint && hint.textContent)
                card.body.appendChild(E('div', {class : 'udx-note udx-feature-hint'}, hint.textContent));
            /* 数据区包一层框；按钮行留在框外，和「当前频段限制」的观感一致 */
            card.body.appendChild(frameBox([ p.body ]));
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
        var lockCardBody = null;   /* 小区锁定卡的内容区，稍后并入「最近事件」 */

        var networkCards = [
            panelCard(_('Connection'), parts.connection.panel, 'udx-connection'),
            panelCard(_('Band locking'), parts.bands.panel, 'udx-band-locking'),
            panelCard(_('Serving and neighbouring cells'), parts.bands.cellPanel, 'udx-serving-cells'),
            /* 「小区锁定」卡先建好，下面把「最近事件」并进去（events 在后面定义） */
            (function() {
                var card = featureCard(_('小区锁定'), 'udx-cell-locks');
                card.body.appendChild(lockPanel.body);
                lockCardBody = card.body;   /* 外层 var，等 events 定义后追加 */
                return card.node;
            })(),
            /* 注册状态四行已并入信号环左右面板，不再单独成卡。
               「手动注册」合并到「运营商扫描」卡的上部。 */
            (function() {
                var card = featureCard(_('运营商扫描'), 'udx-operator-scan');
                var mp = parts.operators.manualPanel;
                card.body.appendChild(E('div', {class : 'udx-apn-segment'}, [
                    E('div', {class : 'udx-apn-seg-t'}, mp.head ? mp.head.children[0].textContent : ''),
                    frameBox([ mp.body ]), mp.foot
                ].filter(Boolean)));
                var sp = parts.operators.scanPanel;
                var hint = sp.head && sp.head.children[1];
                card.body.appendChild(E('div', {class : 'udx-apn-segment udx-seg-divider'}, [
                    E('div', {class : 'udx-apn-seg-t'}, sp.head ? sp.head.children[0].textContent : ''),
                    hint && hint.textContent
                        ? E('div', {class : 'udx-note udx-feature-hint'}, hint.textContent) : null,
                    frameBox([ sp.body ]), sp.foot
                ].filter(Boolean)));
                return card.node;
            })(),
            /* 「运营商 APN」列表并入「当前 APN」卡：点「读取 SIM 运营商 APN」
               后结果直接显示在按钮下方，不用跳到另一张卡。 */
            (function() {
                var card = featureCard(_('当前 APN'), 'udx-current-apn');
                card.body.appendChild(E('div', {class : 'udx-note udx-feature-hint'},
                                        parts.apn.panel.head ? parts.apn.panel.head.children[0].textContent : ''));
                card.body.appendChild(parts.apn.panel.body);
                card.body.appendChild(parts.apn.panel.foot);
                /* 读取结果段：保留标题/说明，放在按钮正下方 */
                var pp = parts.apn.providerPanel;
                var hint = pp.head && pp.head.children[1];
                card.body.appendChild(E('div', {class : 'udx-apn-segment'}, [
                    E('div', {class : 'udx-apn-seg-t'}, pp.head ? pp.head.children[0].textContent : ''),
                    hint && hint.textContent
                        ? E('div', {class : 'udx-note udx-feature-hint'}, hint.textContent) : null,
                    frameBox([ pp.body ])
                ].filter(Boolean)));
                return card.node;
            })(),
            /* APN 模板独立成卡 */
            panelCard(_('APN 模板'), parts.apn.templatePanel, 'udx-apn-templates')
        ];

        /* 「识别结果」与「注册状态」四行已并入信号环左右面板，这两张卡不再单独出现；
           SIM 模块的 rows/empty 仍构建但不挂载（其数据由信号环面板直接读快照）。 */
        /* 「重新读取」与「最近读卡记录」合并成一张卡：
           上半是操作说明 + 按钮，下半是记录列表，中间用分隔段。 */
        var simCards = [
            (function() {
                var card = featureCard(_('读卡记录与重新读取'), 'udx-sim-activity');
                var a = parts.sim.actions;
                card.body.appendChild(E('div', {class : 'udx-apn-segment'}, [
                    E('div', {class : 'udx-apn-seg-t'}, a.head ? a.head.children[0].textContent : ''),
                    frameBox([ a.body ]), a.foot
                ].filter(Boolean)));
                var r = parts.sim.records;
                var hint = r.head && r.head.children[1];
                card.body.appendChild(E('div', {class : 'udx-apn-segment udx-seg-divider'}, [
                    E('div', {class : 'udx-apn-seg-t'}, r.head ? r.head.children[0].textContent : ''),
                    hint && hint.textContent
                        ? E('div', {class : 'udx-note udx-feature-hint'}, hint.textContent) : null,
                    frameBox([ r.body ]), r.foot
                ].filter(Boolean)));
                return card.node;
            })()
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
        var diagnose = E('a', {class : 'cbi-button cbi-button-action', href : '#udx-sim-activity'},
                         _('SIM problem? Go to diagnostics'));
        events.foot.appendChild(refresh);
        events.foot.appendChild(reconnect);
        events.foot.appendChild(E('span', {class : 'udx-right'}, diagnose));

        /* 「最近事件」并入「小区锁定」卡下部，不再单独占一整行 */
        if (lockCardBody) {
            lockCardBody.appendChild(E('div', {class : 'udx-apn-segment udx-seg-divider'}, [
                E('div', {class : 'udx-apn-seg-t'}, events.head ? events.head.children[0].textContent : ''),
                E('div', {class : 'udx-note udx-feature-hint'},
                  events.head ? events.head.children[1].textContent : ''),
                frameBox([ events.body ]), events.foot
            ].filter(Boolean)));
        }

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
                                        '暂无事件。后台每分钟采样一次，正常情况下这里会出现心跳记录；' +
                                        '如果一直为空，请退出后重新登录一次（权限在登录时绑定）。'));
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
            var cellular = c(d), cell = udx.servingCell(d) || {},
                nt = udx.networkType(d), simState = (cellular.sim || {}).state;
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

            /* 合并进来的「识别结果」字段。ICCID 只在 READY 时给出，
               点击 reveal 可显隐；最近识别用设备侧 uptime 差值。 */
            lCardState.set(simInfo ? _(simInfo.text) : (simState || _('No card')),
                           simInfo ? simInfo.tone : null);
            lIccid.set(simState === 'READY' && cellular.iccid
                           ? udx.reveal(cellular.iccid) : null);
            var identified = null;
            if (cellular.uptime !== null && cellular.uptime !== undefined &&
                cellular.modem_info_uptime !== null && cellular.modem_info_uptime !== undefined)
                identified = udx.ageText(Math.max(0,
                    Number(cellular.uptime) - Number(cellular.modem_info_uptime)));
            lIdentified.set(identified);

            /* Right panel: throughput + registration + temperature + QoS + RAM + CPU. */
            var qos = cellular.qos || {};
            rDown.set(udx.rateText(qos.ambr_downlink_kbps));
            rUp.set(udx.rateText(qos.ambr_uplink_kbps));
            /* 合并进来的「注册状态」字段：注册状态 / 漫游。
               运营商与归属网络已在左面板，这里不重复。 */
            var reg = cellular.registration || {};
            rReg.set(reg.registered ? _('Registered')
                     : cellular.state === 'waiting_registration' ? _('Searching for network')
                                                                 : _('Not registered'),
                     reg.registered ? 'ok' : null);
            rRoam.set(cellular.roaming ? _('Yes') : _('No'));
            rData.set(live ? '已连接' : '未连接', live ? 'ok' : 'bad');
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
            ringBand.set([ nt.band || cell.band || cell.band_candidates, bandwidth ]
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
            var usbState = usbCell(d.usb);
            ringUsb.set(usbState.link, usbState.tone);
            /* 整格可点：跳到「硬件 → USB」改模式 */
            ringUsb.node.classList.add('udx-kv-link');
            ringUsb.node.title = usbModeTitle(d.usb);
            ringUsb.node.onclick = function() {
                window.location.href = L.url('admin/udx/hardware') + '?tab=usb';
            };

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
                ops : 'udx-operator-scan', operator : 'udx-operator-scan',
                operators : 'udx-operator-scan', apn : 'udx-current-apn'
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

        /* 磁盘卡按用户要求放到最下面；最近事件已并入小区锁定卡 */
        var cards = [ signal.node ]
            .concat(networkCards).concat(simCards).concat(advancedCards)
            .concat([ storage.node ]);
        return E('div', {class : 'udx-page'}, [
            banner.node, error,
            /* udx-cards-2：整个看板固定两列；窄屏由主题 CSS 回到单列 */
            E('div', {class : 'udx-cards udx-cards-2'}, cards)
        ]);
    },
    handleSaveApply : null,
    handleSave : null,
    handleReset : null
});
