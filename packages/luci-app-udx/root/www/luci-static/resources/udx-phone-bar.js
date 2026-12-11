'use strict';
/* 全站来电条（由三主题 header.ut 全站引入，与 udx-nav-badge.js 同款加载方式）。
 * ws 订阅 topic "phone"（udx-notify 转发 /run/udx-cellular/voice-status.json
 * 的变化），任何页面都能看到来电横条：
 *   - 来电（incoming）：号码 + 归属地 + 接听/拒接，循环播默认铃声；
 *   - 呼叫中/通话中（dialing/active）：状态 + 挂断按钮；
 *   - idle 时整条隐藏、铃声停止。
 * 操作经 HTTP ubus 直连方法 udx.cellular voice_answer / voice_hangup，
 * 不进 controller 队列（voice_answer 实现上仍会在服务端排队执行 AT 口命令）。
 * 状态/归属地请求中的号码均为密文（语音专属密钥，与登录/邮箱密钥独立，
 * 共享加解密实现见 udx-voice-crypto.js）。
 * 铃声播放遵循浏览器自动播放策略：未获用户手势时 play() 可能被拒，静默降级，
 * 用户与页面任意交互后恢复。 */
(function() {
	var state = {bar : null, ring : null, number : '', last : '', observer : null,
		     timer : null, pollTimer : null, toastTimer : null,
		     ringPlaying : false, ringBlocked : false};

	function whenLuCI(cb, tries) {
		tries = tries || 0;
		if (window.L && window.L.rpc && window.L.env)
			return cb();
		if (tries > 100)
			return;
		setTimeout(function() { whenLuCI(cb, tries + 1); }, 100);
	}

	/* 来电条是独立脚本，可能不经 LuCI view 的 i18n 初始化，_() 查不到 lmo
	 * 会回退英文。内置中英词典兜底，保证任何加载顺序下都显示中文。 */
	var ZH = {
		'Answer' : '接听',
		'Reject' : '拒接',
		'Hang up' : '挂断',
		'Incoming call' : '来电',
		'Calling…' : '正在呼叫…',
		'In call' : '通话中',
		'Call ended' : '通话结束',
		'Call action failed' : '通话操作失败',
		'Keypad' : '键盘'
	};
	function tx(key) {
		var zh = ZH[key];
		if (zh)
			return zh;
		try {
			return _(key);
		} catch (e) {
			return key;
		}
	}

	var CSS_ID = 'udx-phone-bar-css';

	function ensureCss() {
		if (document.getElementById(CSS_ID))
			return;
		var s = document.createElement('style');
		s.id = CSS_ID;
		s.textContent =
			'#udx-phone-bar{position:fixed;top:50px;left:50%;transform:translateX(-50%);' +
			'z-index:9999;display:none;align-items:center;gap:14px;padding:10px 18px;' +
			'border-radius:10px;background:rgba(28,34,43,.92);color:#fff;' +
			'box-shadow:0 6px 24px rgba(0,0,0,.35);font-size:14px;max-width:min(92vw,560px);' +
			'box-sizing:border-box;}' +
			'#udx-phone-bar .udx-pb-title{font-weight:600;white-space:nowrap;}' +
			'#udx-phone-bar .udx-pb-number{font-weight:700;font-variant-numeric:tabular-nums;' +
			'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;max-width:180px;}' +
			'#udx-phone-bar .udx-pb-loc{font-size:12px;opacity:.75;white-space:nowrap;}' +
			'#udx-phone-bar .udx-pb-main{display:flex;align-items:center;gap:10px;min-width:0;' +
			'flex:1 1 auto;flex-wrap:wrap;}' +
			'#udx-phone-bar button{border:0;border-radius:6px;padding:7px 16px;font-size:13px;' +
			'cursor:pointer;color:#fff;white-space:nowrap;}' +
			'#udx-phone-bar .udx-pb-answer{background:#28a745;}' +
			'#udx-phone-bar .udx-pb-reject,#udx-phone-bar .udx-pb-hangup{background:#dc3545;}' +
			'#udx-phone-bar .udx-pb-keypad{background:#0d6efd;}' +
			'#udx-phone-bar button:hover{opacity:.85;}' +
			'#udx-phone-bar{flex-wrap:wrap;}' +
			'#udx-phone-bar .udx-pb-pad{display:none;flex-wrap:wrap;gap:6px;width:100%;' +
			'padding-top:8px;}' +
			'#udx-phone-bar.udx-pb-open .udx-pb-pad{display:flex;}' +
			'#udx-phone-bar .udx-pb-key{flex:1 1 30%;max-width:31%;padding:10px 0;' +
			'font-size:17px;background:rgba(255,255,255,.14);border:0;border-radius:8px;' +
			'color:#fff;cursor:pointer;}' +
			'#udx-phone-bar .udx-pb-key:active{background:rgba(255,255,255,.3);}' +
			'@media (max-width:48rem){#udx-phone-bar{top:44px;gap:8px;padding:8px 12px;}}' +
			'#udx-phone-toast{position:fixed;top:50px;left:50%;' +
			'transform:translateX(-50%) translateY(-8px);z-index:9999;padding:10px 18px;' +
			'border-radius:10px;background:rgba(28,34,43,.92);color:#fff;font-size:14px;' +
			'box-shadow:0 6px 24px rgba(0,0,0,.35);opacity:0;pointer-events:none;' +
			'transition:opacity .25s,transform .25s;}' +
			'#udx-phone-toast.show{opacity:1;transform:translateX(-50%) translateY(0);}' +
			'@media (max-width:48rem){#udx-phone-toast{top:44px;}}';
		document.head.appendChild(s);
	}

	function ringStart() {
		if (!state.ring) {
			state.ring = new Audio('/luci-static/resources/ringtone-love-flight.mp3');
			state.ring.loop = true;
		}
		/* 已在播放（含启动中）不重置重放：页面任意点击触发的
		 * gestureRetry 只允许在自动播放被拒后补播，不能反复从头放 */
		if (state.ringPlaying)
			return;
		try {
			state.ring.currentTime = 0;
			state.ringPlaying = true;
			state.ringBlocked = false;
			var p = state.ring.play();
			if (p && p.catch)
				p.catch(function() {
					state.ringPlaying = false;
					/* 自动播放被拒：等用户手势后补播一次 */
					state.ringBlocked = true;
				});
		} catch (e) {
			state.ringPlaying = false;
			state.ringBlocked = true;
		}
	}

	function ringStop() {
		state.ringPlaying = false;
		state.ringBlocked = false;
		if (state.ring) {
			try {
				state.ring.pause();
				state.ring.currentTime = 0;
			} catch (e) {
			}
		}
	}

	/* 通话结束提示：横条收起后短暂提示 3 秒（呼出/接听/挂断的返回提示） */
	function endToast() {
		var t = document.getElementById('udx-phone-toast');
		if (!t) {
			t = document.createElement('div');
			t.id = 'udx-phone-toast';
			t.textContent = tx('Call ended');
			document.body.appendChild(t);
		}
		t.classList.add('show');
		clearTimeout(state.toastTimer);
		state.toastTimer = setTimeout(function() {
			t.classList.remove('show');
		}, 3000);
	}

	function call(method, args) {
		args = args || {};
		var fields = Object.keys(args);
		try {
			return window.L.rpc.declare({
				object : 'udx.cellular',
				method : method,
				params : fields,
				expect : {'' : {}}
			}).apply(null, fields.map(function(k) { return args[k]; }));
		} catch (e) {
			return Promise.resolve(null);
		}
	}

	/* 快速刷新：呼出/接听/挂断后不等 udx-notify 的 ≤2 秒轮询推送，前端
	 * 直连 voice_status 短轮询（400ms × 8）立即弹条/收条。暴露给页面：
	 * 语音页呼叫成功后调 window.udxPhoneBar.refresh() 立即弹通话提示 */
	function refresh() {
		clearTimeout(state.pollTimer);
		var tries = 0;
		var tick = function() {
			call('voice_status').then(function(s) {
				if (s)
					apply(s);
			});
			if (++tries < 8)
				state.pollTimer = setTimeout(tick, 400);
		};
		tick();
	}

	function buildBar() {
		if (state.bar)
			return state.bar;
		ensureCss();
		var bar = document.createElement('div');
		bar.id = 'udx-phone-bar';
		bar.appendChild(Object.assign(document.createElement('span'),
			{className : 'udx-pb-title'}));
		var main = document.createElement('span');
		main.className = 'udx-pb-main';
		main.appendChild(Object.assign(document.createElement('span'),
			{className : 'udx-pb-number'}));
		main.appendChild(Object.assign(document.createElement('span'),
			{className : 'udx-pb-loc'}));
		bar.appendChild(main);
		var answer = document.createElement('button');
		answer.className = 'udx-pb-answer';
		answer.addEventListener('click', function() {
			ringStop();
			call('voice_answer').then(function(r) {
				if (r && r.accepted === false)
					window.alert(r.error || tx('Call action failed'));
				refresh();
			});
		});
		var reject = document.createElement('button');
		reject.className = 'udx-pb-reject';
		reject.addEventListener('click', function() {
			ringStop();
			call('voice_hangup').then(function() { refresh(); });
		});
	var hangup = document.createElement('button');
	hangup.className = 'udx-pb-hangup';
	hangup.textContent = tx('Hang up');
	hangup.addEventListener('click', function() {
		ringStop();
		call('voice_hangup').then(function() { refresh(); });
	});
	var keypad = document.createElement('button');
	keypad.className = 'udx-pb-keypad';
	keypad.textContent = tx('Keypad');
	keypad.addEventListener('click', function() {
		bar.classList.toggle('udx-pb-open');
	});
	/* 通话中 DTMF 键盘（IVR 语音菜单导航）：经 ubus voice_dtmf 由
	 * modem 带外发送 AT+VTS，不占用浏览器麦克风/扬声器 */
	var pad = document.createElement('div');
	pad.className = 'udx-pb-pad';
	'123456789*0#'.split('').forEach(function(d) {
		var key = document.createElement('button');
		key.className = 'udx-pb-key';
		key.textContent = d;
		key.addEventListener('click', function(ev) {
			ev.stopPropagation();
			call('voice_dtmf', { digit : d });
		});
		pad.appendChild(key);
	});
	bar.appendChild(answer);
	bar.appendChild(reject);
	bar.appendChild(hangup);
	bar.appendChild(keypad);
	bar.appendChild(pad);
	document.body.appendChild(bar);
	state.bar = bar;
	return bar;
	}

	function apply(s) {
		var st = s && s.state ? s.state : 'idle';
		if (st === state.last)
			return;
		var prev = state.last;
		state.last = st;
		if (st === 'idle') {
			var live = prev !== 'idle' && prev !== '';
			ringStop();
			if (window.udxVoiceMedia)
				window.udxVoiceMedia.stop();
			if (state.bar)
				state.bar.style.display = 'none';
			if (live)
				endToast();
			return;
		}
		var bar = buildBar();
		var title = bar.querySelector('.udx-pb-title');
		var number = bar.querySelector('.udx-pb-number');
		var loc = bar.querySelector('.udx-pb-loc');
		var answer = bar.querySelector('.udx-pb-answer');
		var reject = bar.querySelector('.udx-pb-reject');
		var hangup = bar.querySelector('.udx-pb-hangup');
		var keypad = bar.querySelector('.udx-pb-keypad');
		/* 状态号码为密文（语音专属密钥，与登录/邮箱密钥独立），解密后展示 */
		var raw = (s && s.number) || '';
		var dec = window.udxVoiceCrypto ? window.udxVoiceCrypto.decrypt(raw)
						: Promise.resolve(raw || '');
		dec.then(function(num) {
			if (num !== state.number) {
				state.number = num;
				loc.textContent = '';
				if (num)
					(window.udxVoiceCrypto
						? window.udxVoiceCrypto.encrypt(num)
						: Promise.resolve(num))
						.then(function(enc) {
							return call('voice_loc', { number : enc });
						}).then(function(r) {
							if (r && (r.location || r.sp))
								loc.textContent = [ r.location, r.sp ]
									.filter(function(v) {
										return v && v !== '未知';
									}).join(' · ');
						});
			}
		number.textContent = num || '—';
		answer.style.display = reject.style.display = hangup.style.display = 'none';
		keypad.style.display = 'none';
		bar.classList.remove('udx-pb-open');
		if (st === 'incoming') {
			title.textContent = tx('Incoming call');
			answer.style.display = reject.style.display = '';
			answer.textContent = tx('Answer');
			reject.textContent = tx('Reject');
			ringStart();
			/* 桌面系统通知：仅在状态刚变为 incoming 时发一次，
			 * 页内条只在 LuCI 页面可见，切到桌面/其它标签需靠通知。
			 * 权限首次需用户手势，页面任意点击时请求（见下方 bind）。 */
			if (state.last !== 'incoming' && window.Notification &&
			    Notification.permission === 'granted') {
				try {
					var n = new Notification(
						tx('Incoming call') + ' · ' + (num || '—'),
						{tag : 'udx-incoming', requireInteraction : true,
						 body : loc ? loc : ''});
					n.onclick = function() {
						window.focus();
						try { n.close(); } catch (e) {}
					};
				} catch (e) {}
			}
		} else if (st === 'dialing') {
			title.textContent = tx('Calling…');
			hangup.style.display = '';
			ringStop();
		} else if (st === 'active') {
			title.textContent = tx('In call');
			hangup.style.display = '';
			keypad.style.display = '';
			ringStop();
				/* 第二批媒体流：通话中自动开浏览器↔设备双向音频
				 * （对端声音播放 + 本机麦克风注入）；失败静默 */
				if (window.udxVoiceMedia)
					window.udxVoiceMedia.start().catch(function() {});
			} else {
				bar.style.display = 'none';
				return;
			}
			bar.style.display = 'flex';
		});
	}

	/* 全站 ws 客户端（与 udx-nav-badge.js / sms.js 同款协议）：
	 * hello → auth → subscribe(["phone"])。断线 5s 重连；
	 * auth 被拒不重连，等导航/登录整页加载重跑。 */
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
				expect : {'' : {}}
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

	function ensureWS() {
		if (wsState.socket && wsState.socket.readyState <= 1)
			return;
		if (wsState.timer) {
			clearTimeout(wsState.timer);
			wsState.timer = null;
		}
		getWSToken(function(token) {
			if (!token) {
				/* token 拉取失败（LuCI 会话过期/服务未就绪）：5 秒后
				 * 重试拉取，不再静默放弃等整页刷新 */
				wsState.timer = setTimeout(ensureWS, 5000);
				return;
			}
			var sock;
			try {
				sock = new WebSocket(
					(location.protocol === 'https:' ? 'wss://' : 'ws://') +
					location.hostname + ':8700/cgi-bin/luci');
			} catch (e) {
				return;
			}
			wsState.socket = sock;
		/* ws 保活（ws 鉴权与 HTTP 会话相互独立）：空闲链路可能被
		 * 中间设备无事件掐断，每 20s 发应用层 ping（服务端回 pong），
		 * 90s 无 pong 判定死链强制 close，走 onclose 5s 重连（后台
		 * 标签页定时器会被节流到 60s 一次，窗口留足余量） */
		wsState.pongAt = Date.now();
		var pingTimer = setInterval(function() {
			if (wsState.socket !== sock) {
				clearInterval(pingTimer);
				return;
			}
			if (sock.readyState !== 1)
				return;
			if (Date.now() - wsState.pongAt > 90000) {
				sock.close();
				return;
			}
			try { sock.send(JSON.stringify({ type : 'ping' })); } catch (e) {}
		}, 20000);
			sock.onopen = function() {
				/* 握手期已由 sysauth cookie 鉴权，服务端主动推 hello，
				 * 不再发 auth（udx_auth.ws_token 插件非所有固件都装）。 */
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
			else if (m.type === 'phone')
				apply(m.status);
			else if (m.type === 'error') {
				/* 鉴权被拒（token 随 LuCI 会话过期）：作废缓存 token，
				 * 5 秒后带新 token 重连，不再等整页刷新 */
				sock.onclose = null;
				clearInterval(pingTimer);
				wsState.socket = null;
				wsState.token = null;
				try { sock.close(); } catch (e) {}
				wsState.timer = setTimeout(ensureWS, 5000);
			}
			};
			sock.onclose = function() {
				clearInterval(pingTimer);
				wsState.socket = null;
				wsState.timer = setTimeout(ensureWS, 5000);
			};
		});
	}

	/* 铃声自动播放降级：首次用户手势后若仍来电且此前被拒才补播，
	 * 不重置已在播放的铃声 */
	function gestureRetry() {
		if (state.last === 'incoming' && state.ringBlocked)
			ringStart();
		/* 首次用户手势请求桌面通知权限（浏览器策略要求手势触发）。
		 * granted/denied 都不再重复请求，失败静默降级为页内条。 */
		if (window.Notification && Notification.permission === 'default') {
			try {
				Notification.requestPermission().then(function() {
					/* 结果不处理：来电时再按 permission 决定是否通知 */
				}).catch(function() {});
			} catch (e) {}
		}
	}
	document.addEventListener('click', gestureRetry, true);

	function boot() {
		/* 进页面先拉一次当前状态（错过 ws 推送的来电也能显示） */
		call('voice_status').then(function(s) {
			if (s && s.state)
				apply(s);
		});
		ensureWS();
		/* 全站兜底保活：① 周期 HTTP voice_status 刷新 rpcd 会话
		 * （ubus 会话空闲超时会被掐，刷新页面才恢复的根因），同时
		 * ② ws 推送断链期间仍能拿到来电状态触发响铃。
		 * 通话中（incoming/dialing/active）加密到 2 秒，因为 notifyd
		 * 靠 stat voice-status.json 的 mtime 做 2 秒扫描，接听/挂断
		 * 这类跳变可能刚好落在两次扫描之间；空闲时仍 20 秒省开销。 */
		setInterval(function() {
			call('voice_status').then(function(s) {
				if (s && s.state)
					apply(s);
			});
		}, (state.last && state.last !== 'idle') ? 2000 : 20000);
		/* 切回标签页立即拉一次（后台节流期间可能错过状态跳变） */
		document.addEventListener('visibilitychange', function() {
			if (document.visibilityState !== 'visible')
				return;
			call('voice_status').then(function(s) {
				if (s && s.state)
					apply(s);
			});
			ensureWS();
		});
	}

	/* 供页面主动快速刷新通话状态（语音页呼叫成功后立即弹通话提示） */
	window.udxPhoneBar = { refresh : refresh };

	whenLuCI(boot);
})();
