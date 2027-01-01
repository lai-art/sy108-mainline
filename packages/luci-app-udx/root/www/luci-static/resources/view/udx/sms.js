'use strict';
'require view';
'require form';
'require rpc';
'require ui';
'require fs';
'require poll';
'require uci';
'require udx';

var callPage = rpc.declare({
	object : 'udx.cellular',
	method : 'sms_page',
	params : ['folder', 'page', 'page_size', 'number', 'text', 'sender', 'start', 'end', 'state'],
	expect : {'' : {}},
	reject : true
});

/* 会话保活：短信页以 ws 推送代替轮询后，HTTP 侧长期空闲会触发 rpcd
 * 空闲超时（本机 360s）。session.access 与登录会话同一通道，触碰空闲计时。 */
var callSessionAccess = rpc.declare({
	object : 'session',
	method : 'access',
	params : ['scope', 'function'],
	expect : {'' : {}}
});

/* element-plus 风格的原生 CSS（tag/badge/pager/tooltip），不依赖构建 */
var CSS = [
	'.udx-tag { display:inline-block; padding:0 10px; height:24px; line-height:22px; font-size:12px; border-radius:4px; border:1px solid; white-space:nowrap; }',
	'.udx-tag-danger { color:#f56c6c; background:#fef0f0; border-color:#fde2e2; }',
	'.udx-tag-primary { color:#409eff; background:#ecf5ff; border-color:#d9ecff; }',
	'.udx-tag-success { color:#67c23a; background:#f0f9eb; border-color:#e1f3d8; }',
	'.udx-badge { display:inline-block; min-width:16px; height:16px; padding:0 4px; margin-left:6px; border-radius:8px; background:#f56c6c; color:#fff; font-size:11px; line-height:16px; text-align:center; vertical-align:middle; }',
	'.udx-filterbox { margin:4px 0 8px; }',
	'.udx-filters { display:flex; gap:10px; flex-wrap:wrap; align-items:center; margin:4px 0; }',
	'.udx-filters input, .udx-filters select { height:28px; padding:0 8px; border:1px solid var(--border, rgba(127,127,127,.35)) !important; border-radius:4px !important; background-color:transparent !important; color:inherit !important; }',
	'.udx-filter-item { display:flex; gap: 4px; }',
  '.udx-filter-label { display:inline-block !important;width:50px;height:28px !important;line-height:28px !important;font-size:12px !important; text-align:right;}',
  '.udx-filter-input { width:calc(100% - 50px) !important;}',
  '.udx-filter-select { width:calc(100% - 50px) !important;}',
  '.udx-field { display:inline-flex; align-items:center; gap:4px; font-size:12px; color:inherit; white-space:nowrap; flex:none; }',
	'.udx-more { display:none; }',
	'.udx-more.open { display:flex; }',
	'.udx-iconbtn { border:none; background:transparent; cursor:pointer; padding:2px 5px; color:#409eff; vertical-align:middle; }',
	'.udx-iconbtn:hover { color:#66b1ff; }',
	'.udx-iconbtn:disabled { color:#c0c4cc; cursor:not-allowed; }',
	'.udx-tip { position:fixed; display:none; background:#303133; color:#fff; padding:4px 8px; border-radius:4px; font-size:12px; z-index:10000; pointer-events:none; max-width:320px; }',
	'.udx-pager { display:flex; align-items:center; gap:6px; margin-top:8px; flex-wrap:wrap; }',
	/* 普通页码按钮保持中性灰；当前页挂 cbi-button-apply，颜色跟随主题，
	 * 不写死主题色 */
	'.udx-pager input, .udx-pager select { height:28px; min-width:28px; padding:0 6px; border:1px solid var(--border, rgba(127,127,127,.35)); border-radius:4px; background:transparent; color:inherit; cursor:pointer; }',
	'.udx-pager button:not(.cbi-button) { height:28px; min-width:28px; padding:0 6px; border:1px solid var(--border, rgba(127,127,127,.35)); border-radius:4px; background:transparent; color:inherit; cursor:pointer; }',
	'.udx-pager button.cbi-button { height:28px; min-width:28px; padding:0 6px; }',
	'.udx-pager button:disabled { cursor:not-allowed; opacity:.5; }',
	'.udx-pager .udx-ellipsis { color:inherit; opacity:.6; }',
	'.udx-pager .udx-jump { width:64px; cursor:text; }',
	'.udx-msgcell { display:inline-block; max-width:100%; overflow-wrap:anywhere; word-break:break-word; }',
	/* 表格里的内容列：限定宽度 + 最多 3 行（-webkit-box 在 table cell 里
	 * 宽度不受约束会顶出列边界，压到状态列上；width:100% 拉回） */
	'.udx-rt td .udx-msgcell { display:-webkit-box; width:100%; max-width:100%; -webkit-line-clamp:3; -webkit-box-orient:vertical; overflow:hidden; }',
	/* 固定表格布局：所有宽度都生效。原来只在 min-width:768px 里设
	 * table-layout:fixed + 列宽，但侧边栏占 260px 后，960px 窗口的内容区
	 * 只剩 ~690px，落回 auto 布局——浏览器把"内容"列压到极限，文字竖排，
	 * 号码/时间被挤成两三行。这里改成始终 fixed + 显式列宽，
	 * 只给"内容"列留 auto 吃剩余宽度。 */
	'.udx-rt { table-layout:fixed; width:100%; }',
	'.udx-rt th, .udx-rt td { overflow-wrap:anywhere; word-break:break-word; }',
	/* 单元格留呼吸位：fixed 布局下默认 padding 会被挤掉，文字贴到隔壁列 */
	'.udx-rt .th, .udx-rt .td { padding-left:8px; padding-right:8px; }',
	'.udx-rt th:nth-child(1), .udx-rt td:nth-child(1) { width:38px; text-align:center; }',
	/* 号码列：th 和 td 必须同时给宽度。table-layout:fixed 的列宽由表头
	 * 那一行的 th 决定，只写 td 时这一列会按内容撑开，留下大片空白。 */
	'.udx-rt th:nth-child(2), .udx-rt td:nth-child(2) { width:104px; }',
	'.udx-rt td:nth-child(2) { white-space:nowrap; overflow:hidden; text-overflow:ellipsis; }',
	/* 收件箱 7 列：1选 2号码 3发送方 4时间 5内容 6状态 7操作
	 * 宽屏（默认）给时间列 128px + nowrap，'2026/12/11 17:46:36' 一行放得下；
	 * 窄屏再折行，避免宽屏也跟着断成三行。内容列不设宽度，自动吃剩余。 */
	'.udx-rt-inbox th:nth-child(3), .udx-rt-inbox td:nth-child(3) { width:88px; }',
	'.udx-rt-inbox th:nth-child(4), .udx-rt-inbox td:nth-child(4) { width:128px; white-space:nowrap; }',
	'.udx-rt-inbox th:nth-child(6), .udx-rt-inbox td:nth-child(6) { width:80px; }',
	'.udx-rt-inbox th:nth-child(7), .udx-rt-inbox td:nth-child(7) { width:86px; white-space:nowrap; }',
	/* 已发送 6 列：1选 2号码 3时间 4内容 5状态 6操作 */
	'.udx-rt-sent th:nth-child(3), .udx-rt-sent td:nth-child(3) { width:128px; white-space:nowrap; }',
	'.udx-rt-sent th:nth-child(5), .udx-rt-sent td:nth-child(5) { width:80px; }',
	'.udx-rt-sent th:nth-child(6), .udx-rt-sent td:nth-child(6) { width:86px; white-space:nowrap; }',
	/* 中等宽度：先砍发送方，时间列收窄并允许折两行 */
	'@media (max-width:1240px) {',
	'  .udx-rt-inbox th:nth-child(3), .udx-rt-inbox td:nth-child(3) { display:none; }',
	'  .udx-rt-inbox th:nth-child(4), .udx-rt-inbox td:nth-child(4) { width:96px; white-space:normal; }',
	'  .udx-rt-sent th:nth-child(3), .udx-rt-sent td:nth-child(3) { width:96px; white-space:normal; }',
	'}',
	/* 更窄：再砍状态列，内容优先 */
	'@media (max-width:980px) {',
	'  .udx-rt-inbox th:nth-child(6), .udx-rt-inbox td:nth-child(6) { display:none; }',
	'  .udx-rt-sent th:nth-child(5), .udx-rt-sent td:nth-child(5) { display:none; }',
	'}',
	'.udx-toolbar { display:flex; gap:8px; flex-wrap:wrap; margin:4px 0; }'
].join('\n');

