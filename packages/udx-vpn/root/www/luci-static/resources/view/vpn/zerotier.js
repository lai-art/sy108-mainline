/* ZeroTier 管理页：运行状态/开关控制、基础配置（网络 ID）、运行信息（节点/网卡/加入的网络/网络成员）
 *  - 运行状态卡片：启停开关、状态标签、文件检查项、运行时长，status/info 每 5 秒轮询
 *    （数据无变化跳过更新）
 *  - 基础配置：网络 ID 服务端脱敏返回（前2+*+后3）；zerotier_config 同时下发
 *    vpn 专用密钥（64 位 hex），保存时前端软 AES-256-CBC/PKCS7 加密为
 *    "v1:<iv>:<ct>" 信封上传；眼睛按钮经 zerotier_reveal 取回信封后前端解密
 *    回填明文；保存校验：非空、不含 *、16 位十六进制
 *  - 启用前安全警告：LuCI 版无 HTTPS 配置查询契约，启用时直接弹出静态安全警告弹窗，
 *    确认按钮 10 秒倒计时后可用，确认后执行 zerotier_switch
 *  - 运行信息：节点信息、网卡 ifconfig 文本块、加入的网络表（状态/类型本地化，
 *    网络 ID 前端脱敏显示，与服务端 mask_nwid 同款）、网络成员表（角色/链路本地化）；
 *    两表 td 带 data-title，移动端（<768px）按 LuCI 主题堆叠成竖排卡片，
 *    与短信管理页同款
 *  - 对接 ubus 对象 udx.vpn（zerotier_status/zerotier_switch/zerotier_config/
 *    zerotier_save/zerotier_reveal/zerotier_info）
 *  - 与 React 版差异：无 HTTPS 配置查询（api.getHttpsConfig 契约未提供，改为静态警告）；
 *    Chip 状态标签改为纯文本展示（不新增 CSS） */
'use strict';
'require view';
'require dom';
'require rpc';
'require ui';
'require poll';
'require udx';

var isReadonlyView = !L.hasViewPermission();

/* ==================== RPC 契约（对象 udx.vpn） ==================== */

var callGetStatus = rpc.declare({
	object: 'udx.vpn',
	method: 'zerotier_status',
	expect: { '': {} },
	reject: true
});

var callSwitch = rpc.declare({
	object: 'udx.vpn',
	method: 'zerotier_switch',
	params: ['enabled'],
	expect: { '': {} },
	reject: true
});

var callGetConfig = rpc.declare({
	object: 'udx.vpn',
	method: 'zerotier_config',
	expect: { '': {} },
	reject: true
});

var callSave = rpc.declare({
	object: 'udx.vpn',
	method: 'zerotier_save',
	params: ['network_id'],
	expect: { '': {} },
	reject: true
});

var callReveal = rpc.declare({
	object: 'udx.vpn',
	method: 'zerotier_reveal',
	expect: { '': {} },
	reject: true
});

var callGetInfo = rpc.declare({
	object: 'udx.vpn',
	method: 'zerotier_info',
	expect: { '': {} },
	reject: true
});

/* ==================== 软 AES-256-CBC（v1 信封加解密） ====================
 * http 非安全上下文无 crypto.subtle，与 view/udx/mail.js 软实现同源：
 * 复制其 sbox 生成（softConst）、AES-256 密钥扩展与逆向轮解密
 * （aesKeySchedule/aesBlockDecrypt/softCbcDecrypt，去 this 改模块函数），
 * 并补齐镜像的正向轮加密；信封格式 "v1:<iv 32hex>:<ct hex>"，
 * AES-256-CBC/PKCS7，密钥为 zerotier_config 下发的 vpn 专用密钥 */

var vpnKey = ''; /* vpn 专用密钥（64 位 hex），applyConfig 自 zerotier_config.key 下发 */
var softCache = null;

function softConst() {
	if (softCache)
		return softCache;
	var alog = new Uint8Array(255), dlog = new Uint8Array(256);
	for (var i = 0, x = 1; i < 255; i++) {
		alog[i] = x; dlog[x] = i;
		x = (x ^ ((x << 1) ^ ((x & 0x80) ? 0x11b : 0))) & 255;
	}
	var sbox = new Uint8Array(256), sboxInv = new Uint8Array(256);
	sbox[0] = 0x63;
	for (i = 1; i < 256; i++) {
		var t = alog[(255 - dlog[i]) % 255];
		sbox[i] = (t ^ ((t << 1) | (t >>> 7)) ^ ((t << 2) | (t >>> 6)) ^
			((t << 3) | (t >>> 5)) ^ ((t << 4) | (t >>> 4)) ^ 0x63) & 255;
	}
	for (i = 0; i < 256; i++)
		sboxInv[sbox[i]] = i;
	softCache = { sbox: sbox, sboxInv: sboxInv };
	return softCache;
}

function toHex(buf) {
	var out = '', bytes = new Uint8Array(buf);
	for (var i = 0; i < bytes.length; i++)
		out += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
	return out;
}

function fromHex(hex) {
	var out = new Uint8Array(hex.length / 2);
	for (var i = 0; i < out.length; i++)
		out[i] = parseInt(hex.substr(i * 2, 2), 16);
	return out;
}

