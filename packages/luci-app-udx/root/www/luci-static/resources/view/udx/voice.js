'use strict';
'require view';
'require rpc';
'require udx';
'require ui';

/* 语音通话页（第一批：呼叫控制 + 存储 + 归属地 + 铃声；语音媒体流后续批次）。
 * 裸 view 写法（traffic.js 同款）：手动 E() 组装 + 手动挂 <style> +
 * cbi-section 卡片。tab 使用与 cellular（频段、小区与 APN）相同的
 * cbi-tabmenu 组件结构：ul.cbi-tabmenu + li.cbi-tab / li.cbi-tab-disabled，
 * 主题（argon/aurora/outline）自带全套样式，切换逻辑本地实现。
 * 配色全部主题安全（var(--border)/transparent/inherit，选中态中性灰），
 * 语义色仅用 element-plus tag（与 sms.js 同款 udx-tag-*）与 cbi-button
 * 主题按钮，不写死主题色。
 *   拨号 tab：联系人卡（通话记录按号码分组 + 归属地）+ 号码输入/拨号盘 +
 *             呼叫/挂断 + 页内通话状态条
 *   设置 tab：音量/麦克风滑动条、免打扰、铃声、通话录音、呼入/呼出转移
 *   录音 tab：筛选（时间范围/文件名/号码/类型）+ 录音表格（播放/下载为
 *             占位，语音媒体通道接入后可用）
 * 数据来源：
 *   - 通话记录/设置/录音：ubus 直连方法（voice_calllog / voice_settings /
 *     voice_recordings 等）
 *   - 呼叫/挂断/接听：udx.execute 队列操作（voice_dial / voice_answer /
 *     voice_hangup）
 *   - 通话状态：ws topic "phone"（udx-notify 转发），全局来电条
 *     udx-phone-bar.js 在任意页面同样弹条。
 * - 号码链路对称加密：AES-256-GCM（语音专属密钥，与登录/邮箱密钥
 *   独立，经 voice_keyinfo 下发），共享加解密实现见 udx-voice-crypto.js；
 *   拨号盘号码输好后（数字位 ≥7）自动查询归属地并以短信管理已读
 *   状态同款 Tag 在输入框下方水平居中展示。
 * 注意：任何代码/注释/存储中不得出现用户真实手机号。
 */

/* 拨号盘 12 键 */
var KEYS = [ '1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#' ];

/* 默认铃声（打包于 luci-static/resources，用户上传后优先用上传的） */
var DEFAULT_RING = '/luci-static/resources/ringtone-love-flight.mp3';

