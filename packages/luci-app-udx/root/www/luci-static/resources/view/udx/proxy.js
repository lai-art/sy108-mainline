'use strict';
'require view';
'require rpc';
'require ui';
'require udx';

/* 「代理」管理页 —— 让代理内核变得可看、可切、可诊断
 *
 * 三个必须回答的问题，页面结构就是按它们排的：
 *   1. 服务在不在跑？          → 顶部状态条（进程 + 自启 + 版本 + 当前节点）
 *   2. 拉取到没有？有多少能用？→ 订阅卡片（节点数 / 已测 / 存活 / 最快延迟 / 更新时间）
 *   3. 我要换节点 / 排查问题    → 节点列表（可搜索、按延迟排序）+ 连通性对比 + 日志
 *
 * 交互上的几个决定：
 *   * 健康检查在 4G 上要几十秒，点了不阻塞，改为"进行中"态 + 按钮禁用，完成后自动刷新
 *   * 节点列表几百条，用搜索框过滤而不是分页（本地过滤更快，也不用记页码）
 *   * 直连和代理都测：只报代理成功说明不了代理有没有用，可能本来就是直连通的
 */

/* rpcd ucode 插件的对象名是 rpcd 里的对象（luci.udx.proxy），
 * 方法名就是插件 return 里的键（status / select / update …）。
 * 不要写成 udx.proxy —— ubus 里根本没有那个对象。 */
var statusRPC = rpc.declare({
	object: 'luci.udx.proxy', method: 'status', expect: { '': {} }, reject: true
});
var selectRPC = rpc.declare({
	object: 'luci.udx.proxy', method: 'select', params: [ 'name' ], expect: { '': {} }, reject: true
});
var updateRPC = rpc.declare({
	object: 'luci.udx.proxy', method: 'update', params: [ 'name' ], expect: { '': {} }, reject: true
});
var healthRPC = rpc.declare({
	object: 'luci.udx.proxy', method: 'healthcheck', params: [ 'name' ], expect: { '': {} }, reject: true
});
var serviceRPC = rpc.declare({
	object: 'luci.udx.proxy', method: 'service', params: [ 'action' ], expect: { '': {} }, reject: true
});
var logsRPC = rpc.declare({
	object: 'luci.udx.proxy', method: 'logs', params: [ 'lines' ], expect: { '': {} }, reject: true
});
var testRPC = rpc.declare({
	object: 'luci.udx.proxy', method: 'test', expect: { '': {} }, reject: true
});
var addRPC = rpc.declare({
	object: 'luci.udx.proxy', method: 'add',
	params: [ 'name', 'url', 'interval', 'enabled' ], expect: { '': {} }, reject: true
});
var delRPC = rpc.declare({
	object: 'luci.udx.proxy', method: 'del', params: [ 'name' ], expect: { '': {} }, reject: true
});
var toggleRPC = rpc.declare({
	object: 'luci.udx.proxy', method: 'toggle',
	params: [ 'name', 'enabled' ], expect: { '': {} }, reject: true
});

/* ---------- 增强功能：状态 / 模式 / 分流规则 / DNS ---------- */
var statRPC = rpc.declare({
	object: 'luci.udx.proxy', method: 'stat', expect: { '': {} }, reject: true
});
var modeRPC = rpc.declare({
	object: 'luci.udx.proxy', method: 'mode', params: [ 'mode' ], expect: { '': {} }, reject: true
});
var settingsRPC = rpc.declare({
	object: 'luci.udx.proxy', method: 'settings', expect: { '': {} }, reject: true
});
var settingsSetRPC = rpc.declare({
	object: 'luci.udx.proxy', method: 'settings_set',
	params: [ 'mode', 'redir_port', 'dns_enable', 'dns_mode',
		'dns_nameserver', 'dns_fallback', 'dns_redirect' ],
	expect: { '': {} }, reject: true
});
var rulesRPC = rpc.declare({
	object: 'luci.udx.proxy', method: 'rules', expect: { '': {} }, reject: true
});
var ruleAddRPC = rpc.declare({
	object: 'luci.udx.proxy', method: 'rule_add',
	params: [ 'type', 'value', 'target' ], expect: { '': {} }, reject: true
});
var ruleDelRPC = rpc.declare({
	object: 'luci.udx.proxy', method: 'rule_del', params: [ 'id' ], expect: { '': {} }, reject: true
});
var ruleToggleRPC = rpc.declare({
	object: 'luci.udx.proxy', method: 'rule_toggle',
	params: [ 'id', 'enabled' ], expect: { '': {} }, reject: true
});
var ruleImportRPC = rpc.declare({
	object: 'luci.udx.proxy', method: 'rule_import', params: [ 'text' ], expect: { '': {} }, reject: true
});
var ruleExportRPC = rpc.declare({
	object: 'luci.udx.proxy', method: 'rule_export', expect: { '': {} }, reject: true
});

var POLL_MS = 15000;
/* 实时速率的刷新节拍。/connections 要带上全部连接详情（几十 KB），
 * 4 秒一次在 203MB 的机器上是能接受的折中；再快就该上游削减开销了。 */
var STAT_MS = 4000;

/* 延迟分档上色：绿 < 400ms，黄 < 900ms，其余红。
 * 阈值按 4G 链路定 —— 有线宽带的"慢"在 4G 上已经算快了。 */
function delayClass(ms) {
	if (!(ms > 0)) return 'udx-lat-none';
	if (ms < 400) return 'udx-lat-good';
	if (ms < 900) return 'udx-lat-mid';
	return 'udx-lat-bad';
}

function fmtTime(t) {
	if (!t) return '—';
	/* mihomo 给的 updatedAt 是 RFC3339，取到分钟就够 */
	var m = String(t).match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/);
	if (!m) return String(t);
	return m[2] + '-' + m[3] + ' ' + m[4] + ':' + m[5];
}

/* 字节速率。4G 链路上大部分时间在 KB/s 量级，MB/s 给两位小数才看得出变化。 */
function fmtRate(bps) {
	if (!(bps > 0)) return '0 B/s';
	if (bps < 1024) return Math.round(bps) + ' B/s';
	if (bps < 1048576) return (bps / 1024).toFixed(1) + ' KB/s';
	return (bps / 1048576).toFixed(2) + ' MB/s';
}

