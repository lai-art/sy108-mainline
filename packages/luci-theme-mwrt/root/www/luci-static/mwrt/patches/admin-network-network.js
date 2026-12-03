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
 * 为什么是 MutationObserver 而不是定时器：
 * interfaces.js 每次轮询都用 dom.content() 整块重写状态格。定时器方案会
 * "先被改回原文、再等下一次 tick 改过来"，肉眼就是来回跳（2026-12-03 实拍）。
 * MutationObserver 的回调在同一个任务末尾的微任务阶段执行，早于下一次绘制，
 * 所以那个"原文"状态永远不会被画出来。代价是回调里不能 await，因此 carrier
 * 必须提前查好放进缓存：缓存命中就同步改写，没命中就先放着并触发一次后台
 * 查询，查完再 apply 一遍；缓存每 8 秒刷一次，链路真断了也能跟上。
 */

(function () {
	const PATCH = 'admin-network-network';
	const CARRIER_TTL_MS = 8000;

	/* 标签文案同时认翻译前后的写法，po 没加载也不会漏 */
	const LABELS = {
		protocol: [ 'Protocol', '协议' ],
		carrier: [ 'Carrier', '链路状态' ]
	};

	let observer = null;
	let refreshTimer = null;
	let refreshing = false;
	let uciMod = null;
	let uciRef = null;			/* 已经 load('network') 过的 uci 模块，取配置是同步的 */
	let statusRPC = null;
	const carrierCache = {};		/* 设备名 → { at, on } */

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

	/* 把 '@wan' 一路解析到真实设备名；解析不出来返回 null */
	function realDevice(uci, iface) {
		let dev = uci.get('network', iface, 'device') || uci.get('network', iface, 'ifname') || '';
		for (let i = 0; i < 4 && dev.charAt(0) === '@'; i++) {
			let parent = dev.slice(1);
			dev = uci.get('network', parent, 'device') || uci.get('network', parent, 'ifname') || '';
		}
		return (dev && dev.charAt(0) !== '@') ? dev : null;
	}

	/* 这一行是不是别名接口；是就返回真实设备名 */
	function aliasDevice(row, name) {
		if (!uciRef || !name) return null;
		let raw = uciRef.get('network', name, 'device') || uciRef.get('network', name, 'ifname') || '';
		if (raw.charAt(0) !== '@') return null;	/* 普通接口显示"未连接"就是真的没连上 */
		return realDevice(uciRef, name);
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

	/* ② 链路状态：只读缓存；没缓存时不猜，交给 refreshCarriers 补齐 */
	function fixCarrier(row, dev) {
		let sp = findSpan(row, 'carrier');
		if (!sp || valueOf(sp) !== absentText()) return;

		let hit = carrierCache[dev];
		if (!hit) return false;
		if (hit.on) setValue(sp, presentText());
		return true;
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

	/* 全程同步：MutationObserver 回调里跑，不发起任何异步等待 */
	function apply() {
		if (!uciRef) return;

		let rows = document.querySelectorAll('.cbi-section-table-row[data-sid]');
		let missing = false;

		for (let i = 0; i < rows.length; i++) {
			let name = rows[i].getAttribute('data-sid');
			let dev = aliasDevice(rows[i], name);
			if (!dev) continue;

			fixProtocol(rows[i]);
			fixCaption(rows[i], dev);
			if (fixCarrier(rows[i], dev) === false) missing = true;
		}

		/* 有别名接口还没拿到 carrier：后台补一次，回来再 apply */
		if (missing) refreshCarriers();
	}

	function deviceCarrier(dev) {
		return window.L.require('rpc').then(function (rpc) {
			if (!statusRPC)
				statusRPC = rpc.declare({
					object: 'network.device', method: 'status',
					params: [ 'name' ], expect: { '': {} }
				});
			return statusRPC(dev);
		}).then(function (st) {
			carrierCache[dev] = { at: Date.now(), on: !!(st && st.carrier === true) };
		}).catch(function () {
			carrierCache[dev] = { at: Date.now(), on: false };
		});
	}

	function refreshCarriers() {
		if (refreshing || !uciRef) return;

		let rows = document.querySelectorAll('.cbi-section-table-row[data-sid]');
		let devs = [];
		for (let i = 0; i < rows.length; i++) {
			let dev = aliasDevice(rows[i], rows[i].getAttribute('data-sid'));
			if (dev && devs.indexOf(dev) < 0) devs.push(dev);
		}
		if (devs.length === 0) return;

		refreshing = true;
		Promise.all(devs.map(deviceCarrier)).catch(function () {}).then(function () {
			refreshing = false;
			apply();
		});
	}

	function watch() {
		if (observer || !document.body) return;
		let root = document.getElementById('view') || document.body;
		observer = new MutationObserver(function () { apply(); });
		observer.observe(root, { childList: true, subtree: true, characterData: true });
	}

	function onVisible() {
		if (!document.hidden) apply();
	}

	function mount() {
		watch();
		document.addEventListener('visibilitychange', onVisible);

		uciModule().then(function (uci) {
			uciRef = uci;
			apply();
			refreshCarriers();
		}).catch(function () {
			/* uci 读不到就保持原样，宁可不改也不写错 */
		});

		if (refreshTimer) clearInterval(refreshTimer);
		refreshTimer = setInterval(function () {
			if (!document.hidden) refreshCarriers();
		}, CARRIER_TTL_MS);

		apply();
	}

	function uciModule() {
		if (!uciMod)
			uciMod = window.L.require('uci').then(function (uci) {
				return uci.load('network').then(function () { return uci; });
			});
		return uciMod;
	}

	function unmount() {
		if (observer) observer.disconnect();
		observer = null;
		if (refreshTimer) clearInterval(refreshTimer);
		refreshTimer = null;
		document.removeEventListener('visibilitychange', onVisible);
		uciRef = null;
	}

	(window.luciPatches = window.luciPatches || {})[PATCH] = { mount: mount, unmount: unmount };
	mount();
})();