/* element-plus 风格 tag（与 sms.js 同款定义，语义固定色三主题通用） */
var CSS = [
  '.tabmenu { padding-bottom: var(--control-gap); }',
	'.udx-tag { display:inline-block; padding:0 10px; height:24px; line-height:22px; font-size:12px; border-radius:4px; border:1px solid; white-space:nowrap; }',
	'.udx-tag-success { color:#67c23a; background:#f0f9eb; border-color:#e1f3d8; }',
	'.udx-tag-primary { color:#409eff; background:#ecf5ff; border-color:#d9ecff; }',
	/* 拨号盘归属地：号码输入框正下方水平居中（短信管理已读状态同款 Tag） */
	'.udx-vc-numloc { display:none; margin:-4px 0 12px; text-align:center; }',
	'.udx-vc-numloc.show { display:block; }',
	/* 布局：拨号 tab 双卡栅格 */
	'.udx-vc-grid {height:calc(100vh - 250px); display:flex;flex:1 1 auto; gap:16px;}',
	/* 页内通话面板：拨号 tab 顶部，idle 时 display:none */
	'.udx-call-panel { display:none; align-items:center; justify-content:space-between; gap:16px; padding:12px 16px; margin-bottom:12px; border-radius:8px; border:1px solid rgba(64,158,255,.35); background:rgba(64,158,255,.08); }',
	'.udx-call-main { display:flex; align-items:center; gap:12px; min-width:0; }',
	'.udx-call-icon { width:38px; height:38px; border-radius:50%; background:#409eff; display:flex; align-items:center; justify-content:center; flex:0 0 auto; }',
	'.udx-call-icon .icon { width:18px; height:18px; background:#fff; border-radius:50%; }',
	'.udx-call-num { font-size:1.25rem; font-weight:700; letter-spacing:.5px; line-height:1.2; word-break:break-all; }',
	'.udx-call-meta { font-size:.85rem; opacity:.75; margin-top:2px; }',
	'.udx-call-actions { display:flex; gap:10px; flex:0 0 auto; }',
	'.udx-call-actions .cbi-button { min-width:88px; height:38px; }',
	/* 卡片头/体：与 traffic.js 的 udx-tr-head/udx-tr-body 同款（局部定义） */
	'.udx-vc-cardhead {height:40px; display:flex; align-items:center; justify-content:space-between; gap:10px; padding:0.75rem 1rem 0.25rem; }',
	'.udx-vc-cardhead h3 { margin:0; padding:0; font-size:1.05rem; font-weight:700; }',
	'.udx-vc-cardbody { height:calc(100% - 50px); padding:0 1rem 0.9rem; }',
  '.dial_container_card {min-width: 320px; width: 100%;}',

  '.udx-input-container { box-shadow: none !important; }',
	/* 联系人卡 */
  '.contacts_card {height: 100%;}',
	'.udx-vc-search { width:100% !important; box-sizing:border-box; height:40px !important; padding:0 12px; border-radius:4px !important; color:inherit !important; margin:4px 0 8px; }',
	/* 折叠分组列表：按号码分组 */
	'.udx-vc-groups { display:flex; flex-direction:column; gap:10px;max-height:calc(100% - 40px); height:calc(100% - 40px); overflow:auto;}',
	'.udx-vc-group { border:1px solid var(--border, rgba(127,127,127,.35)); border-radius:6px; }',
	'.udx-vc-ghead { display:flex; justify-content:space-between;align-items:center; padding:8px 10px; cursor:pointer;}',
	'.udx-vc-ghead:hover { background:rgba(127,127,127,.09); }',
	'.udx-vc-gname { flex:1 1 0; min-width:0; font-weight:600; font-size:13px; white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }',
	'.udx-vc-garrow { opacity:.4; font-size:12px; transition:transform .15s; }',
	'.udx-vc-group.open .udx-vc-garrow { transform:rotate(90deg); }',
	'.udx-vc-op { padding:2px 10px !important; font-size:12px !important; }',
	'.udx-vc-gbody { display:none; border-top:1px solid var(--border, rgba(127,127,127,.35)); }',
	'.udx-vc-group.open .udx-vc-gbody { display:block; }',
	'.udx-vc-ops { display:flex; align-items:center; gap:10px; padding:8px 12px; border-bottom:1px dashed var(--border, rgba(127,127,127,.35)); }',
	/* 通讯记录行：时间/类型居左（block），状态居右 */
	'.udx-vc-rec { display:flex; align-items:center; justify-content:space-between; gap:10px; padding:8px 12px; }',
	'.udx-vc-rec + .udx-vc-rec { border-top:1px dashed var(--border, rgba(127,127,127,.35)); }',
	'.udx-vc-rec-when { display:block; min-width:0; }',
	'.udx-vc-rec-time { font-size:13px; }',
	'.udx-vc-rec-type { font-size:11px; opacity:.6; }',
	'.udx-vc-rec-status { font-size:12px; opacity:.7; white-space:nowrap; }',
	'.udx-vc-rec-status.missed { color:#f56c6c; opacity:1; }',
	'.udx-vc-avatar { flex:0 0 28px; width:28px; height:28px; border-radius:50%; background:rgba(127,127,127,.18); display:flex; align-items:center; justify-content:center; font-weight:700; font-size:13px; }',
	'.udx-vc-cempty { padding:14px 6px; font-size:13px; opacity:.6; text-align:center; }',
	/* 归属地（组头右侧，首次展开时查询） */
	'.udx-vc-loc { font-size:12px; opacity:.65; white-space:nowrap; }',
	/* 拨号盘卡 */
	'.udx-vc-number { width:100% !important; box-sizing:border-box; height:40px !important; text-align:center; font-size:16px; letter-spacing:1px; border-radius:4px !important; color:inherit !important; margin:4px 0 12px;font-weight:600;font-variant-numeric:tabular-nums; }',
	'.udx-vc-pad { display:grid; grid-template-columns:repeat(3, minmax(0, 68px)); gap:20px; justify-content:center; }',
	'.udx-vc-key {min-width:68px; width:68px; max-width:68px;border-radius:4px !important; border:1px solid var(--border, rgba(127,127,127,.35)); background:rgba(227, 227, 233, 0.3); color:inherit; cursor:pointer; display:flex; flex-direction:column; align-items:center; justify-content:center; line-height:1.15; padding:0; }',
	'.udx-vc-key-main { font-size:22px; font-weight:600; }',
	'.udx-vc-key:hover { opacity:.75; }',
	'.udx-vc-actions { display:flex; justify-content:center; gap: 20px; flex-wrap:wrap; margin-top:16px; margin-bottom: 20px; }',
	'.udx-vc-delete { width:68px; min-width:68px; max-width:68px; border-radius:4px; border:1px solid #f5365c; background:rgba(254,54,92,0.15) !important; color:#f5365c !important; }',
	'.udx-vc-delete:hover { background:#f5365c !important; color:#fff !important; border-color:#f5365c !important; }',
	'.udx-vc-delete.warn { border-color:#e6a23c; background:rgba(230,162,60,0.15) !important; color:#e6a23c !important; }',
	'.udx-vc-delete.warn:hover { background:#e6a23c !important; color:#fff !important; border-color:#e6a23c !important; }',
	/* 设置卡：一个功能一行，width 100%；PC 行内排布，≤48rem 转纵向（呼入/呼出转移的 row/column 需求） */
	'.udx-vc-sets { display:flex; flex-direction:column; }',
	'.udx-vc-setrow { display:flex; align-items:center; gap:16px; width:100%; padding:12px 0; border-bottom:1px dashed var(--border, rgba(127,127,127,.35)); }',
	'.udx-vc-setrow:last-child { border-bottom:0; }',
	'.udx-vc-setlabel { font-weight:600; font-size:13px;white-space:nowrap;}',
	'.udx-vc-setbody { flex:1 1 0; min-width:0;width: 100%;display:flex; align-items:center; gap:12px; }',
	'.udx-vc-setcol { flex-direction:column; align-items:flex-start; }',
	'.udx-vc-setline { display:flex; align-items:center; gap:10px; flex-wrap:wrap; }',
	'.udx-vc-slider { min-width:160px; width:100%; accent-color:#409eff; }',
	'.udx-vc-slider-val { flex:0 0 44px; text-align:right; font-size:13px; opacity:.75; font-variant-numeric:tabular-nums; }',
	'.udx-vc-sel { height:34px !important; padding:0 8px; border-radius:4px !important; color:inherit !important; min-width:fit-content !important; }',
	'.udx-vc-num { width:90px; height:34px !important; padding:0 8px; border-radius:4px !important; color:inherit !important; }',
	'.udx-vc-ringname { font-size:13px; max-width:260px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }',
	'.udx-vc-hint { font-size:12px; opacity:.6; }',
  /* 录音页：筛选区（带标签的字段：时间范围/文件名/号码/类型）+ udx-rt 响应式表格 */
	'.udx-vc-filters { display:flex; gap:10px; margin:6px 0 12px; }',
	'.udx-vc-filters > div > span { font-size:12px; opacity:.7; }',
	'.udx-vc-filters input, .udx-vc-filters select { width:100%; box-sizing:border-box; height:34px !important; padding:0 10px; border-radius:4px !important; color:inherit !important; box-shadow:none !important; }',
  /* 占位空卡 */
	'.udx-vc-empty { padding:18px 4px; font-size:13px; opacity:.6; text-align:center; }',
	'@media (max-width:48rem) { .udx-vc-grid {height:auto; flex-direction:column; gap:16px; } .udx-vc-pad { flex:1 1 auto; } .udx-vc-setrow { flex-direction:column; align-items:flex-start; } .udx-vc-filters { flex-direction:column; }'
].join('\n');

/* ==================== 后端接口（ubus 直连方法 + 队列操作） ==================== */

/* 直连方法（与 udx.js call() 同款：params 取参数键名，按位置传参） */
function direct(operation, args) {
	args = args || {};
	var fields = Object.keys(args);
	return rpc.declare({
		object : 'udx.cellular',
		method : operation,
		params : fields,
		expect : { '' : {} },
		reject : true
	}).apply(null, fields.map(function(k) { return args[k]; }));
}

/* 运行时数据（后端加载后填充） */
var CALLLOGS = [];   /* [{number,time,dir:'in|out',status:'answered|missed'}] */
var CONTACTS = [];   /* [{name,type,number}] */
var SETTINGS = {};   /* voice_settings 返回 */
var RECORDINGS = []; /* [{name,size,mtime}]，渲染时转 display 行 */

var numberInput, renderGroups, updateRecordings;
var locCache = {};   /* number -> Promise<{location,sp}> */
var panels = {};

/* 拨号盘归属地展示节点与刷新函数（buildDialpad 内创建；
 * buildGroup 的拨打按钮回填号码后也调用刷新） */
var locWrap, locTag, refreshNumLoc, locTimer;

/* 号码加解密：v1:<iv>:<ct>:<tag>（AES-256-GCM，语音专属密钥，
 * 与登录/邮箱密钥独立）。共享实现见 udx-voice-crypto.js（三主题注入），
 * 未注入或非安全上下文时按明文透传（后端同样兼容明文）。 */
function decNum(v) {
	return window.udxVoiceCrypto ? window.udxVoiceCrypto.decrypt(v)
				     : Promise.resolve(v || '');
}

function encNum(v) {
	return window.udxVoiceCrypto ? window.udxVoiceCrypto.encrypt(v)
				     : Promise.resolve(v || '');
}

/* ubus 直连应答顶层恒为 object：后端把数组包成 {"list":[...]}（blobmsg 不兼容顶层数组） */
function asList(v) {
	return Array.isArray(v) ? v : (v && Array.isArray(v.list) ? v.list : []);
}

function fmtSize(n) {
	if (!n && n !== 0)
		return '—';
	if (n < 1024)
		return n + ' B';
	if (n < 1048576)
		return (n / 1024).toFixed(1) + ' KB';
	return (n / 1048576).toFixed(2) + ' MB';
}