var SVG_EYE = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M12 5C7 5 2.7 8.6 1 12c1.7 3.4 6 7 11 7s9.3-3.6 11-7c-1.7-3.4-6-7-11-7zm0 11.5A4.5 4.5 0 1 1 12 7.5a4.5 4.5 0 0 1 0 9z"/></svg>';
var SVG_TRASH = '<svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path fill="currentColor" d="M9 3h6l1 2h5v2H3V5h5l1-2zM6 9h12l-1 12H7L6 9zm3 2v8h2v-8H9zm4 0v8h2v-8h-2z"/></svg>';

/* ws 单例：SPA 内多次进入短信页只维持一条连接 */
var wsState = {socket : null, timer : null, refresh : null, token : null};

/* 上一次主动拉 modem 存量短信的时间（毫秒）。见 render() 里的 60 秒节流。 */
var lastPullAt = 0;

/* 会话 token 获取：luci.js v26 不注入 env.sessionid，sysauth cookie
 * path 又受限在 /cgi-bin/luci 且 HttpOnly——ws 握手带不上、JS 也读不到。
 * 唯一路径：先经 HTTP ubus（uhttpd-mod-ubus 已以 cookie 鉴权）调
 * udx_auth.ws_token，rpcd 注入调用者 ubus_rpc_session，插件只回传
 * 调用者自己的 token。与 udx-nav-badge.js 同款实现。 */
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
			cb(null); /* 未登录/无 ACL：不连，等整页加载重跑 */
		});
	} catch (e) {
		cb(null);
	}
}

function ensureWS() {
	if (wsState.socket && wsState.socket.readyState <= 1)
		return;
	if (wsState.timer) {
		window.clearTimeout(wsState.timer);
		wsState.timer = null;
	}
	/* udx-notifyd 在 WS 握手期直接从 sysauth_http(s) cookie 提取会话
	 * token 鉴权（见 notify.c），浏览器同源握手会自动带 cookie，无需
	 * 再经 udx_auth.ws_token 取 token（该 rpcd 插件并非所有固件都装）。
	 * 若握手成功，服务端主动推 hello；失败则会发 error 并关连接。 */
	(function() {
		var token = null;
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
				clearInterval(pingTimer);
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
			/* 握手期已由 cookie 鉴权，服务端会主动推 hello。
			 * 不再发 auth（旧固件若不支持 cookie 鉴权，会 10s 后踢线并重连，
			 * 但至少不会因 token=null 立即失败）。 */
		};
		sock.onmessage = function(ev) {
			var m;
			try {
				m = JSON.parse(ev.data);
			} catch (e) {
				return;
			}
			if (m.type === 'hello')
				sock.send(JSON.stringify({type : 'subscribe', topics : ['sms']}));
			else if (m.type === 'pong')
				wsState.pongAt = Date.now();
			else if (m.type === 'error') {
				/* 会话失效（服务端校验拒绝并关连接）：停止自动重连，
				 * 等下次 SPA 导航/登录整页加载重跑 ensureWS */
				sock.onclose = null;
				wsState.socket = null;
				sock.close();
			}
			else if (m.type === 'sms' && wsState.refresh)
				wsState.refresh();
		};
		sock.onclose = function() {
			clearInterval(pingTimer);
			wsState.socket = null;
			wsState.timer = window.setTimeout(ensureWS, 5000);
		};
	})();
}