/* AES-256 密钥扩展（RotWord/SubWord/Rcon），与 mail.js aesKeyScheduleInv 同源 */
function aesKeySchedule(keyBytes) {
	var sbox = softConst().sbox;
	var rcon = [0x01, 0x02, 0x04, 0x08, 0x10, 0x20, 0x40];
	var rk = new Uint8Array(240);
	rk.set(keyBytes);
	for (var i = 8; i < 60; i++) {
		var t0 = rk[(i - 1) * 4], t1 = rk[(i - 1) * 4 + 1],
		    t2 = rk[(i - 1) * 4 + 2], t3 = rk[(i - 1) * 4 + 3];
		if (i % 8 === 0) {
			var orig = t0; /* 先取原值再轮转，避免顺序覆盖 */
			t0 = sbox[t1] ^ rcon[i / 8 - 1];
			t1 = sbox[t2]; t2 = sbox[t3]; t3 = sbox[orig];
		} else if (i % 8 === 4) {
			t0 = sbox[t0]; t1 = sbox[t1]; t2 = sbox[t2]; t3 = sbox[t3];
		}
		rk[i * 4] = rk[(i - 8) * 4] ^ t0;
		rk[i * 4 + 1] = rk[(i - 8) * 4 + 1] ^ t1;
		rk[i * 4 + 2] = rk[(i - 8) * 4 + 2] ^ t2;
		rk[i * 4 + 3] = rk[(i - 8) * 4 + 3] ^ t3;
	}
	return rk;
}

/* 正向单块加密：与 mail.js aesBlockDecrypt 逆轮镜像，
 * 14 轮 = 首轮 AddRoundKey + 13×(SubBytes/ShiftRows/MixColumns/AddRoundKey)
 * + 末轮（无 MixColumns） */
function aesBlockEncrypt(rk, block, out, outOff) {
	var sbox = softConst().sbox;
	var xtime = (v) => ((v << 1) ^ ((v & 0x80) ? 0x11b : 0)) & 255;
	var mul = (v, k) => { var r = 0; for (var b = 0; b < 8; b++) { if (k & (1 << b)) { var s = v; for (var q = 0; q < b; q++) s = xtime(s); r ^= s; } } return r; };
	var state = new Uint8Array(16);
	for (var i = 0; i < 16; i++)
		state[i] = block[i] ^ rk[i];
	for (var round = 1; round < 14; round++) {
		var base = round * 16;
		for (i = 0; i < 16; i++)
			state[i] = sbox[state[i]];
		var b = state.slice();
		for (var r = 0; r < 4; r++)
			for (var c = 0; c < 4; c++)
				state[r + 4 * c] = b[r + 4 * ((c + r) % 4)];
		for (c = 0; c < 4; c++) {
			var j = 4 * c, a0 = state[j], a1 = state[j + 1],
			    a2 = state[j + 2], a3 = state[j + 3];
			state[j] = mul(a0, 2) ^ mul(a1, 3) ^ a2 ^ a3;
			state[j + 1] = a0 ^ mul(a1, 2) ^ mul(a2, 3) ^ a3;
			state[j + 2] = a0 ^ a1 ^ mul(a2, 2) ^ mul(a3, 3);
			state[j + 3] = mul(a0, 3) ^ a1 ^ a2 ^ mul(a3, 2);
		}
		for (i = 0; i < 16; i++)
			state[i] ^= rk[base + i];
	}
	/* 末轮（round 14）无 MixColumns */
	for (i = 0; i < 16; i++)
		state[i] = sbox[state[i]];
	b = state.slice();
	for (r = 0; r < 4; r++)
		for (c = 0; c < 4; c++)
			state[r + 4 * c] = b[r + 4 * ((c + r) % 4)];
	for (i = 0; i < 16; i++)
		state[i] ^= rk[224 + i];
	for (i = 0; i < 16; i++)
		out[outOff + i] = state[i];
}

/* 逆向单块解密（复制 mail.js aesBlockDecrypt，this.softConst 改模块函数） */
function aesBlockDecrypt(rk, block, out, outOff) {
	var sboxInv = softConst().sboxInv;
	var xtime = (v) => ((v << 1) ^ ((v & 0x80) ? 0x11b : 0)) & 255;
	var mul = (v, k) => { var r = 0; for (var b = 0; b < 8; b++) { if (k & (1 << b)) { var s = v; for (var q = 0; q < b; q++) s = xtime(s); r ^= s; } } return r; };
	var state = new Uint8Array(16);
	for (var i = 0; i < 16; i++)
		state[i] = block[i] ^ rk[240 - 16 + i];
	for (var round = 13; round >= 0; round--) {
		var base = round * 16;
		for (i = 0; i < 16; i++)
			state[i] = sboxInv[state[i]];
		var b = state.slice();
		for (var c = 0; c < 4; c++)
			for (var r = 0; r < 4; r++)
				state[r + 4 * ((c + r) % 4)] = b[r + 4 * c];
		for (i = 0; i < 16; i++)
			state[i] ^= rk[base + i];
		if (round > 0)
			for (c = 0; c < 4; c++) {
				var j = 4 * c, a0 = state[j], a1 = state[j + 1], a2 = state[j + 2], a3 = state[j + 3];
				state[j] = mul(a0, 14) ^ mul(a1, 11) ^ mul(a2, 13) ^ mul(a3, 9);
				state[j + 1] = mul(a0, 9) ^ mul(a1, 14) ^ mul(a2, 11) ^ mul(a3, 13);
				state[j + 2] = mul(a0, 13) ^ mul(a1, 9) ^ mul(a2, 14) ^ mul(a3, 11);
				state[j + 3] = mul(a0, 11) ^ mul(a1, 13) ^ mul(a2, 9) ^ mul(a3, 14);
			}
	}
	for (i = 0; i < 16; i++)
		out[outOff + i] = state[i];
}