function fmtTime(ts) {
	if (!ts)
		return '—';
	var d = new Date(ts * 1000);
	function pad(v) { return (v < 10 ? '0' : '') + v; }
	return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
	       ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds());
}

/* 秒 → mm:ss（通话/响铃时长展示用） */
function fmtDur(s) {
	s = Math.max(0, parseInt(s, 10) || 0);
	function pad(v) { return (v < 10 ? '0' : '') + v; }
	return pad(Math.floor(s / 60)) + ':' + pad(s % 60);
}

/* 记录行右侧状态文案：接通显示通话时长，未接显示响铃时长
 * （时长/归属地随记录落盘，旧记录无字段时退回原文案） */
function recStatusText(r) {
	if (r.status === 'missed')
		return r.ring > 0 ? _('Ring time') + ' ' + fmtDur(r.ring) : _('Missed');
	return r.dur > 0 ? _('Talk time') + ' ' + fmtDur(r.dur) : _('Answered');
}

/* ==================== 呼叫动作 ==================== */

function doCall(number) {
	number = (number || '').trim();
	if (!number) {
		udx.message(_('Please enter a number'), 'warning');
		return;
	}
	encNum(number).then(function(enc) {
		udx.execute('voice_dial', { number : enc }).then(function() {
			udx.message(_('Call requested'), 'success');
			/* 不等 udx-notify 的 ≤2 秒推送：直连短轮询立即弹全局来电条 */
			if (window.udxPhoneBar && window.udxPhoneBar.refresh)
				window.udxPhoneBar.refresh();
		}).catch(function(e) {
			udx.message(e.message || _('Operation failed'), 'error');
		});
	});
}

/* 通话状态展示统一走全局来电条（udx-phone-bar.js），页内不再重复 */

/* ==================== 页内通话面板 ====================
 * 全局来电条在页面顶部、且只覆盖"来电/通话中"两种最简状态；语音页需要
 * 一块能停在同一处、带号码/状态/时长/接听/挂断的面板，避免用户在拨号盘
 * 和顶部条之间来回看。数据源与全局条一致：voice_status（WS phone 推送 +
 * 2 秒兜底轮询），号码用 udxVoiceCrypto 解密。 */
var callPanel = (function() {
	var el = null, numEl = null, metaEl = null, btnAnswer = null, btnHangup = null;
	var curState = '', startAt = 0, pollTimer = null;

	function fmtDur(sec) {
		sec = Math.max(0, sec | 0);
		var m = Math.floor(sec / 60), s = sec % 60;
		return (m < 10 ? '0' : '') + m + ':' + (s < 10 ? '0' : '') + s;
	}

	function plain(num) {
		if (!num)
			return '';
		if (window.udxVoiceCrypto && num.indexOf('v1:') === 0) {
			try { return window.udxVoiceCrypto.decrypt(num) || num; } catch (e) { return num; }
		}
		return num;
	}

	function render(s) {
		if (!el)
			return;
		var st = (s && s.state) ? s.state : 'idle';
		var prev = curState;
		curState = st;

		if (st === 'idle') {
			el.style.display = 'none';
			startAt = 0;
			return;
		}

		el.style.display = 'flex';
		if (prev !== st)
			startAt = Date.now();

		var num = plain(s && s.number);
		numEl.textContent = num || _('Unknown number');

		var txt;
		if (st === 'incoming')
			txt = _('Incoming call');
		else if (st === 'dialing')
			txt = _('Calling…');
		else
			txt = _('In call') + ' ' + fmtDur(Math.floor((Date.now() - startAt) / 1000));
		metaEl.textContent = txt;

		btnAnswer.style.display = (st === 'incoming') ? '' : 'none';
		btnHangup.style.display = (st === 'incoming') ? 'none' : '';
	}

	function act(method) {
		udx.execute(method, {}).then(function() {
			refresh();
		}).catch(function(e) {
			udx.message(e.message || _('Operation failed'), 'error');
		});
	}

	function refresh() {
		return direct('voice_status').then(function(s) {
			if (s)
				render(s);
		}).catch(function() {});
	}

	function build() {
		numEl = E('div', { 'class' : 'udx-call-num' }, [ '' ]);
		metaEl = E('div', { 'class' : 'udx-call-meta' }, [ '' ]);
		btnAnswer = E('button', {
			'class' : 'cbi-button cbi-button-positive',
			'style' : 'display:none',
			'click' : function(ev) { ev.preventDefault(); act('voice_answer'); }
		}, [ _('Answer') ]);
		btnHangup = E('button', {
			'class' : 'cbi-button cbi-button-negative',
			'click' : function(ev) { ev.preventDefault(); act('voice_hangup'); }
		}, [ _('Hang up') ]);

		el = E('div', { 'class' : 'cbi-section udx-call-panel', 'style' : 'display:none' }, [
			E('div', { 'class' : 'udx-call-main' }, [
				E('span', { 'class' : 'udx-call-icon' }, [ E('i', { 'class' : 'icon' }) ]),
				E('div', {}, [ numEl, metaEl ])
			]),
			E('div', { 'class' : 'udx-call-actions' }, [ btnAnswer, btnHangup ])
		]);

		/* 1 秒心跳只负责刷新通话时长；状态本身由 WS + refresh 更新 */
		pollTimer = null;
		window.setInterval(function() {
			if (!el || el.style.display === 'none')
				return;
			if (curState === 'active')
				metaEl.textContent = _('In call') + ' ' + fmtDur(Math.floor((Date.now() - startAt) / 1000));
		}, 1000);

		refresh();
		return el;
	}

	return { build : build, render : render, refresh : refresh };
})();


/* ws 单例：SPA 内多次进入语音页只维持一条连接（协议与 sms.js 一致） */
var wsState = {socket : null, timer : null, token : null};

function getWSToken(cb) {
	if (wsState.token) {
		cb(wsState.token);
		return;
	}
	if (!(window.L && window.L.rpc)) {
		cb(null);
		return;
	}
	try {
		window.L.rpc.declare({
			object : 'udx_auth',
			method : 'ws_token',
			expect : { '' : {} }
		})().then(function(r) {
			wsState.token = (r && r.token) || '';
			cb(wsState.token || null);
		}).catch(function() {
			cb(null);
		});
	} catch (e) {
		cb(null);
	}
}

/* 通话记录拉取 + 号码解密（ws idle 分支与 loadData 共用） */
function loadCalllog() {
	return direct('voice_calllog').then(function(rows) {
		/* calllog.json 可能含 null / 非 object 行（异常写入或手工编辑），
		 * 直接 r.number 会空指针。先过滤，再逐行解密。 */
		CALLLOGS = asList(rows).filter(function(r) {
			return r && typeof r === 'object' && 'number' in r;
		});
		return Promise.all(CALLLOGS.map(function(r) {
			return decNum(r.number).then(function(n) { r.number = n; });
		}));
	}).then(function() { renderGroups(); });
}

