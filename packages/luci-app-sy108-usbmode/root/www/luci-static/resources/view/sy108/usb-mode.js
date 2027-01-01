// SPDX-License-Identifier: GPL-2.0-only
'use strict';
'require view';
'require fs';
'require ui';

function parseStatus(text) {
	var out = {};
	String(text || '').replace(/\r/g, '').split('\n').forEach(function(line) {
		var i = line.indexOf('=');
		if (i > 0)
			out[line.slice(0, i)] = line.slice(i + 1);
	});
	return out;
}

function run(args) {
	return fs.exec('/usr/libexec/sy108-usbmode', args).then(function(res) {
		if (res.code !== 0)
			throw new Error(res.stderr || res.stdout || _('Command failed'));
		return res.stdout || '';
	});
}

function runU(args) {
	return fs.exec('/usr/sbin/udx-usbctl', args).then(function(res) {
		if (res.code !== 0)
			throw new Error(res.stderr || res.stdout || _('Command failed'));
		return res.stdout || '';
	});
}

function kv(label, value, hint) {
	return E('div', { 'style': 'display:flex;gap:1em;padding:.35em 0;border-bottom:1px solid rgba(128,128,128,.15)' }, [
		E('div', { 'style': 'min-width:10em;font-weight:600' }, label),
		E('div', { 'style': 'flex:1' }, value || '--'),
		hint ? E('div', { 'style': 'opacity:.7;font-size:.9em' }, hint) : ''
	]);
}

function btn(title, cls, onclick, disabled) {
	return E('button', {
		'class': 'btn ' + (cls || ''),
		'type': 'button',
		'disabled': disabled ? '' : null,
		'click': onclick
	}, title);
}