/* CBC 加密：随机 IV + PKCS7 padding */
function softCbcEncrypt(keyHex, plainBytes) {
	var key = new Uint8Array(32);
	key.set(fromHex(keyHex));
	var rk = aesKeySchedule(key);
	var iv = crypto.getRandomValues(new Uint8Array(16));
	var padLen = 16 - (plainBytes.length % 16);
	var padded = new Uint8Array(plainBytes.length + padLen);
	padded.set(plainBytes);
	for (var i = plainBytes.length; i < padded.length; i++)
		padded[i] = padLen;
	var out = new Uint8Array(padded.length);
	var prev = iv.slice(), blk = new Uint8Array(16);
	for (var b = 0; b < padded.length; b += 16) {
		for (i = 0; i < 16; i++)
			blk[i] = padded[b + i] ^ prev[i];
		aesBlockEncrypt(rk, blk, out, b);
		prev = out.slice(b, b + 16);
	}
	return { iv: iv, ct: out };
}

/* CBC 解密 + PKCS7 校验（复制 mail.js softCbcDecrypt） */
function softCbcDecrypt(keyHex, ivHex, ctHex) {
	var key = new Uint8Array(32);
	key.set(fromHex(keyHex));
	var rk = aesKeySchedule(key);
	var iv = fromHex(ivHex);
	var ct = fromHex(ctHex);
	var nBlocks = ct.length / 16;
	var out = new Uint8Array(ct.length);
	var prev = iv.slice();
	for (var b = 0; b < nBlocks; b++) {
		var blk = ct.slice(b * 16, b * 16 + 16);
		aesBlockDecrypt(rk, blk, out, b * 16);
		for (var i = 0; i < 16; i++)
			out[b * 16 + i] ^= prev[i];
		prev = blk;
	}
	var pad = out[out.length - 1];
	if (pad < 1 || pad > 16)
		throw new Error('bad padding');
	for (i = out.length - pad; i < out.length; i++)
		if (out[i] !== pad)
			throw new Error('bad padding');
	return out.slice(0, out.length - pad);
}

/* 信封加密入口：明文 → "v1:<iv 32hex>:<ct hex>" */
function encryptV1(plainText, keyHex) {
	if (!/^[0-9a-fA-F]{64}$/.test(String(keyHex || '')))
		throw new Error('bad key');
	var sealed = softCbcEncrypt(String(keyHex).toLowerCase(),
		new TextEncoder().encode(plainText));
	return 'v1:' + toHex(sealed.iv) + ':' + toHex(sealed.ct);
}

/* 信封解密入口："v1:<iv>:<ct>" → 明文 */
function decryptV1(envelope, keyHex) {
	if (!/^[0-9a-fA-F]{64}$/.test(String(keyHex || '')))
		throw new Error('bad key');
	var m = /^v1:([0-9a-fA-F]{32}):([0-9a-fA-F]+)$/.exec(String(envelope || ''));
	if (!m || !m[2].length || (m[2].length % 32) !== 0)
		throw new Error('bad envelope');
	return new TextDecoder().decode(softCbcDecrypt(
		String(keyHex).toLowerCase(), m[1].toLowerCase(), m[2].toLowerCase()));
}

/* ==================== 本地化映射（与 React 版一致） ==================== */

/* 节点角色本地化（peers.role） */
var ROLE_LABELS = {
	LEAF: _('Leaf node'),
	HUB: _('Hub node'),
	MOON: _('Moon node'),
	PLANET: _('Root server')
};

/* 链路类型本地化（peers.link） */
var LINK_LABELS = {
	DIRECT: _('Direct'),
	RELAY: _('Relayed')
};

/* 加入网络状态本地化（networks.status） */
var NET_STATUS_LABELS = {
	OK: _('OK'),
	ACCESS_DENIED: _('Access denied'),
	NOT_FOUND: _('Network not found'),
	PORT_ERROR: _('Port error'),
	REQUESTING_CONFIGURATION: _('Requesting configuration'),
	DENIED: _('Denied')
};

/* 网络类型本地化（networks.type） */
var NET_TYPE_LABELS = {
	PUBLIC: _('Public'),
	PRIVATE: _('Private')
};

var NWID_RE = /^[0-9a-fA-F]{16}$/;

/* ==================== 纯函数 ==================== */

/* 秒数 → 人性化时长 */
function formatUptime(secs) {
	if (secs === null || secs === undefined)
		return '-';
	var d = Math.floor(secs / 86400),
	    h = Math.floor((secs % 86400) / 3600),
	    m = Math.floor((secs % 3600) / 60),
	    s = Math.floor(secs % 60);
	if (d > 0)
		return _('%dd %dh %dm').format(d, h, m);
	if (h > 0)
		return _('%dh %dm').format(h, m);
	if (m > 0)
		return _('%dm %ds').format(m, s);
	return _('%ds').format(s);
}

/* 节点在线状态文案：后端由 -j info 的 online 布尔映射为 ONLINE/OFFLINE */
function ztStatusLabel(v) {
	if (v == 'ONLINE')
		return _('Online');
	if (v == 'OFFLINE')
		return _('Offline');
	return v;
}

