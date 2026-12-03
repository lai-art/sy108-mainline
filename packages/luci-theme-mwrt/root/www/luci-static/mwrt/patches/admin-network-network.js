"use strict";
/* 主题补丁：admin-network-network —— 网络 → 接口
 *
 * 把别名接口（option device '@wan'）在界面上"翻译"成普通接口的样子。
 *
 * 为什么会有别名：wan 用的 udx 协议是 no_device=1（见
 * packages/udx-cellular/files/lib/netifd/proto/udx.sh），它不占用 wwan0；
 * wan6 就必须写成 @wan，让它也不去认领这个设备，只在其上跑 DHCPv6 客户端。
 * 如果直接写 wwan0，netifd 会认为 wan6 独占该设备，ifdown / 重启 wan6 时
 * 可能把链路一起拉下，IPv4 跟着断。所以别名是结构性的，不是配置笔误。
 *
 * 但上游 interfaces.js 把它当成了一个"类型"展示出来，导致三处显示不对：
 *
 *   ① 协议格：else if (ifc.isAlias()) desc = _('Alias Interface');
 *             → "别名接口 (DHCPv6 客户端)"，协议名被挤进括号
 *   ② 链路状态：const cond00 = ... && !ifc.isAlias();
 *             const cond03 = cond00 && carrier;
 *             → 别名接口被排除在 carrier 判断之外，恒显示"未连接"，
 *               而同一张卡片的"运行时间"用的是 ifc.isUp()，自相矛盾
 *   ③ 卡片小字：ifc.isAlias() ? _('Alias of "%s"') : dev.getName()
 *             → "'wan' 的别名"，用户看不出实际用的是哪个设备
 *
 * 这个补丁在渲染后把三处改回来：协议只留协议名、链路状态按父设备真实
 * carrier、小字显示真实设备名（原句挪到 title）。不动 /etc/config/network，
 * 也不改上游文件 —— 项目在 tools/build/firmware.py 里明确校验 feeds/luci
 * 没有本地改动，往上打补丁会推翻那条约束。
 *
 * 为什么用轮询：interfaces.js 每 5 秒用 dom.content() 重写状态格，只改一次
 * 会被下一次刷新冲掉。改完之后文本已经符合预期，后续轮询自然不再写。
 */