function ensureWS() {
	if (wsState.socket && wsState.socket.readyState <= 1)
		return;
	if (wsState.timer) {
		window.clearTimeout(wsState.timer);
		wsState.timer = null;
	}
	/* udx-notifyd 握手期从 sysauth cookie 鉴权，浏览器同源自动带 cookie，
	 * 无需 udx_auth.ws_token（该 rpcd 插件并非所有固件都装）。 */
	(function() {
		var sock;
		try {
			sock = new WebSocket(
				(location.protocol === 'https:' ? 'wss://' : 'ws://') +
				location.hostname + ':8700/cgi-bin/luci');
		} catch (e) {
			return;
		}
		wsState.socket = sock;
		/* ws 保活（ws 鉴权与 HTTP 会话相互独立）：空闲链路可能被中间
		 * 设备无事件掐断，每 20s 发应用层 ping（服务端回 pong），
		 * 45s 无 pong 判定死链强制 close，走 onclose 5s 重连 */
		wsState.pongAt = Date.now();
		var pingTimer = setInterval(function() {
			if (wsState.socket !== sock) {
				window.clearInterval(pingTimer);
				return;
			}
			if (sock.readyState !== 1)
				return;
			if (Date.now() - wsState.pongAt > 45000) {
				sock.close();
				return;
			}
			try { sock.send(JSON.stringify({ type : 'ping' })); } catch (e) {}
		}, 20000);
		sock.onopen = function() {
			/* 握手期已由 cookie 鉴权，服务端主动推 hello。 */
		};
		sock.onmessage = function(ev) {
			var m;
			try {
				m = JSON.parse(ev.data);
			} catch (e) {
				return;
			}
			if (m.type === 'hello')
				sock.send(JSON.stringify({type : 'subscribe', topics : ['phone']}));
			else if (m.type === 'pong')
				wsState.pongAt = Date.now();
			else if (m.type === 'phone') {
				/* 页内通话面板 + 全局来电条都吃这一份状态 */
				if (m.status)
					callPanel.render(m.status);
				if (m.status && m.status.state === 'idle')
					loadCalllog().catch(function() {});
			}
			else if (m.type === 'error') {
				sock.onclose = null;
				wsState.socket = null;
				sock.close();
			}
		};
		sock.onclose = function() {
			window.clearInterval(pingTimer);
			wsState.socket = null;
			wsState.timer = window.setTimeout(ensureWS, 5000);
		};
	})();
}

/* ==================== 归属地（voice_loc，后端带缓存） ==================== */

function lookupLoc(number) {
	if (!locCache[number])
		locCache[number] = encNum(number).then(function(enc) {
			return direct('voice_loc', { number : enc });
		}).catch(function() { return null; });
	return locCache[number];
}

/* ==================== 通讯录折叠列表（按号码分组） ==================== */

function contactName(number) {
	for (var i = 0; i < CONTACTS.length; i++)
		if (CONTACTS[i].number === number)
			return CONTACTS[i].name;
	return '';
}

function buildGroup(g) {
	var name = contactName(g.number);
	var self;

	/* 折叠面板第一行：组名（点击整行展开/收起），右侧归属地。
	 * 归属地随通话记录落盘（挂断时后端查询写入），取首条记录的
	 * loc/sp 直接展示；旧记录无字段时保留首次展开兜底查询 */
	var locEl = E('span', { 'class' : 'udx-vc-loc' }, []);
	var rec0 = g.records[0] || {};
	var locText = [ rec0.loc, rec0.sp ]
		.filter(function(v) { return v && v !== '未知'; })
		.join(' · ');
	if (locText)
		locEl.textContent = locText;
	var head = E('div', { 'class' : 'udx-vc-ghead' }, [
    E('div', {'style' : 'display:flex;align-items:center; gap:10px;' }, [
      E('div', { 'class' : 'udx-vc-avatar ghead-item' }, [ (name || '#').charAt(0).toUpperCase() ]),
      E('div',{},[
        E('div', { 'class' : 'udx-vc-gname' }, [ name || g.number ]),
        locEl
      ])
    ]),
    E('span', { 'class' : 'udx-vc-garrow ghead-item' }, [ '▸' ])
	]);

	/* 展开后第一行：操作行（拨打 / 添加备注 / 加入黑名单 / 清空记录），
	 * 避免头部误触。备注与黑名单待后续批次（存储字段已预留）。
	 * 清空记录仅删除当前联系人的通话记录 */
	var ops = E('div', { 'class' : 'udx-vc-ops' }, [
    E('button', {
      'type' : 'button',
      'class' : 'cbi-button cbi-button-neutral udx-vc-op',
      'click' : function() {
        numberInput.value = g.number;
        if (refreshNumLoc)
          refreshNumLoc();
        doCall(g.number);
      }
    }, [ _('Call') ]),
    E('button', {
      'type' : 'button',
      'class' : 'cbi-button cbi-button-neutral udx-vc-op',
      'click' : function() {
        udx.message(_('Placeholder action: the call backend is not integrated yet.'), 'info');
      }
    }, [ _('Add note') ]),
    E('button', {
      'type' : 'button',
      'class' : 'cbi-button cbi-button-neutral udx-vc-op',
      'click' : function() {
        udx.message(_('Placeholder action: the call backend is not integrated yet.'), 'info');
      }
    }, [ _('Blacklist') ]),
    E('button', {
      'type' : 'button',
      'class' : 'cbi-button cbi-button-negative udx-vc-op',
      'click' : function() {
        confirmDialog(_('Clear all records of this contact?'), function() {
          encNum(g.number).then(function(enc) {
            return direct('voice_calllog_clear', { number : enc });
          }).then(function(res) {
            if (res && res.error)
              udx.message(res.error, 'error');
            else
              udx.message(_('Records cleared.'), 'success');
            loadCalllog();
          }).catch(function(e) {
            udx.message(e.message || _('Operation failed'), 'error');
          });
        });
      }
    }, [ _('Clear records') ])
	]);

	/* 操作行之下：通讯记录，时间（yyyy-mm-dd hh:mm:ss）+ 类型居左（block），
	 * 状态 + 单条删除按钮居右 */
	var rows = g.records.map(function(r) {
		return E('div', { 'class' : 'udx-vc-rec' }, [
			E('div', { 'class' : 'udx-vc-rec-when' }, [
				E('div', { 'class' : 'udx-vc-rec-time' }, [ r.time ]),
				E('div', { 'class' : 'udx-vc-rec-type' }, [ r.dir === 'out' ? _('Outgoing') : _('Incoming') ])
			]),
			E('div', { 'style' : 'display:flex; align-items:center; gap:10px;' }, [
				E('div', {
					'class' : 'udx-vc-rec-status' + (r.status === 'missed' ? ' missed' : '')
				}, [ recStatusText(r) ]),
				E('button', {
					'type' : 'button',
					'class' : 'cbi-button cbi-button-negative udx-vc-op',
					'title' : _('Delete'),
					'click' : function() {
						confirmDialog(_('Delete this record?'), function() {
							encNum(r.number).then(function(enc) {
								return direct('voice_calllog_delete',
									{ number : enc, time : r.time, dir : r.dir });
							}).then(function(res) {
								if (res && res.error)
									udx.message(res.error, 'error');
								else
									udx.message(_('Record deleted.'), 'success');
								loadCalllog();
							}).catch(function(e) {
								udx.message(e.message || _('Operation failed'), 'error');
							});
						});
					}
				}, [ _('✖') ])
			])
		]);
	});

	self = E('div', { 'class' : 'udx-vc-group' }, [
		head,
		E('div', { 'class' : 'udx-vc-gbody' }, [ ops ].concat(rows))
	]);

	head.addEventListener('click', function() {
		var opening = !self.classList.contains('open');
		self.classList.toggle('open');
		/* 兜底：旧记录没有落盘归属地时，首次展开再查（新记录不走这） */
		if (opening && !locEl.textContent && !locEl.dataset.pending && g.number) {
			locEl.dataset.pending = '1';
			lookupLoc(g.number).then(function(r) {
				locEl.textContent = r ? [ r.location, r.sp ]
					.filter(function(v) { return v && v !== '未知'; })
					.join(' · ') : '';
			});
		}
	});

	return self;
}