/* 悬停 1.5 秒显示的 Tooltip */
var tipNode = null, tipTimer = null;
function bindTip(el, text) {
	el.addEventListener('mouseenter', function() {
		tipTimer = window.setTimeout(function() {
			if (!tipNode) {
				tipNode = document.createElement('div');
				tipNode.className = 'udx-tip';
				document.body.appendChild(tipNode);
			}
			tipNode.textContent = text;
			tipNode.style.display = 'block';
			var r = el.getBoundingClientRect();
			tipNode.style.left = Math.max(4, r.left + r.width / 2 - tipNode.offsetWidth / 2) + 'px';
			tipNode.style.top = (r.bottom + 6) + 'px';
		}, 1500);
	});
	el.addEventListener('mouseleave', function() {
		window.clearTimeout(tipTimer);
		if (tipNode)
			tipNode.style.display = 'none';
	});
}

function iconBtn(svg, label, cb) {
	var b = document.createElement('button');
	b.type = 'button';
	b.className = 'udx-iconbtn';
	b.innerHTML = svg;
	b.setAttribute('aria-label', label);
	b.addEventListener('click', cb);
	bindTip(b, label);
	return b;
}

function tagEl(kind, text) {
	return E('span', {class : 'udx-tag udx-tag-' + kind}, [text]);
}

function fmtTime(folder, row) {
	var t = folder === 'inbox' ? row.received_at : row.timestamp;
	return typeof t === 'number' ? new Date(t * 1000).toLocaleString() : (row.timestamp || '—');
}

function statusInfo(folder, row) {
	if (folder === 'inbox')
		return row.read ? {kind : 'primary', text : _('Read')}
				: {kind : 'danger', text : _('Unread')};
	var failed = row.state === 'failed' || row.state === 'uncertain';
	return failed ? {kind : 'danger', text : _('Failed')}
		      : {kind : 'success', text : _('Sent')};
}

function folderState() {
	return {page : 1, size : 10, total : 0, number : '', sender : '',
		text : '', start : '', end : '', state : '', selected : {}};
}

/* 过滤块：默认行 / 更多行（点击展开）组成块盒，按钮行始终在末尾 */
function filterBar(state, defaults, extras, reload) {
	var box = E('div', {class : 'udx-filterbox'});
	var rowMain = E('div', {class : 'udx-filters'});
	var rowMore = E('div', {class : 'udx-filters udx-more'});
	var btnRow = E('div', {class : 'udx-filters udx-actions'});
	var inputs = {};
	function field(parent, key, label, type, options) {
		var input;
		if (type === 'select') {
			input = E('select', {
        class : 'udx-filter-select',
        change : function(ev) {
				state[key] = ev.target.value;
			}});
			input.appendChild(E('option', {value : ''}, [_('All')]));
			(options || []).forEach(function(o) {
				input.appendChild(E('option', {value : o[0]}, [o[1]]));
			});
		} else {
			input = E('input', {
        class : 'udx-filter-input',
				type : type === 'date' ? 'date' : 'text',
				input : function(ev) {
					state[key] = ev.target.value;
				}
			});
			/* 原生日期框默认只有日历图标区可点，整框点击即弹出选择器
			 * （showPicker 需浏览器手势触发，click 即是；不支持的浏览器降级） */
			if (type === 'date')
				input.addEventListener('click', function() {
					try {
						input.showPicker();
					} catch (e) {
					}
				});
		}
		/* select 需给主题的下拉箭头留右侧空间，避免文字与箭头挤在一起；
		 * 宽度固定（原 auto 会随最长选项文本撑宽，收件箱 2 字/已发送 3 字选项导致两 tab 不齐） */
		input.setAttribute('style',
			'height:28px !important;padding:' +
			(type === 'select' ? '0 26px 0 8px' : '0 8px') +
			' !important;box-sizing:border-box !important;min-width:0 !important;');
		inputs[key] = input;
		/* 不依赖 flex 对齐：文字 span 固定 28px 高、line-height 28px 与 input 等高，
		 * 即使主题把布局打回 inline 流、顶对齐，文字也保持视觉居中 */
		parent.appendChild(E('label', {
      class : 'udx-filter-item'
		}, [
			E('span', {
				class : 'udx-filter-label'
			}, [label]),
			input
		]));
	}
	defaults.forEach(function(f) {
		field(rowMain, f[0], f[1], f[2], f[3]);
	});
	extras.forEach(function(f) {
		field(rowMore, f[0], f[1], f[2], f[3]);
	});
	var moreBtn = E('button', {
		type : 'button',
		class : 'cbi-button',
		click : function() {
			var open = rowMore.classList.toggle('open');
			moreBtn.textContent = open ? _('Fewer filters') : _('More filters');
		}
	}, [_('More filters')]);
	/* 按钮顺序：更多筛选 → 重置筛选器 → 查询 */
	btnRow.appendChild(moreBtn);
	btnRow.appendChild(E('button', {
		type : 'button',
		class : 'cbi-button',
		click : function() {
			Object.keys(inputs).forEach(function(k) {
				inputs[k].value = '';
				state[k] = '';
			});
			state.page = 1;
			reload();
		}
	}, [_('Reset filters')]));
	btnRow.appendChild(E('button', {
		type : 'button',
		class : 'cbi-button cbi-button-apply',
		click : function() {
			state.page = 1;
			reload();
		}
	}, [_('Search')]));
	box.appendChild(rowMain);
	if (extras.length)
		box.appendChild(rowMore);
	box.appendChild(btnRow);
	return box;
}