return view.extend({
	load() {
		return Promise.all([
			run([ 'status' ]).then(parseStatus).catch(function() { return {}; }),
			runU([ 'status' ]).then(parseStatus).catch(function() { return {}; })
		]);
	},

	render(loadData) {
		var status = loadData[0] || {};
		var gstInit = loadData[1] || {};
		var box = E('div', { 'class': 'cbi-section' });
		var gbox = E('div', { 'class': 'cbi-section' });
		var poll = { timer: null };

		function refresh() {
			return run([ 'status' ]).then(parseStatus).then(paint).catch(function(e) {
				ui.addNotification(null, E('p', {}, e.message), 'warning');
			});
		}

		function schedule(active) {
			if (active && !poll.timer)
				poll.timer = setInterval(refresh, 3000);
			else if (!active && poll.timer) {
				clearInterval(poll.timer);
				poll.timer = null;
			}
		}

		function confirmSwitch(mode) {
			ui.showModal(_('Switch USB role'), [
				E('p', {}, _('Write the %s kernel into the UBI boot volume and reboot now? The current SSH/LuCI session will be interrupted.').format(mode)),
				E('div', { 'class': 'cbi-section-actions' }, [
					btn(_('Cancel'), '', ui.hideModal),
					btn(_('Switch to %s').format(mode), 'primary', function() {
						ui.hideModal();
						run([ 'switch', mode ]).then(function(out) {
							ui.addNotification(null, E('p', {}, out.trim() || _('Background switch started')), 'info');
							return refresh();
						}).catch(function(e) {
							ui.addNotification(null, E('p', {}, e.message), 'warning');
						});
					})
				])
			]);
		}

		function setAuto(enabled) {
			run([ 'auto', enabled ? 'on' : 'off' ]).then(function() {
				ui.addNotification(null, E('p', {}, enabled ? _('Auto probing enabled') : _('Manual mode enabled')), 'info');
				return refresh();
			}).catch(function(e) {
				ui.addNotification(null, E('p', {}, e.message), 'warning');
			});
		}

		function paint(st) {
			var switching = st.switching === 'yes';
			var hostReady = st.host_ready === 'yes';
			var deviceReady = st.device_ready === 'yes';
			var auto = st.auto === '1';

			box.replaceChildren(
				E('h3', {}, _('USB role')),
				E('div', {}, [
					kv(_('Running role'), st.running, _('Detected from the USB gadget controller')),
					kv(_('Boot volume kernel'), st.boot_kernel, _('Full-content match against staged kernels')),
					kv(_('Next boot marker'), st.mode),
					kv(_('Background switch'), switching ? _('In progress → %s').format(st.switch_target) : _('Idle')),
					kv(_('Host kernel ready'), hostReady ? _('Yes') : _('No')),
					kv(_('Device kernel ready'), deviceReady ? _('Yes') : _('No')),
					kv(_('Auto probe'), auto ? _('On') : _('Off (manual)')),
					kv(_('Trigger'), st.trigger || '--')
				]),
				E('div', { 'style': 'display:flex;gap:.5em;flex-wrap:wrap;margin-top:1em' }, [
					btn(_('Switch to HOST'), 'primary', function() { confirmSwitch('host'); }, switching || !hostReady),
					btn(_('Switch to Device'), '', function() { confirmSwitch('device'); }, switching || !deviceReady),
					btn(_('Refresh'), '', refresh),
					auto ? btn(_('Disable auto probe'), '', function() { setAuto(false); }) :
						btn(_('Enable auto probe'), '', function() { setAuto(true); })
				]),
				E('p', { 'style': 'margin-top:1em;opacity:.75' },
					_('Manual switch runs in a detached background worker, writes the selected kernel into the UBI boot volume and reboots. Auto probing is off by default; enable it only for unattended host/device detection.'))
			);
			schedule(switching);
		}

		var profSelect = E('select', { 'style': 'width:100%' }, [
			[ 'ncm', 'NCM · PAM U3 硬件加速' ],
			[ 'ncm-software', 'NCM · 软件通路' ],
			[ 'rndis', 'RNDIS · PAM U3' ],
			[ 'rndis-software', 'RNDIS · 软件通路' ],
			[ 'ecm', 'CDC-ECM · 软件通路' ]
		].map(function(p) {
			return E('option', { 'value': p[0] }, p[1]);
		}));
		var acmSelect = E('select', { 'style': 'width:100%' }, [
			E('option', { 'value': 'no-acm' }, _('不启用 ACM 串口')),
			E('option', { 'value': 'acm' }, _('启用 ACM 串口终端（需已设 root 密码）'))
		]);
		var gPoll = { timer: null, count: 0 };

		function refreshGadget() {
			return runU([ 'status' ]).then(parseStatus).then(paintGadget).catch(function(e) {
				ui.addNotification(null, E('p', {}, e.message), 'warning');
			});
		}

		function paintGadget(st) {
			var busy = !!st.pending;
			var prof = st.profile || 'ncm';
			profSelect.value = prof;
			profSelect.disabled = busy;
			acmSelect.value = st.acm === '1' ? 'acm' : 'no-acm';
			acmSelect.disabled = busy;
			gbox.replaceChildren(
				E('h3', {}, _('USB 管理口模式（Gadget Profile）')),
				E('div', {}, [
					kv(_('当前模式'), st.profile || '--', _('applied profile')),
					kv(_('串口 ACM'), st.acm === '1' ? _('已启用') : _('未启用')),
					kv(_('UDC 状态 / 速率'), (st.state || '--') + ' / ' + (st.speed || '--')),
					kv(_('后台任务'), st.pending ? _('排队/执行中: %s').format(st.pending) : _('空闲')),
					kv(_('上次结果'), st.result || '--'),
					kv(_('DHCP 就绪'), st.dhcp_readiness || '--', st.dhcp_reason || '')
				]),
				E('div', { 'style': 'margin-top:1em;max-width:28em' }, [
					E('label', { 'style': 'display:block;font-weight:600;margin-bottom:4px' }, _('USB 协议与数据通路')),
					profSelect
				]),
				E('div', { 'style': 'margin-top:.6em;max-width:28em' }, [
					E('label', { 'style': 'display:block;font-weight:600;margin-bottom:4px' }, _('串口控制台')),
					acmSelect
				]),
				E('div', { 'style': 'display:flex;gap:.5em;margin-top:1em' }, [
					btn(_('应用 USB 模式'), 'primary', applyGadget, busy),
					btn(_('刷新'), '', refreshGadget)
				]),
				E('p', { 'style': 'margin-top:1em;opacity:.75' },
					_('由 udx-usb 后台任务执行：切换协议/PAM 模式会保存配置并重启生效；同协议下启停 ACM 串口为热重绑，无需重启。重启期间请稍后刷新页面。'))
			);
			if (!busy && gPoll.timer) {
				clearInterval(gPoll.timer);
				gPoll.timer = null;
			}
		}

		function applyGadget() {
			var p = profSelect.value, a = acmSelect.value;
			runU([ 'switch', p, a ]).then(function(out) {
				ui.addNotification(null, E('p', {}, out.trim() || _('USB mode request queued')), 'info');
				gPoll.count = 0;
				if (!gPoll.timer)
					gPoll.timer = setInterval(function() {
						gPoll.count++;
						if (gPoll.count > 20 && gPoll.timer) {
							clearInterval(gPoll.timer);
							gPoll.timer = null;
						}
						refreshGadget();
					}, 3000);
				return refreshGadget();
			}).catch(function(e) {
				ui.addNotification(null, E('p', {}, e.message), 'warning');
			});
		}

		paint(status || {});
		paintGadget(gstInit || {});
		return E('div', {}, [ box, gbox ]);
	},

	handleSave: null,
	handleSaveApply: null,
	handleReset: null
});