function buildContacts() {
	var groupsEl = E('div', { 'class' : 'udx-vc-groups' }, []);

	var searchInput = E('input', {
		'type' : 'text',
		'class' : 'udx-vc-search udx-input-container',
		'placeholder' : _('Search contacts'),
		'input' : function() {
			renderGroups(this.value.trim().toLowerCase());
		}
	});

	/* 按号码聚合通话记录并渲染分组；搜索按姓名/号码过滤分组 */
	renderGroups = function(kw) {
		kw = kw || '';
		var order = [], map = {};

		CALLLOGS.forEach(function(r) {
			if (!(r.number in map)) {
				map[r.number] = [];
				order.push(r.number);
			}
			map[r.number].push(r);
		});

		var rows = [];

		order.forEach(function(number) {
			var name = contactName(number);
			var hay = (name + ' ' + number).toLowerCase();
			if (kw !== '' && hay.indexOf(kw) < 0)
				return;

			rows.push(buildGroup({ number : number, records : map[number] }));
		});

		if (rows.length === 0)
			rows.push(E('div', { 'class' : 'udx-vc-cempty' }, [ _('No matching contacts') ]));

		groupsEl.replaceChildren.apply(groupsEl, rows);
	};

	renderGroups();

	return E('div', { 'class' : 'cbi-section contacts_card dial_container_card' }, [
    E('div', { 'class' : 'udx-vc-cardhead' },
      E('h3', {}, [ _('Contacts') ])),
    E('div', { 'class' : 'udx-vc-cardbody', 'style': 'position:relative;' }, [
      searchInput,
      groupsEl,
    ])
	]);
}

/* ==================== 拨号盘卡 ==================== */

function buildDialpad() {
	numberInput = E('input', {
		'type' : 'text',
		'class' : 'udx-vc-number udx-input-container',
		'placeholder' : _('Phone number'),
    'disabled' : true
	});

	/* 归属地 Tag：号码输入框正下方水平居中（短信管理已读状态同款样式）。
	 * 号码输好后（数字位 ≥7，防抖 300ms）经 voice_loc 查询一次 */
	locTag = E('span', { 'class' : 'udx-tag udx-tag-primary' }, []);
	locWrap = E('div', { 'class' : 'udx-vc-numloc' }, [ locTag ]);

	refreshNumLoc = function() {
		var value = numberInput.value;
		if ((value.match(/\d/g) || []).length < 7) {
			if (locTimer) {
				window.clearTimeout(locTimer);
				locTimer = null;
			}
			locWrap.classList.remove('show');
			return;
		}
		if (locTimer)
			window.clearTimeout(locTimer);
		locTimer = window.setTimeout(function() {
			locTimer = null;
			var asked = numberInput.value;
			encNum(asked).then(function(enc) {
				return direct('voice_loc', { number : enc });
			}).then(function(r) {
				if (numberInput.value !== asked)
					return; /* 输入已变化，丢弃过期结果 */
				var text = r ? [ r.location, r.sp ]
					.filter(function(v) { return v && v !== '未知'; })
					.join(' · ') : '';
				locTag.textContent = text;
				locWrap.classList.toggle('show', !!text);
			}).catch(function() {});
		}, 300);
	};

  var deleteLast = E('button', {
    'type' : 'button',
    'class' : 'udx-vc-delete warn',
    'click' : function() {
      numberInput.value = numberInput.value.slice(0, -1);
      refreshNumLoc();
    }
  }, [ _('✖') ]);

  var clear = E('button', {
    'type' : 'button',
    'class' : 'udx-vc-delete',
    'click' : function() {
      numberInput.value = '';
      refreshNumLoc();
    }
  }, [ _('Deletes') ]);

	var pad = E('div', { 'class' : 'udx-vc-pad' },
		KEYS.map(function(k) {
			return E('button', {
				'type' : 'button',
				'class' : 'udx-vc-key',
				'click' : function() {
					numberInput.value += k;
					refreshNumLoc();
				}
			}, [ E('span', { 'class' : 'udx-vc-key-main' }, [ k ]) ]);
		}));

	/* 主题按钮：呼叫=positive（绿系）、删除=negative（红系），颜色跟随三主题 */
	var actions = E('div', { 'class' : 'udx-vc-actions' }, [
    clear,
		E('button', {
			'type' : 'button',
			'class' : 'cbi-button cbi-button-positive important',
			'click' : function() {
				doCall(numberInput.value);
			},
      'style' : 'width:68px !important; min-width:68px !important; max-width:68px !important;'
		}, [ _('Call') ]),
		deleteLast,
	]);

	return E('div', { 'class' : 'cbi-section dial_container_card' }, [
		E('div', { 'class' : 'udx-vc-cardhead' }, [
			E('h3', {}, [ _('Dialpad') ])
		]),
		E('div', { 'class' : 'udx-vc-cardbody' }, [
			numberInput,
			locWrap,
			pad,
			actions
		])
	]);
}

/* ==================== 设置卡（voice_settings 读写） ==================== */

/* 通用行：左标签 + 右内容区，一个功能占一行 width 100% */
function setRow(title, bodyChildren, col) {
	return E('div', { 'class' : 'udx-vc-setrow'}, [
		E('div', { 'class' : 'udx-vc-setlabel'}, [ title ]),
		E('div', { 'class' : 'udx-vc-setbody' + (col ? ' udx-vc-setcol' : '') }, bodyChildren)
	]);
}

/* 1/2. 音量、麦克风滑动条（0~100%）。语音媒体通道接入后：音量走浏览器
 * 扬声器接口（设备有通话听筒时优先听筒），麦克风走浏览器麦克风接口 */
function sliderRow(title, key) {
  var label = E('div', {'style': 'min-width:120px; width:120px;'}, [ title ]);
	var val = E('span', { 'class' : 'udx-vc-slider-val' }, [ '50%' ]);
	var slider = E('input', {
		'type' : 'range',
		'min' : '0',
		'max' : '100',
		'value' : '50',
		'class' : 'udx-vc-slider',
		'data-key' : key,
		'input' : function() {
			val.textContent = this.value + '%';
		}
	});
	return { row : setRow(label, [ slider, val ]), slider : slider, val : val };
}