function makePager(container, state, reload) {
	var node = E('div', {class : 'udx-pager'});
	container.appendChild(node);
	function go(page) {
		state.page = page;
		reload();
	}
	function render(total) {
		state.total = total;
		node.innerHTML = '';
		var pages = Math.max(1, Math.ceil(total / state.size));
		if (state.page > pages)
			state.page = pages;
		node.appendChild(E('span', {class : 'udx-total'},
			[_('%d messages in total').format(total)]));
		var sel = E('select', {change : function(ev) {
			state.size = +ev.target.value;
			state.page = 1;
			reload();
		}});
		[10, 20, 50].forEach(function(n) {
			var o = E('option', {value : String(n)}, [String(n)]);
			if (n === state.size)
				o.selected = true;
			sel.appendChild(o);
		});
		node.appendChild(sel);
		function btn(label, page, disabled, active) {
			var b = E('button', {type : 'button'}, [label]);
			if (active)
				b.classList.add('cbi-button', 'cbi-button-apply');
			if (disabled)
				b.disabled = true;
			else
				b.addEventListener('click', function() {
					go(page);
				});
			return b;
		}
		node.appendChild(btn('<', state.page - 1, state.page <= 1));
		var list = [];
		for (var i = 1; i <= pages; i++) {
			if (i === 1 || i === pages || Math.abs(i - state.page) <= 2)
				list.push(i);
			else if (list[list.length - 1] !== '...')
				list.push('...');
		}
		list.forEach(function(i) {
			node.appendChild(i === '...' ?
				E('span', {class : 'udx-ellipsis'}, ['…']) :
				btn(String(i), i, false, i === state.page));
		});
		node.appendChild(btn('>', state.page + 1, state.page >= pages));
		var jump = E('input', {type : 'number', min : '1', max : String(pages), class : 'udx-jump'});
		jump.addEventListener('keydown', function(ev) {
			if (ev.key === 'Enter') {
				var v = +jump.value;
				if (v >= 1 && v <= pages)
					go(v);
			}
		});
		node.appendChild(jump);
		node.appendChild(E('button', {type : 'button', click : function() {
			var v = +jump.value;
			if (v >= 1 && v <= pages)
				go(v);
		}}, [_('Go')]));
	}
	return {render : render};
}