(function () {
	const PATCH = 'admin-network-network';
	const TICK_MS = 1200;
	const CARRIER_TTL_MS = 5000;

	/* 标签文案同时认翻译前后的写法，po 没加载也不会漏 */
	const LABELS = {
		protocol: [ 'Protocol', '协议' ],
		carrier: [ 'Carrier', '链路状态' ]
	};

	let timer = null;
	let busy = false;
	let uciMod = null;
	let statusRPC = null;
	const carrierCache = {};	/* dev → { at, on }，5 秒内复用，免得每秒都打 rpc */

	function tr(msgid, fallback) {
		let t = (typeof window._ === 'function') ? window._(msgid) : msgid;
		return (t && t !== msgid) ? t : fallback;
	}
	function presentText() { return tr('Present', '已连接'); }
	function absentText() { return tr('Absent', '未连接'); }
	function aliasDesc() { return tr('Alias Interface', '别名接口'); }

	function norm(s) {
		return String(s == null ? '' : s).replace(/[\s:：]+$/, '').trim();
	}

	/* 一格里是两个节点：<strong>标签: </strong>值 */
	function labelOf(el) {
		let s = el.querySelector('strong');
		return s ? norm(s.textContent) : '';
	}
	function valueOf(el) {
		let n = el.lastChild;
		return (n && n.nodeType === 3) ? norm(n.textContent) : '';
	}
	function setValue(el, text) {
		/* 保留 <strong> 标签，只替换它后面的文本节点 */
		while (el.childNodes.length > 1)
			el.removeChild(el.lastChild);
		el.appendChild(document.createTextNode(text));
	}

	function findSpan(row, key) {
		let want = LABELS[key] || [ key ];
		let spans = row.querySelectorAll('[data-name="_ifacestat"] .nowrap');
		for (let i = 0; i < spans.length; i++)
			if (want.indexOf(labelOf(spans[i])) >= 0)
				return spans[i];
		return null;
	}

	function uciModule() {
		if (!uciMod)
			uciMod = window.L.require('uci').then(function (uci) {
				return uci.load('network').then(function () { return uci; });
			});
		return uciMod;
	}

	function carrierOf(dev) {
		let hit = carrierCache[dev];
		if (hit && (Date.now() - hit.at) < CARRIER_TTL_MS)
			return Promise.resolve(hit.on);

		return window.L.require('rpc').then(function (rpc) {
			if (!statusRPC)
				statusRPC = rpc.declare({
					object: 'network.device', method: 'status',
					params: [ 'name' ], expect: { '': {} }
				});
			return statusRPC(dev);
		}).then(function (st) {
			let on = !!(st && st.carrier === true);
			carrierCache[dev] = { at: Date.now(), on: on };
			return on;
		}).catch(function () {
			return false;
		});
	}

	/* 把 '@wan' 一路解析到真实设备名；解析不出来返回 null */
	function realDevice(uci, iface) {
		let dev = uci.get('network', iface, 'device') || uci.get('network', iface, 'ifname') || '';
		for (let i = 0; i < 4 && dev.charAt(0) === '@'; i++) {
			let parent = dev.slice(1);
			dev = uci.get('network', parent, 'device') || uci.get('network', parent, 'ifname') || '';
		}
		return (dev && dev.charAt(0) !== '@') ? dev : null;
	}

	/* ① 协议格："别名接口 (DHCPv6 客户端)" → "DHCPv6 客户端" */
	function fixProtocol(row) {
		let sp = findSpan(row, 'protocol');
		if (!sp) return;
		let v = valueOf(sp);
		let pre = aliasDesc() + ' (';
		if (v.indexOf(pre) !== 0 || v.slice(-1) !== ')') return;
		setValue(sp, v.slice(pre.length, -1));
	}

	/* ② 链路状态：别名接口被上游排除在 carrier 判断之外，按父设备补回来 */
	function fixCarrier(row, dev) {
		let sp = findSpan(row, 'carrier');
		if (!sp || valueOf(sp) !== absentText()) return;

		return carrierOf(dev).then(function (on) {
			if (on) setValue(sp, presentText());
		});
	}

	/* ③ 卡片小字："'wan' 的别名" → "wwan0"（原句保留在 title 里） */
	function fixCaption(row, dev) {
		let s = row.querySelector('.ifacebox-body > small');
		if (!s) return;
		let cur = (s.textContent || '').trim();
		if (cur === dev) return;
		if (!s.getAttribute('title')) s.setAttribute('title', cur);
		s.textContent = dev;
	}

	function pass() {
		if (busy || document.hidden || !document.body) return;

		let rows = document.querySelectorAll('.cbi-section-table-row[data-sid]');
		if (rows.length === 0) return;

		busy = true;
		uciModule().then(function (uci) {
			let work = [];
			for (let i = 0; i < rows.length; i++) {
				let row = rows[i];
				let name = row.getAttribute('data-sid');
				if (!name) continue;

				let raw = uci.get('network', name, 'device') ||
					uci.get('network', name, 'ifname') || '';
				/* 只碰别名接口：普通接口显示"未连接"就是真的没连上 */
				if (raw.charAt(0) !== '@') continue;

				let dev = realDevice(uci, name);
				if (!dev) continue;

				fixProtocol(row);
				fixCaption(row, dev);
				work.push(fixCarrier(row, dev));
			}
			return Promise.all(work);
		}).catch(function () {
			/* uci / rpc 读不到就保持原样，宁可不改也不写错 */
		}).then(function () {
			busy = false;
		});
	}

	function mount() {
		if (timer) clearInterval(timer);
		timer = setInterval(pass, TICK_MS);
		pass();
	}

	function unmount() {
		if (timer) clearInterval(timer);
		timer = null;
		busy = false;
	}

	(window.luciPatches = window.luciPatches || {})[PATCH] = { mount: mount, unmount: unmount };
	mount();
})();
