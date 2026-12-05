/* EasyTier 虚拟组网管理页（admin/vpn/easytier）：
 *  - 运行状态卡片：启停开关、状态标签、文件检查项（easytier-core + config.yaml）、
 *    运行时长与节点信息表（easytier-cli peer），5 秒轮询
 *  - 基础配置：虚拟 IPv4/DHCP、网络名称/密码（脱敏 + 随机生成 + 明文经
 *    easytier_reveal 回取）、初始节点（协议/主机/端口多行）
 *  - 高级设置：26 项功能开关（enable_ipv6/enable_encryption 语义反转，
 *    ipv6_public_addr_auto 为顶层字段）、监听地址、子网代理 CIDR、VPN Portal、
 *    TUN 接口、接收限速、网络白名单、自定义路由、socks5、出口节点、监听映射
 *  - 端口转发（tcp/udp + bind/dst 地址端口结构化行，缺失字段整行丢弃）
 *  - 访问控制（ACL）：入站/出站/转发规则链（增删链与规则）+ 组管理/加入组
 *  - 对接 ubus 对象 udx.vpn（easytier_status/easytier_switch/easytier_config/
 *    easytier_save/easytier_import/easytier_reveal/easytier_random_name/
 *    easytier_random_secret）；导入配置经 easytier_import 整份上传，
 *    成功后回读配置刷新表单
 *  - 隐私加密闭环：网络名称/网络密码/ACL 组密钥以 v1 信封（AES-256-CBC/PKCS7，
 *    密钥 = easytier_config.key 下发的 vpn 专用密钥）加解密，与 zerotier.js
 *    软 AES 模块同源；保存时占位值（含 *）原样上传，后端沿用旧值
 *  - 与 React 版差异：无开启前 HTTPS 强制警告（契约无 https 查询方法）；
 *    警告（契约无 https 查询方法）；Chip 多值输入改为空格/逗号分隔文本框，
 *    保存/弹窗提交时逐项校验 */
'use strict';
'require view';
'require rpc';
'require ui';
'require poll';
'require udx';

var isReadonlyView = !L.hasViewPermission();

/* ==================== 常量 ==================== */

var SECRET_PLACEHOLDER = '******';

var CIDR_OPTIONS = [8, 12, 16, 20, 24, 25, 26, 27, 28, 29, 30, 31, 32];

var PEER_PROTOCOLS = ['tcp', 'udp', 'wg', 'ws', 'wss', 'quic', 'faketcp', 'http', 'https', 'txt', 'srv'];

var PROTO_LABELS = { Any: _('Any'), TCP: 'TCP', UDP: 'UDP', ICMP: 'ICMP', ICMPv6: 'ICMPv6' };

var ACL_CHAIN_TYPES = {
	Inbound:  { label: _('Inbound'), name: 'Inbound',  default_action: 'Allow' },
	Outbound: { label: _('Outbound'), name: 'Outbound', default_action: 'Allow' },
	Forward:  { label: _('Forward'), name: 'Forward',  default_action: 'Allow' }
};

/* 高级设置-功能开关（按行 [左, 右] 排列；key 与 EasyTier 配置文件 flags 字段一一对应）。
 * 注意语义反转项：enable_ipv6 / enable_encryption 为配置存储键，UI 以
 * "禁用IPv6/禁用加密"展示，勾选 = 存储值 false；
 * ipv6_public_addr_auto 为顶层字段，不在 flags 段内。 */
var FLAG_ROWS = [
	[['latency_first', _('Latency-first mode'), _('Ignore relay latency and prefer the path with the lowest latency')],
	 ['use_smoltcp', _('Userspace TCP/IP stack'), _('Use a userspace TCP/IP stack to avoid OS firewall issues that prevent subnet proxy/KCP proxy')]],
	[['enable_ipv6', _('Disable IPv6'), _('Disable IPv6 on this node and communicate over IPv4 only')],
	 ['ipv6_public_addr_auto', _('Auto-acquire public IPv6'), _('Automatically obtain a public IPv6 address from peers sharing an IPv6 subnet')]],
	[['enable_kcp_proxy', _('Enable KCP proxy'), _('Convert TCP traffic to KCP to reduce latency and improve throughput')],
	 ['disable_kcp_input', _('Disable KCP input'), _('Disable inbound KCP traffic; nodes with KCP proxy enabled can still connect to this node')]],
	[['enable_quic_proxy', _('Enable QUIC proxy'), _('Convert TCP traffic to QUIC to reduce latency and improve throughput')],
	 ['disable_quic_input', _('Disable QUIC input'), _('Disable inbound QUIC traffic; nodes with QUIC proxy enabled can still connect to this node over TCP')]],
	[['disable_p2p', _('Disable P2P'), _('Disable automatic P2P. Nodes with need_p2p enabled can still establish P2P with this node')],
	 ['p2p_only', _('P2P only'), _('Communicate only with peers that have established P2P connections, without relaying through other nodes')]],
	[['lazy_p2p', _('Lazy P2P'), _('Establish P2P only when actual traffic requires a peer. Nodes with need_p2p enabled are still connected proactively')],
   ['bind_device', _('Physical NIC only'), _('Bind outbound traffic to the physical NIC only, preventing packets from re-entering the TUN adapter')]],
	[['no_tun', _('No TUN mode'), _('Do not create a TUN adapter; run in listen/relay mode only')],
	 ['enable_exit_node', _('Enable exit node'), _('Allow this node to become an exit node')]],
	[['relay_all_peer_rpc', _('Relay all peer RPC'), _('Relay RPC packets of all peers, even peers not in the relay network whitelist')],
	 ['need_p2p', _('Require P2P'), _('Require peers to actively establish P2P connections with this node even if lazy_p2p is enabled')]],
	[['multi_thread', _('Multi-threaded'), _('Enable multi-threaded packet processing to improve throughput on multi-core devices')],
   ['proxy_forward_by_system', _('System forwarding'), _('Forward subnet proxy packets via the kernel and disable the built-in NAT')]],
	[['enable_encryption', _('Disable encryption'), _('Disable peer communication encryption. Encryption is on by default; enabling this option turns it off and must match peer settings.')],
	 ['disable_tcp_hole_punching', _('Disable TCP hole punching'), _('Do not perform TCP hole punching')]],
	[['disable_udp_hole_punching', _('Disable UDP hole punching'), _('Do not perform UDP hole punching')],
	 ['enable_udp_broadcast_relay', _('UDP broadcast relay'), _('Windows platform only')]],
	[['disable_upnp', _('Disable UPnP'), _('Disable UPnP/NAT-PMP port mapping while the qualifying monitor runs; automatic port mapping is enabled by default')],
	 ['disable_sym_hole_punching', _('Disable symmetric NAT hole punching'), _('Disable symmetric NAT hole punching (birthday attack); treat symmetric NAT as cone NAT')]],
	[['accept_dns', _('Enable magic DNS'), _('Allow accessing virtual IPv4 addresses of other nodes via the EasyTier DNS server, e.g. node1.et.net')],
	 ['private_mode', _('Enable private mode'), _('Do not allow nodes using a different network name or password to perform handshake relaying through this node')]]
];

/* 语义反转项：UI 勾选（禁用）= flags 存储值 false */
var INVERTED_FLAGS = { enable_ipv6: true, enable_encryption: true };
/* 顶层布尔字段（不在 flags 段内） */
var TOP_LEVEL_FLAGS = { ipv6_public_addr_auto: true };

/* easytier_save 全量字段（与 ubus 契约一致，字段名严格对齐 React 版） */
var SAVE_PARAMS = [
	'hostname', 'dhcp', 'ipv4', 'ipv6_public_addr_auto', 'network_name',
	'network_secret', 'peers', 'listeners', 'mapped_listeners', 'exit_nodes',
	'socks5_proxy', 'proxy_network', 'routes', 'vpn_portal_config',
	'port_forwards', 'flags', 'acl'
];

/* ==================== RPC 契约（对象 udx.vpn） ==================== */

var callGetStatus = rpc.declare({
	object: 'udx.vpn',
	method: 'easytier_status',
	expect: { '': {} },
	reject: true
});

var callSwitch = rpc.declare({
	object: 'udx.vpn',
	method: 'easytier_switch',
	params: ['enabled'],
	expect: { '': {} },
	reject: true
});

var callGetConfig = rpc.declare({
	object: 'udx.vpn',
	method: 'easytier_config',
	expect: { '': {} },
	reject: true
});

var callSave = rpc.declare({
	object: 'udx.vpn',
	method: 'easytier_save',
	params: SAVE_PARAMS,
	expect: { '': {} },
	reject: true
});

var callImport = rpc.declare({
	object: 'udx.vpn',
	method: 'easytier_import',
	params: ['config'],
	expect: { '': {} },
	reject: true
});

var callReveal = rpc.declare({
	object: 'udx.vpn',
	method: 'easytier_reveal',
	expect: { '': {} },
	reject: true
});

var callRandomName = rpc.declare({
	object: 'udx.vpn',
	method: 'easytier_random_name',
	expect: { '': {} },
	reject: true
});

var callRandomSecret = rpc.declare({
	object: 'udx.vpn',
	method: 'easytier_random_secret',
	expect: { '': {} },
	reject: true
});

/* ==================== 软 AES-256-CBC（v1 信封加解密） ====================
 * http 非安全上下文无 crypto.subtle，与 view/vpn/zerotier.js 软实现同源：
 * 复制其 sbox 生成（softConst）、AES-256 密钥扩展与正向/逆向轮加解密
 * （aesKeySchedule/aesBlockEncrypt/aesBlockDecrypt/softCbcEncrypt/
 * softCbcDecrypt）；信封格式 "v1:<iv 32hex>:<ct hex>"，AES-256-CBC/PKCS7，
 * 密钥为 easytier_config 下发的 vpn 专用密钥。仅网络名称、网络密码与
 * ACL 组密钥参与加密，其余字段明文直传 */

var vpnKey = ''; /* vpn 专用密钥（64 位 hex），applyConfig 自 easytier_config.key 下发 */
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
			/* 此分支无 RotWord，仅 SubWord；orig 是上一轮 i%8==0 的残留值，
			 * 不能用（曾导致全部 v1 解密失败） */
			t0 = sbox[t0]; t1 = sbox[t1]; t2 = sbox[t2]; t3 = sbox[t3];
		}
		rk[i * 4] = rk[(i - 8) * 4] ^ t0;
		rk[i * 4 + 1] = rk[(i - 8) * 4 + 1] ^ t1;
		rk[i * 4 + 2] = rk[(i - 8) * 4 + 2] ^ t2;
		rk[i * 4 + 3] = rk[(i - 8) * 4 + 3] ^ t3;
	}
	return rk;
}

/* 正向单块加密：14 轮 = 首轮 AddRoundKey +
 * 13×(SubBytes/ShiftRows/MixColumns/AddRoundKey) + 末轮（无 MixColumns） */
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

/* ==================== 纯函数 ==================== */

function defaultForm() {
	return {
		hostname: '',
		dhcp: false,
		ipv4_addr: '',
		ipv4_cidr: '24',
		ipv6_public_addr_auto: false,
		network_name: '',
		network_secret: SECRET_PLACEHOLDER,
		peers: [],
		/* 默认监听：tcp/udp 11010 + wg 11011（与 react DEFAULT_FORM 一致） */
		listener_rows: ['tcp://0.0.0.0:11010', 'udp://0.0.0.0:11010', 'wg://0.0.0.0:11011'].map(parsePeerUri),
		port_forwards: [],
		mapped_rows: [],
		/* 功能开关：键名与 EasyTier 配置文件 flags 段一一对应。
		 * enable_ipv6/enable_encryption 存储默认 true（UI"禁用"不勾）；
		 * enable_udp_broadcast_relay（仅 Windows）仅前端展示不传。 */
		flags: {
			latency_first: false,
			accept_dns: false,
			enable_ipv6: true,
			enable_encryption: true,
			enable_kcp_proxy: false,
			disable_kcp_input: false,
			enable_quic_proxy: false,
			disable_quic_input: false,
			disable_p2p: false,
			p2p_only: false,
			lazy_p2p: false,
			enable_exit_node: false,
			relay_all_peer_rpc: false,
			need_p2p: false,
			proxy_forward_by_system: false,
			disable_tcp_hole_punching: false,
			disable_udp_hole_punching: false,
			disable_upnp: false,
			disable_sym_hole_punching: false,
			private_mode: false,
			use_smoltcp: false,
			no_tun: false,
			multi_thread: false,
			bind_device: false,
			dev_name: '',
			mtu: ''
		},
		portal: { enabled: false, cidr: '', prefix: '24', port: '' },
		rx_limit: '',
		whitelist: { enabled: false, value: [] },
		routes: { enabled: false, value: [] },
		socks5: { enabled: false, port: '' },
		exit_nodes: [],
		proxy_cidrs: []
	};
}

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

/* 状态标签文案 */
function statusLabel(s) {
	if (s.enabled && s.running)
		return _('Running');
	if (s.enabled && !s.running)
		return _('Enabled, process not running');
	if (!s.enabled && s.running)
		return _('Running (no autostart)');
	return _('Stopped');
}

/* "tcp://host:11010" → { proto, host, port }；无法解析时 proto/port 留空，
 * 保存时按 react 页规则原样回写 */
function parsePeerUri(uri) {
	var m = String(uri).trim().match(/^([a-zA-Z][\w+.-]*):\/\/([^/:]+)(?::(\d{1,5}))?\/?$/);
	if (m)
		return { proto: m[1].toLowerCase(), host: m[2], port: m[3] || '' };
	return { proto: '', host: String(uri).trim(), port: '' };
}

