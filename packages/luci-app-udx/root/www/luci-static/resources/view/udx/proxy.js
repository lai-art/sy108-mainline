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
/* 源站自检：只拉地址、不改配置，禁用的源也能测 */
var checkRPC = rpc.declare({
	object: 'luci.udx.proxy', method: 'check', params: [ 'name' ], expect: { '': {} }, reject: true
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

/* ---------- 规则集（远程分流表）与节点过滤 ---------- */
var rulesetsRPC = rpc.declare({
	object: 'luci.udx.proxy', method: 'rulesets', expect: { '': {} }, reject: true
});
var rulesetAddRPC = rpc.declare({
	object: 'luci.udx.proxy', method: 'ruleset_add',
	params: [ 'name', 'url', 'behavior', 'format', 'target', 'order', 'interval', 'enabled' ],
	expect: { '': {} }, reject: true
});
var rulesetDelRPC = rpc.declare({
	object: 'luci.udx.proxy', method: 'ruleset_del',
	params: [ 'name' ], expect: { '': {} }, reject: true
});
var rulesetToggleRPC = rpc.declare({
	object: 'luci.udx.proxy', method: 'ruleset_toggle',
	params: [ 'name', 'enabled' ], expect: { '': {} }, reject: true
});
var rulesetUpdateRPC = rpc.declare({
	object: 'luci.udx.proxy', method: 'ruleset_update',
	params: [ 'name' ], expect: { '': {} }, reject: true
});
var rulesetOrderRPC = rpc.declare({
	object: 'luci.udx.proxy', method: 'ruleset_order',
	params: [ 'name', 'order' ], expect: { '': {} }, reject: true
});
var sourceOptsRPC = rpc.declare({
	object: 'luci.udx.proxy', method: 'source_opts',
	params: [ 'name', 'filter', 'exclude' ], expect: { '': {} }, reject: true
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

/* 主题 CSS 的 URL 带的是固件构建戳（?v=<build>）。只热更新文件、不动构建戳的话，
 * 浏览器会继续用磁盘里那份旧样式 —— 界面上就是"改了样式没反应"（2026-12-03 踩过：
 * 浮窗结构出来了但没有任何卡片样式）。这里再挂一份带修订号的引用兜底：
 * 改样式时把 REV 往上推一位，URL 变了就必然重新拉取。
 * 正式构建时构建戳本身会变，两份指向同一个文件，多出来的只是命中缓存。 */
var CSS_REV = '20261203c';

function udxCssRev() {
	if (typeof document === 'undefined') return;
	if (document.querySelector('link[data-udx-css-rev]')) return;

	/* 拿主题自己声明的那份 mwrt-chrome.css 当基准：不硬编码路径，
	 * 换主题 / 换 media 前缀都不会指错文件 */
	var links = document.querySelectorAll('link[data-luci-mwrt-skin]');
	var href = '';
	for (var i = 0; i < links.length; i++) {
		var h = links[i].getAttribute('href') || '';
		if (h.indexOf('mwrt-chrome.css') >= 0) { href = h.split('?')[0]; break; }
	}
	if (!href) return;

	var l = document.createElement('link');
	l.rel = 'stylesheet';
	l.href = href + '?v=udx-' + CSS_REV;
	l.setAttribute('data-udx-css-rev', '1');
	document.head.appendChild(l);
}

var POLL_MS = 15000;/* 实时速率的刷新节拍。/connections 要带上全部连接详情（几十 KB），
 * 4 秒一次在 203MB 的机器上是能接受的折中；再快就该上游削减开销了。 */
var STAT_MS = 4000;

/* 更新间隔（秒）说成人话。用户填的是 43200 这种数字，
 * 界面上显示成「12 小时」才看得懂。 */
function fmtInterval(sec) {
	var s = +sec || 0;
	if (s <= 0) return '仅手动';
	if (s % 86400 == 0) return (s / 86400) + ' 天';
	if (s % 3600 == 0) return (s / 3600) + ' 小时';
	if (s % 60 == 0) return (s / 60) + ' 分钟';
	return s + ' 秒';
}

/* 延迟分档上色：绿 < 400ms，黄 < 900ms，其余红。
 * 阈值按 4G 链路定 —— 有线宽带的"慢"在 4G 上已经算快了。 */
function delayClass(ms) {
	if (!(ms > 0)) return 'udx-lat-none';
	if (ms < 400) return 'udx-lat-good';
	if (ms < 900) return 'udx-lat-mid';
	return 'udx-lat-bad';
}

/* mihomo 的 updatedAt 是 RFC3339，而且带的是 UTC 时区标记（2026-12-03T13:13:20.277Z）。
 * 早先这里直接截字符串里的时分，等于把 UTC 当本地时间显示，东八区会整整早 8 小时。
 * 现在按字符串自带的时区标记换算成 epoch，再交给浏览器按本机时区渲染。 */
function fmtTime(t) {
	if (!t) return '—';
	var s = String(t);
	var m = s.match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/);
	if (!m) return s;
	/* mihomo 没成功拉过订阅时会给零值 0001-01-01T00:00:00Z，显示成横线 */
	if (+m[1] < 1970) return '—';
	var p = function (n) { return (n < 10 ? '0' : '') + n; };
	/* 不带时区标记的按本地时间理解，原样输出 */
	if (!m[7]) return m[2] + '-' + m[3] + ' ' + m[4] + ':' + m[5];
	var ts = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
	if (m[7] !== 'Z') {
		/* 偏移先去掉冒号再切，+08:00 和 +0800 两种写法都能算 */
		var tzs = m[7].replace(':', '');
		var sg = tzs.charAt(0) === '-' ? -1 : 1;
		ts -= sg * (+tzs.substr(1, 2) * 3600 + +tzs.substr(3, 2) * 60) * 1000;
	}
	var d = new Date(ts);
	if (isNaN(d.getTime())) return s;
	return p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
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
		udxCssRev();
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

		/* ---------- 顶部：状态 + 实时速率 ----------
		 * 状态决定下面所有卡片能不能用，是整页最要紧的一条信息，
		 * 所以不再缩成一行灰色键值，改成标题级的大字 + 会呼吸的状态点。 */
		this.nodeRunning = E('span', { 'class': 'udx-ph-state', 'data-state': 'off' });
		this.nodeVer = E('span', { 'class': 'udx-ph-ver' }, '—');
		this.nodeNow = E('span', { 'class': 'udx-ph-now' }, '—');

		/* 实时速率拆成左右两个大数字。原来一行文本里塞了「上下行 + 连接数 +
		 * 延迟 + 内存」四项，扫视时抓不到重点，数字还跟着位数左右乱跳。 */
		this.nodeDown = E('b', {}, '—');
		this.nodeDownU = E('em', {}, '');
		this.nodeUp = E('b', {}, '—');
		this.nodeUpU = E('em', {}, '');
		this.nodeMeta = E('div', { 'class': 'udx-ph-meta' }, '—');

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
			'class': 'udx-proxy-mode-row udx-seg',
			'style': 'margin-left:0'
		}, [
			this.btnModeRule, this.btnModeGlobal, this.btnModeDirect
		]);

		var btnRestart = E('button', {
			'class': 'btn cbi-button cbi-button-action udx-btn-restart',
			'click': function () { self.doService('restart'); }
		}, '重启内核');

		var btnStart = E('button', {
			'class': 'btn cbi-button udx-btn-start',
			'click': function () { self.doService('start'); }
		}, '启动');

		var btnStop = E('button', {
			'class': 'btn cbi-button udx-btn-stop',
			'click': function () { self.doService('stop'); }
		}, '停止');

		this.btnStart = btnStart;
		this.btnStop = btnStop;

		/* 按钮为什么是灰的，写在按钮左边。
		 * 之前只有"变淡"这一个信号，用户看到的是一颗发灰的按钮，
		 * 分不清是坏了、没配好、还是正在忙。 */
		this.nodeHint = E('span', { 'class': 'udx-proxy-hint' }, '');

		/* 开机自启：独立开关，默认关（出厂不自启）。
		 * 点「启动」会顺手把它打开、点「停止」会关掉，所以手工开过之后
		 * 下次开机还是开的；也可以单独切，不影响当前运行状态。 */
		this.chkAuto = E('input', {
			'type': 'checkbox',
			'class': 'udx-switch-in',
			'change': function (ev) { self.doToggleAuto(!!ev.target.checked); }
		});
		this.autoTxt = E('span', { 'class': 'udx-switch-txt' }, '关');
		var autoCell = E('label', { 'class': 'udx-switch' }, [
			this.chkAuto,
			E('span', { 'class': 'udx-switch-track' }),
			this.autoTxt
		]);

		/* 上半：左边状态，右边两个速率大数字。 */
		var hero = E('div', { 'class': 'udx-ph' }, [
			E('div', { 'class': 'udx-ph-l' }, [
				E('div', { 'class': 'udx-ph-eyebrow' }, [
					E('span', {}, '代理内核'),
					this.nodeVer
				]),
				this.nodeRunning,
				this.nodeNow
			]),
			E('div', { 'class': 'udx-ph-r' }, [
				E('div', { 'class': 'udx-ph-kpi' }, [
					E('span', { 'class': 'udx-ph-kl' }, '下行'),
					E('span', { 'class': 'udx-ph-kv udx-ph-down' }, [ this.nodeDown, this.nodeDownU ])
				]),
				E('div', { 'class': 'udx-ph-kpi' }, [
					E('span', { 'class': 'udx-ph-kl' }, '上行'),
					E('span', { 'class': 'udx-ph-kv udx-ph-up' }, [ this.nodeUp, this.nodeUpU ])
				]),
				this.nodeMeta
			])
		]);

		var statusCard = E('div', {
			'class': 'udx-card udx-proxy-status',
			'data-state': 'off'
		}, [
			hero,
			E('div', { 'class': 'udx-ph-body' }, [
				E('div', { 'class': 'udx-proxy-row' }, [
					E('span', { 'class': 'udx-proxy-k' }, '开机自启'),
					autoCell
				]),
				E('div', { 'class': 'udx-proxy-row' }, [
					E('span', { 'class': 'udx-proxy-k' }, '分流模式'),
					modeBtns
				])
			]),
			E('div', { 'class': 'udx-proxy-actions' }, [
				this.nodeHint, btnStart, btnStop, btnRestart
			])
		]);
		this.cardStatus = statusCard;

		/* ---------- 订阅源卡片 ----------
		 * 主卡只留"有多少源、有多少节点能用"两个数字 + 两个动作。
		 * 每条源的 URL / 间隔 / 节点数 / 启停 / 删除都放进「订阅源管理」浮窗 ——
		 * 挤在右侧窄栏里既读不清，操作按钮也只能缩成小方块。 */
		this.sumCount = E('b', { 'class': 'udx-src-sum-num' }, '—');
		this.sumAlive = E('b', { 'class': 'udx-src-sum-num' }, '—');
		this.sumAliveK = E('span', { 'class': 'udx-src-sum-k' }, '可用节点');

		var btnUpdate = E('button', {
			'class': 'btn cbi-button cbi-button-action',
			'click': function () { self.doUpdate(''); }
		}, '立即更新订阅');

		var btnHealth = E('button', {
			'class': 'btn cbi-button',
			'click': function () { self.doHealth(''); }
		}, '全量测速');

		var btnManage = E('button', {
			'class': 'btn cbi-button cbi-button-action',
			'click': function () { self.doManage(); }
		}, '订阅源管理');

		this.nodeHealthHint = E('span', { 'class': 'udx-proxy-dim' }, '');

		var providerCard = E('div', { 'class': 'udx-card udx-c-src' }, [
			E('div', { 'class': 'udx-card-h' }, '订阅源'),
			E('div', { 'class': 'udx-frame udx-proxy-prov-wrap' }, [
				E('div', { 'class': 'udx-src-sum' }, [
					E('div', { 'class': 'udx-src-sum-item' }, [
						this.sumCount,
						E('span', { 'class': 'udx-src-sum-k' }, '订阅源')
					]),
					E('div', { 'class': 'udx-src-sum-item' }, [
						this.sumAlive,
						this.sumAliveK
					])
				]),
				E('div', { 'class': 'udx-proxy-actions-row' }, [
					btnUpdate, btnHealth, btnManage, this.nodeHealthHint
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

		var nodeCard = E('div', { 'class': 'udx-card udx-c-node' }, [
			E('div', { 'class': 'udx-card-h' }, [
				E('span', {}, '节点选择'),
				E('div', { 'class': 'udx-proxy-mode-row' }, [
					E('div', { 'class': 'udx-seg' }, [
						this.nodeModeAuto, this.nodeModeManual
					]),
					this.nodeCount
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

		var testCard = E('div', { 'class': 'udx-card udx-c-test' }, [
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

		var logCard = E('div', { 'class': 'udx-card udx-c-log' }, [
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

		var ruleCard = E('div', { 'class': 'udx-card udx-c-rule' }, [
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

		/* ---------- 规则集 ---------- */
		/* 远程分流表：广告、流媒体、AI 站点这类「按类别整块分流」的需求，
		 * 一条条加自定义规则不现实，规则集是内核自己拉文件、按域名批量判定。
		 * 顺序很关键：全部排在自定义规则之后、国内直连表之前。 */
		this.nodeRs = E('div', { 'class': 'udx-proxy-nodes' });

		var btnRsAdd = E('button', {
			'class': 'btn cbi-button cbi-button-action',
			'click': function () { self.doRsAdd(); }
		}, '添加规则集');

		var btnRsRefresh = E('button', {
			'class': 'btn cbi-button',
			'click': function () { self.refreshRulesets(); }
		}, '刷新');

		var rsCard = E('div', { 'class': 'udx-card udx-c-rule' }, [
			E('div', { 'class': 'udx-card-h' }, [
				E('span', {}, '规则集'),
				E('span', { 'class': 'udx-proxy-dim' }, '按类别整块分流，排在国内直连表之前')
			]),
			E('div', { 'class': 'udx-frame udx-proxy-node-wrap' }, [
				this.nodeRs,
				E('div', { 'class': 'udx-proxy-actions-row' }, [ btnRsAdd, btnRsRefresh ])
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

		var dnsCard = E('div', { 'class': 'udx-card udx-c-dns' }, [
			E('div', { 'class': 'udx-card-h' }, [
				E('span', {}, 'DNS 与端口'),
				E('span', { 'class': 'udx-proxy-dim' }, '改完需要重启内核')
			]),
			E('div', { 'class': 'udx-frame' }, [
				E('div', { 'class': 'udx-proxy-row' }, [
					E('span', { 'class': 'udx-proxy-k' }, '解析模式'),
					E('div', { 'class': 'udx-proxy-mode-row udx-seg', 'style': 'margin-left:0' }, [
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
		this.applyRulesets();
		this.applySettings(this.settings);
		this.applyStat(this.lastStat);
		this.refreshRulesets();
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
			rsCard,
			dnsCard,
			testCard,
			logCard
		]);
	},

	/* 把一次 status 结果铺到界面上。抽成独立函数是因为
	 * 首次渲染和轮询都要用，逻辑必须完全一致。 */
	apply: function (st) {
		this.st = st || {};
		this.rsList = (this.st.rulesets || []);

		var running = !!this.st.running;
		var enabled = !!this.st.enabled;

		/* 启停拆成两个按钮后，用禁用态表达"当前状态"：
		 * 已经在跑就没必要点启动，已经停了也没必要点停止。
		 * 没有订阅源时也不让启动 —— mihomo-gen 会拒绝生成空配置，
		 * 点了只会弹一个错误，不如挡在前面。 */
		var noSrc = (this.st.sources || []).length == 0;
		if (this.btnStart) this.btnStart.disabled = running || noSrc;
		if (this.btnStop) this.btnStop.disabled = !running;

		if (this.nodeHint) {
			if (noSrc)
				this.nodeHint.textContent = '还没有订阅源，先添加一个才能启动内核';
			else if (this.busy)
				this.nodeHint.textContent = '正在处理，稍等几秒';
			else
				this.nodeHint.textContent = '';
		}

		this.nodeRunning.textContent = '';
		this.nodeRunning.appendChild(E('span', {
			'class': 'udx-dot ' + (running ? 'udx-dot-on' : 'udx-dot-off')
		}));
		this.nodeRunning.appendChild(E('span', {}, running ? '运行中' : '已停止'));
		this.nodeRunning.setAttribute('data-state', running ? 'on' : 'off');
		/* 卡片背景跟着状态走：运行中是青绿渐变，停止是中性灰，一眼看出整块能不能用 */
		if (this.cardStatus) this.cardStatus.setAttribute('data-state', running ? 'on' : 'off');
		/* 开关只认 /etc/init.d/mihomo enabled 的真实返回，不在前端自己记状态 */
		if (this.chkAuto) {
			this.chkAuto.checked = enabled;
			if (this.autoTxt) this.autoTxt.textContent = enabled ? '开' : '关';
		}

		this.nodeNow.textContent = this.st.now || '—';
		this.nodeVer.textContent = this.st.version || '—';

		/* 自动/手动高亮：当前选中的是「自动选择」还是「手动选择」子组 */
		var now = this.st.now || '';
		this.nodeModeAuto.className = 'btn cbi-button udx-proxy-mode' +
			(now == '自动选择' ? ' cbi-button-action udx-proxy-mode-on' : '');
		this.nodeModeManual.className = 'btn cbi-button udx-proxy-mode' +
			(now == '手动选择' ? ' cbi-button-action udx-proxy-mode-on' : '');

		/* 订阅源卡片只更新两个摘要数字（源数 / 可用节点数），明细都在
		 * 「订阅源管理」浮窗里。浮窗开着时顺带刷它 —— 15 秒轮询会自动
		 * 跟上拉取进度；但用户正在确认删除或填表单时不刷，否则会把他们
		 * 刚点出来的那一行状态重置掉。 */
		var srcs = this.st.sources || [];
		var provs = (srcs.length == 0) ? [] : (this.st.providers || []);

		var aliveSum = 0, totalSum = 0;
		for (var i = 0; i < provs.length; i++) {
			aliveSum += (+provs[i].alive || 0);
			totalSum += (+provs[i].total || 0);
		}

		if (this.sumCount) this.sumCount.textContent = srcs.length;
		if (this.sumAlive) this.sumAlive.textContent = (srcs.length == 0) ? '—' : aliveSum;
		if (this.sumAliveK) {
			if (totalSum > 0) this.sumAliveK.textContent = '可用 / 共 ' + totalSum;
			else this.sumAliveK.textContent = running ? '可用节点' : '内核未运行';
		}

		if (this.manageOpen && !this.manageHold) this.renderManage();

		this.applyRulesets();
		this.renderNodes();
	},

	/* ---------- 实时统计 ----------
	 * 速率是前端差分的：后端只回累计字节数，两次采样差 / 时间才是速率。
	 * 让后端算要么得跨请求记住上一次采样（进程重启就丢），要么得自己起定时器，
	 * 都不如这里简单。第一次采样只记基准，不显示数字（否则第一屏是 0）。 */
	applyStat: function (s) {
		/* fmtRate 给的是「1.20 MB/s」，大数字只放数值，单位单独排小号，
		 * 这样两个数字的基线能对齐，不会因为单位长短左右跳。 */
		var setRate = function (node, unitNode, bps) {
			if (!(bps >= 0)) {
				if (node) node.textContent = '—';
				if (unitNode) unitNode.textContent = '';
				return;
			}
			var txt = fmtRate(bps);
			var sp = txt.indexOf(' ');
			if (node) node.textContent = sp > 0 ? txt.slice(0, sp) : txt;
			if (unitNode) unitNode.textContent = sp > 0 ? txt.slice(sp + 1) : '';
		};

		if (!s || !s.ok) {
			setRate(this.nodeDown, this.nodeDownU, -1);
			setRate(this.nodeUp, this.nodeUpU, -1);
			if (this.nodeMeta) this.nodeMeta.textContent = '内核未运行';
			return;
		}

		var t = Date.now();
		var up = +s.up || 0;
		var down = +s.down || 0;

		if (this.lastStat && this.lastStat.t) {
			var dt = (t - this.lastStat.t) / 1000;
			var dd = down - this.lastStat.down;
			var du = up - this.lastStat.up;
			/* 计数器重置（内核重启）时差值为负，这一轮不显示，只把基准更新掉 */
			if (dt >= 1 && dd >= 0 && du >= 0) {
				setRate(this.nodeDown, this.nodeDownU, dd / dt);
				setRate(this.nodeUp, this.nodeUpU, du / dt);
			}
		}

		if (this.nodeMeta) {
			var meta = ['连接 ' + (s.conns || 0)];
			if (s.delay > 0) meta.push(s.delay + ' ms');
			if (s.mem > 0) meta.push(s.mem + ' MB');
			this.nodeMeta.textContent = meta.join(' · ');
		}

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

	/* ---------- 规则集 ---------- */
	applyRulesets: function () {
		if (!this.nodeRs) return;
		this.nodeRs.textContent = '';

		var list = this.rsList || [];
		if (list.length == 0) {
			this.nodeRs.appendChild(E('div', { 'class': 'udx-proxy-dim' },
				'还没有规则集。广告拦截、流媒体、AI 站点这类整块分流用规则集，' +
				'内核按间隔自己拉文件，不用一条条写域名。'));
			return;
		}

		/* 展示按 order 升序 —— 界面上看到的顺序就是匹配顺序 */
		var sorted = list.slice(0).sort(function (a, b) {
			return (+a.order || 50) - (+b.order || 50);
		});
		for (var i = 0; i < sorted.length; i++)
			this.nodeRs.appendChild(this.rsRow(sorted[i]));
	},

	/* 缓存文件信息：「已拉取 / 大小 / 时间」，没拉到时给一句原因。
	 * 规则集是远程文件，用户最常问的就是「到底拉下来了没有」。 */
	rsCacheText: function (r) {
		var f = (this.rsFiles || {})['ruleset-' + r.sec];
		if (!f || !(f.size > 0)) return '尚未拉取';
		var kb = f.size >= 1048576
			? (f.size / 1048576).toFixed(1) + ' MB'
			: Math.max(1, Math.round(f.size / 1024)) + ' KB';
		/* mtime 是 epoch 秒，fmtTime 认的是 ISO 字符串，这里自己格式化 */
		if (!(f.mtime > 0)) return kb;
		var d = new Date(f.mtime * 1000);
		if (isNaN(d.getTime())) return kb;
		var p = function (n) { return (n < 10 ? '0' : '') + n; };
		return kb + ' · ' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
			' ' + p(d.getHours()) + ':' + p(d.getMinutes());
	},

	rsRow: function (r) {
		var self = this;
		var dim = r.enabled ? '1' : '0.45';

		var btnToggle = E('button', {
			'class': 'btn cbi-button cbi-button-neutral udx-proxy-mini',
			'click': function () { self.doRsToggle(r.sec, !r.enabled); }
		}, r.enabled ? '禁用' : '启用');

		var btnOrder = E('button', {
			'class': 'btn cbi-button cbi-button-neutral udx-proxy-mini',
			'click': function () { self.doRsOrder(r); }
		}, '调序');

		var btnUpdate = E('button', {
			'class': 'btn cbi-button udx-proxy-mini',
			'click': function () { self.doRsUpdate(r); }
		}, '立即更新');

		var btnDel = E('button', {
			'class': 'btn cbi-button cbi-button-remove udx-proxy-mini',
			'click': function () { self.doRsDel(r); }
		}, '删除');

		return E('div', { 'class': 'udx-proxy-prov' }, [
			E('span', {
				'class': 'udx-proxy-prov-name',
				'style': 'flex:0 0 auto;font-size:11px;letter-spacing:.02em;opacity:' + dim
			}, '#' + (r.order || 50)),
			E('span', { 'class': 'udx-proxy-prov-stats', 'style': 'opacity:' + dim }, [
				E('span', { 'style': 'font-weight:600;word-break:break-all' }, r.name),
				E('span', {}, r.behavior + ' · ' + r.format + ' → ' + r.target),
				E('span', { 'class': 'udx-proxy-dim' }, '缓存 ' + this.rsCacheText(r))
			]),
			btnToggle, btnOrder, btnUpdate, btnDel
		]);
	},

	refreshRulesets: function () {
		var self = this;
		rulesetsRPC().then(function (r) {
			if (r && r.ok) {
				self.rsList = r.rulesets || [];
				self.rsFiles = r.files || {};
				self.applyRulesets();
			}
		}).catch(function () { /* 忽略 */ });
	},

	doRsToggle: function (sec, enabled) {
		var self = this;
		ui.showModal(null, [ E('p', { 'class': 'spinning' }, '正在重建配置') ]);
		rulesetToggleRPC(sec, enabled ? '1' : '0').then(function (r) {
			ui.hideModal();
			if (!r || !r.ok) {
				ui.addNotification(null, E('p', {}, '操作失败：' + ((r && r.error) || '未知错误')), 'error');
				return;
			}
			self.refresh();
			self.refreshRulesets();
		}).catch(function (e) {
			ui.hideModal();
			ui.addNotification(null, E('p', {}, '操作失败：' + e), 'error');
		});
	},

	doRsUpdate: function (r) {
		var self = this;
		rulesetUpdateRPC(r.sec).then(function (x) {
			if (!x || !x.ok) {
				ui.addNotification(null, E('p', {}, '更新失败：' + ((x && x.error) || '未知错误')), 'error');
				return;
			}
			ui.addNotification(null, E('p', {}, '「' + r.name + '」已重新拉取'), 'info');
		}).catch(function (e) {
			ui.addNotification(null, E('p', {}, '更新失败：' + e), 'error');
		});
	},

	doRsOrder: function (r) {
		var self = this;
		var inp = E('input', {
			'class': 'cbi-input-text', 'type': 'number', 'min': '1', 'max': '999',
			'value': r.order || 50, 'style': 'width:120px'
		});
		var errNode = E('div', { 'style': 'color:#dc2626;font-size:12px' }, '');

		ui.showModal('调整顺序：' + r.name, [
			E('p', { 'class': 'udx-proxy-dim' },
				'数字越小越先匹配。广告拦截建议 10，AI 20，流媒体 30，Telegram 40。'),
			inp, errNode,
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'btn', 'click': ui.hideModal }, '取消'),
				E('button', {
					'class': 'btn cbi-button cbi-button-positive',
					'click': function () {
						rulesetOrderRPC(r.sec, inp.value.trim()).then(function (x) {
							if (!x || !x.ok) { errNode.textContent = (x && x.error) || '保存失败'; return; }
							ui.hideModal();
							self.refreshRulesets();
						}).catch(function (e) { errNode.textContent = '' + e; });
					}
				}, '保存')
			])
		]);
	},

	doRsDel: function (r) {
		var self = this;
		ui.showModal('删除规则集', [
			E('p', {}, '删除「' + r.name + '」？删掉后由它命中的分流立即失效。'),
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'btn', 'click': ui.hideModal }, '取消'),
				E('button', {
					'class': 'btn cbi-button cbi-button-negative',
					'click': function () {
						ui.hideModal();
						rulesetDelRPC(r.sec).then(function (x) {
							if (!x || !x.ok) {
								ui.addNotification(null, E('p', {}, '删除失败：' + ((x && x.error) || '未知错误')), 'error');
								return;
							}
							self.refreshRulesets();
							self.refresh();
						}).catch(function (e) {
							ui.addNotification(null, E('p', {}, '删除失败：' + e), 'error');
						});
					}
				}, '删除')
			])
		]);
	},

	/* 预设：常见类别直接给一套「名称 + 地址 + 行为 + 去向 + 顺序」，
	 * 用户只需要点一下再确认。地址默认走 MetaCubeX 的 geo 目录，
	 * 国内拉不动时把 raw 域名换成镜像即可（输入框可改）。 */
	doRsAdd: function () {
		var self = this;

		var PRESETS = {
			'': null,
			ads: { name: '广告拦截', order: '10',
				url: 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/geosite/category-ads-all.yaml',
				behavior: 'domain', format: 'yaml', target: 'REJECT' },
			ai: { name: 'AI 站点', order: '20',
				url: 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/geosite/openai.yaml',
				behavior: 'domain', format: 'yaml', target: 'PROXY' },
			stream: { name: '流媒体', order: '30',
				url: 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geo/geosite/netflix.yaml',
				behavior: 'domain', format: 'yaml', target: 'PROXY' },
			tg: { name: 'Telegram', order: '40',
				url: 'https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/geoip/telegram.yaml',
				behavior: 'ipcidr', format: 'yaml', target: 'PROXY' }
		};

		var selPreset = E('select', { 'class': 'cbi-input-select' }, [
			E('option', { 'value': '' }, '自定义'),
			E('option', { 'value': 'ads' }, '广告拦截 → REJECT'),
			E('option', { 'value': 'ai' }, 'AI 站点 → 代理'),
			E('option', { 'value': 'stream' }, '流媒体 → 代理'),
			E('option', { 'value': 'tg' }, 'Telegram → 代理')
		]);

		var inpName = E('input', { 'class': 'cbi-input-text', 'placeholder': '例：广告拦截' });
		var inpUrl = E('input', {
			'class': 'cbi-input-text', 'style': 'font-family:monospace',
			'placeholder': 'https://…/category-ads-all.yaml'
		});
		var selBeh = E('select', { 'class': 'cbi-input-select' }, [
			E('option', { 'value': 'domain' }, 'domain（域名）'),
			E('option', { 'value': 'ipcidr' }, 'ipcidr（IP 段）'),
			E('option', { 'value': 'classical' }, 'classical（混合）')
		]);
		var selFmt = E('select', { 'class': 'cbi-input-select' }, [
			E('option', { 'value': 'yaml' }, 'yaml'),
			E('option', { 'value': 'text' }, 'text'),
			E('option', { 'value': 'mrs' }, 'mrs（二进制）')
		]);
		var selTarget = E('select', { 'class': 'cbi-input-select' }, [
			E('option', { 'value': 'REJECT' }, '拦截　REJECT'),
			E('option', { 'value': 'REJECT-DROP' }, '静默丢弃　REJECT-DROP'),
			E('option', { 'value': 'PROXY' }, '走代理　PROXY'),
			E('option', { 'value': 'DIRECT' }, '直连　DIRECT'),
			E('option', { 'value': '自动选择' }, '自动选择最快节点')
		]);
		var inpOrder = E('input', { 'class': 'cbi-input-text', 'type': 'number', 'value': '50', 'style': 'width:100px' });
		var inpIv = E('input', { 'class': 'cbi-input-text', 'type': 'number', 'value': '86400', 'style': 'width:120px' });

		var errNode = E('div', { 'style': 'color:#dc2626;font-size:12px' }, '');

		selPreset.addEventListener('change', function () {
			var p = PRESETS[selPreset.value];
			if (!p) return;
			inpName.value = p.name;
			inpUrl.value = p.url;
			selBeh.value = p.behavior;
			selFmt.value = p.format;
			selTarget.value = p.target;
			inpOrder.value = p.order;
		});

		var field = function (title, node) {
			return E('div', { 'class': 'cbi-value' }, [
				E('label', { 'class': 'cbi-value-title' }, title),
				E('div', { 'class': 'cbi-value-field' }, [node])
			]);
		};

		ui.showModal('添加规则集', [
			field('快速选择', selPreset),
			field('名称', inpName),
			field('规则地址', inpUrl),
			field('类型', selBeh),
			field('格式', selFmt),
			field('去向', selTarget),
			field('顺序', inpOrder),
			field('更新间隔(秒)', inpIv),
			errNode,
			E('div', { 'class': 'right' }, [
				E('button', { 'class': 'btn', 'click': ui.hideModal }, '取消'),
				E('button', {
					'class': 'btn cbi-button cbi-button-positive',
					'click': function () {
						errNode.textContent = '';
						rulesetAddRPC(inpName.value.trim(), inpUrl.value.trim(),
							selBeh.value, selFmt.value, selTarget.value,
							inpOrder.value.trim(), inpIv.value.trim(), '1'
						).then(function (r) {
							if (!r || !r.ok) {
								errNode.textContent = (r && r.error) || '添加失败';
								return;
							}
							ui.hideModal();
							ui.addNotification(null, E('p', {},
								'已添加「' + r.name + '」，内核按间隔自动拉取'), 'info');
							self.refreshRulesets();
							self.refresh();
						}).catch(function (e) { errNode.textContent = '' + e; });
					}
				}, '添加')
			])
		]);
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
	/* 内核回的 provider 名是 uci 段名（src_xxxxxxxx），直接显示等于给用户看
	 * 一串随机码。这里按段名回查显示名，查不到才退回段名本身。 */
	srcTitle: function (sec) {
		var srcs = (this.st && this.st.sources) || [];
		for (var i = 0; i < srcs.length; i++)
			if (srcs[i].sec == sec) return srcs[i].name;
		return sec;
	},

	/* ---------- 订阅源管理浮窗 ----------
	 * 主卡只放摘要，所有"细活"都在这里：每条源的地址、更新间隔、拉到多少节点、
	 * 可用多少、什么时候更新的，外加启停 / 单源更新 / 删除 / 新增。
	 *
	 * 这里刻意**不**再弹第二层 modal（LuCI 的 showModal 是覆盖式的，弹掉就回不来了）：
	 * 删除走行内二次确认，新增走行内表单，进度写在底部一行提示上。
	 * 状态刷新（15 秒轮询 / 操作后 refresh）都会重新渲染这个列表。 */

	doManage: function () {
		var self = this;

		this.manageOpen = true;
		this.manageHold = false;

		this.manageHeadN = E('b', { 'class': 'udx-src-head-n' }, '—');
		this.manageHeadK = E('span', { 'class': 'udx-src-head-k' }, '');
		this.manageList = E('div', { 'class': 'udx-src-manage' });
		this.manageForm = E('div', { 'class': 'udx-src-form', 'style': 'display:none' });
		this.manageMsg = E('div', { 'class': 'udx-src-msg' }, '');

		var btnAdd = E('button', {
			'class': 'btn cbi-button cbi-button-action udx-src-addbtn',
			'click': function () { self.showAddForm(); }
		}, '添加订阅源');

		var btnClose = E('button', {
			'class': 'btn cbi-button',
			'click': function () {
				self.manageOpen = false;
				self.manageHold = false;
				ui.hideModal();
			}
		}, '关闭');

		/* 浮窗内容包一层 .udx-proxy-page：主题里 --px-* 变量和按钮/输入框样式
		 * 都挂在这个类下，modal 是挂在 body 上的，不包一层就吃不到。 */
		ui.showModal('订阅源管理', [
			E('div', { 'class': 'udx-proxy-page udx-src-modal' }, [
				E('div', { 'class': 'udx-src-head' }, [
					E('div', { 'class': 'udx-src-head-l' }, [
						this.manageHeadN,
						this.manageHeadK
					]),
					btnAdd
				]),
				this.manageForm,
				this.manageList,
				this.manageMsg,
				E('div', { 'class': 'udx-src-foot' }, [ btnClose ])
			])
		]);

		this.renderManage();
	},

	setMsg: function (t) {
		if (this.manageMsg) this.manageMsg.textContent = t || '';
	},

	/* 一条源的明细卡：名称 + 状态徽标 + 地址 + 统计胶囊 + 操作条 */
	renderManage: function () {
		if (!this.manageList) return;

		var srcs = (this.st && this.st.sources) || [];
		var provs = (this.st && this.st.providers) || [];
		var bySec = {};
		for (var i = 0; i < provs.length; i++) bySec[provs[i].name] = provs[i];

		/* 顶部摘要：源数 + 可用/总节点，和主卡口径一致 */
		var alive = 0, total = 0;
		for (var j = 0; j < provs.length; j++) {
			alive += (+provs[j].alive || 0);
			total += (+provs[j].total || 0);
		}
		if (this.manageHeadN) this.manageHeadN.textContent = srcs.length;
		if (this.manageHeadK) {
			this.manageHeadK.textContent = srcs.length == 0
				? '个订阅源，还没有添加'
				: ('个订阅源 · 可用 ' + alive + (total > 0 ? ' / ' + total : '') + ' 节点');
		}

		this.manageList.textContent = '';

		if (srcs.length == 0) {
			this.manageList.appendChild(E('div', { 'class': 'udx-proxy-empty' },
				'还没有订阅源。点右上角「添加订阅源」，粘一个 Clash 格式的 YAML 地址进来 —— ' +
				'出厂不带预置源，加一个才能启动内核。'));
			return;
		}

		for (var k = 0; k < srcs.length; k++)
			this.manageList.appendChild(this.manageRow(srcs[k], bySec[srcs[k].sec]));
	},

	/* 统计胶囊：标签小字 + 数值，值可单独上色 */
	srcChip: function (k, v, cls) {
		return E('span', { 'class': 'udx-src-chip' + (cls ? ' ' + cls : '') }, [
			E('i', {}, k),
			E('b', {}, String(v))
		]);
	},

	manageRow: function (s, p) {
		var self = this;

		/* 过滤表单挂在行内、默认收起：LuCI 的 showModal 是覆盖式的，
		 * 在管理浮窗里再弹一层，关掉之后管理浮窗就回不来了。 */
		var fbox = E('div', { 'class': 'udx-src-form', 'style': 'display:none' });
		var acts = E('div', { 'class': 'udx-src-item-acts' });

		acts.appendChild(E('button', {
			'class': 'btn cbi-button cbi-button-neutral udx-proxy-mini',
			'click': function () { self.toggleInline(s.sec, !s.enabled, s.name); }
		}, s.enabled ? '禁用' : '启用'));

		acts.appendChild(E('button', {
			'class': 'btn cbi-button cbi-button-neutral udx-proxy-mini',
			'click': function () { self.checkInline(s.sec, s.name); }
		}, '检测源'));

		/* 节点过滤：机场动辄两三百个节点，先在源上筛一道，节点表和测速都轻 */
		acts.appendChild(E('button', {
			'class': 'btn cbi-button cbi-button-neutral udx-proxy-mini',
			'click': function () { self.filterInline(s, fbox); }
		}, '节点过滤'));

		acts.appendChild(E('button', {
			'class': 'btn cbi-button udx-proxy-mini',
			'click': function () { self.updateInline(s.sec, s.name); }
		}, '立即更新'));

		acts.appendChild(E('button', {
			'class': 'btn cbi-button cbi-button-remove udx-proxy-mini',
			'click': function () { self.confirmDel(acts, s.sec, s.name); }
		}, '删除'));

		/* 统计来自内核（provider 名 = uci 段名）。禁用 / 还没启动时内核里没有
		 * 这个 provider，那就别摆一排 0，用一个灰胶囊说明原因。 */
		var chips = [];
		if (!p) {
			chips.push(E('span', { 'class': 'udx-src-chip is-dim' },
				s.enabled ? '尚未拉取到节点' : '已禁用，不参与拉取'));
		} else {
			var basis = p.probed > 0 ? p.probed : 0;
			var rate = basis > 0 ? Math.round(p.alive * 100 / basis) : null;
			chips.push(this.srcChip('节点', p.total));
			chips.push(this.srcChip('可用', p.alive + (rate != null ? ' · ' + rate + '%' : ''),
				p.alive > 0 ? 'is-ok' : 'is-bad'));
			chips.push(this.srcChip('最快', p.fastest != null ? p.fastest + ' ms' : '—'));
			chips.push(this.srcChip('更新', fmtTime(p.updated), 'is-dim'));
		}

		/* 过滤生效时明确标出来：节点少了一半时，用户要知道是机场变了还是被筛掉了 */
		if (s.filter || s.exclude) {
			var ftxt = [];
			if (s.filter) ftxt.push('保留 ' + s.filter);
			if (s.exclude) ftxt.push('排除 ' + s.exclude);
			chips.push(E('span', {
				'class': 'udx-src-chip is-dim',
				'title': ftxt.join('；')
			}, '过滤 · ' + ftxt.join('；')));
		}

		return E('div', { 'class': 'udx-src-item' + (s.enabled ? '' : ' is-off') }, [
			E('div', { 'class': 'udx-src-item-hd' }, [
				E('span', { 'class': 'udx-src-item-name' }, s.name),
				E('span', { 'class': 'udx-src-tag ' + (s.enabled ? 'is-on' : 'is-off') },
					s.enabled ? '已启用' : '已禁用'),
				E('span', { 'class': 'udx-src-item-iv' },
					s.interval > 0 ? '每 ' + fmtInterval(s.interval) : '仅手动')
			]),
			E('div', { 'class': 'udx-src-item-url', 'title': s.url }, s.url),
			E('div', { 'class': 'udx-src-chips' }, chips),
			acts,
			fbox
		]);
	},

	/* 行内「节点过滤」表单：两条正则，留空表示不过滤。 */
	filterInline: function (s, box) {
		var self = this;
		box.textContent = '';
		box.style.display = '';

		var inpInc = E('input', {
			'class': 'cbi-input-text',
			'style': 'width:100%;font-family:monospace',
			'placeholder': '只保留：HK|香港|JP|日本　（正则，留空=全要）',
			'value': s.filter || ''
		});
		var inpExc = E('input', {
			'class': 'cbi-input-text',
			'style': 'width:100%;font-family:monospace',
			'placeholder': '排除：过期|剩余|官网　（正则，留空=不排）',
			'value': s.exclude || ''
		});
		var msg = E('div', { 'class': 'udx-src-msg' }, '');

		var save = function () {
			msg.textContent = '保存中…';
			sourceOptsRPC(s.sec, inpInc.value.trim(), inpExc.value.trim())
				.then(function (r) {
					if (!r || !r.ok) {
						msg.textContent = (r && r.error) || '保存失败';
						return;
					}
					box.style.display = 'none';
					box.textContent = '';
					if (self.setMsg) self.setMsg('过滤已保存，内核重启后节点表生效');
					self.doUpdate(s.sec);
					self.refresh();
				}).catch(function (e) { msg.textContent = '' + e; });
		};

		box.appendChild(E('div', { 'class': 'udx-src-form-h' }, '节点过滤'));
		box.appendChild(E('label', {}, [
			E('span', {}, '只保留（正则，留空=全要）'),
			inpInc
		]));
		box.appendChild(E('label', {}, [
			E('span', {}, '排除（正则，留空=不排）'),
			inpExc
		]));
		box.appendChild(msg);
		box.appendChild(E('div', { 'class': 'udx-src-form-acts' }, [
			E('button', {
				'class': 'btn cbi-button cbi-button-positive udx-proxy-mini',
				'click': save
			}, '保存过滤'),
			E('button', {
				'class': 'btn cbi-button udx-proxy-mini',
				'click': function () { box.style.display = 'none'; }
			}, '取消')
		]));
	},

	/* 行内二次确认：比再弹一层 modal 稳，操作区和被删对象在同一个视觉块里 */
	confirmDel: function (acts, sec, label) {
		var self = this;
		this.manageHold = true;
		acts.textContent = '';
		acts.appendChild(E('span', { 'class': 'udx-src-warn' }, '删除「' + label + '」？'));
		acts.appendChild(E('button', {
			'class': 'btn cbi-button cbi-button-remove udx-proxy-mini',
			'click': function () { self.delInline(sec, label); }
		}, '确认删除'));
		acts.appendChild(E('button', {
			'class': 'btn cbi-button udx-proxy-mini',
			'click': function () { self.manageHold = false; self.renderManage(); }
		}, '取消'));
	},

	/* 三个行内动作共用收尾：清忙碌、恢复自动刷新、稍等再读一次状态
	 * （uci 写完到内核热加载 / 重新拉取有延迟） */
	afterInline: function (delay) {
		var self = this;
		this.busy = false;
		this.manageHold = false;
		this.setMsg('');
		setTimeout(function () { self.refresh(); }, delay || 3000);
	},

	delInline: function (sec, label) {
		var self = this;
		if (this.busy) return;
		this.busy = true;
		this.setMsg('正在删除「' + label + '」并重建配置…');

		delRPC(sec).then(function (r) {
			if (!r || !r.ok) {
				self.busy = false;
				self.manageHold = false;
				self.setMsg('');
				ui.addNotification(null, E('p', {},
					'删除失败：' + ((r && r.error) || '未知错误')), 'error');
				self.renderManage();
				return;
			}
			/* 乐观移除：等 3 秒后的 status 回来再变，界面会像卡住 */
			if (self.st && self.st.sources)
				self.st.sources = self.st.sources.filter(function (x) { return x.sec != sec; });
			ui.addNotification(null, E('p', {}, '已删除订阅源 ' + label), 'info');
			self.renderManage();
			if (self.sumCount) self.sumCount.textContent = (self.st.sources || []).length;
			self.afterInline(3000);
		}).catch(function (e) {
			self.busy = false;
			self.manageHold = false;
			self.setMsg('');
			ui.addNotification(null, E('p', {}, '删除失败：' + e), 'error');
			self.renderManage();
		});
	},

	toggleInline: function (sec, enable, label) {
		var self = this;
		if (this.busy) return;
		this.busy = true;
		this.setMsg((enable ? '正在启用「' : '正在禁用「') + label + '」并重建配置…');

		toggleRPC(sec, enable ? '1' : '0').then(function (r) {
			if (!r || !r.ok) {
				self.busy = false;
				self.manageHold = false;
				self.setMsg('');
				ui.addNotification(null, E('p', {},
					'操作失败：' + ((r && r.error) || '未知错误')), 'error');
				self.renderManage();
				return;
			}
			/* 本地先改：开关的反馈必须是即时的，不能等下一次轮询 */
			var srcs = (self.st && self.st.sources) || [];
			for (var i = 0; i < srcs.length; i++)
				if (srcs[i].sec == sec) srcs[i].enabled = !!r.enabled;
			ui.addNotification(null, E('p', {},
				(r.enabled ? '已启用 ' : '已禁用 ') + label), 'info');
			self.renderManage();
			self.afterInline(4000);
		}).catch(function (e) {
			self.busy = false;
			self.manageHold = false;
			self.setMsg('');
			ui.addNotification(null, E('p', {}, '操作失败：' + e), 'error');
			self.renderManage();
		});
	},

	/* 源站自检：不改配置、不重启内核，只让后端把地址拉一遍。
	 * 结论写在浮窗底部的提示行里 —— 这是诊断信息，不该占一条通知。 */
	checkInline: function (sec, label) {
		var self = this;
		if (this.busy) return;
		this.busy = true;
		this.setMsg('正在检查「' + label + '」的订阅地址…');

		checkRPC(sec).then(function (r) {
			self.busy = false;
			if (!r) { self.setMsg(''); return; }
			if (!r.ok) {
				self.setMsg('「' + label + '」不可用：' + (r.error || '未知原因'));
				return;
			}
			if (r.warn)
				self.setMsg('「' + label + '」' + r.warn);
			else if (r.nodes != null)
				self.setMsg('「' + label + '」可以拉取，约 ' + r.nodes + ' 个节点');
			else
				self.setMsg('「' + label + '」可以拉取');
		}).catch(function (e) {
			self.busy = false;
			self.setMsg('检查失败：' + e);
		});
	},

	updateInline: function (sec, label) {
		var self = this;
		if (this.busy) return;
		this.busy = true;
		this.setMsg('正在重新拉取「' + label + '」…');

		updateRPC(sec).then(function (r) {
			self.busy = false;
			self.setMsg('');
			if (!r || !r.ok) {
				/* 后端的 error 已经是翻译过的中文原因，这里补上是谁失败的 */
				ui.addNotification(null, E('p', {},
					'「' + label + '」更新失败：' + ((r && r.error) || '未知错误')), 'error');
				return;
			}
			ui.addNotification(null, E('p', {}, '「' + label + '」已重新拉取'), 'info');
			self.manageHold = false;
			setTimeout(function () { self.refresh(); }, 4000);
		}).catch(function (e) {
			self.busy = false;
			self.setMsg('');
			ui.addNotification(null, E('p', {}, '更新失败：' + e), 'error');
		});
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
		/* 单源更新走浮窗里的行内提示（见 updateInline）；
		 * 这里的 name 为空 = 主卡上的「立即更新订阅」，那才用整屏 modal。 */
		if (name) return this.updateInline(name, this.srcTitle(name));

		this.busy = true;
		ui.showModal(null, [ E('p', { 'class': 'spinning' }, '正在更新全部订阅') ]);

		updateRPC(name).then(function (r) {
			ui.hideModal();
			self.busy = false;
			if (!r || !r.ok) {
				/* 失败的源逐个列出来（名字 + 已翻译的原因），
				 * 别只说「部分失败」让用户自己一个个去试。 */
				var box = [ E('p', {}, '更新失败：' + ((r && r.error) || '未知错误')) ];
				var f = (r && r.failed) || [];
				for (var i = 0; i < f.length; i++)
					box.push(E('p', { 'class': 'udx-proxy-dim' }, '· ' + f[i]));
				ui.addNotification(null, box, 'error');
				return;
			}
			ui.addNotification(null, E('p', {},
				'订阅已更新（' + (r.updated || 0) + ' 个源）'), 'info');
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
		/* 后端只负责「踢一脚」，不等结果 —— provider 健康检查是同步阻塞的，
		 * 399 个节点在 4G 上要跑三分钟左右（2026-12-03 真机实测 175 秒），
		 * 而且客户端断开不会取消，内核会在后台跑完并把延迟写回 history。
		 * 所以这里既不能等（会拿到 HTTP 000），也不能立刻去读（那时还没有
		 * 结果，看起来就是一片 --）。节点列表本身每 15 秒轮询一次，结果会
		 * 陆续出现；这里再补一次 60 秒后的主动刷新。 */
		this.nodeHealthHint.textContent = '测速已在后台开始（免费源节点多，结果会陆续出现）';
		if (this.healthTimer) { clearTimeout(this.healthTimer); this.healthTimer = null; }

		healthRPC(name).then(function (r) {
			self.busy = false;
			if (!r || !r.ok) {
				self.nodeHealthHint.textContent = '';
				ui.addNotification(null, E('p', {}, '测速启动失败：' + ((r && r.error) || '未知错误')), 'error');
				return;
			}
			self.healthTimer = setTimeout(function () {
				self.healthTimer = null;
				self.nodeHealthHint.textContent = '';
				self.refresh();
			}, 60000);
		}).catch(function (e) {
			self.busy = false;
			self.nodeHealthHint.textContent = '';
			ui.addNotification(null, E('p', {}, '测速启动失败：' + e), 'error');
		});
	},

	/* 添加订阅源弹窗：名称、URL、更新间隔、启用 */
	/* 浮窗里的行内新增表单：展开在列表上方，不和列表抢层级 */
	showAddForm: function () {
		var self = this;
		if (!this.manageForm) return;

		this.manageHold = true;
		this.manageForm.textContent = '';

		this.inputSrcName = E('input', {
			'class': 'cbi-input-text', 'placeholder': '例如：我的机场（支持中文）'
		});
		this.inputSrcUrl = E('input', {
			'class': 'cbi-input-text', 'placeholder': 'https://...clash.yml'
		});
		this.inputSrcIv = E('input', {
			'class': 'cbi-input-text', 'type': 'number', 'value': '43200'
		});

		this.manageForm.appendChild(E('div', { 'class': 'udx-src-form-h' }, '新增订阅源'));
		this.manageForm.appendChild(E('div', { 'class': 'udx-src-form-grid' }, [
			E('label', {}, [ '名称（仅显示用，中文也行）', this.inputSrcName ]),
			E('label', {}, [ '更新间隔（秒）', this.inputSrcIv ])
		]));
		this.manageForm.appendChild(E('label', {}, [ '订阅 URL（Clash 格式 YAML）', this.inputSrcUrl ]));
		this.manageForm.appendChild(E('div', { 'class': 'udx-src-form-acts' }, [
			E('button', {
				'class': 'btn cbi-button cbi-button-action udx-proxy-mini',
				'click': function () { self.submitAdd(); }
			}, '保存'),
			E('button', {
				'class': 'btn cbi-button udx-proxy-mini',
				'click': function () { self.hideAddForm(); }
			}, '取消')
		]));

		this.manageForm.style.display = '';
		this.inputSrcName.focus();
	},

	hideAddForm: function () {
		if (this.manageForm) this.manageForm.style.display = 'none';
		this.manageHold = false;
		this.setMsg('');
	},

	submitAdd: function () {
		var self = this;
		var name = (this.inputSrcName.value || '').trim();
		var url = (this.inputSrcUrl.value || '').trim();
		var iv = (this.inputSrcIv.value || '').trim();

		if (name == '') { this.setMsg('名称不能为空'); return; }
		if (url == '') { this.setMsg('订阅 URL 不能为空'); return; }

		this.busy = true;
		this.setMsg('正在添加「' + name + '」并重建配置…');

		/* 第 4 个参数必须传字符串。后端的 ubus 签名把 enabled 声明成
		 * String，rpcd 在进入方法之前就做类型校验，传数字 1 会被直接
		 * 打回 UBUS_STATUS_INVALID_ARGUMENT（前端看到的就是
		 * "ubus code 2: 无效参数"），方法体里的业务校验根本不会执行。 */
		addRPC(name, url, iv, '1').then(function (r) {
			self.busy = false;
			if (!r || !r.ok) {
				self.setMsg('添加失败：' + ((r && r.error) || '未知错误'));
				return;
			}

			/* 乐观插入，浮窗里立刻能看到这一条（节点数等内核拉完才有） */
			if (self.st && self.st.sources && r.sec) {
				self.st.sources.push({
					sec: r.sec, name: name, url: url,
					interval: (+iv || 43200), enabled: true
				});
			}
			if (self.sumCount) self.sumCount.textContent = ((self.st && self.st.sources) || []).length;

			self.hideAddForm();
			self.renderManage();
			ui.addNotification(null, E('p', {},
				r.running === false
					? ('已添加订阅源 ' + name + '，配置已保存；点「启动」后才会生效')
					: ('已添加订阅源 ' + name +
						(r.nodes != null ? '（约 ' + r.nodes + ' 个节点）' : '') +
						'，内核正在拉取节点')), 'info');
			/* 拉不回来 / 是 v2ray 格式这类"能加但可能不好使"的情况，
			 * 单独来一条提醒，别混在成功提示里被忽略 */
			if (r.warn)
				ui.addNotification(null, E('p', {}, '注意：' + r.warn), 'warning');

			/* 拉取要几秒到几十秒，稍等一下再读状态；内核没启动就不测速 */
			setTimeout(function () {
				self.refresh();
				if (r.running === false) return;
				self.doHealth('');
			}, 5000);
		}).catch(function (e) {
			self.busy = false;
			self.setMsg('添加失败：' + e);
		});
	},

	/* 注意：动作用段名（sec，ASCII，= 内核的 provider 名），
	 * 提示文案用显示名（name，可能是中文）。混用就会「看着是这个、动的是那个」。
	 * 删除 / 启停 / 单源更新都在浮窗里行内完成（delInline / toggleInline /
	 * updateInline），不再各自弹一层 modal。 */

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
			/* 手工开/停同时决定"下次开机要不要自己起来"：
			 * 开过就记住，停过就不再自启。这两步分开做，自启设置失败不影响已经起来的进程，
			 * 只是下次开机少一次自动启动 —— 所以失败时只提示，不回滚。
			 * 「重启内核」不改自启，它只是让配置生效。 */
			var autoAct = (action == 'start') ? 'enable' : (action == 'stop' ? 'disable' : null);
			var after = function () {
				/* 内核启动要几秒，等一会儿再读 */
				setTimeout(function () { self.refresh(); }, 3000);
			};
			if (!autoAct)
				return after();
			serviceRPC(autoAct).then(after).catch(after);
		}).catch(function (e) {
			ui.hideModal();
			self.busy = false;
			ui.addNotification(null, E('p', {}, '操作失败：' + e), 'error');
		});
	},

	/* 单独切「开机自启」，不动当前运行状态 */
	doToggleAuto: function (on) {
		var self = this;
		if (this.busy) return;
		this.busy = true;
		serviceRPC(on ? 'enable' : 'disable').then(function (r) {
			self.busy = false;
			if (!r || !r.ok) {
				ui.addNotification(null, E('p', {}, '设置失败：' + ((r && r.error) || '未知错误')), 'error');
			}
			else {
				ui.addNotification(null, E('p', {}, on
					? '已开启开机自启，下次重启会自动启动'
					: '已关闭开机自启，下次重启不会自动启动'), 'info');
			}
			self.refresh();
		}).catch(function (e) {
			self.busy = false;
			ui.addNotification(null, E('p', {}, '设置失败：' + e), 'error');
			self.refresh();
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