/* 4. 铃声：当前铃声名 + 播放 + 上传（≤3MB，主流音频格式，浏览器可解码即可播） */
function buildRingtone() {
	var ringUrl = null;
	var nameEl = E('span', { 'class' : 'udx-vc-ringname' }, [ _('Default ringtone') ]);

	var playBtn = E('button', {
		'type' : 'button',
		'class' : 'cbi-button cbi-button-neutral',
		'click' : function() {
			new Audio(ringUrl || DEFAULT_RING).play();
		}
	}, [ _('Play') ]);

	var fileInput = E('input', {
		'type' : 'file',
		'accept' : 'audio/*',
		'style' : 'display:none',
		'change' : function() {
			var f = this.files && this.files[0];
			if (!f)
				return;
			if (f.size > 3 * 1024 * 1024) {
				udx.message(_('Ringtone exceeds the 3MB limit.'), 'error');
				this.value = '';
				return;
			}
			if (ringUrl)
				URL.revokeObjectURL(ringUrl);
			ringUrl = URL.createObjectURL(f);
			nameEl.textContent = f.name;
			udx.message(_('Ringtone set.'), 'success');
		}
	});

	var uploadBtn = E('button', {
		'type' : 'button',
		'class' : 'cbi-button cbi-button-positive',
		'click' : function() {
			fileInput.click();
		}
	}, [ _('Upload') ]);

	return { row : setRow(_('Ringtone'), [ nameEl, playBtn, uploadBtn, fileInput ]), nameEl : nameEl };
}

/* 5. 通话录音：开关 + 保留数量（1~20，满后删最久远）+ 录音文件名格式 */
function buildRecording() {
	var chk = E('input', { 'type' : 'checkbox', 'class' : 'cbi-input-checkbox', 'data-key' : 'recording_enabled' });

	var keep = E('input', {
		'type' : 'number',
		'min' : '1',
		'max' : '20',
		'class' : 'udx-vc-num udx-input-container',
		'placeholder' : '20',
		'data-key' : 'recording_keep'
	});

	var fmt = E('select', { 'class' : 'udx-vc-sel udx-input-container','style' : 'min-height:34px !important;height: max-content !important;white-space:initial;', 'data-key' : 'recording_format' }, [
		E('option', { 'value' : 'time' }, [ _('yyyy-MM-dd HH:mm:ss') ]),
		E('option', { 'value' : 'time-number' }, [ _('yyyy-MM-dd HH:mm:ss - Number') ])
	]);

	return setRow(_('Call recording'), [
		E('div', { 'class' : 'udx-vc-setline' }, [
			E('span', {}, [ _('Enable call recording') ]),
      chk
		]),
		E('div', { 'class' : 'udx-vc-setline' }, [
			E('span', {}, [ _('Recording keep count') ]),
			keep
		]),
		E('div', { 'class' : 'udx-vc-hint' }, [
			_('When the keep count is full, the oldest recording is deleted. Save important calls in time.')
		]),
		E('div', { 'class' : 'udx-vc-setline' }, [
			E('span', {}, [ _('Recording filename format') ]),
			fmt
		])
	], true);
}

/* 6/7. 呼入/呼出转移：条件选择器 + 号码输入框（PC row，移动端 column，见 CSS 媒体查询） */
var FWD_OPTS = [
	[ 'off', _('Always off') ],
	[ 'busy', _('Forward when busy') ],
	[ 'noanswer', _('Forward when no answer') ],
	[ 'unreachable', _('Forward when unreachable') ]
];

function fwdRow(title, key) {
	var sel = E('select', { 'class' : 'udx-vc-sel udx-input-container', 'data-key' : key + '_mode' },
		FWD_OPTS.map(function(o) {
			return E('option', { 'value' : o[0] }, [ o[1] ]);
		}));

	var num = E('input', {
		'type' : 'text',
		'class' : 'udx-input-container',
		'placeholder' : _('Forward number'),
		'style' : 'flex:1 1 160px; min-width:160px; height:34px !important; padding:0 10px; color:inherit !important;',
		'data-key' : key + '_number'
	});

	return setRow(title, [ sel, num ]);
}

/* 设置卡各控件：加载后填值，保存时收集 */
var settingControls = { sliders : [] };

function buildSettings() {
	settingControls.speaker = sliderRow(_('Speaker volume'), 'speaker_volume');
	settingControls.mic = sliderRow(_('Microphone'), 'mic_volume');
	settingControls.dnd = E('input', { 'type' : 'checkbox', 'class' : 'cbi-input-checkbox' });
	settingControls.ringtone = buildRingtone();
	settingControls.recording = buildRecording();
	settingControls.fwdIn = fwdRow(_('Incoming call forwarding'), 'fwd_in');
	settingControls.fwdOut = fwdRow(_('Outgoing call forwarding'), 'fwd_out');

	var saveBtn = E('button', {
		'type' : 'button',
		'class' : 'cbi-button cbi-button-positive important',
		'click' : saveSettings
	}, [ _('Save') ]);

	return E('div', { 'class' : 'cbi-section' }, [
		E('div', { 'class' : 'udx-vc-cardhead' }, [
			E('h3', {}, [ _('Settings') ]),
			saveBtn
		]),
		E('div', { 'class' : 'udx-vc-cardbody' },
			E('div', { 'class' : 'udx-vc-sets' }, [
				settingControls.speaker.row,                                                   /* 1 */
				settingControls.mic.row,                                                       /* 2 */
				setRow(_('Do not disturb (reject all incoming calls)'),                        /* 3 */
					[ settingControls.dnd ]),
				settingControls.ringtone.row,                                                  /* 4 */
				settingControls.recording,                                                     /* 5 */
				settingControls.fwdIn,                                                         /* 6 */
				settingControls.fwdOut                                                         /* 7 */
			]))
	]);
}

/* 设置页音量滑条 → 媒体引擎增益（播放/采集 GainNode），实时生效 */
function syncMediaGains() {
	if (window.udxVoiceMedia)
		window.udxVoiceMedia.setGains(
			(parseInt(settingControls.speaker.slider.value, 10) || 0) / 100,
			(parseInt(settingControls.mic.slider.value, 10) || 0) / 100);
}

function fillSettings() {
	var s = SETTINGS || {};
	settingControls.speaker.slider.value = s.speaker_volume != null ? s.speaker_volume : 50;
	settingControls.speaker.val.textContent = settingControls.speaker.slider.value + '%';
	settingControls.mic.slider.value = s.mic_volume != null ? s.mic_volume : 50;
	settingControls.mic.val.textContent = settingControls.mic.slider.value + '%';
	settingControls.dnd.checked = !!s.dnd;
	syncMediaGains();
	var rec = settingControls.recording;
	var chk = rec.querySelector('input[type="checkbox"]');
	var keep = rec.querySelector('input[type="number"]');
	var fmt = rec.querySelector('select');
	chk.checked = !!s.recording_enabled;
	keep.value = s.recording_keep != null ? s.recording_keep : 20;
	fmt.value = s.recording_format || 'time';
	function fillFwd(row, fwd) {
		fwd = fwd || {};
		row.querySelector('select').value = fwd.mode || 'off';
		row.querySelector('input').value = fwd.number || '';
	}
	fillFwd(settingControls.fwdIn, s.fwd_in);
	fillFwd(settingControls.fwdOut, s.fwd_out);
}