function serializePeer(p) {
	var host = (p.host || '').trim();
	if (!host)
		return '';
	if (!p.proto)
		return host;
	return p.proto + '://' + host + (p.port ? ':' + p.port : '');
}

/* "0.0.0.0:12345" → { addr, port } */
function splitAddrPort(s) {
	var str = String(s || '').trim();
	var i = str.lastIndexOf(':');
	if (i <= 0)
		return { addr: str, port: '' };
	return { addr: str.slice(0, i), port: str.slice(i + 1) };
}

/* [[port_forward]] 表数组条目 → 结构化行 */
function parsePortForwardEntry(pf) {
	var b = splitAddrPort(pf && pf.bind_addr),
	    d = splitAddrPort(pf && pf.dst_addr);
	return {
		proto: (pf && pf.proto === 'udp') ? 'udp' : 'tcp',
		bind_addr: b.addr,
		bind_port: b.port,
		dest_addr: d.addr,
		dest_port: d.port
	};
}

/* 结构化行 → [[port_forward]] 表数组条目；任一字段缺失视为空行丢弃 */
function serializePortForwardEntry(r) {
	var b = (r.bind_addr || '').trim(),
	    bp = (r.bind_port || '').trim(),
	    d = (r.dest_addr || '').trim(),
	    dp = (r.dest_port || '').trim();
	if (!b || !bp || !d || !dp)
		return null;
	return {
		proto: (r.proto === 'udp') ? 'udp' : 'tcp',
		bind_addr: b + ':' + bp,
		dst_addr: d + ':' + dp
	};
}

/* socks5_proxy → { enabled, port }；形如 "socks5://0.0.0.0:1080" */
function parseSocks5(s) {
	var m = String(s || '').trim().match(/^socks5:\/\/[^/]+:(\d{1,5})$/i);
	return m ? { enabled: true, port: m[1] } : { enabled: false, port: '' };
}

/* 网络名称脱敏显示：保留首字符（UTF-8 首字符）+ 固定 6 星号 */
function maskName(s) {
	var str = String(s || '');
	if (!str)
		return '';
	/* CodePoint 保留首字符（代理对/多字节） */
	var first = String.fromCodePoint(str.codePointAt(0));
	return first + '******';
}

/* v1 信封解密兼容：密文 → 明文（失败返回 null），明文原样返回 */
function decryptField(v) {
	var s = String(v || '');
	if (s.indexOf('v1:') !== 0)
		return s;
	try {
		return decryptV1(s, vpnKey);
	} catch (e) {
		return null;
	}
}

/* 保存用隐私字段封装：空值/含 * 占位值原样传（后端沿用旧值），其余 v1 加密；
 * 加密失败兜底明文直传（后端兼容明文入参） */
function sealValue(v) {
	var s = String(v || '');
	if (!s.trim() || s.indexOf('*') >= 0)
		return s.trim();
	try {
		return encryptV1(s, vpnKey);
	} catch (e) {
		return s;
	}
}

function newAclChain(type) {
	return {
		name: ACL_CHAIN_TYPES[type].name,
		description: '',
		chain_type: type,
		enabled: true,
		default_action: ACL_CHAIN_TYPES[type].default_action,
		rules: []
	};
}

function newRuleDraft() {
	return {
		name: '',
		description: '',
		enabled: true,
		protocol: 'Any',
		source_ips: [],
		destination_ips: [],
		source_ports: [],
		destination_ports: [],
		action: 'Allow'
	};
}

/* IP 校验：严格 IPv4（4 个 0-255 的数字、三个点分隔），可带 /0-32 前缀 */
var IPV4_OCT = '(25[0-5]|2[0-4]\\d|1\\d\\d|[1-9]?\\d)';
var IPV4_RE = new RegExp('^' + IPV4_OCT + '(\\.' + IPV4_OCT + '){3}$');
var IPV4_CIDR_RE = new RegExp('^' + IPV4_OCT + '(\\.' + IPV4_OCT + '){3}\\/(3[0-2]|[12]\\d|\\d)$');

function isValidIpEntry(s) {
	s = String(s || '').trim();
	return IPV4_RE.test(s) || IPV4_CIDR_RE.test(s);
}

/* 端口校验：1-65535 单值或 low-high 范围 */
function isValidPortEntry(s) {
	var m = String(s || '').trim().match(/^(\d{1,5})(?:-(\d{1,5}))?$/);
	if (!m)
		return false;
	var a = Number(m[1]),
	    b = m[2] ? Number(m[2]) : a;
	return a >= 1 && a <= 65535 && b >= 1 && b <= 65535 && a <= b;
}