return view.extend({
	load: function () {
		/* 四份数据一起取：状态、设置、自定义规则、实时统计。
		 * 用 Promise.all 而不是串行，页面打开时少等三个来回。 */
		return Promise.all([
			statusRPC().catch(function () { return { running: false }; }),
			settingsRPC().catch(function () { return { ok: false, settings: {} }; }),
			rulesRPC().catch(function () { return { ok: false, rules: [] }; }),
			statRPC().catch(function () { return { ok: false }; })
		]).then(function (r) {
			return { status: r[0], settings: r[1], rules: r[2], stat: r[3] };
		});
	},

	render: function (data) {
		udx.injectStyles();
		data = data || {};
		this.st = data.status || {};
		this.settings = (data.settings && data.settings.settings) || {};
		this.ruleList = (data.rules && data.rules.rules) || [];
		this.lastStat = data.stat || null;
		this.dnsMode = this.settings.dns_mode || 'normal';
		this.filter = '';
		this.busy = false;
		this.testRows = null;

		var self = this;

		/* ---------- 顶部状态条 ---------- */
		this.nodeRunning = E('span', { 'class': 'udx-pill' }, '—');
		this.nodeNow = E('span', { 'class': 'udx-proxy-now' }, '—');
		this.nodeVer = E('span', { 'class': 'udx-proxy-dim' }, '—');

		/* 分流模式三键：rule / global / direct。
		 * 和下面「节点选择」的自动/手动不是一回事 —— 那个是选哪个节点出，
		 * 这个是决定要不要按规则分流。放状态条里是因为它一改就影响全机。 */
		this.btnModeRule = E('button', {
			'class': 'btn cbi-button udx-proxy-mode',
			'click': function () { self.doMode('rule'); }
		}, '规则');
		this.btnModeGlobal = E('button', {
			'class': 'btn cbi-button udx-proxy-mode',
			'click': function () { self.doMode('global'); }
		}, '全局');
		this.btnModeDirect = E('button', {
			'class': 'btn cbi-button udx-proxy-mode',
			'click': function () { self.doMode('direct'); }
		}, '直连');

		var modeBtns = E('div', {
			'class': 'udx-proxy-mode-row',
			'style': 'margin-left:0'
		}, [
			this.btnModeRule, this.btnModeGlobal, this.btnModeDirect
		]);

		/* 实时速率由前端差分算：后端只给累计值。 */
		this.nodeLive = E('span', { 'class': 'udx-proxy-dim' }, '—');

		var btnRestart = E('button', {
			'class': 'btn cbi-button cbi-button-action',
			'click': function () { self.doService('restart'); }
		}, '重启内核');

		var btnToggle = E('button', {
			'class': 'btn cbi-button',
			'click': function () {
				self.doService(self.st.running ? 'stop' : 'start');
			}
		}, '启动/停止');

		var statusCard = E('div', { 'class': 'udx-card udx-proxy-status' }, [
			E('div', { 'class': 'udx-card-h' }, '代理内核'),
			E('div', { 'class': 'udx-frame udx-proxy-status-in' }, [
				E('div', { 'class': 'udx-proxy-row' }, [
					E('span', { 'class': 'udx-proxy-k' }, '运行状态'),
					this.nodeRunning
				]),
				E('div', { 'class': 'udx-proxy-row' }, [
					E('span', { 'class': 'udx-proxy-k' }, '当前节点'),
					this.nodeNow
				]),
				E('div', { 'class': 'udx-proxy-row' }, [
					E('span', { 'class': 'udx-proxy-k' }, '内核版本'),
					this.nodeVer
				]),
				E('div', { 'class': 'udx-proxy-row' }, [
					E('span', { 'class': 'udx-proxy-k' }, '分流模式'),
					modeBtns
				]),
				E('div', { 'class': 'udx-proxy-row' }, [
					E('span', { 'class': 'udx-proxy-k' }, '实时'),
					this.nodeLive
				]),
				E('div', { 'class': 'udx-proxy-row udx-proxy-actions' }, [
					btnToggle, btnRestart
				])
			])
		]);

		/* ---------- 订阅卡片 ---------- */
		this.nodeSources = E('div', { 'class': 'udx-proxy-sources' });
		this.nodeProviders = E('div', { 'class': 'udx-proxy-providers' });

		var btnUpdate = E('button', {
			'class': 'btn cbi-button cbi-button-action',
			'click': function () { self.doUpdate(''); }
		}, '立即更新订阅');

		var btnHealth = E('button', {
			'class': 'btn cbi-button',
			'click': function () { self.doHealth(''); }
		}, '全量测速');

		var btnAdd = E('button', {
			'class': 'btn cbi-button cbi-button-action',
			'click': function () { self.doAdd(); }
		}, '添加订阅源');

		this.nodeHealthHint = E('span', { 'class': 'udx-proxy-dim' }, '');

		var providerCard = E('div', { 'class': 'udx-card' }, [
			E('div', { 'class': 'udx-card-h' }, '订阅来源'),
			E('div', { 'class': 'udx-frame udx-proxy-prov-wrap' }, [
				this.nodeSources,
				this.nodeProviders,
				E('div', { 'class': 'udx-proxy-actions-row' }, [
					btnUpdate, btnHealth, btnAdd, this.nodeHealthHint
				])
			])
		]);

		/* ---------- 节点选择 ---------- */
		this.inputSearch = E('input', {
			'class': 'cbi-input-text udx-proxy-search',
			'placeholder': '搜索节点（国家 / 类型 / 延迟）',
			'input': function (ev) {
				self.filter = ev.target.value.toLowerCase();
				self.renderNodes();
			}
		});

		this.nodeNodeList = E('div', { 'class': 'udx-proxy-nodes' });

		this.nodeCount = E('span', { 'class': 'udx-proxy-dim' }, '');

		/* 自动 / 手动 模式切换：
		 * 自动 = 自动选择组（url-test 自动挑延迟最低节点）
		 * 手动 = 手动选择组（用户自己点节点，不自动切换）
		 * 两者都是 PROXY 组的子组，切换就是改 PROXY 当前选中的目标。 */
		this.nodeModeAuto = E('button', {
			'class': 'btn cbi-button udx-proxy-mode',
			'click': function () { self.doSelect('自动选择'); }
		}, '自动');
		this.nodeModeManual = E('button', {
			'class': 'btn cbi-button udx-proxy-mode',
			'click': function () { self.doSelect('手动选择'); }
		}, '手动');

		var nodeCard = E('div', { 'class': 'udx-card' }, [
			E('div', { 'class': 'udx-card-h' }, [
				E('span', {}, '节点选择'),
				E('div', { 'class': 'udx-proxy-mode-row' }, [
					this.nodeModeAuto, this.nodeModeManual, this.nodeCount
				])
			]),
			E('div', { 'class': 'udx-frame udx-proxy-node-wrap' }, [
				this.inputSearch,
				this.nodeNodeList
			])
		]);

		/* ---------- 连通性对比 ---------- */
		this.nodeTest = E('div', { 'class': 'udx-proxy-test' }, [
			E('div', { 'class': 'udx-proxy-dim' }, '点「测试连通性」对比直连与代理的实际表现')
		]);

		var btnTest = E('button', {
			'class': 'btn cbi-button cbi-button-action',
			'click': function () { self.doTest(); }
		}, '测试连通性');

		var testCard = E('div', { 'class': 'udx-card' }, [
			E('div', { 'class': 'udx-card-h' }, '连通性'),
			E('div', { 'class': 'udx-frame udx-proxy-test-wrap' }, [
				this.nodeTest,
				E('div', { 'class': 'udx-proxy-actions-row' }, [ btnTest ])
			])
		]);

		/* ---------- 日志 ---------- */
		this.nodeLogs = E('pre', { 'class': 'udx-proxy-logs' }, '（加载中）');

		var btnLogs = E('button', {
			'class': 'btn cbi-button',
			'click': function () { self.doLogs(); }
		}, '刷新日志');

		var logCard = E('div', { 'class': 'udx-card' }, [
			E('div', { 'class': 'udx-card-h' }, '运行日志'),
			E('div', { 'class': 'udx-frame udx-proxy-log-wrap' }, [
				this.nodeLogs,
				E('div', { 'class': 'udx-proxy-actions-row' }, [ btnLogs ])
			])
		]);

		/* ---------- 分流规则 ---------- */
		/* 自定义规则排在内置的国内直连表之前，所以这里加一条
		 * 「DOMAIN-SUFFIX,openai.com,PROXY」能覆盖掉 3328 条里的判定。 */
		this.nodeRules = E('div', { 'class': 'udx-proxy-nodes' });

		var btnRuleAdd = E('button', {
			'class': 'btn cbi-button cbi-button-action',
			'click': function () { self.doRuleAdd(); }
		}, '添加规则');

		var btnRuleImp = E('button', {
			'class': 'btn cbi-button',
			'click': function () { self.doRuleImport(); }
		}, '批量导入');

		var btnRuleExp = E('button', {
			'class': 'btn cbi-button',
			'click': function () { self.doRuleExport(); }
		}, '导出');

		var ruleCard = E('div', { 'class': 'udx-card' }, [
			E('div', { 'class': 'udx-card-h' }, [
				E('span', {}, '分流规则'),
				E('span', { 'class': 'udx-proxy-dim' }, '自定义优先于国内直连表')
			]),
			E('div', { 'class': 'udx-frame udx-proxy-node-wrap' }, [
				this.nodeRules,
				E('div', { 'class': 'udx-proxy-actions-row' }, [
					btnRuleAdd, btnRuleImp, btnRuleExp
				])
			])
		]);

		/* ---------- DNS 与端口 ---------- */
		this.btnDnsNormal = E('button', {
			'class': 'btn cbi-button udx-proxy-mode',
			'click': function () { self.setDnsMode('normal'); }
		}, '普通');
		this.btnDnsFake = E('button', {
			'class': 'btn cbi-button udx-proxy-mode',
			'click': function () { self.setDnsMode('fake-ip'); }
		}, 'fake-ip');

		this.inputNs = E('input', {
			'class': 'cbi-input-text',
			'style': 'flex:1 1 auto;min-width:0',
			'value': this.settings.dns_nameserver || ''
		});
		this.inputFb = E('input', {
			'class': 'cbi-input-text',
			'style': 'flex:1 1 auto;min-width:0',
			'value': this.settings.dns_fallback || ''
		});
		this.inputRedir = E('input', {
			'class': 'cbi-input-text',
			'style': 'flex:0 0 90px',
			'type': 'number',
			'value': this.settings.redir_port || '7892'
		});
		this.chkRedirect = E('input', {
			'type': 'checkbox',
			'checked': (this.settings.dns_redirect || '0') == '1'
		});

		this.nodeDnsHint = E('div', { 'class': 'udx-proxy-dim', 'style': 'padding-top:6px' }, '');

		var btnDnsSave = E('button', {
			'class': 'btn cbi-button cbi-button-action',
			'click': function () { self.doSaveSettings(); }
		}, '保存并重启内核');

		var dnsCard = E('div', { 'class': 'udx-card' }, [
			E('div', { 'class': 'udx-card-h' }, [
				E('span', {}, 'DNS 与端口'),
				E('span', { 'class': 'udx-proxy-dim' }, '改完需要重启内核')
			]),
			E('div', { 'class': 'udx-frame' }, [
				E('div', { 'class': 'udx-proxy-row' }, [
					E('span', { 'class': 'udx-proxy-k' }, '解析模式'),
					E('div', { 'class': 'udx-proxy-mode-row', 'style': 'margin-left:0' }, [
						this.btnDnsNormal, this.btnDnsFake
					])
				]),
				E('div', { 'class': 'udx-proxy-row' }, [
					E('span', { 'class': 'udx-proxy-k' }, 'DNS 服务器'),
					this.inputNs
				]),
				E('div', { 'class': 'udx-proxy-row' }, [
					E('span', { 'class': 'udx-proxy-k' }, '国外 fallback'),
					this.inputFb
				]),
				E('div', { 'class': 'udx-proxy-row' }, [
					E('span', { 'class': 'udx-proxy-k' }, '接管局域网'),
					E('label', { 'style': 'display:flex;align-items:center;gap:6px;font-size:12px' }, [
						this.chkRedirect,
						E('span', {}, '把 dnsmasq 上游指向 mihomo（fake-ip 必须开）')
					])
				]),
				E('div', { 'class': 'udx-proxy-row' }, [
					E('span', { 'class': 'udx-proxy-k' }, '透明代理端口'),
					this.inputRedir,
					E('span', { 'class': 'udx-proxy-dim' }, '0 = 关闭透明代理')
				]),
				this.nodeDnsHint,
				E('div', { 'class': 'udx-proxy-actions-row' }, [ btnDnsSave ])
			])
		]);

		this.apply(this.st);
		this.applyRules();
		this.applySettings(this.settings);
		this.applyStat(this.lastStat);
		this.doLogs();

		/* 轮询：只刷状态和节点，不重画整页（否则搜索框会失焦）。
		 * 实时速率单独一个更短的节拍 —— 15 秒一次的话数字基本不动。 */
		this.timer = setInterval(function () { self.refresh(); }, POLL_MS);
		this.statTimer = setInterval(function () { self.refreshStat(); }, STAT_MS);

		return E('div', { 'class': 'udx-page udx-proxy-page' }, [
			E('div', { 'class': 'udx-proxy-grid' }, [
				statusCard, providerCard
			]),
			nodeCard,
			ruleCard,
			dnsCard,
			testCard,
			logCard
		]);
	},

	/* 把一次 status 结果铺到界面上。抽成独立函数是因为
	 * 首次渲染和轮询都要用，逻辑必须完全一致。 */
	apply: function (st) {
		this.st = st || {};

		var running = !!this.st.running;
		var enabled = !!this.st.enabled;

		this.nodeRunning.textContent = '';
		this.nodeRunning.appendChild(E('span', {
			'class': 'udx-dot ' + (running ? 'udx-dot-on' : 'udx-dot-off')
		}));
		this.nodeRunning.appendChild(E('span', {}, running ? '运行中' : '已停止'));
		if (!enabled)
			this.nodeRunning.appendChild(E('span', { 'class': 'udx-proxy-dim' }, ' · 未设为开机自启'));

		this.nodeNow.textContent = this.st.now || '—';
		this.nodeVer.textContent = this.st.version || '—';

		/* 自动/手动高亮：当前选中的是「自动选择」还是「手动选择」子组 */
		var now = this.st.now || '';
		this.nodeModeAuto.className = 'btn cbi-button udx-proxy-mode' +
			(now == '自动选择' ? ' cbi-button-action udx-proxy-mode-on' : '');
		this.nodeModeManual.className = 'btn cbi-button udx-proxy-mode' +
			(now == '手动选择' ? ' cbi-button-action udx-proxy-mode-on' : '');

		/* 订阅卡片：上方是 uci 里的源列表（可增删启停），
		 * 下方是内核实际拉取到的统计。两层分开，禁用的源在内核里
		 * 不会出现，但界面上仍能看到它、能重新启用。 */
		this.nodeSources.textContent = '';
		var srcs = this.st.sources || [];
		for (var s = 0; s < srcs.length; s++)
			this.nodeSources.appendChild(this.sourceRow(srcs[s]));

		this.nodeProviders.textContent = '';
		var provs = this.st.providers || [];

		if (provs.length == 0) {
			this.nodeProviders.appendChild(E('div', { 'class': 'udx-proxy-dim' },
				running ? '暂无订阅数据（可能还在拉取）' : '内核未运行'));
		} else {
			for (var i = 0; i < provs.length; i++)
				this.nodeProviders.appendChild(this.providerRow(provs[i]));
		}

		this.renderNodes();
	},

	/* ---------- 实时统计 ----------
	 * 速率是前端差分的：后端只回累计字节数，两次采样差 / 时间才是速率。
	 * 让后端算要么得跨请求记住上一次采样（进程重启就丢），要么得自己起定时器，
	 * 都不如这里简单。第一次采样只记基准，不显示数字（否则第一屏是 0）。 */
	applyStat: function (s) {
		if (!s || !s.ok) {
			this.nodeLive.textContent = '—';
			return;
		}

		var t = Date.now();
		var up = +s.up || 0;
		var down = +s.down || 0;
		var parts = [];

		if (this.lastStat && this.lastStat.t) {
			var dt = (t - this.lastStat.t) / 1000;
			var dd = down - this.lastStat.down;
			var du = up - this.lastStat.up;
			/* 计数器重置（内核重启）时差值为负，这一轮不显示，只把基准更新掉 */
			if (dt >= 1 && dd >= 0 && du >= 0)
				parts.push('↓' + fmtRate(dd / dt) + '  ↑' + fmtRate(du / dt));
		}

		parts.push((s.conns || 0) + ' 连接');
		if (s.delay > 0) parts.push(s.delay + 'ms');
		if (s.mem > 0) parts.push(s.mem + ' MB');

		this.nodeLive.textContent = parts.join(' · ');

		/* 模式高亮：以内核实际回报的 mode 为准，不是以我们点过的为准 */
		var m = s.mode || '';
		this.btnModeRule.className = 'btn cbi-button udx-proxy-mode' +
			(m == 'rule' ? ' cbi-button-action udx-proxy-mode-on' : '');
		this.btnModeGlobal.className = 'btn cbi-button udx-proxy-mode' +
			(m == 'global' ? ' cbi-button-action udx-proxy-mode-on' : '');
		this.btnModeDirect.className = 'btn cbi-button udx-proxy-mode' +
			(m == 'direct' ? ' cbi-button-action udx-proxy-mode-on' : '');

		this.lastStat = { t: t, up: up, down: down };
	},

	refreshStat: function () {
		var self = this;
		statRPC().then(function (s) { self.applyStat(s); })
			.catch(function () { /* 轮询失败静默 */ });
	},

	/* ---------- 分流规则 ---------- */
	applyRules: function () {
		this.nodeRules.textContent = '';

		if (!this.ruleList || this.ruleList.length == 0) {
			this.nodeRules.appendChild(E('div', { 'class': 'udx-proxy-dim' },
				'还没有自定义规则。默认是国内域名直连、其余走代理；这里加的是例外，' +
				'比如让某个国内 CDN 也走代理，或让某个国外站点直连。'));
			return;
		}

		for (var i = 0; i < this.ruleList.length; i++)
			this.nodeRules.appendChild(this.ruleRow(this.ruleList[i]));
	},

	ruleRow: function (r) {
		var self = this;
		var dim = r.enabled ? '1' : '0.45';

		var btnToggle = E('button', {
			'class': 'btn cbi-button cbi-button-neutral udx-proxy-mini',
			'click': function () { self.doRuleToggle(r.id, !r.enabled); }
		}, r.enabled ? '禁用' : '启用');

		var btnDel = E('button', {
			'class': 'btn cbi-button cbi-button-remove udx-proxy-mini',
			'click': function () { self.doRuleDel(r); }
		}, '删除');

		return E('div', { 'class': 'udx-proxy-prov' }, [
			E('span', {
				'class': 'udx-proxy-prov-name',
				'style': 'flex:0 0 auto;font-size:11px;letter-spacing:.02em;opacity:' + dim
			}, r.type),
			E('span', { 'class': 'udx-proxy-prov-stats', 'style': 'opacity:' + dim }, [
				E('span', { 'style': 'font-weight:600;word-break:break-all' }, r.value),
				E('span', {}, '→ ' + r.target)
			]),
			btnToggle, btnDel
		]);
	},

	refreshRules: function () {
		var self = this;
		rulesRPC().then(function (r) {
			if (r && r.ok) {
				self.ruleList = r.rules || [];
				self.applyRules();
			}
		}).catch(function () { /* 忽略 */ });
	},

	doRuleToggle: function (id, enabled) {
		var self = this;
		this.busy = true;
		ruleToggleRPC(id, enabled ? '1' : '0').then(function (r) {
			self.busy = false;
			if (!r || !r.ok) {
				ui.addNotification(null, E('p', {}, '操作失败：' + ((r && r.error) || '未知错误')), 'error');
				return;
			}
			self.refreshRules();
		}).catch(function (e) {
			self.busy = false;
			ui.addNotification(null, E('p', {}, '操作失败：' + e), 'error');
		});
	},

	doRuleDel: function (r) {
		var self = this;
		var body = [
			E('p', {}, '删除规则 ' + r.type + ',' + r.value + ',' + r.target + '？'),
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'btn', 'click': ui.hideModal }, '取消'),
				E('button', {
					'class': 'btn cbi-button cbi-button-negative',
					'click': function () {
						ui.hideModal();
						ruleDelRPC(r.id).then(function (x) {
							if (!x || !x.ok) {
								ui.addNotification(null, E('p', {}, '删除失败：' + ((x && x.error) || '未知错误')), 'error');
								return;
							}
							self.refreshRules();
						}).catch(function (e) {
							ui.addNotification(null, E('p', {}, '删除失败：' + e), 'error');
						});
					}
				}, '删除')
			])
		];
		ui.showModal('删除规则', body);
	},

	doRuleAdd: function () {
		var self = this;

		var selType = E('select', { 'class': 'cbi-input-select' }, [
			E('option', { 'value': 'DOMAIN-SUFFIX' }, '域名后缀　DOMAIN-SUFFIX'),
			E('option', { 'value': 'DOMAIN' }, '完整域名　DOMAIN'),
			E('option', { 'value': 'DOMAIN-KEYWORD' }, '域名关键字　DOMAIN-KEYWORD'),
			E('option', { 'value': 'IP-CIDR' }, 'IP 段　IP-CIDR'),
			E('option', { 'value': 'GEOIP' }, '国家　GEOIP')
		]);

		var inpValue = E('input', {
			'class': 'cbi-input-text',
			'placeholder': '例：openai.com'
		});

		var selTarget = E('select', { 'class': 'cbi-input-select' }, [
			E('option', { 'value': 'PROXY' }, '走代理　PROXY'),
			E('option', { 'value': 'DIRECT' }, '直连　DIRECT'),
			E('option', { 'value': 'REJECT' }, '拦截　REJECT'),
			E('option', { 'value': '自动选择' }, '自动选择最快节点')
		]);

		var errNode = E('div', { 'style': 'color:#dc2626;font-size:12px' }, '');

		var field = function (title, node) {
			return E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, title),
				E('div', { 'class': 'cbi-value-field' }, [node])
			]);
		};

		var submit = function () {
			errNode.textContent = '';
			ruleAddRPC(selType.value, inpValue.value.trim(), selTarget.value)
				.then(function (r) {
					if (!r || !r.ok) {
						errNode.textContent = (r && r.error) || '添加失败';
						return;
					}
					ui.hideModal();
					self.refreshRules();
				}).catch(function (e) {
					errNode.textContent = '' + e;
				});
		};

		ui.showModal('添加分流规则', [
			field('类型', selType),
			field('内容', inpValue),
			field('目标', selTarget),
			errNode,
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'btn', 'click': ui.hideModal }, '取消'),
				E('button', { 'class': 'btn cbi-button cbi-button-positive', 'click': submit }, '添加')
			])
		]);
	},

	doRuleImport: function () {
		var self = this;

		var ta = E('textarea', {
			'class': 'cbi-input-textarea',
			'style': 'width:100%;height:180px;font-family:monospace',
			'placeholder': '每行一条：类型,内容,目标\n例：\nDOMAIN-SUFFIX,openai.com,PROXY\nDOMAIN-KEYWORD,netflix,DIRECT\nIP-CIDR,8.8.8.8/32,PROXY'
		});

		var errNode = E('div', { 'style': 'color:#dc2626;font-size:12px' }, '');

		ui.showModal('批量导入分流规则', [
			E('p', { 'class': 'udx-proxy-dim' },
				'每行一条，格式 类型,内容,目标；# 开头的行会跳过。' +
				'目标只能是 DIRECT / PROXY / REJECT / 自动选择 / 手动选择。'),
			ta,
			errNode,
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'btn', 'click': ui.hideModal }, '取消'),
				E('button', {
					'class': 'btn cbi-button cbi-button-positive',
					'click': function () {
						errNode.textContent = '';
						ruleImportRPC(ta.value).then(function (r) {
							if (!r || !r.ok) {
								errNode.textContent = (r && r.error) || '导入失败';
								return;
							}
							ui.hideModal();
							var msg = '已导入 ' + r.added + ' 条';
							if (r.bad && r.bad.length)
								msg += '，' + r.bad.length + ' 条被跳过：' + r.bad.slice(0, 3).join('；');
							ui.addNotification(null, E('p', {}, msg), 'info');
							self.refreshRules();
						}).catch(function (e) {
							errNode.textContent = '' + e;
						});
					}
				}, '导入')
			])
		]);
	},

	doRuleExport: function () {
		ruleExportRPC().then(function (r) {
			var txt = (r && r.ok) ? (r.text || '') : '（读取失败）';

			var ta = E('textarea', {
				'class': 'cbi-input-textarea',
				'style': 'width:100%;height:200px;font-family:monospace',
				'readonly': 'readonly'
			});
			ta.value = txt || '（没有启用的自定义规则）';

			ui.showModal('导出分流规则', [
				E('p', { 'class': 'udx-proxy-dim' }, '复制下面的文本即可备份，或在别的设备上批量导入。'),
				ta,
				E('div', { 'class': 'right' }, [
					E('button', { 'class': 'btn', 'click': ui.hideModal }, '关闭')
				])
			]);
		}).catch(function () {
			ui.addNotification(null, E('p', {}, '导出失败'), 'error');
		});
	},

	/* ---------- DNS 与端口 ---------- */
	setDnsMode: function (m, silent) {
		this.dnsMode = m;

		var on = 'btn cbi-button udx-proxy-mode cbi-button-action udx-proxy-mode-on';
		var off = 'btn cbi-button udx-proxy-mode';
		this.btnDnsNormal.className = (m == 'normal') ? on : off;
		this.btnDnsFake.className = (m == 'fake-ip') ? on : off;

		/* fake-ip 必须配合接管：不接管的话客户端拿到的 198.18.x.x 根本不会
		 * 进内核，表现是"所有网站都打不开"。这里直接帮用户勾上。 */
		if (!silent && m == 'fake-ip' && !this.chkRedirect.checked) {
			this.chkRedirect.checked = true;
			this.nodeDnsHint.textContent = 'fake-ip 需要接管 DNS，已自动勾选';
		}
	},

	applySettings: function (s) {
		s = s || {};
		this.inputNs.value = s.dns_nameserver || '';
		this.inputFb.value = s.dns_fallback || '';
		this.inputRedir.value = s.redir_port || '7892';
		this.chkRedirect.checked = (s.dns_redirect || '0') == '1';

		this.setDnsMode(s.dns_mode || 'normal', true);

		if (s.dns_active)
			this.nodeDnsHint.textContent =
				'局域网 DNS 已由 mihomo 接管（dnsmasq → 127.0.0.1#1053）';
		else if ((s.dns_redirect || '0') == '1' || (s.dns_mode == 'fake-ip'))
			this.nodeDnsHint.textContent =
				'设置要求接管，但当前没生效 —— 通常是内核没运行';
		else
			this.nodeDnsHint.textContent =
				'未接管：局域网设备仍用原有 DNS，fake-ip 不会生效';
	},

	doSaveSettings: function () {
		var self = this;
		this.busy = true;
		ui.showModal(null, [ E('p', { 'class': 'spinning' }, '正在应用并重启内核（约 5 秒）…') ]);

		settingsSetRPC(
			'',                                   /* mode 由状态条三键单独管 */
			this.inputRedir.value.trim(),
			'1',
			this.dnsMode,
			this.inputNs.value.trim(),
			this.inputFb.value.trim(),
			this.chkRedirect.checked ? '1' : '0'
		).then(function (r) {
			ui.hideModal();
			self.busy = false;

			if (!r || !r.ok) {
				ui.addNotification(null, E('p', {},
					'保存失败：' + ((r && r.error) || '未知错误')), 'error');
				return;
			}

			ui.addNotification(null, E('p', {}, '已应用，内核正在重启'), 'info');
			setTimeout(function () { self.refresh(); self.refreshStat(); }, 6000);
		}).catch(function (e) {
			ui.hideModal();
			self.busy = false;
			ui.addNotification(null, E('p', {}, '保存失败：' + e), 'error');
		});
	},

	doMode: function (m) {
		var self = this;
		if (this.busy) return;
		this.busy = true;

		modeRPC(m).then(function (r) {
			self.busy = false;
			if (!r || !r.ok) {
				ui.addNotification(null, E('p', {},
					'切换失败：' + ((r && r.error) || '未知错误')), 'error');
				return;
			}
			/* 热切换不重启进程，状态立刻就能读回来 */
			self.refreshStat();
		}).catch(function (e) {
			self.busy = false;
			ui.addNotification(null, E('p', {}, '切换失败：' + e), 'error');
		});
	},

	/* uci 里的一个订阅源行：名称、URL、启用开关、删除 */
	sourceRow: function (s) {
		var self = this;

		var btnToggle = E('button', {
			'class': 'btn cbi-button cbi-button-neutral udx-proxy-mini',
			'click': function () { self.doToggle(s.name, !s.enabled); }
		}, s.enabled ? '禁用' : '启用');

		var btnDel = E('button', {
			'class': 'btn cbi-button cbi-button-remove udx-proxy-mini',
			'click': function () { self.doDel(s.name); }
		}, '删除');

		return E('div', { 'class': 'udx-proxy-src' + (s.enabled ? '' : ' udx-proxy-src-off') }, [
			E('div', { 'class': 'udx-proxy-src-top' }, [
				E('span', { 'class': 'udx-proxy-src-name' }, s.name),
				E('span', { 'class': 'udx-proxy-src-state ' + (s.enabled ? 'udx-lat-good' : 'udx-lat-none') },
					s.enabled ? '已启用' : '已禁用')
			]),
			E('div', { 'class': 'udx-proxy-src-url', 'title': s.url }, s.url),
			E('div', { 'class': 'udx-proxy-src-actions' }, [ btnToggle, btnDel ])
		]);
	},

	providerRow: function (p) {
		var self = this;

		/* 存活率：以"测过的"为分母，不是总数。
		 * 用总数做分母会让尚未测速的节点看起来像坏了。 */
		var basis = p.probed > 0 ? p.probed : 0;
		var rate = basis > 0 ? Math.round(p.alive * 100 / basis) : null;

		var btn = E('button', {
			'class': 'btn cbi-button cbi-button-neutral udx-proxy-mini',
			'click': function () { self.doUpdate(p.name); }
		}, '更新');

		return E('div', { 'class': 'udx-proxy-prov' }, [
			E('div', { 'class': 'udx-proxy-prov-name' }, p.name),
			E('div', { 'class': 'udx-proxy-prov-stats' }, [
				E('span', {}, '节点 ' + p.total),
				E('span', {}, '已测 ' + p.probed),
				E('span', { 'class': p.alive > 0 ? 'udx-lat-good' : 'udx-lat-bad' },
					'可用 ' + p.alive + (rate != null ? '（' + rate + '%）' : '')),
				E('span', {}, '最快 ' + (p.fastest != null ? p.fastest + 'ms' : '—')),
				E('span', { 'class': 'udx-proxy-dim' }, '更新于 ' + fmtTime(p.updated))
			]),
			btn
		]);
	},

	renderNodes: function () {
		if (!this.nodeNodeList) return;

		var all = this.st.nodes || [];
		var f = this.filter || '';
		var shown = f ? all.filter(function (n) {
			return n.name.toLowerCase().indexOf(f) >= 0 ||
				String(n.type).toLowerCase().indexOf(f) >= 0 ||
				String(n.delay).indexOf(f) >= 0;
		}) : all;

		this.nodeCount.textContent = '';
		this.nodeCount.appendChild(E('span', { 'class': 'udx-proxy-dim' },
			'可用 ' + (this.st.alive || 0) + ' / 共 ' + (this.st.total || 0) +
			(f ? '，筛选出 ' + shown.length : '')));

		this.nodeNodeList.textContent = '';

		if (shown.length == 0) {
			this.nodeNodeList.appendChild(E('div', { 'class': 'udx-proxy-dim' },
				all.length ? '没有匹配的节点' : '暂无节点'));
			return;
		}

		/* 只渲染前 200 条：几百个 DOM 节点会让低端手机上的 LuCI 明显卡顿，
		 * 而实际使用中没人会翻到第 300 个节点，需要就靠搜索。 */
		var limit = Math.min(shown.length, 200);
		var self = this;
		var now = this.st.now;

		for (var i = 0; i < limit; i++) {
			(function (n) {
				var isNow = (n.name === now);

				var row = E('div', {
					'class': 'udx-proxy-node' + (isNow ? ' udx-proxy-node-active' : ''),
					'click': function () {
						if (isNow) return;
						self.doSelect(n.name);
					},
					'title': n.name + ' · ' + n.type + (n.alive ? '' : ' · 未测通')
				}, [
					E('span', { 'class': 'udx-proxy-node-mark' }, isNow ? '●' : ''),
					E('span', { 'class': 'udx-proxy-node-name' }, n.name),
					E('span', { 'class': 'udx-proxy-node-type' }, n.type || ''),
					E('span', { 'class': 'udx-proxy-node-lat ' + delayClass(n.delay) },
						n.alive ? n.delay + 'ms' : (n.delay > 0 ? n.delay + 'ms' : '—'))
				]);

				self.nodeNodeList.appendChild(row);
			})(shown[i]);
		}

		if (shown.length > limit) {
			this.nodeNodeList.appendChild(E('div', { 'class': 'udx-proxy-dim udx-proxy-more' },
				'另有 ' + (shown.length - limit) + ' 个节点未显示，用搜索缩小范围'));
		}
	},

	refresh: function () {
		if (this.busy) return;
		var self = this;
		statusRPC().then(function (st) { self.apply(st); })
			.catch(function () { /* 轮询失败静默，不打断用户操作 */ });
	},

	/* 离开页面必须清定时器：否则切到别的页还在每 4 秒打一次 ubus + 拉一次
	 * connections，小设备上白耗 CPU（而且回调里用的 DOM 已经不在文档里）。 */
	destroy: function () {
		if (this.timer) clearInterval(this.timer);
		if (this.statTimer) clearInterval(this.statTimer);
		if (this.healthTimer) clearTimeout(this.healthTimer);
		this.timer = null;
		this.statTimer = null;
		this.healthTimer = null;
	},

	/* ---------- 动作 ---------- */

	doSelect: function (name) {
		var self = this;
		this.busy = true;
		ui.showModal(null, [ E('p', { 'class': 'spinning' }, '切换到 ' + name) ]);

		selectRPC(name).then(function (r) {
			ui.hideModal();
			self.busy = false;
			if (!r || !r.ok) {
				ui.addNotification(null, E('p', {}, '切换失败：' + ((r && r.error) || '未知错误')), 'error');
				return;
			}
			ui.addNotification(null, E('p', {}, '已切到 ' + name), 'info');
			self.refresh();
		}).catch(function (e) {
			ui.hideModal();
			self.busy = false;
			ui.addNotification(null, E('p', {}, '切换失败：' + e), 'error');
		});
	},

	doUpdate: function (name) {
		var self = this;
		this.busy = true;
		ui.showModal(null, [ E('p', { 'class': 'spinning' },
			name ? ('正在更新订阅 ' + name) : '正在更新全部订阅') ]);

		updateRPC(name).then(function (r) {
			ui.hideModal();
			self.busy = false;
			if (!r || !r.ok) {
				ui.addNotification(null, E('p', {}, '更新失败：' + ((r && r.error) || '未知错误')), 'error');
				return;
			}
			ui.addNotification(null, E('p', {}, '订阅已更新'), 'info');
			/* 拉取要几秒到几十秒，稍等一下再读状态 */
			setTimeout(function () { self.refresh(); }, 4000);
		}).catch(function (e) {
			ui.hideModal();
			self.busy = false;
			ui.addNotification(null, E('p', {}, '更新失败：' + e), 'error');
		});
	},

	doHealth: function (name) {
		var self = this;
		this.busy = true;
		this.nodeHealthHint.textContent = '测速已开始，正在测…';
		if (this.healthTimer) { clearTimeout(this.healthTimer); this.healthTimer = null; }

		healthRPC(name).then(function (r) {
			self.busy = false;
			if (!r || !r.ok) {
				self.nodeHealthHint.textContent = '';
				ui.addNotification(null, E('p', {}, '测速启动失败：' + ((r && r.error) || '未知错误')), 'error');
				return;
			}
			/* 后端只负责「踢一脚」，不等结果 —— provider 健康检查是同步阻塞的，
			 * 399 个节点在 4G 上要跑三分钟左右（2026-12-03 真机实测 175 秒），
			 * 而且客户端断开不会取消，内核会在后台跑完并把结果写回 history。
			 * 所以这里既不能等（会 HTTP 000），也不能 30 秒就去读（那时还没有
			 * 结果，看起来就是一片 --）。按后端给的 wait 再留 15 秒余量。 */
			var wait = (r.wait || 180) + 15;
			if (r.warning)
				ui.addNotification(null, E('p', {}, '部分订阅源测速返回异常：' + r.warning), 'warning');
			self.nodeHealthHint.textContent =
				'测速中：约 ' + Math.round(wait / 60) + ' 分钟出结果，列表会自动刷新，可继续操作';
			self.healthTimer = setTimeout(function () {
				self.healthTimer = null;
				self.nodeHealthHint.textContent = '';
				self.refresh();
			}, wait * 1000);
		}).catch(function (e) {
			self.busy = false;
			self.nodeHealthHint.textContent = '';
			ui.addNotification(null, E('p', {}, '测速启动失败：' + e), 'error');
		});
	},

	/* 添加订阅源弹窗：名称、URL、更新间隔、启用 */
	doAdd: function () {
		var self = this;

		this.inputSrcName = E('input', {
			'class': 'cbi-input-text', 'placeholder': '字母数字下划线连字符'
		});
		this.inputSrcUrl = E('input', {
			'class': 'cbi-input-text', 'placeholder': 'https://...clash.yml'
		});
		this.inputSrcIv = E('input', {
			'class': 'cbi-input-text', 'type': 'number', 'value': '43200'
		});

		var btnOk = E('button', {
			'class': 'btn cbi-button cbi-button-action',
			'click': function () { self.addSubmit(); }
		}, '添加');

		var btnCancel = E('button', {
			'class': 'btn cbi-button',
			'click': function () { ui.hideModal(); }
		}, '取消');

		ui.showModal(null, [
			E('p', {}, '添加订阅源（Clash 格式 YAML 订阅地址）'),
			E('div', { 'class': 'udx-form' }, [
				E('label', {}, ['名称', this.inputSrcName]),
				E('label', {}, ['订阅 URL', this.inputSrcUrl]),
				E('label', {}, ['更新间隔（秒）', this.inputSrcIv])
			]),
			E('div', { 'class': 'cbi-modal-actions' }, [ btnOk, btnCancel ])
		]);
	},

	addSubmit: function () {
		var self = this;
		var name = (this.inputSrcName.value || '').trim();
		var url = (this.inputSrcUrl.value || '').trim();
		var iv = (this.inputSrcIv.value || '').trim();

		if (name == '') {
			ui.addNotification(null, E('p', {}, '名称不能为空'), 'error');
			return;
		}
		if (url == '') {
			ui.addNotification(null, E('p', {}, '订阅 URL 不能为空'), 'error');
			return;
		}

		this.busy = true;
		ui.showModal(null, [ E('p', { 'class': 'spinning' }, '正在添加并重建配置') ]);

		addRPC(name, url, iv, 1).then(function (r) {
			ui.hideModal();
			self.busy = false;
			if (!r || !r.ok) {
				ui.addNotification(null, E('p', {}, '添加失败：' + ((r && r.error) || '未知错误')), 'error');
				return;
			}
			ui.addNotification(null, E('p', {}, '已添加订阅源 ' + name), 'info');
			/* 重建 + 热加载要几秒，等一下再读状态 */
			setTimeout(function () { self.refresh(); }, 5000);
		}).catch(function (e) {
			ui.hideModal();
			self.busy = false;
			ui.addNotification(null, E('p', {}, '添加失败：' + e), 'error');
		});
	},

	doDel: function (name) {
		var self = this;

		ui.showModal(null, [
			E('p', {}, '确定删除订阅源 ' + name + ' ？'),
			E('div', { 'class': 'cbi-modal-actions' }, [
				E('button', {
					'class': 'btn cbi-button cbi-button-remove',
					'click': function () { self.delSubmit(name); }
				}, '删除'),
				E('button', {
					'class': 'btn cbi-button',
					'click': function () { ui.hideModal(); }
				}, '取消')
			])
		]);
	},

	delSubmit: function (name) {
		var self = this;
		this.busy = true;
		ui.showModal(null, [ E('p', { 'class': 'spinning' }, '正在删除并重建配置') ]);

		delRPC(name).then(function (r) {
			ui.hideModal();
			self.busy = false;
			if (!r || !r.ok) {
				ui.addNotification(null, E('p', {}, '删除失败：' + ((r && r.error) || '未知错误')), 'error');
				return;
			}
			ui.addNotification(null, E('p', {}, '已删除订阅源 ' + name), 'info');
			setTimeout(function () { self.refresh(); }, 5000);
		}).catch(function (e) {
			ui.hideModal();
			self.busy = false;
			ui.addNotification(null, E('p', {}, '删除失败：' + e), 'error');
		});
	},

	doToggle: function (name, enable) {
		var self = this;
		this.busy = true;
		ui.showModal(null, [ E('p', { 'class': 'spinning' },
			(enable ? '正在启用 ' : '正在禁用 ') + name) ]);

		toggleRPC(name, enable ? 1 : 0).then(function (r) {
			ui.hideModal();
			self.busy = false;
			if (!r || !r.ok) {
				ui.addNotification(null, E('p', {}, '操作失败：' + ((r && r.error) || '未知错误')), 'error');
				return;
			}
			ui.addNotification(null, E('p', {},
				(r.enabled ? '已启用 ' : '已禁用 ') + name), 'info');
			setTimeout(function () { self.refresh(); }, 5000);
		}).catch(function (e) {
			ui.hideModal();
			self.busy = false;
			ui.addNotification(null, E('p', {}, '操作失败：' + e), 'error');
		});
	},

	doService: function (action) {
		var self = this;
		this.busy = true;
		ui.showModal(null, [ E('p', { 'class': 'spinning' }, '正在' +
			(action == 'restart' ? '重启' : action == 'stop' ? '停止' : '启动') + '内核') ]);

		serviceRPC(action).then(function (r) {
			ui.hideModal();
			self.busy = false;
			if (!r || !r.ok) {
				ui.addNotification(null, E('p', {}, '操作失败：' + ((r && r.error) || '未知错误')), 'error');
				return;
			}
			/* 内核启动要几秒，等一会儿再读 */
			setTimeout(function () { self.refresh(); }, 3000);
		}).catch(function (e) {
			ui.hideModal();
			self.busy = false;
			ui.addNotification(null, E('p', {}, '操作失败：' + e), 'error');
		});
	},

	doLogs: function () {
		var self = this;
		logsRPC(60).then(function (r) {
			self.nodeLogs.textContent = (r && r.ok && r.text) ? r.text : '（暂无日志）';
		}).catch(function () {
			self.nodeLogs.textContent = '（读取日志失败）';
		});
	},

	doTest: function () {
		var self = this;
		var btn = this.nodeTest.querySelector('button');

		this.nodeTest.textContent = '';

		var rows = [ 'Google', 'Cloudflare', 'YouTube' ].map(function (n) {
			return E('div', { 'class': 'udx-proxy-test-row' }, [
				E('span', { 'class': 'udx-proxy-test-name' }, n),
				E('span', { 'class': 'udx-proxy-dim' }, '测试中…')
			]);
		});

		for (var i = 0; i < rows.length; i++) this.nodeTest.appendChild(rows[i]);

		testRPC().then(function (r) {
			self.nodeTest.textContent = '';

			if (!r || !r.ok || !r.rows) {
				self.nodeTest.appendChild(E('div', { 'class': 'udx-proxy-dim' }, '测试失败'));
				return;
			}

			/* 表头 */
			self.nodeTest.appendChild(E('div', { 'class': 'udx-proxy-test-row udx-proxy-test-head' }, [
				E('span', { 'class': 'udx-proxy-test-name' }, '目标'),
				E('span', {}, '直连'),
				E('span', {}, '代理')
			]));

			for (var j = 0; j < r.rows.length; j++) {
				var row = r.rows[j];
				var cell = function (c) {
					if (!c) return E('span', { 'class': 'udx-proxy-dim' }, '—');
					return E('span', { 'class': c.ok ? 'udx-lat-good' : 'udx-lat-bad' },
						c.ok ? (c.ms + 'ms') : ('失败 (' + (c.code || '超时') + ')'));
				};
				self.nodeTest.appendChild(E('div', { 'class': 'udx-proxy-test-row' }, [
					E('span', { 'class': 'udx-proxy-test-name' }, row.name),
					cell(row.direct),
					cell(row.proxy)
				]));
			}
		}).catch(function () {
			self.nodeTest.textContent = '测试失败';
		});
	},

	handleSaveApply: null,
	handleSave: null,
	handleReset: null
});