function saveSettings() {
	var rec = settingControls.recording;
	var payload = {
		dnd : settingControls.dnd.checked,
		speaker_volume : parseInt(settingControls.speaker.slider.value, 10) || 0,
		mic_volume : parseInt(settingControls.mic.slider.value, 10) || 0,
		recording_enabled : rec.querySelector('input[type="checkbox"]').checked,
		recording_keep : parseInt(rec.querySelector('input[type="number"]').value, 10) || 20,
		recording_format : rec.querySelector('select').value,
		fwd_in : {
			mode : settingControls.fwdIn.querySelector('select').value,
			number : settingControls.fwdIn.querySelector('input').value.trim()
		},
		fwd_out : {
			mode : settingControls.fwdOut.querySelector('select').value,
			number : settingControls.fwdOut.querySelector('input').value.trim()
		}
	};
	direct('voice_settings_save', payload).then(function(r) {
		if (r && r.error)
			udx.message(r.error, 'error');
		else {
			udx.message(_('Settings saved.'), 'success');
			syncMediaGains();
		}
	}).catch(function(e) {
		udx.message(e.message || _('Operation failed'), 'error');
	});
}

/* ==================== 录音页（voice_recordings 列表/删除；播放与下载待媒体通道） ==================== */

/* ui.confirm 仅新版 LuCI 提供，本机 luci-base 无此方法——用 ui.showModal
 * 实现确认框（sms.js 同款结构） */
function confirmDialog(text, cb) {
	ui.showModal(_('Confirm'), [
		E('p', {}, [ text ]),
		E('div', { 'class' : 'right' }, [
			E('button', { 'class' : 'cbi-button', 'click' : ui.hideModal }, [ _('Cancel') ]),
			' ',
			E('button', {
				'class' : 'cbi-button cbi-button-negative',
				'click' : function() {
					ui.hideModal();
					cb();
				}
			}, [ _('Confirm') ])
		])
	]);
}

function loadRecordings() {
	return Promise.resolve(direct('voice_recordings')).then(function(rows) {
		var list = asList(rows).map(function(r) {
			return {
				name : r.name,
				number : r.number || '',
				dir : r.dir || '',
				time : fmtTime(r.mtime),
				size : fmtSize(r.size),
				rawSize : r.size
			};
		});
		return Promise.all(list.map(function(r) {
			if (!r.number)
				return Promise.resolve();
			return decNum(r.number).then(function(n) { r.number = n; });
		})).then(function() {
			RECORDINGS = list;
			if (updateRecordings)
				updateRecordings();
		});
	}).catch(function() {
		RECORDINGS = [];
		if (updateRecordings)
			updateRecordings();
	});
}

function buildRecordings() {
	var tbody = E('tbody');

	var head = E('tr', { 'class' : 'tr table-titles' }, [
		E('th', { 'class' : 'th' }, [ _('No.') ]),
		E('th', { 'class' : 'th' }, [ _('Filename') ]),
		E('th', { 'class' : 'th' }, [ _('Number') ]),
		E('th', { 'class' : 'th' }, [ _('Time') ]),
		E('th', { 'class' : 'th' }, [ _('Type') ]),
		E('th', { 'class' : 'th' }, [ _('Action') ])
	]);

	/* udx-rt：≤48rem 自动按 data-title 转纵向卡片（udx.js 全局规则） */
	var table = E('table', { 'class' : 'table udx-rt udx-rt-recordings' },
		[ E('thead', {}, head), tbody ]);

	var COLS = [
		[ _('Filename'), function(r) { return r.name; } ],
		[ _('Number'), function(r) { return r.number || '—'; } ],
		[ _('Time'), function(r) { return r.time; } ],
		[ _('Type'), function(r) { return r.dir === 'out' ? _('Outgoing') : r.dir === 'in' ? _('Incoming') : '—'; } ]
	];

	/* 筛选：时间范围（datetime-local）+ 文件名/号码模糊 + 类型 */
	var fromEl = E('div', {},[
    E('span', {}, [ _('Start date') ]),
    E('input', {
      'type' : 'datetime-local',
      'class' : 'udx-input-container',
      'title' : _('From'),
      'change' : function() { update(); }
    })
  ]);
	var toEl = E('div', {},[
    E('span', {}, [ _('End date') ]),
    E('input', {
      'type' : 'datetime-local',
      'class' : 'udx-input-container',
      'title' : _('To'),
      'change' : function() { update(); }
    })
  ]);
	var nameEl = E('div', {},[
    E('span', {}, [ _('Filename') ]),
    E('input', {
      'type' : 'text',
      'class' : 'udx-input-container udx-vc-fname',
      'placeholder' : _('Filename keyword'),
      'input' : function() { update(); }
    })
  ]);
 	var numEl = E('div', {},[
    E('span', {}, [ _('Number') ]),
    E('input', {
      'type' : 'text',
      'class' : 'udx-input-container udx-vc-fnum',
      'placeholder' : _('Number keyword'),
      'input' : function() { update(); }
    })
  ]);
	var typeEl = E('div', {},[
    E('span', {}, [ _('Type') ]),
    E('select', { 'class' : 'udx-vc-sel udx-input-container', 'change' : function() { update(); } }, [
      E('option', { 'value' : '' }, [ _('All') ]),
      E('option', { 'value' : 'in' }, [ _('Incoming') ]),
      E('option', { 'value' : 'out' }, [ _('Outgoing') ])
    ])
  ]);

	var filters = E('div', { 'class' : 'udx-vc-filters' }, [ fromEl, toEl, nameEl, numEl, typeEl ]);

	function fetchRecordingBlob(name) {
		var chunks = [];
		function step(offset) {
			return Promise.resolve(direct('voice_recording_read', {
				name : name, offset : offset, length : 32768
			})).then(function(res) {
				if (!res || res.error)
					throw new Error((res && res.error) || _('Read recording failed'));
				if (res.data) {
					var bin = window.atob(res.data);
					var bytes = new Uint8Array(bin.length);
					for (var i = 0; i < bin.length; i++)
						bytes[i] = bin.charCodeAt(i);
					chunks.push(bytes);
				}
				if (res.eof || !res.length)
					return new Blob(chunks, { type : 'audio/wav' });
				return step((res.offset || offset) + res.length);
			});
		}
		return step(0);
	}

	function playRecording(r) {
		udx.message(_('Loading recording...'), 'info');
		fetchRecordingBlob(r.name).then(function(blob) {
			var url = URL.createObjectURL(blob);
			var audio = E('audio', {
				'controls' : 'controls',
				'autoplay' : 'autoplay',
				'src' : url,
				'style' : 'width:100%;margin:10px 0;'
			});
			function closeModal() {
				try { audio.pause(); } catch (e) {}
				URL.revokeObjectURL(url);
				ui.hideModal();
			}
			ui.showModal(_('Recording playback'), [
				E('p', { 'style' : 'margin:0 0 6px;font-weight:600;' },
					[ r.name + (r.size ? ' (' + r.size + ')' : '') ]),
				audio,
				E('div', { 'class' : 'right' }, [
					E('a', {
						'class' : 'cbi-button cbi-button-action',
						'href' : url,
						'download' : r.name
					}, [ _('Download') ]),
					' ',
					E('button', {
						'type' : 'button',
						'class' : 'cbi-button',
						'click' : closeModal
					}, [ _('Close') ])
				])
			]);
		}).catch(function(e) {
			udx.message(e.message || _('Operation failed'), 'error');
		});
	}

	function downloadRecording(r) {
		fetchRecordingBlob(r.name).then(function(blob) {
			var url = URL.createObjectURL(blob);
			var a = document.createElement('a');
			a.href = url;
			a.download = r.name;
			document.body.appendChild(a);
			a.click();
			a.remove();
			setTimeout(function() { URL.revokeObjectURL(url); }, 5000);
		}).catch(function(e) {
			udx.message(e.message || _('Operation failed'), 'error');
		});
	}

	function update() {
		/* 筛选控件外层是带标签的 div，需取内层 input/select 的值 */
		var fv = fromEl.querySelector('input').value;
		var tv = toEl.querySelector('input').value;
		var f = {
			from : fv ? new Date(fv).getTime() : null,
			/* 结束时间按整分钟算，+59s 保证范围内记录（含秒）不被过滤掉 */
			to : tv ? new Date(tv).getTime() + 59 * 1000 : null,
			name : nameEl.querySelector('input').value.trim().toLowerCase(),
			num : numEl.querySelector('input').value.trim().toLowerCase(),
			type : typeEl.querySelector('select').value
		};

		var list = RECORDINGS.filter(function(r) {
			var t = new Date(r.time.replace(' ', 'T')).getTime();
			if (f.from != null && t < f.from)
				return false;
			if (f.to != null && t > f.to)
				return false;
			if (f.name && r.name.toLowerCase().indexOf(f.name) < 0)
				return false;
			if (f.num && (r.number || '').toLowerCase().indexOf(f.num) < 0)
				return false;
			if (f.type && r.dir !== f.type)
				return false;
			return true;
		});

		tbody.replaceChildren();

		list.forEach(function(r, idx) {
			var tr = E('tr', { 'class' : 'tr' },
				E('td', { 'class' : 'td', 'data-title' : _('No.') }, [ String(idx + 1) ]));

			COLS.forEach(function(c) {
				tr.appendChild(E('td', { 'class' : 'td', 'data-title' : c[0] }, [ String(c[1](r)) ]));
			});

			tr.appendChild(E('td', { 'class' : 'td', 'data-title' : _('Action') }, [
				E('button', {
					'type' : 'button',
					'class' : 'cbi-button cbi-button-neutral udx-vc-op',
					'click' : function() { playRecording(r); }
				}, [ _('Play') ]),
				' ',
				E('button', {
					'type' : 'button',
					'class' : 'cbi-button cbi-button-action udx-vc-op',
					'click' : function() { downloadRecording(r); }
				}, [ _('Download') ]),
				' ',
				E('button', {
					'type' : 'button',
					'class' : 'cbi-button cbi-button-negative udx-vc-op',
					'click' : function() {
						confirmDialog(_('Delete this recording?'), function() {
							Promise.resolve(direct('voice_recording_delete', { name : r.name })).then(function(res) {
								if (res && res.error)
									udx.message(res.error, 'error');
								else
									udx.message(_('Recording deleted.'), 'success');
								loadRecordings();
							}).catch(function(e) {
								udx.message(e.message || _('Operation failed'), 'error');
							});
						});
					}
				}, [ _('Delete') ])
			]));

			tbody.appendChild(tr);
		});

		if (!list.length)
			tbody.appendChild(E('tr', { 'class' : 'tr' },
				E('td', { 'class' : 'td', 'colspan' : '6' }, [ _('No recordings') ])));
	}

	updateRecordings = update;
	update();

	return E('div', { 'class' : 'cbi-section' }, [
		E('div', { 'class' : 'udx-vc-cardhead' },
			E('h3', {}, [ _('Recordings') ])),
		E('div', { 'class' : 'udx-vc-cardbody' }, [
			filters,
      E('hr', {}),
			table
		])
	]);
}