/* 拆分多值输入（空格/逗号/分号分隔，兼容全角） */
function splitAddrList(s) {
	return String(s || '').split(/[\s,，;；]+/).map(function(x) { return x.trim(); }).filter(Boolean);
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
			})
		]);
	},
  
  // styles() {
  //   return {
  //     '.cbi-value-field-ipv4': {
  //       '@media (max-width:48rem)': {
  //         'flex-direction': 'column'
  //       }
  //     }
  //   }
  // },

	render(data) {
		var status0 = data[0],
		    config0 = data[1];

		/* ---- 状态 ---- */
		var status = null, switching = false,
		    peerCountEl = null, peerBodyEl = null;
		var form = defaultForm();
		var acl = { chains: [], groups: [], joined: [] };
		var aclTab = 'empty'; /* 'empty'（无规则链占位）| 链下标字符串 | 'groups' */
		var nameRevealed = false, secretRevealed = false, showSecret = false, revealing = false;
		/* 解密后的真实网络名称：输入框展示脱敏值，保存时占位值用它替换 */
		var nameReal = '';
		var refs = {};

		/* ---- 配置映射：easytier_config → 表单状态（对齐 React 版 loadConfig） ---- */
		function applyConfig(d) {
			if (!d)
				return;
			if (d._error) {
				udx.message(_('Failed to load configuration: %s').format(d._error), 'error');
				return;
			}
			var parts = String(d.ipv4 || '').split('/'),
			    f = d.flags || {},
			    socks5 = parseSocks5(d.socks5_proxy),
			    vpc = d.vpn_portal_config || null,
			    portalParts = String(vpc && vpc.client_cidr || '').split('/'),
			    portalListen = splitAddrPort(vpc && vpc.wireguard_listen || '');

			/* vpn 专用密钥随 config 下发（64 位 hex），供软 AES 加解密 */
			vpnKey = d.key || '';

			form.hostname = d.hostname || '';
			form.dhcp = !!d.dhcp;
			form.ipv4_addr = parts[0] || '';
			form.ipv4_cidr = parts[1] || '24';
			form.ipv6_public_addr_auto = !!d.ipv6_public_addr_auto;
			/* 网络名称为 v1 密文 → 解密存真实值，输入框展示脱敏值；
			 * 解密失败按未配置处理（保存会被后端必填校验拦截） */
			nameReal = decryptField(d.network_name) || '';
			form.network_name = nameReal ? maskName(nameReal) : '';
			form.network_secret = d.network_secret || SECRET_PLACEHOLDER;
			form.peers = Array.isArray(d.peers) ? d.peers.map(parsePeerUri) : [];
			/* 后端未配置监听地址时预置默认三条（与 react 版一致） */
			form.listener_rows = Array.isArray(d.listeners) && d.listeners.length
				? d.listeners.map(parsePeerUri)
				: ['tcp://0.0.0.0:11010', 'udp://0.0.0.0:11010', 'wg://0.0.0.0:11011'].map(parsePeerUri);
			form.mapped_rows = Array.isArray(d.mapped_listeners) ? d.mapped_listeners.map(parsePeerUri) : [];
			form.exit_nodes = Array.isArray(d.exit_nodes) ? d.exit_nodes.map(String) : [];
			form.proxy_cidrs = Array.isArray(d.proxy_network) ? d.proxy_network.map(String) : [];
			form.port_forwards = Array.isArray(d.port_forwards) ? d.port_forwards.map(parsePortForwardEntry) : [];
			form.socks5 = socks5;
			form.portal = vpc ? {
				enabled: true,
				cidr: portalParts[0] || '',
				prefix: portalParts[1] || '24',
				port: portalListen.port || ''
			} : form.portal;
			form.rx_limit = f.instance_recv_bps_limit != null ? String(f.instance_recv_bps_limit) : '';
			form.whitelist = {
				enabled: !!f.relay_network_whitelist,
				value: String(f.relay_network_whitelist || '').split(/\s+/).filter(Boolean)
			};
			form.routes = (Array.isArray(d.routes) && d.routes.length)
				? { enabled: true, value: d.routes.map(String) }
				: { enabled: false, value: [] };
			form.flags = {
				latency_first: !!f.latency_first,
				accept_dns: !!f.accept_dns,
				enable_ipv6: f.enable_ipv6 !== false, /* 键缺失按 EasyTier 默认（启用） */
				enable_encryption: f.enable_encryption !== false,
				enable_kcp_proxy: !!f.enable_kcp_proxy,
				disable_kcp_input: !!f.disable_kcp_input,
				enable_quic_proxy: !!f.enable_quic_proxy,
				disable_quic_input: !!f.disable_quic_input,
				disable_p2p: !!f.disable_p2p,
				p2p_only: !!f.p2p_only,
				lazy_p2p: !!f.lazy_p2p,
				enable_exit_node: !!f.enable_exit_node,
				relay_all_peer_rpc: !!f.relay_all_peer_rpc,
				need_p2p: !!f.need_p2p,
				proxy_forward_by_system: !!f.proxy_forward_by_system,
				disable_tcp_hole_punching: !!f.disable_tcp_hole_punching,
				disable_udp_hole_punching: !!f.disable_udp_hole_punching,
				disable_upnp: !!f.disable_upnp,
				disable_sym_hole_punching: !!f.disable_sym_hole_punching,
				private_mode: !!f.private_mode,
				use_smoltcp: !!f.use_smoltcp,
				no_tun: !!f.no_tun,
				multi_thread: !!f.multi_thread,
				bind_device: !!f.bind_device,
				dev_name: f.dev_name || '',
				mtu: (f.mtu != null && f.mtu !== '') ? String(f.mtu) : ''
			};

			/* ACL：链内无规则时 TOML 不存在 rules 键，统一补空数组防空指针 */
			if (d.acl && (Array.isArray(d.acl.chains) || Array.isArray(d.acl.groups))) {
				acl.chains = Array.isArray(d.acl.chains)
					? d.acl.chains.map(function(c) {
						return Object.assign({}, c, { rules: Array.isArray(c.rules) ? c.rules : [] });
					})
					: [];
				acl.groups = Array.isArray(d.acl.groups) ? d.acl.groups : [];
				acl.joined = Array.isArray(d.acl.joined) ? d.acl.joined : [];

				/* 链数量变化后校正选中标签，避免下标越界 */
				if (aclTab !== 'groups') {
					if (!acl.chains.length)
						aclTab = 'empty';
					else {
						var idx = parseInt(aclTab, 10);
						if (isNaN(idx) || idx < 0 || idx >= acl.chains.length)
							aclTab = '0';
					}
				}
			}

			/* 重新加载后所有隐私字段回到脱敏占位值，需再次验证获取 */
			nameRevealed = false;
			secretRevealed = false;
			showSecret = false;
		}

		/* ==================== DOM 辅助 ==================== */

		function qmark(text) {
			return E('abbr', { 'title': text, 'style': 'cursor:help' }, '?');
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

		function selectEl(options, value, onchange) {
			var sel = E('select', { 'class': 'cbi-input-select', 'change': onchange });
			options.forEach(function(o) {
				sel.appendChild(E('option', { 'value': o[0], 'disabled': o[2] ? '' : null }, [o[1]]));
			});
			sel.value = String(value == null ? '' : value);
			/* 非法值兜底回第一项（如未知的对等协议显示占位） */
			if (sel.selectedIndex < 0)
				sel.selectedIndex = 0;
			return sel;
		}

		function textInput(value, placeholder, oninput, monospace) {
			return E('input', {
				'type': 'text',
				'class': 'cbi-input-text',
				'value': value == null ? '' : String(value),
				'placeholder': placeholder || '',
				'autocomplete': 'off',
				'style': monospace ? 'font-family:monospace' : null,
				'input': oninput
			});
		}
		function actionButton(cls, label, onclick, keep, style) {
			var btn = E('button', {
				'type': 'button',
				'class': cls,
				'style': style || '',
				'click': onclick
			}, [label]);
			if (keep)
				btn.setAttribute('data-keep', '1');
			return btn;
		}

		function confirmDialog(title, text, cb) {
			ui.showModal(title, [
				E('p', {}, [text]),
				E('div', { 'class': 'right' }, [
					E('button', { 'class': 'cbi-button', 'type': 'button', 'click': ui.hideModal }, [_('Cancel')]),
					' ',
					E('button', {
						'class': 'cbi-button cbi-button-negative',
						'type': 'button',
						'click': function() {
							ui.hideModal();
							cb();
						}
					}, [_('Delete')])
				])
			]);
		}

		/* ==================== 运行状态卡片 ==================== */

		var swInput, statusChipEl, procEl, pidEl, uptimeEl, autoEl,
		    netEl, baseEl, configFileEl, chkCoreEl, chkCfgEl,
		    warnBox, statusErrBox;

		function buildStatusSection() {
			statusChipEl = E('span', {}, '');
			var refreshBtn = actionButton('cbi-button cbi-button-neutral', _('Refresh'), function() {
				refreshStatus();
			}, true);

			swInput = E('input', {
				'type': 'checkbox',
				'id': 'udx-et-switch',
				'change': function() {
					handleSwitchChange();
				}
			});

			function infoRow(label, node) {
				return E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td', 'style': 'width:120px;font-weight:bold' }, [label]),
					E('td', { 'class': 'td' }, [node])
				]);
			}

			warnBox = E('div', {
				'class': 'alert-message',
				'style': 'display:none;margin:0.5rem 1rem'
			}, _('Autostart is enabled but the process is not running. Please check the configuration file.'));

			statusErrBox = E('div', {
				'class': 'alert-message',
				'style': 'display:none;margin:0.5rem 1rem'
			});

			/* 开关行不用 .cbi-value（窄容器堆叠/右对齐），cbi-checkbox 包裹保证
			 * outline 主题渲染为滑块、argon 为原生选择框，与总览页组件一致 */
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
					E('label', { 'for': 'udx-et-switch', 'style': 'font-weight:600' },
						_('Enable EasyTier')),
					E('div', { 'class': 'cbi-checkbox' }, swInput)
				]),
				E('div', { 'style': 'padding:0 1rem' },
					E('table', { 'class': 'table' }, [
					E('tbody', {}, [
						infoRow(_('Process'), procEl = E('span', {}, '-')),
						infoRow(_('PID'), pidEl = E('span', {}, '-')),
						infoRow(_('Uptime'), uptimeEl = E('span', {}, '-')),
						infoRow(_('Autostart'), autoEl = E('span', {}, '-')),
						infoRow(_('Virtual network'), netEl = E('span', {}, '-')),
						infoRow(_('Install path'), baseEl = E('code', {}, '-')),
						infoRow(_('Config file'), configFileEl = E('code', {}, '-'))
					])
					])),
				fieldRow(_('File checks'), E('span', {}, [
					chkCoreEl = E('span', {}, ''),
					' ',
					chkCfgEl = E('span', {}, '')
				])),
				warnBox,
				statusErrBox
			]);
		}

		/* ==================== 节点信息（easytier-cli peer，后端解析为 peers 数组） ==================== */

		function peerCell(v) {
			return (v == null || String(v) === '-' || String(v) === '') ? '' : String(v);
		}

		function buildPeersSection() {
			peerCountEl = E('span', {
				'style': 'display:inline-block;min-width:1.4rem;padding:0.05rem 0.5rem;border-radius:999px;' +
					'background-color:#2563eb;color:#fff;font-size:0.75rem;font-weight:600;text-align:center'
			}, '0');
			peerBodyEl = E('tbody', {});

			/* 与 zerotier.js 网络成员表同款：无固定列宽/横向滚动，
			 * td 带 data-title，移动端（<768px）堆叠成竖排卡片 */
			return E('div', {
				'class': 'cbi-section',
				'style': 'background-color:var(--panel-bg, var(--surface-color, var(--surface, #fff)));' +
					'border:1px solid var(--border, var(--hairline, transparent));' +
					'border-radius:var(--radius-2xl, var(--radius-card, var(--radius-base, 0.75rem)));overflow:hidden'
			}, [
				E('h3', { 'style': 'padding:0.75rem 1rem 0.5rem' }, [_('Node information'), ' ', peerCountEl]),
				E('div', { 'style': 'padding:0 1rem 1rem' },
					E('table', { 'class': 'table' }, [
						E('thead', {}, E('tr', { 'class': 'tr table-titles' }, [
							E('th', { 'class': 'th' }, [_('Virtual IPv4')]),
							E('th', { 'class': 'th' }, [_('Hostname')]),
							E('th', { 'class': 'th' }, [_('Route')]),
							E('th', { 'class': 'th' }, [_('Protocol')]),
							E('th', { 'class': 'th' }, [_('Latency')]),
							E('th', { 'class': 'th' }, [_('Upload')]),
							E('th', { 'class': 'th' }, [_('Download')]),
							E('th', { 'class': 'th' }, [_('Packet loss')]),
							E('th', { 'class': 'th' }, [_('NAT type')]),
							E('th', { 'class': 'th' }, [_('Kernel version')])
						])),
						peerBodyEl
					]))
			]);
		}

		function renderPeers(peers) {
			var list = Array.isArray(peers) ? peers : [];
			peerCountEl.textContent = String(list.length);
			peerBodyEl.innerHTML = '';

			if (!list.length) {
				peerBodyEl.appendChild(E('tr', { 'class': 'tr' },
					E('td', { 'class': 'td', 'colspan': '10' },
						_('No node information'))));
				return;
			}

      peerBodyEl.appendChild(
        E('style',{'type':'text/css'},'.node_row{border-bottom:var(--table-border);.td{border:none !important}}'),
      )
			list.forEach(function(p) {
				var cost = String(p.cost || ''),
				    local = cost.toLowerCase() === 'local',
				    hostname = String(p.hostname || ''),
				    latency = peerCell(p.latency),
				    hostCell = [hostname];

				/* 徽标为可选节点：E() 会把 null 子节点 String() 成 "null"
				 * 文本拼进表格，不能把 null 放进子节点数组 */
				if (hostname.indexOf('PublicServer') === 0)
					hostCell.push(E('div', {
						'style': 'display:inline-block;margin-left:0.4rem;padding:0.05rem 0.5rem;border-radius:999px;' +
							'background-color:#2563eb;color:#fff;font-size:0.7rem;font-weight:600;white-space:nowrap'
					}, _('Server')));

				/* td 带 data-title：移动端（<768px）按 LuCI 主题堆叠成
				 * "标签: 值"竖排卡片，与 zerotier.js 网络成员表同款 */
				peerBodyEl.appendChild(E('tr', { 'class': 'tr node_row' }, [
					E('td', { 'class': 'td', 'data-title': _('Virtual IPv4'),
						'style': 'font-family:monospace' },
						[peerCell(p.ipv4)]),
					E('td', { 'class': 'td', 'data-title': _('Hostname') },
						hostCell),
					E('td', { 'class': 'td', 'data-title': _('Route') }, [
						local
							? E('span', {
								'style': 'display:inline-block;padding:0.05rem 0.55rem;border-radius:999px;' +
									'background-color:var(--surface-muted, #f2f2f2);color:inherit;font-size:0.75rem;font-weight:600;' +
									'white-space:nowrap'
							}, _('Local'))
							: cost
					]),
					E('td', { 'class': 'td', 'data-title': _('Protocol'),
						'style': 'font-family:monospace' },
						[peerCell(p.tunnel)]),
					E('td', { 'class': 'td', 'data-title': _('Latency') },
						[latency ? latency + 'ms' : '']),
					E('td', { 'class': 'td', 'data-title': _('Upload') },
						[peerCell(p.rx)]),
					E('td', { 'class': 'td', 'data-title': _('Download') },
						[peerCell(p.tx)]),
					E('td', { 'class': 'td', 'data-title': _('Packet loss') },
						[peerCell(p.loss)]),
					E('td', { 'class': 'td', 'data-title': _('NAT type') },
						[peerCell(p.nat)]),
					E('td', { 'class': 'td', 'data-title': _('Kernel version'),
						'style': 'font-family:monospace' },
						[peerCell(p.version)])
				]));
			});
		}

		function updateStatus(s) {
			if (s && s._error) {
				statusErrBox.textContent = _('EasyTier status backend unavailable: %s').format(s._error);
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
			netEl.textContent = (status && status.network_name) || '-';
			baseEl.textContent = (status && status.base_path) || '-';
			configFileEl.textContent = (status && status.config_file) || '-';
			chkCoreEl.textContent = 'easytier-core ' + (checks.core_ok ? _(' (OK)') : _(' (Failed)'));
			chkCfgEl.textContent = ((status && status.config_file) || 'config.yaml')
				+ (checks.config_ok ? _(' (OK)') : _(' (Failed)'));
			warnBox.style.display = (enabled && !running) ? '' : 'none';
			renderPeers(status ? status.peers : []);
		}

		function refreshStatus() {
			return callGetStatus()
				.then(function(s) {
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
				udx.message(_('EasyTier status backend unavailable; unable to toggle the switch'), 'error');
				return;
			}
			/* 启用前弹出静态安全警告（与 zerotier 页同款）；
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
					var ok = !(res && res.accepted === false) &&
						 !(res && res.status && res.status !== 'ok');
					udx.message((res && res.message) || (next ? _('EasyTier enabled') : _('EasyTier disabled')),
						ok ? 'success' : 'error');
				})
				.catch(function(e) {
					udx.message(e.message || _('Operation failed'), 'error');
				})
				.finally(function() {
					switching = false;
					refreshStatus();
				});
		}

		/* ==================== 启用前安全警告（10 秒倒计时，与 zerotier 页同款） ==================== */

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
			}, [_('Continue')]);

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
					confirmBtn.textContent = _('Continue');
					confirmBtn.disabled = false;
				}
				else {
					countdown--;
					confirmBtn.textContent = _('Continue (%ds)').format(countdown);
				}
			}

			confirmBtn.textContent = _('Continue (%ds)').format(countdown);
			confirmBtn.disabled = true;
			timer = window.setInterval(tick, 1000);

			/* ui.showModal 仅能通过按钮关闭，与 react 页 disableEscapeKeyDown 等价 */
			ui.showModal(_('Security warning'), [
				E('p', {}, [_('HTTPS is not enabled and HTTP transmits data in plain text. Accessing web pages via EasyTier may leak information. Are you sure you want to continue?')]),
				E('div', { 'class': 'right' }, [cancelBtn, ' ', confirmBtn])
			]);
		}

		/* ==================== 查看隐私字段（绑定到各字段的显示/隐藏按钮） ==================== */

		/* 脱敏态时点击显示/隐藏：无密码验证，直接调用 easytier_reveal 取回明文回填并显示；
		 * target：'name' 网络名称 / 'secret' 网络密码 */
		function revealSecrets(target) {
			if (revealing)
				return;
			revealing = true;
			callReveal()
				.then(function(res) {
					var d = res || {};
					if (d.accepted === false) {
						udx.message(d.error || _('Failed to retrieve plaintext'), 'error');
						return;
					}
					if (d.network_name) {
						var plain = decryptField(d.network_name);
						if (plain != null) {
							form.network_name = plain;
							nameReal = plain;
							nameRevealed = true;
							if (refs.nameIn) {
								refs.nameIn.value = plain;
								refs.nameIn.type = 'text';
							}
						}
					}
					if (d.network_secret) {
						var secret = decryptField(d.network_secret);
						if (secret != null) {
							form.network_secret = secret;
							secretRevealed = true;
							showSecret = true;
							if (refs.secretIn) {
								refs.secretIn.value = secret;
								refs.secretIn.type = 'text';
							}
						}
					}
					if (d.group_secrets && typeof d.group_secrets === 'object') {
						Object.keys(d.group_secrets).forEach(function(name) {
							var gsec = decryptField(d.group_secrets[name]);
							acl.groups.forEach(function(g) {
								if (g.name === name && gsec != null)
									g.secret = gsec;
							});
						});
						renderAclBody();
					}
					udx.message(_('Plaintext retrieved and filled into the form'), 'success');
				})
				.catch(function(e) {
					udx.message(e.message || _('Failed to retrieve plaintext'), 'error');
				})
				.finally(function() {
					revealing = false;
				});
		}

		/* ==================== 多行行编辑器（协议/主机/端口） ==================== */

		/* peers / listener_rows / mapped_rows 共用 */
		function makeUriRows(arr, opts) {
			var tbody = E('tbody', {class:'tbody'});
			function rebuild() {
				tbody.innerHTML = '';
				arr.forEach(function(p, idx) {
					var protoSel = selectEl([['', _('Protocol'), true]]
						.concat(PEER_PROTOCOLS.map(function(pp) { return [pp, pp]; })),
						p.proto, function(ev) {
							p.proto = ev.target.value;
						});
					var hostIn = textInput(p.host, opts.hostPlaceholder, function(ev) {
						p.host = ev.target.value;
					});
          // hostIn.setAttribute('style', 'min-width:120px; width:max-content;');
					var portIn = textInput(p.port, '11010', function(ev) {
						p.port = ev.target.value.replace(/\D/g, '').slice(0, 5);
					}, true);
					var delBtn = actionButton('cbi-button cbi-button-negative', _('Delete'), function() {
						arr.splice(idx, 1);
						rebuild();
					});
					tbody.appendChild(E('tr', { 'class': 'tr server_init'}, [
            E('style', {'type': 'text/css'}, '.server_init{padding:0.25rem !important;.cbi-input-text{width:100% !important;}.td{width:100%;padding:0.25rem !important;border:none !important;}}'+
              '@media (max-width: 48rem){.server_init{flex-direction: column;}}'
            ),
						E('td', { 'class': 'td', 'style': 'min-width:110px;width:110px' }, [protoSel]),
						E('td', { 'class': 'td'}, [hostIn]),
						E('td', { 'class': 'td', 'style': 'min-width:120px;width:120px' }, [portIn]),
						E('td', { 'class': 'td', 'style': 'min-width:80px;width:80px;' }, [delBtn])
					]));
				});
				if (!arr.length)
					tbody.appendChild(E('tr', { 'class': 'tr' },
						E('td', { 'class': 'td', 'colspan': '4' }, [opts.emptyText])));
			}

			rebuild();

			return E('div', {}, [
				E('table', { 'class': 'table' }, [tbody]),
				E('div', {}, [actionButton('cbi-button cbi-button-add', opts.addText, function() {
					arr.push({ proto: 'tcp', host: '', port: opts.defaultPort || '' });
					rebuild();
				})]),
				opts.hint ? E('div', { 'class': 'cbi-value-description' }, opts.hint) : E('span', {})
			]);
		}

		/* ==================== 基础设置 ==================== */

		function buildBasic() {
			/* 虚拟 IPv4 + DHCP */
			var ipv4In = textInput(form.ipv4_addr,
				form.dhcp ? _('Auto-assigned by DHCP') : '172.16.0.1',
				function(ev) {
					form.ipv4_addr = ev.target.value;
				}, true);
      ipv4In.setAttribute('style', 'min-width:120px; width:180px;font-family:monospace');
			var prefixIn = textInput(form.ipv4_cidr, _('Prefix'), function(ev) {
				var digits = String(ev.target.value || '').replace(/\D/g, '');
				form.ipv4_cidr = digits === '' ? '' : String(Math.min(32, parseInt(digits, 10) || 0));
			});
			prefixIn.setAttribute('style', 'min-width:40px; width:80px;font-family:monospace');
			ipv4In.disabled = prefixIn.disabled = !!form.dhcp;
			var dhcpChk = E('input', {
				'type': 'checkbox',
				'id': 'udx-et-dhcp',
				'checked': form.dhcp || null,
				'change': function(ev) {
					form.dhcp = ev.target.checked;
					ipv4In.disabled = prefixIn.disabled = form.dhcp;
					ipv4In.placeholder = form.dhcp ? _('Auto-assigned by DHCP') : '172.16.0.1';
				}
			});
			var ipv4Row = E('div', {'style':'display:flex;align-items:center; gap:8px;'}, [
          E('div', { 'class': 'cbi-value-field',
            'style':'display:flex;align-items:center; gap:8px;'
          }, [
              E('style', {'type':'text/css'}, '@media (max-width:48rem) { .cbi-value-field { flex-direction: column;align-items:flex-start !important; } }'),
              E('div',{},[ipv4In, ' / ', prefixIn, ' ']),
              E('label', { 'for': 'udx-et-dhcp', 'style': 'display:flex;width:fit-content;white-space:nowrap;gap:4px; align-items:center;' },
                  [
                    E('div',{'class':'cbi-checkbox'}, dhcpChk),
                    _('DHCP (auto-assigned)')
                  ])
          ])
      ]);

			/* 网络名称 */
			refs.nameIn = textInput(form.network_name,
				_('Network name, random generation recommended'),
				function(ev) {
					form.network_name = ev.target.value;
				});
			var nameDiceBtn = actionButton('cbi-button cbi-button-neutral', _('Random'), function() {
				nameDiceBtn.disabled = true;
				callRandomName()
					.then(function(res) {
						if (res && res.accepted === false)
							throw new Error(res.error || _('Failed to generate a random network name'));
						var name = decryptField(res && (res.name || res.network_name));
						if (!name)
							throw new Error(_('Backend did not return a random name'));
						form.network_name = name;
						nameReal = name;
						nameRevealed = true;
						if (refs.nameIn) {
							refs.nameIn.value = name;
							refs.nameIn.type = 'text';
						}
					})
					.catch(function(e) {
						udx.message(e.message || _('Failed to generate a random network name'), 'error');
					})
					.finally(function() {
						nameDiceBtn.disabled = isReadonlyView;
					});
			});
			var nameEyeBtn = actionButton('cbi-button cbi-button-neutral', _('Show/Hide'), function() {
				if (!nameRevealed) {
					revealSecrets('name');
					return;
				}
				refs.nameIn.type = (refs.nameIn.type === 'password') ? 'text' : 'password';
			});

			/* 网络密码 */
			refs.secretIn = E('input', {
				'type': 'password',
				'class': 'cbi-input-text',
				'value': form.network_secret,
				'placeholder': _('Network password, random generation recommended'),
				'autocomplete': 'off',
				'input': function(ev) {
					form.network_secret = ev.target.value;
				}
			});
			var secretDiceBtn = actionButton('cbi-button cbi-button-neutral', _('Random'), function() {
				secretDiceBtn.disabled = true;
				callRandomSecret()
					.then(function(res) {
						if (res && res.accepted === false)
							throw new Error(res.error || _('Failed to generate a random network password'));
						var secret = decryptField(res && (res.secret || res.network_secret));
						if (!secret)
							throw new Error(_('Backend did not return a random password'));
						form.network_secret = secret;
						secretRevealed = true;
						showSecret = true;
						if (refs.secretIn) {
							refs.secretIn.value = secret;
							refs.secretIn.type = 'text';
						}
					})
					.catch(function(e) {
						udx.message(e.message || _('Failed to generate a random network password'), 'error');
					})
					.finally(function() {
						secretDiceBtn.disabled = isReadonlyView;
					});
			});
			var secretKeyBtn = actionButton('cbi-button cbi-button-neutral', _('Show/Hide'), function() {
				if (!secretRevealed) {
					revealSecrets('secret');
					return;
				}
				showSecret = !showSecret;
				refs.secretIn.type = showSecret ? 'text' : 'password';
			});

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
				fieldRow(_('Virtual IPv4'),ipv4Row),
				fieldRow(_('Network name'), E('div', {'class':'cbi-value-field-net-secret',
          'style':'display:flex;align-items:center; gap:8px;'
        }, [
          E('style',{'type':'text/css'},
            '@media (max-width:48rem) {'+
            '.cbi-value-field-net-secret { flex-direction: column;align-items:flex-start !important;.cbi-input-text{width:100% !important;}}}'+
            '.cbi-value-field-net-secret { .cbi-input-text {width:50%;}}' +
            '.cbi-button-group { display:flex; gap:4px; }' +
            '.udx-et-fieldline { display:flex; align-items:center; gap:0.5rem; font-weight:600; max-width:100%; }' +
            '@media (max-width:48rem) { .udx-et-fieldline { flex-direction:column; align-items:flex-start; } }' +
            '.udx-et-portrow { display:flex; gap:0.75rem; }' +
            '@media (max-width:48rem) { .udx-et-portrow { flex-direction:column; } }'
            ),
					refs.nameIn,
          E('div',{'class':'cbi-button-group'},[nameDiceBtn, nameEyeBtn])
				])),
				fieldRow(_('Network password'), E('div', {'class':'cbi-value-field-net-secret',
          'style':'display:flex;align-items:center; gap:8px;'
        }, [
					refs.secretIn,
          E('div',{'class':'cbi-button-group'},[secretDiceBtn, secretKeyBtn])
				])),
				fieldRow(_('Initial peers'), makeUriRows(form.peers, {
					hostPlaceholder: _('e.g. node.example.com'),
					addText: _('Add initial peer'),
					emptyText: _('No initial peers'),
					defaultPort: '11010',
					hint: _('Peers to connect to first at startup (corresponding to the [[peer]] uri in the configuration)')
				}))
			]);
		}

		/* ==================== 功能开关 ==================== */

		function flagChecked(key) {
			if (key === 'enable_udp_broadcast_relay')
				return false;
			if (TOP_LEVEL_FLAGS[key])
				return !!form.ipv6_public_addr_auto;
			if (INVERTED_FLAGS[key])
				return !form.flags[key];
			return !!form.flags[key];
		}

		function onFlagChange(key, checked) {
			if (TOP_LEVEL_FLAGS[key]) {
				form.ipv6_public_addr_auto = checked;
				return;
			}
			form.flags[key] = INVERTED_FLAGS[key] ? !checked : checked;
			/* no_tun 联动 TUN 接口输入框；enable_encryption 联动 MTU 占位提示 */
			if (key === 'no_tun' && refs.tunNameIn) {
				refs.tunNameIn.disabled = checked || isReadonlyView;
				refs.tunMtuIn.disabled = checked || isReadonlyView;
			}
			if (key === 'enable_encryption' && refs.tunMtuIn)
				refs.tunMtuIn.placeholder = form.flags.enable_encryption ? _('Default 1360') : _('Default 1380');
		}

		function flagCell(entry) {
			if (!entry)
				return E('td', {'style':'border:none !important;'}, ['']);
			var key = entry[0],
			    locked = (key === 'enable_udp_broadcast_relay');
			var chk = E('input', {
				'type': 'checkbox',
        'style':'top:0;',
				'checked': flagChecked(key) || null,
				'disabled': locked ? '' : null,
				'change': function(ev) {
					onFlagChange(key, ev.target.checked);
				}
			});
			var cell = [E('label', { 'style': 'white-space:nowrap' }, [chk, ' ', entry[1]])];
			if (entry[2])
				cell.push(' ', qmark(locked ? entry[2] + _(' (locked off on this device)') : entry[2]));
			return E('td', {'style':'border:none !important;'}, cell);
		}

		function buildFlagTable() {
			var tbody = E('tbody');
			FLAG_ROWS.forEach(function(row) {
				tbody.appendChild(E('tr', {}, [flagCell(row[0]), flagCell(row[1])]));
			});
			return E('table', {}, [tbody]);
		}

		/* ==================== 高级设置 ==================== */

		function buildAdvanced() {
			/* 主机名 */
			refs.hostnameIn = textInput(form.hostname, _('Leave empty to use the hostname'), function(ev) {
				form.hostname = ev.target.value;
			});

			/* 子网代理 CIDR / 出口节点 / 自定义路由 / 网络白名单 多值输入（回车成 tag） */
			refs.proxyIn = chipListField({
				values: form.proxy_cidrs,
				placeholder: _('e.g. 10.0.0.0/24, press Enter to add'),
				validate: ipValueError
			});
			refs.exitIn = chipListField({
				values: form.exit_nodes,
				placeholder: _('e.g. 192.168.8.8, press Enter to add'),
				validate: ipValueError
			});
			refs.routesIn = chipListField({
				values: form.routes.value,
				placeholder: _('e.g. 172.16.0.0/24, press Enter to add'),
				validate: ipValueError
			});
			refs.routesIn.setInputDisabled(!form.routes.enabled);
			refs.whitelistIn = chipListField({
				values: form.whitelist.value,
				placeholder: _('Enter a network name and press Enter to add')
			});
			refs.whitelistIn.setInputDisabled(!form.whitelist.enabled);

			/* VPN Portal */
			var portalCidrIn = refs.portalCidrIn = textInput(form.portal.cidr, '172.16.0.0', function(ev) {
				form.portal.cidr = ev.target.value;
			});
      portalCidrIn.setAttribute('style', 'min-width:120px;width:180px');
			var portalPrefixSel = refs.portalPrefixSel = selectEl(
				CIDR_OPTIONS.map(function(c) { return [String(c), String(c)]; }),
				form.portal.prefix,
				function(ev) {
					form.portal.prefix = ev.target.value;
				});
			var portalPortIn = refs.portalPortIn = textInput(form.portal.port, '22022', function(ev) {
				form.portal.port = ev.target.value.replace(/\D/g, '').slice(0, 5);
			}, true);
			portalPrefixSel.setAttribute('style', 'width:90px');
			var portalChk = E('input', {
				'type': 'checkbox',
				'id': 'udx-et-portal-enable',
				'checked': form.portal.enabled || null,
				'change': function(ev) {
					form.portal.enabled = ev.target.checked;
					portalCidrIn.disabled = portalPrefixSel.disabled = portalPortIn.disabled = !form.portal.enabled;
				}
			});
			portalCidrIn.disabled = portalPrefixSel.disabled = portalPortIn.disabled = !form.portal.enabled;

			/* TUN 接口 */
			refs.tunNameIn = textInput(form.flags.dev_name, 'tun0', function(ev) {
				form.flags.dev_name = ev.target.value;
			}, true);
			refs.tunMtuIn = textInput(form.flags.mtu,
				form.flags.enable_encryption ? _('Default 1360') : _('Default 1380'),
				function(ev) {
					form.flags.mtu = ev.target.value.replace(/\D/g, '').slice(0, 4);
				}, true);
			refs.tunNameIn.disabled = refs.tunMtuIn.disabled = !!form.flags.no_tun;

			/* 实例接收限速 */
			refs.rxIn = textInput(form.rx_limit, _('Leave empty for no limit'), function(ev) {
				form.rx_limit = ev.target.value;
			});

			/* 网络白名单 / 自定义路由 / socks5 开关 */
			var whitelistChk = E('input', {
				'type': 'checkbox',
				'id': 'udx-et-whitelist-enable',
				'checked': form.whitelist.enabled || null,
				'change': function(ev) {
					form.whitelist.enabled = ev.target.checked;
					refs.whitelistIn.setInputDisabled(!form.whitelist.enabled);
				}
			});
			var routesChk = E('input', {
				'type': 'checkbox',
				'id': 'udx-et-routes-enable',
				'checked': form.routes.enabled || null,
				'change': function(ev) {
					form.routes.enabled = ev.target.checked;
					refs.routesIn.setInputDisabled(!form.routes.enabled);
				}
			});
			refs.socks5In = textInput(form.socks5.port, '1080', function(ev) {
				form.socks5.port = ev.target.value.replace(/\D/g, '').slice(0, 5);
			}, true);
			refs.socks5In.disabled = !form.socks5.enabled;
			var socks5Chk = E('input', {
				'type': 'checkbox',
				'id': 'udx-et-socks5-enable',
				'checked': form.socks5.enabled || null,
				'change': function(ev) {
					form.socks5.enabled = ev.target.checked;
					refs.socks5In.disabled = !form.socks5.enabled;
				}
			});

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
				E('h3', { 'style': 'padding:0.75rem 1rem 0.5rem' }, _('Advanced settings')),
				fieldRow(_('Feature toggles'), buildFlagTable()),
				fieldRow(_('Hostname'), refs.hostnameIn, _('Leave empty to use the hostname')),
				fieldRow(_('Listen addresses'), makeUriRows(form.listener_rows, {
					hostPlaceholder: '0.0.0.0',
					addText: _('Add listen address'),
					emptyText: _('No listen addresses'),
					hint: _('Leave empty to use the default listeners (tcp/udp 11010, wg 11011)')
				})),
				fieldRow(_('Subnet proxy CIDR'), E('span', {'class':'cbi-inputs-text'},[
          E('style',{'type':'text/css'},'.cbi-inputs-text{.cbi-input-text{width:100% !important;}'+
            'label{display:flex;align-items:center;margin-bottom:0.25rem;input{top:0;vertical-align:unset}}}'),
          refs.proxyIn
        ])),
				fieldRow(_('VPN Portal'), E('span', {'class':'vpn-portal-socks5'}, [
          E('style',{'type':'text/css'},'.vpn-portal-socks5{label{display:flex;align-items:center;margin-bottom:0.25rem;input{top:0;vertical-align:unset}}}'),
					E('label', { 'for': 'udx-et-portal-enable', 'style': 'white-space:nowrap' },
						[portalChk, ' ', _('Enable VPN portal')]),
					' ',
          E('div',{'class':'vpn-portal-tun-input'},[
					  E('div',{},[portalCidrIn, ' / ', portalPrefixSel]),
            E('div',{},[_('Port'), ' ', portalPortIn])
          ])
				]), _('Client CIDR/prefix + listen port; written to vpn_portal_config on save')),
				fieldRow(_('TUN interface'), E('span', {'class':'vpn-portal-tun-input'}, [
          E('style',{'type':'text/css'},'@media (max-width: 48rem){.vpn-portal-tun-input{flex-direction:column;}}'+
            '.vpn-portal-tun-input{display:flex;gap:0.5rem;}'),
          E('div',{},[_('Interface name'), ' ', refs.tunNameIn]),
					E('div',{},[_('MTU'), ' ', refs.tunMtuIn])
				]), _('Leave the interface name empty to use the default tun0; no spaces allowed. MTU range 400-1380; leave empty for an automatic value based on encryption')),
				fieldRow(_('Reception rate limit'), refs.rxIn, _('Digits only (bps); leave empty for no limit')),
				fieldRow(_('Network whitelist'), E('span', {'class':'cbi-inputs-text'}, [
					E('label', { 'for': 'udx-et-whitelist-enable', 'style': 'white-space:nowrap' },
						[whitelistChk, ' ', _('Enable network whitelist')]),
					' ', refs.whitelistIn
				]), _('Multiple entries allowed; written space-separated to relay_network_whitelist on save')),
				fieldRow(_('Custom routes'), E('span', {'class':'cbi-inputs-text'}, [
					E('label', { 'for': 'udx-et-routes-enable', 'style': 'white-space:nowrap' },
						[routesChk, ' ', _('Enable custom routes')]),
					' ', refs.routesIn
				]), _('Multiple entries allowed; written to the routes array on save')),
				fieldRow(_('socks5 server'), E('span', {'class':'vpn-portal-socks5'}, [
					E('label', { 'for': 'udx-et-socks5-enable', 'style': 'white-space:nowrap' },
						[socks5Chk, ' ', _('Enable socks5 server')]),
					' ', _('Listen port'), ' ', refs.socks5In
				]), _('Written as socks5://0.0.0.0:<port> on save')),
				fieldRow(_('Exit nodes'), E('span', {'class':'cbi-inputs-text'}, [
					refs.exitIn
				]), _('Multiple entries allowed; written to the exit_nodes array on save')),
				fieldRow(_('Mapped listeners'), makeUriRows(form.mapped_rows, {
					hostPlaceholder: '0.0.0.0',
					addText: _('Add mapped listener'),
					emptyText: _('No mapped listeners')
				}))
			]);
		}

		/* ==================== 端口转发 ==================== */

		function buildPortForwards() {
			var tbody = E('tbody');

			function rebuild() {
				tbody.innerHTML = '';
				form.port_forwards.forEach(function(pf, idx) {
					var protoSel = selectEl([['tcp', 'tcp'], ['udp', 'udp']], pf.proto, function(ev) {
						pf.proto = ev.target.value;
					});
					var bindIn = textInput(pf.bind_addr, _('Bind address, e.g. 0.0.0.0'), function(ev) {
						pf.bind_addr = ev.target.value;
					}, true);
					var bindPortIn = textInput(pf.bind_port, '65535', function(ev) {
						pf.bind_port = ev.target.value.replace(/\D/g, '').slice(0, 5);
					}, true);
					var destIn = textInput(pf.dest_addr, _('Destination address, e.g. 10.126.126.1'), function(ev) {
						pf.dest_addr = ev.target.value;
					}, true);
					var destPortIn = textInput(pf.dest_port, '65535', function(ev) {
						pf.dest_port = ev.target.value.replace(/\D/g, '').slice(0, 5);
					}, true);
					var delBtn = actionButton('cbi-button cbi-button-negative', _('Delete'), function() {
						form.port_forwards.splice(idx, 1);
						rebuild();
					});
					tbody.appendChild(E('tr', { 'class': 'tr server_init' }, [
            E('style', {'type': 'text/css'}, '.server_init{.padding:0.25rem !important;.cbi-input-text{width:100% !important;}.td{width:100%;padding:0.25rem !important;border:1px solid var(--border, var(--hairline, transparent));border-radius:var(--radius-2xl, var(--radius-card, var(--radius-base, 0.75rem)));overflow:hidden;border:none !important;}}'+
              '@media (max-width: 48rem){.server_init{flex-direction: column;'+
              '.ip_addr{width:100% !important;max-width:100% !important;}}'
            ),
						E('td', { 'class': 'td', 'style': 'min-width:120px;width:120px;' }, [protoSel]),
						E('td', { 'class': 'td ip_addr', 'style': 'min-width:calc(50% - 180px);width:calc(50% - 180px); max-width:calc(50% - 180px);' }, [bindIn]),
						E('td', { 'class': 'td', 'style': 'min-width:120px;width:120px;' }, [bindPortIn]),
						E('td', { 'class': 'td ip_addr', 'style': 'min-width:calc(50% - 180px);width:calc(50% - 180px); max-width:calc(50% - 180px);' }, [destIn]),
						E('td', { 'class': 'td', 'style': 'min-width:120px;width:120px;' }, [destPortIn]),
						E('td', { 'class': 'td', 'style': 'min-width:80px;width:80px;' }, [delBtn])
					]));
				});
				if (!form.port_forwards.length)
					tbody.appendChild(E('tr', { 'class': 'tr' },
						E('td', { 'class': 'td', 'colspan': '6' }, [_('No port forwards')])));
			}

			rebuild();

			/* outline 主题只给含 .cbi-value 直接子元素的 .cbi-section 上卡片背景，
			 * 本页表单行是自绘结构，因此用主题变量内联补齐；argon 下这些变量未定义，
			 * 自动回退到 argon 自身的 .cbi-section 卡片样式 */
			return E('div', {
				'class': 'cbi-section',
				/* var() 回退链：outline(--panel-bg/--border/--radius-2xl) →
				 * argon(--surface-color/--radius-card) → aurora(--surface/--hairline/--radius-base) */
				'style': 'background-color:var(--panel-bg, var(--surface-color, var(--surface, #fff)));' +
					'border:1px solid var(--border, var(--hairline, transparent));' +
					'border-radius:var(--radius-2xl, var(--radius-card, var(--radius-base, 0.75rem)));overflow:hidden;'
			}, [
				E('h3', { 'style': 'padding:0.75rem 1rem 0.5rem' }, _('Port forwards')),
        E('div',{'style':'padding:0 1rem 0.75rem;'},[
          E('div', { 'class': 'cbi-value-description' },
            _('Forward local ports to remote ports in the virtual network. For example: udp://0.0.0.0:12345/10.126.126.1:23456 forwards local UDP port 12345 to 10.126.126.1:23456 in the virtual network. Multiple entries allowed.')),
          E('table', { 'class': 'table' }, [
            E('thead', {}, E('tr', { 'class': 'tr table-titles' }, [
              E('th', { 'class': 'th' }, [_('Protocol')]),
              E('th', { 'class': 'th' }, [_('Bind address')]),
              E('th', { 'class': 'th' }, [_('Bind port')]),
              E('th', { 'class': 'th' }, [_('Destination address')]),
              E('th', { 'class': 'th' }, [_('Destination port')]),
              E('th', { 'class': 'th' }, [_('Action')])
            ])),
            tbody
          ]),
          E('div', {}, [actionButton('cbi-button cbi-button-add', _('Add'), function() {
            form.port_forwards.push({
              proto: 'tcp', bind_addr: '', bind_port: '', dest_addr: '', dest_port: ''
            });
            rebuild();
          })])
        ])
			]);
		}

		/* ==================== 访问控制（ACL） ==================== */

		var aclTabHost, aclBody;

		/* ACL 分段选择组（连体按钮，激活段高亮）；点击触发 cb(val)，wrap.getValue() 取当前值 */
		function aclSegGroup(opts, cur, cb) {
			var curVal = cur;
			var wrap = E('span', {
				'style': 'display:inline-flex;max-width:100%;overflow-x:auto;border:1px solid var(--border, var(--hairline, rgba(148,163,184,0.5)));' +
					'border-radius:0.5rem;overflow-y:hidden;background:rgba(148,163,184,0.12)'
			});
			function paint() {
				Array.prototype.forEach.call(wrap.children, function(btn, i) {
					btn.setAttribute('style', 'border:none;font-weight:600;padding:0.35rem 0.9rem;cursor:pointer;min-width:3.2rem;white-space:nowrap;' +
						(opts[i][0] === curVal
							? 'background:var(--panel-bg, var(--surface-color, var(--surface, #fff)));color:inherit'
							: 'background:transparent;color:inherit;opacity:0.55'));
				});
			}
			opts.forEach(function(o) {
				wrap.appendChild(E('button', {
					'type': 'button',
					'click': function() {
						curVal = o[0];
						paint();
						if (cb)
							cb(curVal);
					}
				}, [o[1]]));
			});
			paint();
			wrap.getValue = function() { return curVal; };
			return wrap;
		}

		/* 多值校验辅助：返回错误文案或 null */
		function ipValueError(v) {
			return isValidIpEntry(v) ? null
				: _('"%s" is not a valid IP (four numbers 0-255 separated by three dots, optionally with a /0-32 prefix)').format(v);
		}
		function portValueError(v) {
			return isValidPortEntry(v) ? null
				: _('"%s" is not a valid port (a single 1-65535 value or a low-high range)').format(v);
		}

		/* 回车添加 tag 的多值输入（react ChipListField 迁移）：
		 * 输入后回车成 chip；非法值报错不入列；重复值告警；chip 可单个删除；
		 * 粘贴含空格/逗号内容时自动拆分逐个入列。
		 * opts = { values:[], placeholder, validate(v)->文案|null }
		 * 返回 wrap：wrap.getValue() 取当前数组，wrap.setInputDisabled(bool) 联动开关 */
		function chipListField(opts) {
			var values = (opts.values || []).slice();
			var input = E('input', {
				'type': 'text',
				'placeholder': opts.placeholder || '',
				'autocomplete': 'off',
				'style': 'border:none;outline:none;flex:1;min-width:7rem;background:transparent;' +
					'color:inherit;padding:0.2rem 0.1rem;font-size:0.95rem'
			});
			var err = E('div', { 'style': 'color:#d64545;font-size:0.82rem;width:100%;display:none' });
			var wrap = E('span', {
				'style': 'display:flex;flex-wrap:wrap;gap:0.3rem;align-items:center;width:100%;box-sizing:border-box;' +
					'border:1px solid var(--border, var(--hairline, rgba(148,163,184,0.5)));border-radius:0.6rem;' +
					'padding:0.3rem 0.5rem;background:rgba(148,163,184,0.06)'
			}, [err, input]);

			function renderChips() {
				/* 仅重建 chip：保留 err/input，删除其前所有旧节点 */
				while (wrap.firstChild !== err)
					wrap.removeChild(wrap.firstChild);
				values.forEach(function(v, i) {
					wrap.insertBefore(E('span', {
						'style': 'display:inline-flex;align-items:center;gap:0.3rem;padding:0.15rem 0.6rem;' +
							'border-radius:1rem;background:rgba(100,116,229,0.12);color:#6474e5;' +
							'font-weight:600;font-size:0.85rem'
					}, [
						v,
						E('span', {
							'style': 'cursor:pointer;opacity:0.7',
							'title': _('Delete'),
							'click': function() {
								values.splice(i, 1);
								renderChips();
							}
						}, ['✕'])
					]), err);
				});
			}

			function tryAdd(raw) {
				var parts = splitAddrList(raw);
				if (!parts.length)
					return;
				parts.forEach(function(v) {
					var bad = opts.validate ? opts.validate(v) : null;
					if (bad) {
						err.textContent = bad;
						err.style.display = 'block';
						return;
					}
					if (values.indexOf(v) >= 0) {
						err.textContent = _('"%s" already exists').format(v);
						err.style.display = 'block';
						return;
					}
					err.style.display = 'none';
					values.push(v);
				});
				input.value = '';
				renderChips();
			}

			input.addEventListener('keydown', function(ev) {
				if (ev.key !== 'Enter')
					return;
				ev.preventDefault();
				tryAdd(input.value);
			});
			input.addEventListener('paste', function(ev) {
				var txt = (ev.clipboardData || window.clipboardData).getData('text');
				if (!txt || !/[\s,，;；]/.test(txt))
					return;
				ev.preventDefault();
				tryAdd(txt);
			});
			input.addEventListener('input', function() {
				err.style.display = 'none';
			});

			renderChips();
			wrap.getValue = function() { return values.slice(); };
			wrap.setInputDisabled = function(dis) {
				input.disabled = dis;
				wrap.style.opacity = dis ? '0.55' : '';
			};
			return wrap;
		}

		function ruleMatchCell(r) {
			var src = (r.source_ips || []).join(', '),
			    sp = (r.source_ports || []).join(','),
			    dst = (r.destination_ips || []).join(', '),
			    dp = (r.destination_ports || []).join(',');
			return E('div', {}, [
				E('span', {
					'style': 'display:inline-block;padding:0.1rem 0.5rem;border-radius:0.4rem;' +
						'background:rgba(100,116,229,0.12);color:#6474e5;font-weight:600;font-size:0.85rem'
				}, PROTO_LABELS[r.protocol] || r.protocol || _('Any')),
				E('div', { 'class': 'cbi-value-description', 'style': 'margin-top:0.2rem' },
					'SRC ' + (src || '*') + (sp ? ':' + sp : '') +
					' → DST ' + (dst || '*') + (dp ? ':' + dp : ''))
			]);
		}

		function addChain(type) {
			/* 同名链自动编号：Inbound / Inbound 2 / Inbound 3 ... */
			var base = ACL_CHAIN_TYPES[type].name,
			    name = base,
			    n = 2;
			while (acl.chains.some(function(c) { return c.name === name; }))
				name = '%s %d'.format(base, n++);
			acl.chains.push(newAclChain(type));
			aclTab = String(acl.chains.length - 1);
			rebuildAclTabs();
		}

		function removeChain(idx) {
			acl.chains.splice(idx, 1);
			if (aclTab === String(idx))
				aclTab = acl.chains.length ? String(Math.min(idx, acl.chains.length - 1)) : 'empty';
			rebuildAclTabs();
		}

		function openRuleDialog(chainIdx, ruleIdx) {
			var chain = acl.chains[chainIdx];
			if (!chain)
				return;
			var r = (ruleIdx >= 0) ? ((chain.rules || [])[ruleIdx] || null) : null;
			var draft = r ? {
				name: r.name || '',
				description: r.description || '',
				enabled: !!r.enabled,
				protocol: r.protocol || 'Any',
				source_ips: r.source_ips || [],
				destination_ips: r.destination_ips || [],
				source_ports: r.source_ports || [],
				destination_ports: r.destination_ports || [],
				action: r.action || 'Allow'
			} : newRuleDraft();

			/* react 版紧凑布局：placeholder 即标签 */
			var inputStyle = 'width:100%;box-sizing:border-box;margin:0.25rem 0';
			var nameIn = textInput(draft.name, _('Rule name'), null);
			nameIn.setAttribute('style', 'width:100%;box-sizing:border-box;margin:0');
			var descIn = textInput(draft.description, _('Description'), null);
			descIn.setAttribute('style', inputStyle);
			var srcIpIn = chipListField({ values: draft.source_ips, placeholder: _('Source IPs'), validate: ipValueError });
			var dstIpIn = chipListField({ values: draft.destination_ips, placeholder: _('Destination IPs'), validate: ipValueError });
			var srcPortIn = chipListField({ values: draft.source_ports, placeholder: _('Source ports'), validate: portValueError });
			var dstPortIn = chipListField({ values: draft.destination_ports, placeholder: _('Destination ports'), validate: portValueError });

			var actSeg = aclSegGroup([['Allow', _('Allow')], ['Drop', _('Drop')]], draft.action,
				function(v) { draft.action = v; });
			var protoSeg = aclSegGroup(
				Object.keys(PROTO_LABELS).map(function(k) { return [k, PROTO_LABELS[k]]; }),
				draft.protocol, function(v) { draft.protocol = v; });

			/* 启用：pill 开关——开启=绿底白字，关闭=灰底，文字随状态切换 */
			var enPill = E('span', { 'role': 'button', 'tabindex': '0' });
			function enPaint() {
				enPill.textContent = draft.enabled ? _('On') : _('Off');
				enPill.setAttribute('style', 'display:inline-block;cursor:pointer;user-select:none;min-width:3.2rem;' +
					'text-align:center;border-radius:2rem;padding:0.3rem 1rem;font-weight:600;' +
					(draft.enabled
						? 'background:#1ea672;color:#fff'
						: 'background:rgba(148,163,184,0.25);color:inherit;opacity:0.75'));
			}
			enPill.addEventListener('click', function() {
				draft.enabled = !draft.enabled;
				enPaint();
			});
			enPaint();

			ui.showModal((ruleIdx >= 0) ? _('Edit rule') : _('Add rule'), [
				E('div', { 'style': 'display:flex;align-items:center;gap:1rem;flex-wrap:wrap' }, [
					E('div', { 'style': 'flex:1;min-width:14rem' }, [nameIn]),
					E('label', { 'style': 'display:flex;align-items:center;gap:0.5rem;font-weight:600;white-space:nowrap' },
						[_('Enable'), enPill])
				]),
				E('div', { 'style': 'margin-top:0.75rem' }, [descIn]),
				E('div', { 'style': 'display:flex;gap:1.5rem;flex-wrap:wrap;align-items:center;margin-top:0.9rem' }, [
					E('span', { 'class': 'udx-et-fieldline' }, [_('Action'), actSeg]),
					E('span', { 'class': 'udx-et-fieldline' }, [_('Protocol'), protoSeg])
				]),
				E('div', {
					'style': 'border:1px solid var(--border, var(--hairline, rgba(148,163,184,0.5)));' +
						'border-radius:0.75rem;padding:0.9rem 1rem;margin-top:1rem;background:rgba(148,163,184,0.06);' +
						'display:flex;flex-direction:column;gap:0.55rem'
				}, [
					E('div', { 'style': 'font-weight:700' }, _('Rules')),
					srcIpIn,
					dstIpIn,
					E('div', { 'class': 'udx-et-portrow' }, [
						E('div', { 'style': 'flex:1;min-width:0' }, [srcPortIn]),
						E('div', { 'style': 'flex:1;min-width:0' }, [dstPortIn])
					])
				]),
				E('div', { 'class': 'right', 'style': 'margin-top:1rem' }, [
					E('button', { 'class': 'cbi-button', 'type': 'button', 'click': ui.hideModal }, [_('Cancel')]),
					' ',
					E('button', {
						'class': 'cbi-button cbi-button-positive',
						'type': 'button',
						'click': function() {
							var srcIps = srcIpIn.getValue(),
							    dstIps = dstIpIn.getValue(),
							    srcPorts = srcPortIn.getValue(),
							    dstPorts = dstPortIn.getValue(),
							    badIps = srcIps.concat(dstIps).filter(function(x) { return !isValidIpEntry(x); }),
							    badPorts = srcPorts.concat(dstPorts).filter(function(x) { return !isValidPortEntry(x); });

							if (badIps.length) {
								udx.message(_('Invalid IP format (four numbers 0-255 separated by three dots, optionally with a /0-32 prefix): %s')
									.format(badIps.join(', ')), 'error');
								return;
							}
							if (badPorts.length) {
								udx.message(_('Invalid port (a single 1-65535 value or a low-high range): %s')
									.format(badPorts.join(', ')), 'error');
								return;
							}

							var rule = {
								name: nameIn.value.trim()
									|| _('Rule %d').format((ruleIdx >= 0) ? ruleIdx + 1 : (chain.rules || []).length + 1),
								description: descIn.value.trim(),
								enabled: draft.enabled,
								protocol: protoSeg.getValue(),
								source_ips: srcIps,
								destination_ips: dstIps,
								source_ports: srcPorts,
								destination_ports: dstPorts,
								action: actSeg.getValue()
							};
							chain.rules = chain.rules || [];
							if (ruleIdx >= 0)
								chain.rules[ruleIdx] = rule;
							else
								chain.rules.push(rule);
							ui.hideModal();
							renderAclBody();
						}
					}, [_('Save')])
				])
			]);
		}

		function confirmDeleteRule(chainIdx, ruleIdx) {
			var chain = acl.chains[chainIdx],
			    name = (chain && chain.rules && chain.rules[ruleIdx])
				? (chain.rules[ruleIdx].name || _('Unnamed')) : '';
			confirmDialog(_('Delete rule'), _('Delete rule "%s"? This action cannot be undone.').format(name), function() {
				chain.rules.splice(ruleIdx, 1);
				renderAclBody();
			});
		}

		function buildChainTab(idx) {
			var chain = acl.chains[idx];

			var nameIn = textInput(chain.name, '', function(ev) {
				chain.name = ev.target.value;
			});
			var descIn = textInput(chain.description, '', function(ev) {
				chain.description = ev.target.value;
			});
			var enChk = E('input', {
				'type': 'checkbox',
        'style': 'top:0',
				'checked': !!chain.enabled || null,
				'change': function(ev) {
					chain.enabled = ev.target.checked;
				}
			});
			var typeSel = selectEl(
				Object.keys(ACL_CHAIN_TYPES).map(function(k) { return [k, ACL_CHAIN_TYPES[k].label]; }),
				chain.chain_type,
				function(ev) {
					chain.chain_type = ev.target.value;
				});
			typeSel.setAttribute('style', 'width:auto');
			/* 默认动作：连体分段按钮，选择后写回并重渲染链面板 */
			var actSeg = aclSegGroup([['Allow', _('Allow')], ['Drop', _('Drop')]], chain.default_action,
				function(v) {
					chain.default_action = v;
					renderAclBody();
				});

			/* 规则表格（与 zerotier.js 网络成员表同款：th 无内联样式，
			 * td 带 data-title，移动端（<768px）堆叠成竖排卡片） */
			var rulesTbody = E('tbody');
			var rules = chain.rules || [];
			if (!rules.length) {
				rulesTbody.appendChild(E('tr', { 'class': 'tr' },
					E('td', { 'class': 'td', 'colspan': '5' }, [_('No rules yet. Click "Add rule" to create one.')])));
			}
      rulesTbody.appendChild(
        E('style',{'type':'text/css'},'.acl_rule_row{border-bottom:var(--table-border);.td{border:none !important}}'),
      )
			rules.forEach(function(r, j) {
				rulesTbody.appendChild(E('tr', { 'class': 'tr acl_rule_row' }, [
					E('td', { 'class': 'td', 'data-title': _('Enable') },
						[E('input', { 'type': 'checkbox', 'checked': !!r.enabled || null, 'disabled': '' })]),
					E('td', { 'class': 'td', 'data-title': _('Rule name') },
						[r.name || _('Unnamed')]),
					E('td', { 'class': 'td', 'data-title': _('Match') }, [ruleMatchCell(r)]),
					E('td', { 'class': 'td', 'data-title': _('Action') },
						E('span', { 'style': 'font-weight:600;color:' + (r.action === 'Allow' ? '#1ea672' : '#d64545') },
							r.action === 'Allow' ? _('Allow') : _('Drop'))),
					E('td', { 'class': 'td', 'data-title': _('Action') }, [
						actionButton('cbi-button cbi-button-neutral', _('Edit'), function() {
							openRuleDialog(idx, j);
						}),
						' ',
						actionButton('cbi-button cbi-button-negative', _('Delete'), function() {
							confirmDeleteRule(idx, j);
						})
					])
				]));
			});

			nameIn.setAttribute('style', 'width:100%;box-sizing:border-box');
			descIn.setAttribute('style', 'width:100%;box-sizing:border-box');

			/* react 版布局：链信息两行网格面板 + 规则标题行 + 规则表格 */
			return E('div', {}, [
				E('div', {
					'style': 'border:1px solid var(--border, var(--hairline, rgba(148,163,184,0.5)));' +
						'border-radius:var(--radius-2xl, var(--radius-card, var(--radius-base, 0.75rem)));' +
						'padding:0.9rem 1rem 1rem;margin:0.75rem 0 1rem;'
				}, [
					E('div', { 'style': 'display:flex;gap:1rem;flex-wrap:wrap' }, [
						E('div', { 'style': 'flex:1;min-width:12rem' }, [
							E('div', { 'style': 'font-weight:600;margin-bottom:0.3rem' }, _('Name')), nameIn
						]),
						E('div', { 'style': 'flex:1;min-width:12rem' }, [
							E('div', { 'style': 'font-weight:600;margin-bottom:0.3rem' }, _('Description')), descIn
						])
					]),
					E('div', { 'style': 'display:flex;gap:1.25rem;flex-wrap:wrap;align-items:center;margin-top:1rem' }, [
						E('label', { 'style': 'display:flex;align-items:center;gap:0.4rem;font-weight:600' }, [enChk, _('Enable')]),
						E('label', { 'style': 'display:flex;align-items:center;gap:0.5rem;font-weight:600;max-width:100%' },
							[_('Type'), typeSel]),
						E('span', { 'style': 'flex:1' }),
						E('span', { 'class': 'udx-et-fieldline' }, [
							_('Default action'),
							actSeg
						])
					])
				]),
				E('div', { 'style': 'display:flex;align-items:center;justify-content:space-between;margin:0.25rem 0 0.5rem' }, [
					E('div', { 'style': 'font-weight:700;font-size:1.02rem' }, _('Rules')),
					actionButton('cbi-button cbi-button-positive', '+ ' + _('Add rule'), function() {
						openRuleDialog(idx, -1);
					})
				]),
				E('table', { 'class': 'table' }, [
					E('thead', {}, E('tr', { 'class': 'tr table-titles' }, [
						E('th', { 'class': 'th' }, [_('Enable')]),
						E('th', { 'class': 'th' }, [_('Rule name')]),
						E('th', { 'class': 'th' }, [_('Match')]),
						E('th', { 'class': 'th' }, [_('Action')]),
						E('th', { 'class': 'th' }, [_('Action')])
					])),
					rulesTbody
				])
			]);
		}

		function openGroupDialog(idx) {
			var isNew = (idx < 0),
			    g = isNew ? { name: '', secret: '' } : acl.groups[idx];
			/* react 版样式：placeholder 即标签、全宽输入、密钥框内嵌眼睛图标 */
			var nameIn = E('input', {
				'type': 'text',
				'class': 'cbi-input-text',
				'placeholder': _('Group name'),
				'value': g.name || '',
				'autocomplete': 'off',
				'style': 'width:100%;box-sizing:border-box;margin:0.4rem 0'
			});
			var secretIn = E('input', {
				'type': 'password',
				'class': 'cbi-input-text',
				'placeholder': _('Secret'),
				'value': g.secret || '',
				'autocomplete': 'off',
				'style': 'width:100%;box-sizing:border-box;margin:0.4rem 0;flex:1'
			});
			var showBtn = E('button', {
				'type': 'button',
				'class': 'cbi-button cbi-button-neutral',
				'style': 'margin:0.4rem 0 0.4rem 0.5rem',
				'click': function() {
					var show = (secretIn.type === 'password');
					secretIn.type = show ? 'text' : 'password';
					showBtn.textContent = show ? _('Hide') : _('Show');
				}
			}, [_('Show')]);
			var secretWrap = E('span', { 'style': 'display:flex;align-items:center;width:100%' }, [secretIn, showBtn]);

			ui.showModal(isNew ? _('Groups') : _('Edit group'), [
				nameIn,
				secretWrap,
				E('div', { 'class': 'right', 'style': 'margin-top:1rem' }, [
					E('button', { 'class': 'cbi-button cbi-button-neutral', 'type': 'button', 'click': ui.hideModal }, [_('Cancel')]),
					' ',
					E('button', {
						'class': 'cbi-button cbi-button-positive',
						'type': 'button',
						'click': function() {
							var name = nameIn.value.trim();
							if (!name) {
								udx.message(_('Group name cannot be empty'), 'error');
								return;
							}
							if (acl.groups.some(function(x, i) { return x.name === name && i !== idx; })) {
								udx.message(_('Group name "%s" already exists').format(name), 'warning');
								return;
							}
							var secret = secretIn.value;
							if (isNew) {
								acl.groups.push({ name: name, secret: secret });
							}
							else {
								var oldName = acl.groups[idx].name;
								acl.groups[idx] = { name: name, secret: secret };
								/* 组重命名时同步已加入列表 */
								if (oldName !== name)
									acl.joined = acl.joined.map(function(j) {
										return (j === oldName) ? name : j;
									});
							}
							ui.hideModal();
							renderAclBody();
						}
					}, [_('Save')])
				])
			]);
		}

		function confirmDeleteGroup(idx) {
			var name = acl.groups[idx] ? acl.groups[idx].name : '';
			confirmDialog(_('Delete group'), _('Delete group "%s"? This action cannot be undone.').format(name), function() {
				var gone = acl.groups[idx] ? acl.groups[idx].name : '';
				acl.groups.splice(idx, 1);
				acl.joined = acl.joined.filter(function(j) { return j !== gone; });
				renderAclBody();
			});
		}

		function buildGroupsTab() {
			var box = E('div', {}, []);

			box.appendChild(E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' ,'style':'max-width:fit-content'}, E('strong', {}, _('Declared groups'))),
				E('div', { 'class': 'cbi-value-field', 'style':'display:flex;justify-content:space-between'},[
					E('style',{'type':'text/css'},'.cbi-button-group-add{min-width:70px;height:30px;}'),
          E('span', { 'class': 'cbi-value-description'},
						_('Define group identities in the network here for use in rules.')),
					actionButton('cbi-button cbi-button-add cbi-button-group-add' , _('Add'), function() {
						openGroupDialog(-1);
					})
				])
			]));

			var groupsTbody = E('tbody');
			if (!acl.groups.length) {
				groupsTbody.appendChild(E('tr', { 'class': 'tr' },
					E('td', { 'class': 'td', 'colspan': '3' }, [_('No declared groups. Click "Add" to create one.')])));
			}
			acl.groups.forEach(function(g, i) {
				var secretIn = E('input', {
					'type': 'password',
					'class': 'cbi-input-text',
					'value': g.secret || '',
					'autocomplete': 'off',
					'style': 'width:180px',
					'input': function(ev) {
						g.secret = ev.target.value;
					}
				});
				var showBtn = actionButton('cbi-button cbi-button-neutral', _('Show'), function() {
					var show = (secretIn.type === 'password');
					secretIn.type = show ? 'text' : 'password';
					showBtn.textContent = show ? _('Hide') : _('Show');
				});
				groupsTbody.appendChild(E('tr', { 'class': 'tr' }, [
					E('td', { 'class': 'td' }, [g.name]),
					E('td', { 'class': 'td' }, [secretIn, ' ', showBtn]),
					E('td', { 'class': 'td', 'style': 'width:170px' }, [
						actionButton('cbi-button cbi-button-neutral', _('Edit'), function() {
							openGroupDialog(i);
						}),
						' ',
						actionButton('cbi-button cbi-button-negative', _('Delete'), function() {
							confirmDeleteGroup(i);
						})
					])
				]));
			});
			box.appendChild(E('table', { 'class': 'table' }, [
				E('thead', {}, E('tr', { 'class': 'tr table-titles' }, [
					E('th', { 'class': 'th' }, [_('Group name')]),
					E('th', { 'class': 'th' }, [_('Secret')]),
					E('th', { 'class': 'th' }, [_('Action')])
				])),
				groupsTbody
			]));

			/* 加入组：选项来自已声明的组 */
			box.appendChild(E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, E('strong', {}, _('Join group'))),
				E('div', { 'class': 'cbi-value-field' },
					acl.groups.length
						? acl.groups.map(function(g) {
							var chk = E('input', {
								'type': 'checkbox',
								'checked': acl.joined.indexOf(g.name) >= 0 || null,
								'change': function(ev) {
									var at = acl.joined.indexOf(g.name);
									if (ev.target.checked && at < 0)
										acl.joined.push(g.name);
									else if (!ev.target.checked && at >= 0)
										acl.joined.splice(at, 1);
								}
							});
							return E('label', { 'style': 'white-space:nowrap;margin-right:1em' }, [chk, ' ', g.name]);
						})
						: [_('No groups available to join')]
				)
			]));

			return box;
		}

		function buildTabMenu() {
			var ul = E('ul', {
				'class': 'cbi-tabmenu',
				'style': 'flex:1;display:flex;align-items:center;margin:0;padding:0;' +
					'border-bottom:1px solid var(--border, var(--hairline, rgba(148,163,184,0.5)))'
			});

			function tab(value, labelNode) {
				var active = (aclTab === value);
				var a = E('a', {
					'href': '#',
					'style': 'display:inline-block;padding:0.45rem 0.85rem;border-radius:0;' +
						'border-bottom:2px solid ' + (active ? '#6474e5' : 'transparent') + ';' +
						(active ? 'color:#6474e5;font-weight:600;' : ''),
					'click': function(ev) {
						ev.preventDefault();
						aclTab = value;
						rebuildAclTabs();
					}
				});
				a.appendChild(labelNode);
				ul.appendChild(E('li', {
					'class': active ? 'cbi-tab' : 'cbi-tab-disabled',
					'style': 'background:transparent;border:none;margin:0 0.25rem 0 0'
				}, [a]));
			}

			if (!acl.chains.length)
				tab('empty', document.createTextNode(_('Rule chains')));
			acl.chains.forEach(function(c, i) {
				var span = E('span', {}, [c.name || _('Rule chains'),
					E('span', {
						'title': _('Delete rule chain'),
						'style': 'cursor:pointer',
						'click': function(ev) {
							ev.preventDefault();
							ev.stopPropagation();
							removeChain(i);
						}
					}, [' ✕'])
				]);
				tab(String(i), span);
			});
			tab('groups', document.createTextNode(_('Groups')));

			/* 标签栏最右侧的"+"：下拉菜单选择链类型 */
			var plusBtn = E('button', {
				'type': 'button',
				'title': _('Add rule chain'),
				'aria-label': _('Add rule chain'),
				'style': 'border:none;background:transparent;font-size:1.5rem;line-height:1;' +
					'cursor:pointer;padding:0.2rem 0.6rem;color:inherit'
			}, ['＋']);
			plusBtn.addEventListener('click', function() { showAddChainMenu(plusBtn); });

			return E('div', { 'style': 'display:flex;align-items:center;gap:0.5rem' }, [ul, plusBtn]);
		}

		/* 空态中央的盾牌图标（内联 SVG，免图标字体依赖） */
		function shieldIcon() {
			var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
			svg.setAttribute('viewBox', '0 0 24 24');
			svg.setAttribute('width', '42');
			svg.setAttribute('height', '42');
			svg.innerHTML = '<path fill="#6474e5" d="M12 2L4 5v6c0 5.25 3.4 10.15 8 11 4.6-.85 8-5.75 8-11V5l-8-3z"/>' +
				'<text x="12" y="16.5" font-size="11" font-weight="bold" fill="#fff" text-anchor="middle">i</text>';
			return svg;
		}

		/* "+"下拉菜单：锚定在按钮下方，点击菜单外关闭 */
		function showAddChainMenu(anchor) {
			var old = document.getElementById('udx-et-addchain-menu');
			if (old) {
				old.remove();
				return;
			}
			var rect = anchor.getBoundingClientRect();
			var menu = E('div', {
				'id': 'udx-et-addchain-menu',
				'style': 'position:fixed;z-index:1000;min-width:9rem;padding:0.3rem 0;' +
					'background:var(--panel-bg, var(--surface-color, var(--surface, #fff)));' +
					'border:1px solid var(--border, var(--hairline, rgba(148,163,184,0.5)));' +
					'border-radius:0.6rem;box-shadow:0 4px 16px rgba(15,23,42,0.18)'
			});

			function close() {
				menu.remove();
				document.removeEventListener('click', onDocClick, true);
			}
			function onDocClick(ev) {
				if (!menu.contains(ev.target))
					close();
			}
			function item(label, type) {
				return E('div', {
					'style': 'padding:0.45rem 1rem;cursor:pointer;font-size:0.92rem',
					'mouseenter': function(ev) { ev.target.style.background = 'rgba(100,116,229,0.08)'; },
					'mouseleave': function(ev) { ev.target.style.background = 'transparent'; },
					'click': function() {
						close();
						addChain(type);
					}
				}, [label]);
			}
			menu.appendChild(item(_('Inbound'), 'Inbound'));
			menu.appendChild(item(_('Outbound'), 'Outbound'));
			menu.appendChild(item(_('Forward'), 'Forward'));
			document.body.appendChild(menu);
			/* 右对齐"+"按钮下沿；太靠左时防溢出 */
			menu.style.left = Math.max(8, rect.right - menu.offsetWidth - 4) + 'px';
			menu.style.top = (rect.bottom + 6) + 'px';
			setTimeout(function() { document.addEventListener('click', onDocClick, true); }, 0);
		}

		function renderAclBody() {
			aclBody.innerHTML = '';
			if (aclTab === 'groups') {
				aclBody.appendChild(buildGroupsTab());
				return;
			}
			var idx = parseInt(aclTab, 10);
			if (!isNaN(idx) && acl.chains[idx]) {
				aclBody.appendChild(buildChainTab(idx));
				return;
			}
			/* 空态：与 react 版一致的居中虚线面板（图标 + 标题 + 描述 + 添加按钮行） */
			aclBody.appendChild(E('div', {
				'style': 'border:1px dashed var(--border, var(--hairline, rgba(148,163,184,0.5)));' +
					'border-radius:var(--radius-2xl, var(--radius-card, var(--radius-base, 0.75rem)));' +
					'padding:1.75rem 1rem;text-align:center;' +
					'display:flex;flex-direction:column;align-items:center'
			}, [
				shieldIcon(),
				E('div', { 'style': 'font-weight:700;font-size:1.05rem;margin-top:0.5rem' }, _('Rule chains')),
				E('div', { 'class': 'cbi-value-description', 'style': 'margin:0.25rem 0 1.1rem' },
					_('An access control list that restricts communication between nodes.')),
				E('div', { 'style': 'display:flex;justify-content:center;gap:0.75rem;flex-wrap:wrap' }, [
					actionButton('cbi-button cbi-button-add', '↙ ' + _('Inbound'), function() { addChain('Inbound'); }, false, 'padding:0.5rem 1.2rem;font-weight:600'),
					actionButton('cbi-button cbi-button-add', '↗ ' + _('Outbound'), function() { addChain('Outbound'); }, false, 'padding:0.5rem 1.2rem;font-weight:600'),
					actionButton('cbi-button cbi-button-add', '⇅ ' + _('Forward'), function() { addChain('Forward'); }, false, 'padding:0.5rem 1.2rem;font-weight:600')
				])
			]));
		}

		function rebuildAclTabs() {
			aclTabHost.innerHTML = '';
			aclTabHost.appendChild(buildTabMenu());
			renderAclBody();
		}

		function buildAcl() {
			aclTabHost = E('div');
			aclBody = E('div');
			/* outline 主题只给含 .cbi-value 直接子元素的 .cbi-section 上卡片背景，
			 * 本页表单行是自绘结构，因此用主题变量内联补齐；argon 下这些变量未定义，
			 * 自动回退到 argon 自身的 .cbi-section 卡片样式 */
			return E('div', {
				'class': 'cbi-section',
				/* var() 回退链：outline(--panel-bg/--border/--radius-2xl) →
				 * argon(--surface-color/--radius-card) → aurora(--surface/--hairline/--radius-base) */
				'style': 'background-color:var(--panel-bg, var(--surface-color, var(--surface, #fff)));' +
					'border:1px solid var(--border, var(--hairline, transparent));' +
					'border-radius:var(--radius-2xl, var(--radius-card, var(--radius-base, 0.75rem)));overflow:hidden;'
			}, [
				E('h3', { 'style': 'padding:0.75rem 1rem 0.5rem' }, _('Access control (ACL)')),
        E('div',{'style':'padding:0 1rem 0.75rem;'},[
          E('div', { 'class': 'cbi-value-description' },
            _('Restrict communication between nodes in the virtual network via rule chains, supporting inbound, outbound and forward directions.')),
          aclTabHost,
          aclBody
        ])
      ])
		}

		/* ==================== 保存 ==================== */

		function syncFormFromInputs() {
			/* 防御性同步：正常情况下 input 事件已实时写入状态 */
			if (refs.hostnameIn) form.hostname = refs.hostnameIn.value;
			if (refs.ipv4In) form.ipv4_addr = refs.ipv4In.value;
			if (refs.prefixIn) form.ipv4_cidr = refs.prefixIn.value;
			if (refs.nameIn) form.network_name = refs.nameIn.value;
			if (refs.secretIn) form.network_secret = refs.secretIn.value;
			if (refs.rxIn) form.rx_limit = refs.rxIn.value;
			if (refs.proxyIn) form.proxy_cidrs = refs.proxyIn.getValue();
			if (refs.exitIn) form.exit_nodes = refs.exitIn.getValue();
			if (refs.routesIn) form.routes.value = refs.routesIn.getValue();
			if (refs.whitelistIn) form.whitelist.value = refs.whitelistIn.getValue();
			if (refs.portalCidrIn) form.portal.cidr = refs.portalCidrIn.value;
			if (refs.portalPortIn) form.portal.port = refs.portalPortIn.value;
			if (refs.tunNameIn) form.flags.dev_name = refs.tunNameIn.value;
			if (refs.tunMtuIn) form.flags.mtu = refs.tunMtuIn.value.replace(/\D/g, '').slice(0, 4);
			if (refs.socks5In) form.socks5.port = refs.socks5In.value.replace(/\D/g, '').slice(0, 5);
		}

		function validateForm() {
			if (!String(form.network_name || '').trim())
				return _('Network name is required');
			if (!String(form.network_secret || '').trim())
				return _('Network password is required');
			if (!form.dhcp) {
				if (!String(form.ipv4_addr || '').trim())
					return _('Virtual IPv4 address is required when DHCP is disabled');
				if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(String(form.ipv4_addr || '').trim()))
					return _('Invalid virtual IPv4 address format');
			}
			var rxLimit = String(form.rx_limit || '').trim();
			if (rxLimit && !/^\d+$/.test(rxLimit))
				return _('Reception rate limit must be digits only (bps); leave empty for no limit');
			if (/\s/.test(String(form.flags.dev_name || '').trim()))
				return _('TUN interface name cannot contain spaces');
			var mtuVal = String(form.flags.mtu || '').trim();
			if (mtuVal && (parseInt(mtuVal, 10) < 400 || parseInt(mtuVal, 10) > 1380))
				return _('TUN interface MTU must be 400-1380; leave empty for an automatic value based on encryption (encrypted 1360 / unencrypted 1380)');
			if (form.portal.enabled) {
				if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(String(form.portal.cidr || '').trim()))
					return _('Invalid VPN portal client CIDR format (e.g. 10.126.126.0)');
				if (!/^\d{1,5}$/.test(String(form.portal.port || '').trim()))
					return _('VPN portal listen port cannot be empty');
			}

			var bad = [];
			form.proxy_cidrs.forEach(function(x) {
				if (!isValidIpEntry(x))
					bad.push(x);
			});
			if (bad.length)
				return _('Invalid IP format (four numbers 0-255 separated by three dots, optionally with a /0-32 prefix): %s').format(bad.join(', '));
			bad = [];
			form.exit_nodes.forEach(function(x) {
				if (!isValidIpEntry(x))
					bad.push(x);
			});
			if (bad.length)
				return _('Invalid IP format (four numbers 0-255 separated by three dots): %s').format(bad.join(', '));
			bad = [];
			form.routes.value.forEach(function(x) {
				if (!isValidIpEntry(x))
					bad.push(x);
			});
			if (bad.length)
				return _('Invalid route format (four numbers 0-255 separated by three dots, optionally with a /0-32 prefix): %s').format(bad.join(', '));
			bad = [];
			form.whitelist.value.forEach(function(x) {
				if (!x.trim() || /\s/.test(x.trim()))
					bad.push(x);
			});
			if (bad.length)
				return _('Network name cannot contain spaces: %s').format(bad.join(', '));

			return null;
		}

		function buildPayload() {
			syncFormFromInputs();
			var err = validateForm();
			if (err)
				return { error: err };

			var rxLimit = String(form.rx_limit || '').trim();

			/* 网络名称：输入框为脱敏占位值（含 *）时用解密后的真实值，否则用
			 * 输入值；随 sealValue 加密上传（占位/空值原样传，后端沿用旧值） */
			var nameVal = String(form.network_name || '').trim();
			if (nameVal.indexOf('*') >= 0)
				nameVal = String(nameReal || '').trim();

			return { payload: {
				hostname: String(form.hostname || '').trim(),
				dhcp: !!form.dhcp,
				ipv4: form.dhcp
					? ''
					: String(form.ipv4_addr || '').trim() + '/' + (parseInt(form.ipv4_cidr, 10) || 24),
				ipv6_public_addr_auto: !!form.ipv6_public_addr_auto,
				network_name: sealValue(nameVal),
				network_secret: sealValue(form.network_secret),
				peers: form.peers.map(serializePeer).filter(Boolean),
				listeners: form.listener_rows.map(serializePeer).filter(Boolean),
				mapped_listeners: form.mapped_rows.map(serializePeer).filter(Boolean),
				exit_nodes: form.exit_nodes.map(function(s) { return String(s).trim(); }).filter(Boolean),
				socks5_proxy: (form.socks5.enabled && String(form.socks5.port || '').trim())
					? 'socks5://0.0.0.0:' + String(form.socks5.port).trim() : '',
				proxy_network: form.proxy_cidrs.map(function(s) { return String(s).trim(); }).filter(Boolean),
				routes: form.routes.enabled
					? form.routes.value.map(function(s) { return String(s).trim(); }).filter(Boolean)
					: [],
				vpn_portal_config: form.portal.enabled ? {
					client_cidr: String(form.portal.cidr || '').trim() + '/' + (parseInt(form.portal.prefix, 10) || 24),
					wireguard_listen: '0.0.0.0:' + String(form.portal.port || '').trim()
				} : null,
				port_forwards: form.port_forwards.map(serializePortForwardEntry).filter(Boolean),
				/* flags 段：与配置文件字段一致（no_tun/multi_thread/bind_device/dev_name/mtu
				 * 随表单提交）；enable_udp_broadcast_relay 仅 Windows 平台支持，不传；
				 * 收包限速/网络白名单属于 flags 段字段，随 flags 一并提交。
				 * 网络名称/密码为掩码占位值时原样回传，由后端沿用旧值。 */
				flags: Object.assign({}, form.flags, {
					dev_name: String(form.flags.dev_name || '').trim(),
					mtu: String(form.flags.mtu || '').trim(),
					instance_recv_bps_limit: rxLimit,
					relay_network_whitelist: form.whitelist.enabled
						? form.whitelist.value
							.map(function(s) { return String(s).trim(); })
							.filter(Boolean)
							.join(' ')
						: ''
				}),
				/* ACL：chains 规则转回配置文件格式（destination_ports → ports + priority）；
				 * groups 转为声明组（group_name/group_secret，占位值由后端沿用同名旧密钥） */
				acl: {
					chains: acl.chains.map(function(c) {
						return Object.assign({}, c, {
							rules: (c.rules || []).map(function(r, j) {
								var rest = Object.assign({}, r);
								rest.ports = rest.destination_ports || [];
								delete rest.destination_ports;
								rest.priority = j + 1;
								return rest;
							})
						});
					}),
					groups: acl.groups.map(function(g) {
						return {
							group_name: g.name || '',
							group_secret: sealValue(g.secret || '')
						};
					}),
					joined: acl.joined
				}
			} };
		}

		/* ==================== 页面组装 ==================== */

		var root = E('div', { 'class': 'cbi-map' },
			E('h2', {}, _('EasyTier virtual networking')));

		var reloadBtn = actionButton('cbi-button cbi-button-neutral', _('Reload'), function() {
			reloadBtn.disabled = true;
			return Promise.all([
				refreshStatus(),
				callGetConfig()
					.then(function(d) {
						applyConfig(d);
					})
					.catch(function(e) {
						udx.message(_('Failed to load configuration: %s').format(String(e.message || e)), 'error');
					})
			]).then(function() {
				rebuildForm();
			}).finally(function() {
				reloadBtn.disabled = isReadonlyView;
			});
		}, true);

		var saveBtn = actionButton('cbi-button cbi-button-positive important', _('Save configuration'), function() {
			var built = buildPayload();
			if (built.error)
				return udx.message(built.error, 'error');
			saveBtn.disabled = true;
			return callSave.apply(null, SAVE_PARAMS.map(function(k) { return built.payload[k]; }))
				.then(function(res) {
					if ((res && res.accepted === false) ||
					    (res && res.status && res.status !== 'ok'))
						udx.message(res.message || res.error || _('Failed to save'), 'error');
					else
						udx.message((res && res.message) || _('EasyTier configuration saved'), 'success');
				})
				.catch(function(e) {
					udx.message(e.message || _('Failed to save'), 'error');
				})
				.finally(function() {
					saveBtn.disabled = isReadonlyView;
					/* 仅刷新状态卡片；不回读配置，避免覆盖用户在保存后继续做的编辑 */
					refreshStatus();
				});
		});

		/* ==================== 导入配置（YAML/TOML，读取后立即经 easytier_import 上传） ====================
		 * EasyTier 配置本质是 TOML（/etc/vpn/easytier/config.yaml 为历史遗留
		 * 文件名），后端 easytier_import 格式无关（仅控制字符/大小校验），
		 * 这里同时放开 .yaml/.yml/.toml */
		var importInput = E('input', {
			'type': 'file',
			'accept': '.yaml,.yml,.toml,text/yaml,application/yaml',
			'style': 'display:none',
			'change': function(ev) {
				var file = ev.target.files && ev.target.files[0];
				ev.target.value = ''; /* 允许重复选择同一文件 */
				if (!file)
					return;
				if (!/\.(ya?ml|toml)$/i.test(file.name)) {
					udx.message(_('Only YAML/TOML configuration files are supported (.yaml / .yml / .toml)'), 'error');
					return;
				}
				file.text().then(function(content) {
					if (!content.trim())
						return udx.message(_('Configuration file is empty'), 'error');
					if (content.length > 60000)
						return udx.message(_('Configuration file is too large (over 60KB, limited by the ubus single-call limit)'), 'error');
					/* rpc.declare 按位置映射命名参数，必须位置传参
					 * （传对象会被整体当作第一个参数的值，后端取不到 config） */
					return callImport(content)
						.then(function(res) {
							if ((res && res.accepted === false) ||
							    (res && res.status && res.status !== 'ok'))
								return udx.message(res.message || _('Import failed'), 'error');
							udx.message(_('Configuration file imported: ') + file.name +
								' (' + (content.length / 1024).toFixed(1) + ' KB)' +
								(res && res.message ? ', ' + res.message : ''), 'success');
							/* 导入整体替换了配置，回读表单并刷新运行状态 */
							return Promise.all([
								refreshStatus(),
								callGetConfig()
									.then(function(d) {
										applyConfig(d);
									})
									.catch(function(e) {
										udx.message(_('Failed to load configuration: %s').format(String(e.message || e)), 'error');
									})
							]).then(function() {
								rebuildForm();
							});
						})
						.catch(function(e) {
							udx.message(e.message || _('Import failed'), 'error');
						});
				}).catch(function() {
					udx.message(_('Failed to read file'), 'error');
				});
			}
		});
		var importBtn = actionButton('cbi-button cbi-button-action', _('Import configuration'), function() {
			importInput.click();
		});
		importBtn.title = _('Please import a configuration file in yaml, yml or toml format');

		var assistantBtn = actionButton('cbi-button cbi-button-action', _('Official configuration assistant'), function() {
			window.open('https://easytier.cn/assistant/', '_blank');
		}, true);

		root.appendChild(E('div', { 'style': 'margin-bottom:0.5em;display:flex;gap:0.5rem;flex-wrap:wrap;align-items:center' }, [
			importBtn, assistantBtn, importInput
		]));

		root.appendChild(buildStatusSection());
		root.appendChild(buildPeersSection());

		var formHost = E('div', { 'class': 'cbi-form-host' ,
      'style': 'display:flex;flex-direction:column;gap:var(--section-gap);'
    });
		root.appendChild(formHost);

		function rebuildForm() {
			refs = {};
			formHost.innerHTML = '';
			formHost.appendChild(buildBasic());
			formHost.appendChild(buildAdvanced());
			formHost.appendChild(buildPortForwards());
			formHost.appendChild(buildAcl());
			rebuildAclTabs();
			applyReadonly();
		}

		function applyReadonly() {
			if (!isReadonlyView)
				return;
			Array.prototype.forEach.call(
				root.querySelectorAll('input, select, button'),
				function(el) {
					if (el.getAttribute('data-keep') === '1')
						return;
					el.disabled = true;
				});
		}

		root.appendChild(E('div', { 'class': 'cbi-page-actions', 'style':'justify-content:center' }, [saveBtn, reloadBtn]));

		/* 初始：配置仅进入页面时加载一次（不随状态轮询刷新，避免覆盖正在编辑的内容） */
		applyConfig(config0);
		rebuildForm();
		updateStatus(status0);

		/* 状态轮询（每 5 秒） */
		poll.add(function() {
			return refreshStatus();
		}, 5);

		return root;
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