/* 网络 ID 脱敏（与服务端 mask_nwid 同款）：前 2 + * + 后 3；过短显 *** */
function maskNwid(v) {
	v = String(v || '');
	if (!v)
		return '-';
	if (v.length < 6)
		return '***';
	return v.substr(0, 2) + '*' + v.substr(v.length - 3);
}

/* 状态标签文案与 react 页 statusChip 对应 */
function statusLabel(s) {
	if (s.enabled && s.running)
		return _('Running');
	if (s.enabled && !s.running)
		return _('Enabled, process not running');
	if (!s.enabled && s.running)
		return _('Running (autostart not enabled)');
	return _('Stopped');
}

/* 数值型毫秒显示（延迟/最近收发） */
function msText(v) {
	return /^\d+$/.test(String(v)) ? String(v) + ' ms' : '-';
}

/* ==================== view ==================== */

return view.extend({
	load() {
		return Promise.all([
			callGetStatus().catch(function(e) {
				return { _error: String(e.message || e) };
			}),
			callGetConfig().catch(function(e) {
				return { _error: String(e.message || e) };
			}),
			L.resolveDefault(callGetInfo(), null)
		]);
	},

	render(data) {
		var status0 = data[0],
		    config0 = data[1],
		    info0 = data[2];

		var status = null, switching = false, revealing = false;
		var networkId = '';
		var lastStatusJson = null, lastInfoJson = null;
		var refs = {};

		/* ==================== DOM 辅助 ==================== */

		function actionButton(cls, label, onclick) {
			return E('button', { 'type': 'button', 'class': cls, 'click': onclick }, [label]);
		}

		function infoRow(label, node) {
			return E('tr', { 'class': 'tr' }, [
				E('td', { 'class': 'td', 'style': 'width:120px;font-weight:bold' }, [label]),
				E('td', { 'class': 'td' }, [node])
			]);
		}

		/* 表单行：标签在上、控件在下，左对齐（不用 .cbi-value 左右布局） */
		function fieldRow(labelText, control, hintText) {
			var row = E('div', { 'style': 'padding:0 1rem 0.75rem' }, [
				E('label', { 'style': 'display:block;font-weight:600;margin-bottom:0.35rem' },
					labelText),
				control
			]);
			if (hintText)
				row.appendChild(E('div', {
					'style': 'margin-top:0.3rem;font-size:0.9em;opacity:0.75'
				}, hintText));
			return row;
		}

		function dataTable(headers, tbody) {
			var head = E('tr', { 'class': 'tr table-titles' });
			headers.forEach(function(h) {
				head.appendChild(E('th', { 'class': 'th' }, [h]));
			});
			/* 表格包裹缩进：用字面量而非 var(--section-inset)，兼容设备上的旧版主题 CSS */
			return E('div', { 'style': 'padding:0 1rem 0.75rem' },
				E('table', { 'class': 'table' }, [E('thead', {}, [head]), tbody]));
		}

		function emptyRow(colspan, text) {
			return E('tr', { 'class': 'tr' },
				E('td', { 'class': 'td', 'colspan': String(colspan) }, [text]));
		}

		/* ==================== 运行状态卡片 ==================== */

		var swInput, statusChipEl, procEl, pidEl, uptimeEl, autoEl,
		    nodeStatEl, basePathEl, chkCoreEl, chkCliEl, chkScriptEl, warnBox, statusErrBox;

		function buildStatusSection() {
			statusChipEl = E('span', {}, '');
			var refreshBtn = actionButton('cbi-button cbi-button-neutral', _('Refresh'), function() {
				refreshStatus();
			});

			swInput = E('input', {
				'type': 'checkbox',
				'id': 'udx-zt-switch',
				'change': function() {
					handleSwitchChange();
				}
			});

			warnBox = E('div', {
				'class': 'alert-message',
				'style': 'display:none;margin:0.5rem 1rem'
			}, _('Added to autostart but the process is not running. Please check that start.sh is executable and the installation directory files are complete.'));

			statusErrBox = E('div', {
				'class': 'alert-message',
				'style': 'display:none;margin:0.5rem 1rem'
			});

			/* 开关行不用 .cbi-value：旧版主题窄屏下强制堆叠且字段右对齐，
			 * 自绘单行 flex 保证「启用 ZeroTier」与勾选框始终同行（仅一个 label） */
			/* outline 主题只给含 .cbi-value 直接子元素的 .cbi-section 上卡片背景，
			 * 本页表单行是自绘结构，因此用主题变量内联补齐；argon 下这些变量未定义，
			 * 自动回退到 argon 自身的 .cbi-section 卡片样式 */
			return E('div', {
				'class': 'cbi-section',
				/* var() 回退链：outline(--panel-bg/--border/--radius-2xl) →
				 * argon(--surface-color/--radius-card) → aurora(--surface/--hairline/--radius-base)
				 * → 通用值。var 引用未定义变量时属性变 initial（透明）而非回退样式表，
				 * 必须显式给 fallback，且各主题变量名互不重叠 */
				'style': 'background-color:var(--panel-bg, var(--surface-color, var(--surface, #fff)));' +
					'border:1px solid var(--border, var(--hairline, transparent));' +
					'border-radius:var(--radius-2xl, var(--radius-card, var(--radius-base, 0.75rem)));overflow:hidden'
			}, [
				E('h3', { 'style': 'padding:0.75rem 1rem 0.5rem' },
					[_('Running status'), ' ', statusChipEl, ' ', refreshBtn]),
				E('div', {
					'style': 'display:flex;align-items:center;gap:10px;padding:0.25rem 1rem 0.75rem'
				}, [
					E('label', { 'for': 'udx-zt-switch', 'style': 'font-weight:600' },
						_('Enable ZeroTier')),
					/* cbi-checkbox 包裹：outline 主题渲染为滑块开关，argon 为原生选择框 */
					E('div', { 'class': 'cbi-checkbox' }, swInput)
				]),
				E('div', { 'style': 'padding:0 1rem' },
					E('table', { 'class': 'table' }, [
						E('tbody', {}, [
							infoRow(_('Process'), procEl = E('span', {}, '-')),
							infoRow(_('PID'), pidEl = E('span', {}, '-')),
							infoRow(_('Uptime'), uptimeEl = E('span', {}, '-')),
							infoRow(_('Autostart'), autoEl = E('span', {}, '-')),
							infoRow(_('Node status'), nodeStatEl = E('code', {}, '-')),
							infoRow(_('Install path'), basePathEl = E('code', {}, '-'))
						])
					])),
				fieldRow(_('File checks'), E('span', {}, [
					chkCoreEl = E('span', {}, ''),
					' ',
					chkCliEl = E('span', {}, ''),
					' ',
					chkScriptEl = E('span', {}, '')
				])),
				warnBox,
				statusErrBox
			]);
		}

		function updateStatus(s) {
			if (s && s._error) {
				statusErrBox.textContent = _('ZeroTier status backend unavailable: %s').format(s._error);
				statusErrBox.style.display = '';
				s = null;
			}
			else {
				statusErrBox.style.display = 'none';
			}
			status = s;

			var enabled = status ? !!status.enabled : false,
			    running = status ? !!status.running : false,
			    checks = (status && status.checks) || {};

			swInput.checked = enabled;
			swInput.disabled = isReadonlyView || switching;
			statusChipEl.textContent = status ? statusLabel(status) : _('Loading…');
			procEl.textContent = status ? (running ? _('Running') : _('Stopped')) : '-';
			pidEl.textContent = (status && status.pid) ? String(status.pid) : '-';
			uptimeEl.textContent = status ? formatUptime(status.uptime_secs) : '-';
			autoEl.textContent = status ? (enabled ? _('On') : _('Off')) : '-';
			nodeStatEl.textContent = status
				? (status.node_status
					? ztStatusLabel(status.node_status)
					: (running ? _('Waiting to be ready…') : '-')) : '-';
			basePathEl.textContent = (status && status.base_path) || '-';
			chkCoreEl.textContent = _('zerotier-one') + (checks.one_ok ? _(' (OK)') : _(' (Failed)'));
			chkCliEl.textContent = _('zerotier-cli') + (checks.cli_ok ? _(' (OK)') : _(' (Failed)'));
			chkScriptEl.textContent = _('zerotier-idtool') + (checks.idtool_ok ? _(' (OK)') : _(' (Failed)'));
			warnBox.style.display = (enabled && !running) ? '' : 'none';
		}

		function refreshStatus() {
			return callGetStatus()
				.then(function(s) {
					var json = JSON.stringify(s || null);
					/* 数据无变化跳过更新（轮询场景） */
					if (json === lastStatusJson && status)
						return;
					lastStatusJson = json;
					updateStatus(s);
				})
				.catch(function(e) {
					updateStatus({ _error: String(e.message || e) });
				});
		}

		function handleSwitchChange() {
			if (switching) {
				return;
			}
			if (!status) {
				/* 后端不可用时保持弹回并给出提示，而不是静默禁用控件 */
				swInput.checked = false;
				udx.message(_('ZeroTier status backend unavailable, cannot toggle the switch'), 'error');
				return;
			}
			/* 启用前弹出静态安全警告（LuCI 版无 HTTPS 配置查询契约）；
			 * HTTPS 访问时已是加密通道，无需警告直接开启 */
			if (!status.enabled) {
				if (location.protocol !== 'https:')
					openSwitchWarn();
				else
					doSwitch(true);
				return;
			}
			doSwitch(false);
		}

		function doSwitch(next) {
			switching = true;
			swInput.disabled = true;
			/* 方法签名声明 {"enabled":""} 为字符串，按 "1"/"0" 传参（后端
			 * bool_arg 同时兼容布尔与字符串） */
			callSwitch(next ? '1' : '0')
				.then(function(res) {
					/* 后端拒绝有两种形态：rejected={accepted:false,error}、
					 * et_fail={status:"error",message}，两者都要判，
					 * 只查 status 会把拒绝误报成"已启动" */
					var ok = !(res && res.accepted === false) &&
						 !(res && res.status && res.status !== 'ok');
					udx.message((res && res.message) || (res && res.error) ||
						(next ? _('ZeroTier enabled') : _('ZeroTier disabled')),
						ok ? 'success' : 'error');
				})
				.catch(function(e) {
					udx.message(e.message || _('Operation failed'), 'error');
				})
				.finally(function() {
					switching = false;
					if (status)
						updateStatus(status);
					refreshStatus();
				});
		}

		/* ==================== 启用前安全警告（10 秒倒计时） ==================== */

		function openSwitchWarn() {
			var countdown = 10, timer = null;

			var confirmBtn = E('button', {
				'class': 'cbi-button cbi-button-action important',
				'type': 'button',
				'click': function() {
					if (countdown > 0)
						return;
					window.clearInterval(timer);
					ui.hideModal();
					doSwitch(true);
				}
			}, [_('Continue to enable')]);

			var cancelBtn = E('button', {
				'class': 'cbi-button',
				'type': 'button',
				'click': function() {
					window.clearInterval(timer);
					ui.hideModal();
					/* 用户放弃开启：勾选回弹为关闭状态 */
					swInput.checked = false;
				}
			}, [_('Cancel')]);

			function tick() {
				if (countdown <= 1) {
					countdown = 0;
					window.clearInterval(timer);
					timer = null;
					confirmBtn.textContent = _('Continue to enable');
					confirmBtn.disabled = false;
				}
				else {
					countdown--;
					confirmBtn.textContent = _('Continue to enable (%ds)').format(countdown);
				}
			}

			confirmBtn.textContent = _('Continue to enable (%ds)').format(countdown);
			confirmBtn.disabled = true;
			timer = window.setInterval(tick, 1000);

			/* ui.showModal 仅能通过按钮关闭，与 react 页 disableEscapeKeyDown 等价 */
			ui.showModal(_('Security warning'), [
				E('p', {}, [_('HTTPS is not enabled, HTTP transmits data in plain text. Accessing the web page via ZeroTier may cause information leakage. Please confirm whether to continue enabling.')]),
				E('div', { 'class': 'right' }, [cancelBtn, ' ', confirmBtn])
			]);
		}

		/* ==================== 查看明文（绑定到眼睛按钮，无密码验证） ==================== */

		function revealNetworkId() {
			if (revealing)
				return;
			revealing = true;
			refs.eyeBtn.disabled = true;
			callReveal()
				.then(function(res) {
					if (res && res.accepted === false) {
						udx.message(res.error || _('Failed to retrieve plain text'), 'error');
						return;
					}
					var env = res && res.network_id;
					if (!env)
						return;
					/* 契约：返回 "v1:<iv>:<ct>" 加密信封，前端解密回填明文 */
					if (String(env).indexOf('v1:') === 0) {
						if (!vpnKey) {
							udx.message(_('Key not provisioned, cannot decrypt and fill in'), 'error');
							return;
						}
						try {
							networkId = decryptV1(env, vpnKey);
							refs.idIn.value = networkId;
							udx.message(_('Plain text retrieved and filled in'), 'success');
						}
						catch (e) {
							udx.message(_('Decryption failed'), 'error');
						}
					}
					else {
						/* 兼容旧契约：直接返回明文 */
						networkId = env;
						refs.idIn.value = env;
						udx.message(_('Plain text retrieved and filled in'), 'success');
					}
				})
				.catch(function(e) {
					udx.message(e.message || _('Failed to retrieve plain text'), 'error');
				})
				.finally(function() {
					revealing = false;
					updateNetIdUi();
				});
		}

		/* ==================== 基础配置（网络 ID） ==================== */

		var hintEl, saveBtn;

		function updateNetIdUi() {
			var v = String(networkId || '').trim(),
			    masked = v.indexOf('*') >= 0,
			    invalid = v && !masked && !NWID_RE.test(v);

			refs.eyeBtn.textContent = masked ? _('Show plain text') : _('Restore masked display');
			refs.eyeBtn.disabled = isReadonlyView;
			hintEl.textContent = invalid
				? _('Invalid format (16 hexadecimal digits)')
				: _('Displayed masked, click the eye button on the right to view plain text; after saving it leaves the old network automatically and takes effect after restart');
		}

		function applyConfig(d) {
			if (!d)
				return;
			if (d._error) {
				udx.message(_('Failed to load configuration: %s').format(d._error), 'error');
				return;
			}
			vpnKey = d.key || '';
			networkId = d.network_id || '';
			refs.idIn.value = networkId;
			updateNetIdUi();
		}

		function reloadConfig() {
			return callGetConfig()
				.then(function(d) {
					applyConfig(d);
				})
				.catch(function(e) {
					udx.message(_('Failed to load configuration: %s').format(e.message || e), 'error');
				});
		}

		function handleSave() {
			var nwid = String(refs.idIn.value || '').trim();
			if (!nwid)
				return udx.message(_('Network ID is required'), 'error');
			if (nwid.indexOf('*') >= 0)
				return udx.message(_('Network ID is displayed masked, please click the eye button on the right to view plain text before modifying and saving'), 'info');
			if (!NWID_RE.test(nwid))
				return udx.message(_('Network ID must be 16 hexadecimal characters'), 'error');
			if (!vpnKey)
				return udx.message(_('Key not provisioned, cannot encrypt and save'), 'error');
			/* 契约：以 vpn 专用密钥软 AES-256-CBC 加密为 v1 信封上传 */
			var envelope;
			try {
				envelope = encryptV1(nwid, vpnKey);
			}
			catch (e) {
				return udx.message(_('Encryption failed: %s').format(e.message || e), 'error');
			}
			saveBtn.disabled = true;
			return callSave(envelope)
				.then(function(res) {
					if (res && res.accepted === false)
						udx.message(res.error || _('Failed to save'), 'error');
					else if (res && res.status && res.status !== 'ok')
						udx.message(res.message || _('Failed to save'), 'error');
					else
						udx.message((res && res.message) || _('Saved successfully'), 'success');
				})
				.catch(function(e) {
					udx.message(e.message || _('Failed to save'), 'error');
				})
				.finally(function() {
					saveBtn.disabled = isReadonlyView;
					refreshStatus();
					refreshInfo();
				});
		}

		function buildConfigSection() {
			hintEl = E('div', { 'class': 'cbi-value-description' });

			refs.idIn = E('input', {
				'type': 'text',
				'class': 'cbi-input-text',
				'value': networkId,
				'placeholder': _('Network ID'),
				'autocomplete': 'off',
				'style': 'font-family:monospace',
				'input': function(ev) {
					networkId = ev.target.value;
					updateNetIdUi();
				}
			});

			/* 眼睛按钮：脱敏态直接取回明文（无密码验证）；已回填明文则重新拉取脱敏值恢复遮蔽 */
			refs.eyeBtn = actionButton('cbi-button cbi-button-neutral', _('Show plain text'), function() {
				if (String(refs.idIn.value || '').indexOf('*') >= 0)
					revealNetworkId();
				else
					reloadConfig();
			});

			saveBtn = actionButton('cbi-button cbi-button-positive important', _('Save'), handleSave);
			saveBtn.disabled = isReadonlyView;

			/* outline 主题只给含 .cbi-value 直接子元素的 .cbi-section 上卡片背景，
			 * 本页表单行是自绘结构，因此用主题变量内联补齐；argon 下这些变量未定义，
			 * 自动回退到 argon 自身的 .cbi-section 卡片样式 */
			return E('div', {
				'class': 'cbi-section',
				/* var() 回退链：outline(--panel-bg/--border/--radius-2xl) →
				 * argon(--surface-color/--radius-card) → aurora(--surface/--hairline/--radius-base)
				 * → 通用值。var 引用未定义变量时属性变 initial（透明）而非回退样式表，
				 * 必须显式给 fallback，且各主题变量名互不重叠 */
				'style': 'background-color:var(--panel-bg, var(--surface-color, var(--surface, #fff)));' +
					'border:1px solid var(--border, var(--hairline, transparent));' +
					'border-radius:var(--radius-2xl, var(--radius-card, var(--radius-base, 0.75rem)));overflow:hidden'
			}, [
				E('h3', { 'style': 'padding:0.75rem 1rem 0.5rem' }, _('Basic settings')),
				E('div', { 'style': 'padding:0 1rem 0.5rem' },
					_('ZeroTier network ID (stored in /etc/vpn/zerotier/network)')),
				fieldRow(_('Network ID'), E('span', {}, [refs.idIn, ' ', refs.eyeBtn]), hintEl),
				E('div', { 'style': 'padding:0 1rem 1rem' }, [saveBtn])
			]);
		}

		/* ==================== 运行信息卡片 ==================== */

		var nodeIdEl, nodeVerEl, onlineEl, ifacePre, ifaceEmptyEl,
		    netsCountEl, netsBody, peersCountEl, peersBody;

		function buildInfoSection() {
			var refreshBtn = actionButton('cbi-button cbi-button-neutral', _('Refresh'), function() {
				refreshInfo();
			});

			netsCountEl = E('span', {}, '');
			peersCountEl = E('span', {}, '');
			netsBody = E('tbody');
			peersBody = E('tbody');
			ifacePre = E('pre', {
				'style': 'margin:4px 0;padding:8px 0;font-family:monospace;white-space:pre-wrap;word-break:break-all'
			}, '');
			ifaceEmptyEl = E('div', { 'class': 'cbi-value-description' },
				_('None (ZeroTier not running or no network joined)'));

			netsBody.appendChild(emptyRow(6, _('None (ZeroTier not running or no network joined)')));
			peersBody.appendChild(emptyRow(8, _('None (ZeroTier not running)')));

			/* outline 主题只给含 .cbi-value 直接子元素的 .cbi-section 上卡片背景，
			 * 本页表单行是自绘结构，因此用主题变量内联补齐；argon 下这些变量未定义，
			 * 自动回退到 argon 自身的 .cbi-section 卡片样式 */
			return E('div', {
				'class': 'cbi-section',
				/* var() 回退链：outline(--panel-bg/--border/--radius-2xl) →
				 * argon(--surface-color/--radius-card) → aurora(--surface/--hairline/--radius-base)
				 * → 通用值。var 引用未定义变量时属性变 initial（透明）而非回退样式表，
				 * 必须显式给 fallback，且各主题变量名互不重叠 */
				'style': 'background-color:var(--panel-bg, var(--surface-color, var(--surface, #fff)));' +
					'border:1px solid var(--border, var(--hairline, transparent));' +
					'border-radius:var(--radius-2xl, var(--radius-card, var(--radius-base, 0.75rem)));overflow:hidden'
			}, [
				E('h3', { 'style': 'padding:0.75rem 1rem 0.5rem' },
					[_('Runtime information'), ' ', refreshBtn]),
				E('h4', { 'style': 'padding:0.5rem 1rem' }, _('Node information')),
				E('div', { 'style': 'padding:0 1rem' },
					E('table', { 'class': 'table' }, [
						E('tbody', {}, [
							infoRow(_('Node ID'), nodeIdEl = E('code', {}, '-')),
							infoRow(_('Version'), nodeVerEl = E('code', {}, '-')),
							infoRow(_('Online status'), onlineEl = E('code', {}, '-'))
						])
					])),
				E('h4', { 'style': 'padding:0.5rem 1rem' }, _('Network interface information')),
				E('div', { 'style': 'padding:0 1rem' },
					[ifacePre, ifaceEmptyEl]),
				E('h4', { 'style': 'padding:0.5rem 1rem' }, [_('Joined networks'), ' ', netsCountEl]),
				dataTable([
					_('Network ID'), _('Name'), _('Status'), _('Type'), _('Network interface'), _('Assigned addresses')
				], netsBody),
				E('h4', { 'style': 'padding:0.5rem 1rem' }, [_('Network members'), ' ', peersCountEl]),
				dataTable([
					_('Node address'), _('Version'), _('Role'), _('Latency'), _('Link'),
					_('Last sent'), _('Last received'), _('Path')
				], peersBody)
			]);
		}

		function updateInfo(d) {
			if (!d)
				return;

			var node = d.node || {},
			    networks = Array.isArray(d.networks) ? d.networks : [],
			    peers = Array.isArray(d.peers) ? d.peers : [];

			nodeIdEl.textContent = node.node_id || '-';
			nodeVerEl.textContent = node.version || '-';
			onlineEl.textContent = node.status
				? ztStatusLabel(node.status)
				: (status && status.running ? _('Waiting to be ready…') : '-');

			if (d.iface_text) {
				ifacePre.textContent = d.iface_text;
				ifacePre.style.display = '';
				ifaceEmptyEl.style.display = 'none';
			}
			else {
				ifacePre.style.display = 'none';
				ifaceEmptyEl.style.display = '';
			}

			netsCountEl.textContent = _('%d in total').format(networks.length);
			netsBody.innerHTML = '';
			if (!networks.length) {
				netsBody.appendChild(emptyRow(6, _('None (ZeroTier not running or no network joined)')));
			}
			else {
				networks.forEach(function(n) {
					var addrs = Array.isArray(n.assignedAddresses)
						? n.assignedAddresses.join(', ') : '';
					/* td 带 data-title：移动端（<768px）按 LuCI 主题堆叠成
					 * "标签: 值"竖排卡片，与短信管理页同款 */
					netsBody.appendChild(E('tr', { 'class': 'tr' }, [
						E('td', { 'class': 'td', 'data-title': _('Network ID'),
							'style': 'font-family:monospace' },
							[maskNwid(n.nwid)]),
						E('td', { 'class': 'td', 'data-title': _('Name') },
							[n.name || '-']),
						E('td', { 'class': 'td', 'data-title': _('Status') },
							[NET_STATUS_LABELS[n.status] || n.status || '-']),
						E('td', { 'class': 'td', 'data-title': _('Type') },
							[NET_TYPE_LABELS[n.type] || n.type || '-']),
						E('td', { 'class': 'td', 'data-title': _('Network interface'),
							'style': 'font-family:monospace' },
							[n.portDeviceName || '-']),
						E('td', { 'class': 'td', 'data-title': _('Assigned addresses'),
							'style': 'font-family:monospace;word-break:break-all' },
							[addrs || '-'])
					]));
				});
			}

			peersCountEl.textContent = _('%d in total').format(peers.length);
			peersBody.innerHTML = '';
			if (!peers.length) {
				peersBody.appendChild(emptyRow(8, _('None (ZeroTier not running)')));
			}
			else {
          peersBody.appendChild(
            E('style',{'type':'text/css'},'.peer_table_row{border-bottom:var(--table-border);.td{border:none !important}}'),
          )
				peers.forEach(function(p) {
					/* td 带 data-title：移动端竖排堆叠，与短信管理页同款 */
					peersBody.appendChild(E('tr', { 'class': 'tr peer_table_row' }, [
						E('td', { 'class': 'td', 'data-title': _('Node address'),
							'style': 'font-family:monospace' },
							[p.address || '-']),
						E('td', { 'class': 'td', 'data-title': _('Version'),
							'style': 'font-family:monospace' },
							[p.version || '-']),
						E('td', { 'class': 'td', 'data-title': _('Role') },
							[ROLE_LABELS[p.role] || p.role || '-']),
						E('td', { 'class': 'td', 'data-title': _('Latency') },
							[msText(p.latency)]),
						E('td', { 'class': 'td', 'data-title': _('Link') },
							[LINK_LABELS[p.link] || p.link || '-']),
						E('td', { 'class': 'td', 'data-title': _('Last sent') },
							[msText(p.last_tx)]),
						E('td', { 'class': 'td', 'data-title': _('Last received') },
							[msText(p.last_rx)]),
						E('td', { 'class': 'td', 'data-title': _('Path'),
							'style': 'font-family:monospace;word-break:break-all' },
							[p.path || '-'])
					]));
				});
			}
		}

		function refreshInfo() {
			return callGetInfo()
				.then(function(d) {
					var json = JSON.stringify(d || null);
					/* 数据无变化跳过更新（轮询场景） */
					if (json === lastInfoJson)
						return;
					lastInfoJson = json;
					updateInfo(d);
				})
				.catch(function() {
					/* 静默：轮询场景避免频繁弹窗 */
				});
		}

		/* ==================== 组装 ==================== */

		var root = E('div', {}, [
			E('h2', {}, _('ZeroTier virtual networking')),
			buildStatusSection(),
			buildConfigSection(),
			buildInfoSection()
		]);

		/* 初始：配置仅进入页面时加载一次（不随轮询刷新，避免覆盖正在编辑的内容） */
		applyConfig(config0);
		updateStatus(status0);
		updateInfo(info0);

		/* status + info 每 5 秒轮询（数据无变化跳过更新） */
		poll.add(function() {
			return Promise.all([refreshStatus(), refreshInfo()]);
		}, 5);

		return root;
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