/* ==================== 数据加载 ==================== */

function loadData() {
	Promise.all([
		direct('voice_calllog').catch(function() { return []; }),
		direct('voice_contacts').catch(function() { return []; }),
		direct('voice_settings').catch(function() { return {}; }),
		loadRecordings(),
		direct('voice_status').catch(function() { return { state : 'idle' }; })
	]).then(function(rows) {
		CALLLOGS = asList(rows[0]);
		CONTACTS = asList(rows[1]);
		SETTINGS = rows[2] && typeof rows[2] === 'object' && !Array.isArray(rows[2]) ? rows[2] : {};
		/* 号码字段均为密文（语音专属密钥），解密后再进渲染 */
		return Promise.all([
			Promise.all(CALLLOGS.map(function(r) {
				return decNum(r.number).then(function(n) { r.number = n; });
			})),
			Promise.all(CONTACTS.map(function(c) {
				return decNum(c.number).then(function(n) { c.number = n; });
			})),
			decNum(SETTINGS.fwd_in && SETTINGS.fwd_in.number)
				.then(function(n) { if (SETTINGS.fwd_in) SETTINGS.fwd_in.number = n; }),
			decNum(SETTINGS.fwd_out && SETTINGS.fwd_out.number)
				.then(function(n) { if (SETTINGS.fwd_out) SETTINGS.fwd_out.number = n; })
		]).then(function() {
			renderGroups();
			fillSettings();
		});
	});
}

/* ==================== tab 组件（cbi-tabmenu，与 cellular 的 Map tab 同款结构） ==================== */

var TABS = [ 'dial', 'settings', 'recordings' ];

function showTab(name) {
	tabMenu.querySelectorAll('li').forEach(function(li) {
		var t = li.getAttribute('data-tab');
		li.classList.toggle('cbi-tab', t === name);
		li.classList.toggle('cbi-tab-disabled', t !== name);
	});

	TABS.forEach(function(t) {
		if (panels[t])
			panels[t].style.display = (t === name) ? '' : 'none';
	});
}

var tabMenu = E('ul', { 'class' : 'cbi-tabmenu' }, []);

[ [ 'dial', _('Dial') ],
  [ 'settings', _('Settings') ],
  [ 'recordings', _('Recordings') ] ].forEach(function(tab) {
	tabMenu.appendChild(E('li', { 'data-tab' : tab[0] },
		E('a', {
			'href' : '#',
			'click' : function(ev) {
				ev.preventDefault();
				showTab(tab[0]);
			}
		}, [ tab[1] ])));
});

return view.extend({
	render : function() {
		var rootKids = [
			E('style', { 'type' : 'text/css' }, CSS),
			E('h2', {}, [ _('Voice call') ])
		];
		/* 媒体流（通话声音）仅 secure context 可用：HTTP 访问引导 HTTPS */
		if (!(window.isSecureContext ||
		      /^(localhost|127\.0\.0\.1)$/.test(location.hostname)))
			rootKids.push(E('div', {
				'class' : 'udx-vc-hint', 'style' : 'margin:4px 0 8px;'
			}, [
				_('Call audio requires HTTPS:'),
				' ',
				E('a', { 'href' : 'https://' + location.host + location.pathname },
					[ 'https://' + location.host ])
			]));
		rootKids.push(E('div', { 'class' : 'tabmenu cbi-section' }, [tabMenu]));

		var root = E('div', {}, rootKids.concat([
			panels.dial = E('div', {}, [
				callPanel.build(),
				E('div', { 'class' : 'udx-vc-grid' }, [
					buildContacts(),
					buildDialpad()
				])
			]),
			panels.settings = buildSettings(),
			panels.recordings = buildRecordings()
		]));

		showTab('dial');
		loadData();
		ensureWS();
		return root;
	},

	handleSaveApply : null,
	handleSave : null,
	handleReset : null
});
