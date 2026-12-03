"use strict";
/* 主题补丁：admin-network-network —— 网络 → 接口
 *
 * 修上游 LuCI 的一个判据缺陷：**别名接口的「链路状态」永远显示「未连接」**。
 *
 * interfaces.js 里这一格是这样算的（render_status()）：
 *
 *     const carrier = maindev ? maindev.getCarrier() : null;
 *     const cond00  = !changecount && !ifc.isDynamic() && !ifc.isAlias();
 *     const cond03  = cond00 && carrier;
 *     ...
 *     _('Carrier'), cond03 ? _('Present') : _('Absent'),
 *
 * `!ifc.isAlias()` 把别名接口（option device '@wan' 这种）整个排除在 carrier
 * 判断之外，于是 cond03 必为假，无论物理链路通不通都落到 Absent。而同一张
 * 卡片上的「运行时间」用的是 ifc.isUp()，那个是真的 —— 2026-12-03 用户截图
 * 里就是「运行时间 1h12m47s / 链路状态 未连接」，自相矛盾。
 *
 * 这里在渲染之后把那一格按父设备的真实 carrier 改回来：
 *     wan6.device '@wan' → wan.device 'wwan0' → network.device status → carrier
 * 只在「当前显示 Absent + 该接口是别名 + 父设备 carrier 为真」时改，其余
 * 情况（真断线、非别名接口）一律不碰。
 *
 * 为什么用轮询：interfaces.js 每 5 秒用 dom.content() 重写这一格，只改一次
 * 会被下一次刷新冲掉。改完之后文本变成 Present，后续轮询自然不再写。
 */

(function () {
	const PATCH = 'admin-network-network';
	const TICK_MS = 1200;
	const CARRIER_TTL_MS = 5000;

	let timer = null;
	let busy = false;
	let uciMod = null;
	let statusRPC = null;
	const carrierCache = {};	/* dev → { at, on }，5 秒内复用，免得每秒都打 rpc */

	/* 页面上的「已连接 / 未连接」取自 po 翻译，不要硬编码中文 */
	function tr(msgid, fallback) {
		let t = (typeof window._ === 'function') ? window._(msgid) : msgid;
		return (t && t !== msgid) ? t : fallback;
	}
	function presentText() { return tr('Present', '已连接'); }
	function absentText() { return tr('Absent', '未连接'); }

	function norm(s) {
		return String(s == null ? '' : s).replace(/[\s:：]+$/, '').trim();
	}

	/* "链路状态: 未连接" 在 DOM 里是 <span class="nowrap"><strong>标签: </strong>值</span> */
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

	function isCarrierSpan(el) {
		let l = labelOf(el);
		return l === tr('Carrier', '链路状态') || l === 'Carrier' || l === '链路状态';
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

	/* 收集「显示未连接」的接口卡片：接口名来自行的 data-sid */
	function candidates() {
		let want = absentText(), out = [];
		let rows = document.querySelectorAll('.cbi-section-table-row[data-sid]');
		for (let i = 0; i < rows.length; i++) {
			let name = rows[i].getAttribute('data-sid');
			if (!name) continue;
			let spans = rows[i].querySelectorAll('[data-name="_ifacestat"] .nowrap');
			for (let j = 0; j < spans.length; j++) {
				if (!isCarrierSpan(spans[j])) continue;
				if (valueOf(spans[j]) === want) out.push({ name: name, span: spans[j] });
				break;
			}
		}
		return out;
	}

	function pass() {
		if (busy || document.hidden || !document.body) return;
		let items = candidates();
		if (items.length === 0) return;

		busy = true;
		uciModule().then(function (uci) {
			let work = [];
			for (let i = 0; i < items.length; i++) {
				let it = items[i];
				let raw = uci.get('network', it.name, 'device') ||
					uci.get('network', it.name, 'ifname') || '';
				/* 只有别名接口受这个 bug 影响；普通接口显示未连接是真的没连上 */
				if (raw.charAt(0) !== '@') continue;
				let dev = realDevice(uci, it.name);
				if (!dev) continue;
				work.push(carrierOf(dev).then(function (on) {
					if (on) setValue(it.span, presentText());
				}));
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