return view.extend({
	load : function() {
		return Promise.all(
			[ L.resolveDefault(udx.getHistory(), {}) ]);
	},
	render : function(initial) {
		var style = document.createElement('style');
		style.textContent = CSS;
		document.head.appendChild(style);

		/* 每 2 分钟触碰一次 rpcd 会话空闲计时（远小于 360s 超时） */
		poll.add(function() {
			return L.resolveDefault(callSessionAccess('ubus', 'luci'), null);
		}, 120);

		var settings = initial[0].settings || {}, pending = null, receipt = E('p'),
		    storageKey = 'udx-sms-pending-request';
		try {
			pending = sessionStorage.getItem(storageKey);
			if (!/^[0-9a-f]{32}$/.test(pending || ''))
				pending = null;
		} catch (e) {
		}
		function remember(id) {
			pending = id;
			try {
				if (id)
					sessionStorage.setItem(storageKey, id);
				else
					sessionStorage.removeItem(storageKey);
			} catch (e) {
			}
		}
		var m = new form.JSONMap({
			main : {
				number : '',
				text : '',
				store_to_device : settings.store_to_device === false ? '0' : '1',
				max_count : settings.max_count ? String(settings.max_count) : '',
				max_sent_count : settings.max_sent_count ? String(settings.max_sent_count) : ''
			}
		},
			_('SMS management'));
		var s = m.section(form.NamedSection, 'main', 'main');
		s.anonymous = true;
		s.tab('inbox', _('Inbox'));
		s.tab('sent', _('Sent'));
		s.tab('compose', _('Send message'));
		s.tab('settings', _('Settings'));
		s.tab('mail', _('Mail notify'));
		function embed(tab, key, node) {
			var o = s.taboption(tab, form.DummyValue, key, '');
			o.renderWidget = function() {
				return E('div', {class : 'udx-embed'}, [node]);
			};
		}
		function action(tab, key, label, fn, style) {
			var o = s.taboption(tab, form.Button, key, label);
			o.inputtitle = label;
			o.inputstyle = style || 'action';
			o.onclick = function() {
				return udx.notify(fn);
			};
			return o;
		}

		/* ---------- 收件箱 / 已发送：分页 + 过滤 + 操作 ---------- */

		var inboxState = folderState(), sentState = folderState();
		var badges = {};

		function badgeFor(tab, label) {
			var b = document.createElement('span');
			b.className = 'udx-badge';
			b.style.display = 'none';
			badges[tab] = {node : b, label : label};
			return b;
		}
		function updateBadge(tab, count) {
			var entry = badges[tab];
			if (entry && count != null) {
				entry.node.textContent = count > 99 ? '99+' : String(count);
				entry.node.style.display = count > 0 ? 'inline-block' : 'none';
			}
			/* 收件箱未读数实时同步导航徽标（挂点/补挂逻辑在共享 udx.js） */
			if (tab === 'inbox' && count != null)
				udx.navBadge(count);
		}

		var columns = {
			inbox : [
				[_('Number'), function(r) {
					return r.peer || '—';
				}],
				[_('Sender'), function(r) {
					return r.sender || '—';
				}],
				[_('Time'), function(r) {
					return fmtTime('inbox', r);
				}],
				[_('Message'), function(r) {
					return r.text == null ? r.binary_hex || r.decode_error || '—' : r.text;
				}],
				[_('Status'), function(r) {
					var st = statusInfo('inbox', r);
					return tagEl(st.kind, st.text);
				}]
			],
			sent : [
				[_('Number'), function(r) {
					return r.number || '—';
				}],
				[_('Time'), function(r) {
					return fmtTime('sent', r);
				}],
				[_('Message'), function(r) {
					return r.text || '—';
				}],
				[_('Status'), function(r) {
					var st = statusInfo('sent', r);
					return tagEl(st.kind, st.text);
				}]
			]
		};

		/* 确认弹窗附带的该行短信详情（号码/时间/状态/内容，与查看弹窗同构） */
		function msgDetailRows(folder, r) {
			var st = statusInfo(folder, r);
			return E('table', {class : 'table'}, [
				[_('Number'), r.peer || r.number || '—'],
				[_('Time'), fmtTime(folder, r)],
				[_('Status'), tagEl(st.kind, st.text)],
				[_('Message'), r.text == null ? (r.binary_hex || r.decode_error || '—') : r.text]
			].map(function(pair) {
				return E('tr', {class : 'tr'}, [
					E('td', {class : 'td', style : 'width:100px;font-weight:bold'}, [pair[0]]),
					E('td', {class : 'td'}, [pair[1]])
				]);
			}));
		}

		/* ui.confirm 仅新版 LuCI 提供，本机 luci-base 无此方法（点击会抛
		 * TypeError 静默失败）——用 ui.showModal 实现等价确认框。
		 * danger=true 时确认按钮用红色（删除/清空场景）；
		 * detail 传入该行短信详情表格（删除确认场景） */
		function confirmDialog(text, cb, danger, detail) {
			var body = [E('p', {}, [text])];
			if (detail)
				body.push(detail);
			body.push(E('div', {class : 'right'}, [
				E('button', {class : 'cbi-button', click : ui.hideModal}, [_('Cancel')]),
				' ',
				E('button', {class : 'cbi-button ' + (danger ? 'cbi-button-negative' : 'cbi-button-apply'), click : function() {
					ui.hideModal();
					cb();
				}}, [_('Confirm')])
			]));
			ui.showModal(_('Confirm'), body);
		}

		function folderTable(state, folder, cols) {
			var tbody = E('tbody');
			var head = E('tr', {class : 'tr table-titles'});
			head.appendChild(E('th', {class : 'th'}, [_('Select')]));
			cols.forEach(function(c) {
				head.appendChild(E('th', {class : 'th'}, [c[0]]));
			});
			head.appendChild(E('th', {class : 'th'}, [_('Action')]));
			var table = E('table', {class : 'table udx-rt udx-rt-' + folder}, [E('thead', {}, head), tbody]);
			function actions(r) {
				var td = E('td', {class : 'td'});
				td.appendChild(iconBtn(SVG_EYE, _('View'), function() {
					viewDialog(folder, r);
				}));
				td.appendChild(iconBtn(SVG_TRASH, _('Delete'), function() {
					confirmDialog(_('Delete this message?'), function() {
						/* 单行与批量同一 remove() 入口，items 必须是 {folder,id}
						 * 对象数组（keys() 精确匹配，二元数组会被校验拒绝） */
						remove([{folder : folder, id : r.id}]).then(refreshAll);
					}, true, msgDetailRows(folder, r));
				}));
				return td;
			}
			function viewDialog(folder, r) {
				/* 打开详情即已读：标记后刷新（行 tag、tab 徽标、导航徽标同步翻转） */
				if (folder === 'inbox' && !r.read)
					udx.execute('sms_mark_read', {id : r.id})
						.catch(function(e) {
							udx.message(e.message, 'error');
						})
						.then(refreshAll);
				var st = statusInfo(folder, r);
				var rows = [
					[_('Number'), r.peer || r.number || '—'],
					[_('Time'), fmtTime(folder, r)],
					[_('Status'), tagEl(st.kind, st.text)],
					[_('Message'), r.text == null ? r.binary_hex || r.decode_error || '—' : r.text]
				];
				ui.showModal(_('Message details'), [
					E('table', {class : 'table'},
						rows.map(function(pair) {
							return E('tr', {class : 'tr'}, [
								E('td', {class : 'td', style : 'width:100px;font-weight:bold'}, [pair[0]]),
								E('td', {class : 'td'}, [pair[1]])
							]);
						})),
					E('div', {class : 'button-row'}, [
						E('button', {
							class : 'btn cbi-button',
							click : ui.hideModal
						}, [_('Close')])
					])
				]);
			}
			function update(rows) {
				tbody.innerHTML = '';
				(state.selected = {});
				(rows || []).forEach(function(r) {
					var id = r.id;
					state.selected[id] = false;
					var tr = E('tr', {class : 'tr'});
					var check = E('input', {type : 'checkbox', 'aria-label' : _('Select message'),
						change : function(ev) {
							state.selected[id] = ev.target.checked;
						}});
					tr.appendChild(E('td', {class : 'td'}, [check]));
					cols.forEach(function(c) {
						var v = c[1](r);
						var td = E('td', {class : 'td', 'data-title' : c[0]});
						if (v && v.nodeType)
							td.appendChild(v);
						else if (c[0] === _('Message'))
							td.appendChild(E('span', {class : 'udx-msgcell', title : String(v == null ? '' : v)},
								[v == null ? '—' : String(v)]));
						else
							td.appendChild(document.createTextNode(v == null ? '—' : String(v)));
						tr.appendChild(td);
					});
					tr.appendChild(actions(r));
					tbody.appendChild(tr);
				});
				if (!(rows || []).length)
					tbody.appendChild(E('tr', {class : 'tr'},
						E('td', {class : 'td', colspan : String(cols.length + 2)}, [_('No messages')])));
			}
			return {
				node : table,
				update : update,
				selected : function() {
					return (rows_cache || []).filter(function(r) {
						return state.selected[r.id];
					});
				}
			};
		}
		var rows_cache = {inbox : [], sent : []};
		/* 让 selected() 能取到当前页数据：包一层 */
		function patchedTable(state, folder, cols) {
			var t = folderTable(state, folder, cols);
			var update = t.update;
			t.update = function(rows) {
				rows_cache[folder] = rows || [];
				update(rows);
			};
			t.selected = function() {
				return rows_cache[folder].filter(function(r) {
					return state.selected[r.id];
				});
			};
			return t;
		}

		var inbox = patchedTable(inboxState, 'inbox', columns.inbox);
		var sent = patchedTable(sentState, 'sent', columns.sent);

		function loadPage(state, folder, table, pager) {
			return callPage(folder, state.page, state.size, state.number,
					state.text, state.sender, state.start, state.end, state.state)
				.then(function(r) {
					table.update(r.rows || []);
					pager.render(r.total || 0);
					updateBadge('inbox', folder === 'inbox' ? (r.unread || 0) : undefined);
					updateBadge('sent', folder === 'sent' ? (r.failed || 0) : undefined);
				})
				.catch(function(e) {
					udx.message(e.message, 'error');
				});
		}

		/* 块盒顺序：筛选（表格顶部）→ 表格 → 工具栏 → 分页 */
		var inboxHost = E('div'), sentHost = E('div');
		var pagerInbox, pagerSent;
		function reloadInbox() {
			loadPage(inboxState, 'inbox', inbox, pagerInbox);
		}
		function reloadSent() {
			loadPage(sentState, 'sent', sent, pagerSent);
		}
		embed('inbox', '_inbox', inboxHost);
		embed('sent', '_sent', sentHost);
		inboxHost.appendChild(filterBar(inboxState,
			[['number', _('Number')],
			 ['sender', _('Sender')],
			 ['state', _('Status'), 'select', [['unread', _('Unread')], ['read', _('Read')]]]],
			[['text', _('Message')],
			 ['start', _('Start date'), 'date'], ['end', _('End date'), 'date']],
			reloadInbox));
		inboxHost.appendChild(inbox.node);
		sentHost.appendChild(filterBar(sentState,
			[['number', _('Number')],
			 ['state', _('Status'), 'select', [['sent', _('Sent')], ['failed', _('Failed')]]]],
			[['text', _('Message')], ['start', _('Start date'), 'date'], ['end', _('End date'), 'date']],
			reloadSent));
		sentHost.appendChild(sent.node);

		function selectedIds(table) {
			return table.selected().map(function(r) {
				return r.id;
			});
		}
		function remove(items) {
			if (!items.length)
				return Promise.reject(new Error(_('No messages selected')));
			function batch() {
				if (!items.length)
					return refreshAll();
				return udx.execute('sms_delete_batch', {items : items.splice(0, 50)})
					.then(function(r) {
						if (!r.complete)
							throw new Error((r.items || [])
								.filter(function(x) {
									return !x.deleted;
								})
								.map(function(x) {
									return x.error;
								})
								.join('; ') || _('Deletion incomplete'));
						return batch();
					});
			}
			return batch();
		}
		function addToolbar(host, folder, table) {
			var bar = E('div', {class : 'udx-toolbar'});
			bar.appendChild(E('button', {class : 'cbi-button cbi-button-negative', type : 'button', click : function() {
				var rows = table.selected();
				if (!rows.length)
					return udx.message(_('No messages selected'), 'error');
				confirmDialog(_('Delete the selected messages?'), function() {
					remove(rows.map(function(r) {
						return {folder : folder, id : r.id};
					})).catch(function(e) {
						udx.message(e.message, 'error');
					});
				}, true);
			}}, [_('Delete selected')]));
			bar.appendChild(E('button', {class : 'cbi-button cbi-button-negative', type : 'button', click : function() {
				confirmDialog(_('Clear the whole folder?'), function() {
					udx.execute('sms_history', {})
						.then(function() {
							return udx.getHistory();
						})
						.then(function(h) {
							var ids = (folder === 'inbox' ? h.inbox : h.sent) || [];
							return remove(ids.map(function(r) {
								return {folder : folder, id : r.id};
							}));
						})
						.catch(function(e) {
							udx.message(e.message, 'error');
						});
				}, true);
			}}, [_('Clear folder')]));
			host.appendChild(bar);
		}
		addToolbar(inboxHost, 'inbox', inbox);
		addToolbar(sentHost, 'sent', sent);
		pagerInbox = makePager(inboxHost, inboxState, reloadInbox);
		pagerSent = makePager(sentHost, sentState, reloadSent);

		/* ---------- 发送 tab（保留原逻辑） ---------- */

		var number = s.taboption('compose', form.Value, 'number', _('Recipient number'));
		number.placeholder = '+8613800000000';
		var text = s.taboption('compose', form.TextValue, 'text', _('Message'));
		text.rows = 5;
		embed('compose', '_receipt', receipt);
		action('compose', '_send', _('Send'), function() {
			if (pending)
				throw new Error(
					_('Check the previous send result before starting another message'));
			var args = {
				number : number.formvalue('main') || '',
				text : text.formvalue('main') || '',
				request_id : udx.randomId()
			};
			remember(args.request_id);
			receipt.textContent = _('Sending');
			return udx.execute('sms_send', args)
				.then(function(r) {
					remember(null);
					receipt.textContent = _('Submitted to modem');
					return refreshAll().then(function() {
						return r;
					});
				})
				.catch(function(e) {
					receipt.textContent = e.message;
					/* 失败也要局部刷新（状态可能已落 uncertain/failed），
					 * 但严禁整页 reload——撰写页的失败提示与输入不能被抹掉 */
					return refreshAll().then(function() {
						throw e;
					});
				});
		});
		action('compose', '_check_send', _('Check send result'), function() {
			if (!pending) {
				receipt.textContent = _('No pending message');
				return {};
			}
			return udx.smsReceipt(pending).then(function(r) {
				if (!r.available)
					throw new Error(r.error || _('Send result unavailable'));
				receipt.textContent =
					r.state === 'complete' ? _('Submitted to modem') : r.error || r.state;
				if (r.state === 'complete' || r.state === 'failed') {
					remember(null);
					/* 终态后局部刷新列表与徽标（不做整页 reload） */
					return refreshAll().then(function() {
						return r;
					});
				}
				return r;
			});
		});
		action('compose', '_new_message', _('Start another message'), function() {
			remember(null);
			receipt.textContent = '';
			return {};
		});
		if (pending)
			receipt.textContent = _('A previous send result needs checking');

		/* ---------- 设置 tab：存储到设备 + 上限（0/空 = 不限制） ---------- */

		var store = s.taboption('settings', form.Flag, 'store_to_device', _('Store to device'),
			_('Receive and archive messages on the device. Incoming messages are discarded when disabled.'));
		var maxInbox = s.taboption('settings', form.Value, 'max_count', _('Inbox limit'),
			_('Leave empty for no limit (subject to available storage).'));
		var maxSent = s.taboption('settings', form.Value, 'max_sent_count', _('Sent limit'),
			_('Leave empty for no limit (subject to available storage).'));
		action('settings', '_save_settings', _('Apply settings'), function() {
			return udx.execute('sms_settings', {
				store_to_device : store.formvalue('main') === '1',
				max_count : parseInt(maxInbox.formvalue('main'), 10) || 0,
				max_sent_count : parseInt(maxSent.formvalue('main'), 10) || 0
			});
		});

		/* ---------- 邮件通知（/etc/config/udx-mail） ----------
		 * 来电/新短信由 udx-mail-notify 常驻服务发邮件。这里直接读写
		 * UCI（ACL 已授权 udx-mail），不重启服务：脚本每轮重新 uci get，
		 * 保存后下一轮即生效。 */
		var mailBox = E('div', {class : 'udx-embed'});
		var mailInputs = {};

		function mailField(key, label, type, hint, opts) {
			var input;
			if (type === 'flag') {
				input = E('input', {type : 'checkbox'});
			} else if (type === 'select') {
				input = E('select', {}, (opts || []).map(function(o) {
					return E('option', {value : o[0]}, [ o[1] ]);
				}));
			} else {
				input = E('input', {type : type || 'text', style : 'width:100%'});
			}
			mailInputs[key] = input;
			return E('div', {style : 'margin-bottom:10px'}, [
				E('label', {style : 'display:block;font-weight:600;margin-bottom:4px'}, [ label ]),
				input,
				hint ? E('div', {class : 'cbi-value-description', style : 'font-size:12px;opacity:.7'},
					[ hint ]) : ''
			]);
		}

		function mailLoad() {
			return uci.load('udx-mail').then(function() {
				var g = function(k, d) {
					var v = uci.get('udx-mail', 'main', k);
					return (v == null || v === '') ? d : v;
				};
				mailInputs.enabled.checked = g('enabled', '0') === '1';
				mailInputs.host.value = g('host', 'smtp.qq.com');
				mailInputs.port.value = g('port', '465');
				mailInputs.secure.value = g('secure', 'ssl');
				mailInputs.user.value = g('user', '');
				mailInputs.password.value = g('password', '');
				mailInputs.from.value = g('from', '');
				mailInputs.to.value = g('to', '');
				mailInputs.voice.checked = uci.get('udx-mail', 'events', 'voice') !== '0';
				mailInputs.sms.checked = uci.get('udx-mail', 'events', 'sms') !== '0';
				var gp = function(k, d) {
					var v = uci.get('udx-mail', 'push', k);
					return (v == null || v === '') ? d : v;
				};
				mailInputs.p_enabled.checked = gp('enabled', '0') === '1';
				mailInputs.p_provider.value = gp('provider', 'bark');
				mailInputs.p_url.value = gp('server_url', '');
				mailInputs.p_cred.value = gp('credential', '');
				mailInputs.p_topic.value = gp('topic', '');
				mailInputs.p_tt.value = gp('title_template', '');
				mailInputs.p_bt.value = gp('body_template', '');
				mailInputs.p_hd.value = gp('headers', '');
				mailInputs.p_sec.value = gp('secret', '');
			});
		}

		function mailSave() {
			return uci.load('udx-mail').then(function() {
				/* set() 只对已存在的 section 生效；配置被删过时补建，
				 * 否则静默丢弃写入。 */
				if (!uci.get('udx-mail', 'main'))
					uci.add('udx-mail', 'smtp', 'main');
				if (!uci.get('udx-mail', 'events'))
					uci.add('udx-mail', 'events', 'events');
				var set = function(sec, k, v) { uci.set('udx-mail', sec, k, v); };
				set('main', 'enabled', mailInputs.enabled.checked ? '1' : '0');
				set('main', 'host', mailInputs.host.value.trim());
				set('main', 'port', mailInputs.port.value.trim() || '465');
				set('main', 'secure', mailInputs.secure.value);
				set('main', 'user', mailInputs.user.value.trim());
				set('main', 'password', mailInputs.password.value);
				set('main', 'from', mailInputs.from.value.trim());
				set('main', 'to', mailInputs.to.value.trim());
				set('events', 'voice', mailInputs.voice.checked ? '1' : '0');
				set('events', 'sms', mailInputs.sms.checked ? '1' : '0');
				if (!uci.get('udx-mail', 'push'))
					uci.add('udx-mail', 'push', 'push');
				var sp = function(k, v) { uci.set('udx-mail', 'push', k, v); };
				sp('enabled', mailInputs.p_enabled.checked ? '1' : '0');
				sp('provider', mailInputs.p_provider.value);
				sp('server_url', mailInputs.p_url.value.trim());
				sp('credential', mailInputs.p_cred.value);
				sp('topic', mailInputs.p_topic.value.trim());
				sp('title_template', mailInputs.p_tt.value);
				sp('body_template', mailInputs.p_bt.value);
				sp('headers', mailInputs.p_hd.value);
				sp('secret', mailInputs.p_sec.value);
				/* 本版 LuCI 的 uci 模块只有 save()/apply()，没有 commit()。
				 * 这里只需要把改动写进 /etc/config/udx-mail —— 不需要
				 * apply()，因为 udx-mail-notify 每轮自己 uci get，
				 * apply 反而会去 reload 无关服务。 */
				return uci.save();
			}).then(function() {
				ui.addNotification(null, E('p', {},
					_('Saved. udx-mail-notify picks it up on the next poll.')), 'info');
			}).catch(function(e) {
				ui.addNotification(null, E('p', {}, _('Save failed: ') + (e && e.message ? e.message : e)), 'error');
			});
		}

		mailBox.appendChild(E('div', {class : 'cbi-section'}, [
			E('h3', {}, [ _('Mail notifications') ]),
			E('div', {class : 'cbi-value-description', style : 'margin-bottom:12px'},
				[ _('Requires the udx-mail-notify service. Incoming calls and new SMS are mailed to the address below; the browser does not need to stay open.') ]),
			mailField('enabled', _('Enable mail notification'), 'flag'),
			mailField('host', _('SMTP server'), 'text', _('e.g. smtp.qq.com / smtp.163.com / smtp.gmail.com')),
			mailField('port', _('SMTP port'), 'text', _('465 for SSL, 587 for STARTTLS')),
			mailField('secure', _('Encryption'), 'select', '', [
				[ 'ssl', 'SSL (465)' ],
				[ 'starttls', 'STARTTLS (587)' ],
				[ 'none', _('None (plain)') ]
			]),
			mailField('user', _('Account'), 'text', _('Usually the full mail address')),
			mailField('password', _('Password / app token'), 'password',
				_('QQ/163 require an app-specific token, not the login password.')),
			mailField('from', _('From address'), 'text'),
			mailField('to', _('To address'), 'text', _('Separate multiple recipients with commas.')),
			mailField('voice', _('Notify on incoming call'), 'flag'),
			mailField('sms', _('Notify on new SMS'), 'flag'),
			E('div', {style : 'margin-top:12px;display:flex;gap:8px;flex-wrap:wrap'}, [
				E('button', {
					class : 'btn cbi-button cbi-button-apply',
					click : ui.createHandlerFn(this, mailSave)
				}, [ _('Save') ]),
				E('button', {
					class : 'btn cbi-button',
					click : function() {
						return fs.exec('/etc/init.d/udx-mail-notify', [ 'enable' ])
							.then(function() { return fs.exec('/etc/init.d/udx-mail-notify', [ 'start' ]); })
							.then(function() {
								ui.addNotification(null, E('p', {}, _('Notification service enabled and started.')), 'info');
							}).catch(function(e) {
								ui.addNotification(null, E('p', {}, e && e.message ? e.message : String(e)), 'error');
							});
					}
				}, [ _('Enable and start notification service') ])
			])
		]));

		mailBox.appendChild(E('div', {class : 'cbi-section'}, [
			E('h3', {}, [ _('Push / Webhook notifications') ]),
			E('div', {class : 'cbi-value-description', style : 'margin-bottom:12px'},
				[ _('Independent of SMTP mail. Incoming calls and new SMS are pushed by udx-mail-notify to Bark, Server酱, PushDeer, PushPlus, ntfy or a custom Webhook; changes apply on the next poll without restarting. Event switches share Notify on incoming call / Notify on new SMS above.') ]),
			mailField('p_enabled', _('Enable push / webhook notification'), 'flag'),
			mailField('p_provider', _('Push provider'), 'select', '', [
				[ 'bark', 'Bark (iOS)' ],
				[ 'serverchan', _('Server酱 (ServerChan)') ],
				[ 'pushdeer', 'PushDeer' ],
				[ 'pushplus', 'PushPlus' ],
				[ 'ntfy', 'ntfy' ],
				[ 'webhook', _('Custom Webhook') ]
			]),
			mailField('p_cred', _('Credential (Device Key / SendKey / pushkey / token)'), 'password',
				_('Not needed for ntfy and custom Webhook. Stored in /etc/config/udx-mail.')),
			mailField('p_topic', _('Topic / Bark group (optional, or required for ntfy)'), 'text',
				_('For ntfy this is the topic name (e.g. sy108-sms); for Bark it is an optional group.')),
			mailField('p_url', _('Server / Webhook URL (leave blank for provider default)'), 'text',
				_('Custom Webhook must be a full http:// or https:// URL.')),
			mailField('p_tt', _('Title template (optional)'), 'text',
				_('Placeholders: {title} {body} or {{title}} {{body}}.')),
			mailField('p_bt', _('Body template (optional)'), 'text',
				_('Leave blank to use the default message text.')),
			mailField('p_hd', _('Extra HTTP headers for Webhook (one Key: Value per line)'), 'text',
				_('Only used by Custom Webhook.')),
			mailField('p_sec', _('HMAC-SHA256 secret (optional)'), 'password',
				_('Custom Webhook adds X-Webhook-Signature with the hex HMAC-SHA256 of the JSON body.')),
			E('div', {style : 'margin-top:12px'}, [
				E('button', {
					class : 'btn cbi-button cbi-button-apply',
					click : ui.createHandlerFn(this, mailSave)
				}, [ _('Save') ])
			])
		]));

		mailLoad();
		embed('mail', '_mail_box', mailBox);

		/* ---------- 加载与 ws 刷新 ---------- */

		function refreshAll() {
			return Promise.all([
				loadPage(inboxState, 'inbox', inbox, pagerInbox),
				loadPage(sentState, 'sent', sent, pagerSent)
			]);
		}
		wsState.refresh = refreshAll;
		ensureWS();
		refreshAll();

		/* 进入页面后台拉一次「设备侧（modem）存量短信」。
		 * 本页列表读的是 sms_page -> 本地存档 sms-history.json，
		 * 而新短信只在 CNMA 流程（sms_process_events）里归档 —— 刷机后、
		 * 第一条新短信到达前，本地存档永远是空的，界面就是空列表。
		 * sms_refresh 走 AT+CMGL=4 把 modem 里的短信全部归档并重写
		 * sms-status.json，才是「刷新」的真语义（后端 sms_execute 原先漏了
		 * 这个分支，会落到 Unknown SMS operation，已一并修掉）。
		 * 它可能慢（全量读取，udx.js 给 240s），所以不阻塞首屏：
		 * 先用本地存档渲染，拉完再 refreshAll 一次。
		 * 60 秒节流：反复切 tab 不必每次都跑一遍 AT+CMGL=4。 */
		if (Date.now() - lastPullAt > 60000) {
			lastPullAt = Date.now();
			udx.execute('sms_refresh', {}).then(function() {
				return refreshAll();
			}).catch(function(e) {
				/* 无 SIM / modem 未就绪 / 被其他操作占用时会失败，属正常；
				   不弹窗打断用户，列表继续显示本地存档。 */
				console.warn('sms_refresh failed:', e && e.message ? e.message : e);
			});
		}

		/* tab 标签挂 Badge（未读 / 失败）+ 点击 tab 即重新查询该文件夹 */
		return m.render().then(function(node) {
			var links = node.querySelectorAll('.cbi-tabmenu li a');
			Array.prototype.forEach.call(links, function(a) {
				var text = a.textContent;
				if (text === _('Inbox')) {
					a.addEventListener('click', function() {
						loadPage(inboxState, 'inbox', inbox, pagerInbox);
					});
					a.appendChild(badgeFor('inbox', _('Inbox')));
				}
				else if (text === _('Sent')) {
					a.addEventListener('click', function() {
						loadPage(sentState, 'sent', sent, pagerSent);
					});
					a.appendChild(badgeFor('sent', _('Sent')));
				}
			});
			return E('div', {class : 'udx-sms'}, [node]);
		});
	},
	handleSaveApply : null,
	handleSave : null,
	handleReset : null
});
