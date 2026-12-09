'use strict';
/* 全站语音媒体引擎（第二批：浏览器 ↔ 设备双向通话音频）。
 * 由三主题 header.ut 全站引入，与 udx-phone-bar.js 配合：phone-bar 在
 * 通话 active 时调 window.udxVoiceMedia.start()，通话结束（idle）调
 * stop()。任何页面都能听到通话对端声音、注入本机麦克风。
 *
 * - ws 连 udx-cellular 媒体端点 :8701（TLS/明文同端口服务端自动探测，
 *   HTTPS 页面用 wss），LuCI 会话 token（ws_token）鉴权；
 * - 媒体帧 AES-256-GCM 二进制（iv||ct||tag），密钥经 voice_keyinfo 拉取
 *   （与号码链路同一把语音专属密钥），HTTP/HTTPS 下均为端到端加密；
 * - 播放链：AudioContext(sampleRate=rate_down) → worklet(udx-voice-play)
 *   → GainNode(扬声器音量) → destination；听筒优先：setSinkId 尽力而为；
 * - 采集链：getUserMedia → GainNode(麦克风音量) → worklet(udx-voice-cap)
 *   → capSink(gain=0) → destination → Int16 累积 20ms → GCM → ws 上行；
 *   AudioContext(sampleRate=rate_up) 让浏览器自动重采样到设备注入速率；
 *   关键：Chromium WebAudio 对未连到 destination 的有输出 AudioWorkletNode
 *   可能不拉取 process()，必须经静音节点落地，否则“能听不能说”；
 * - 仅 secure context（HTTPS）可用，HTTP 访问 start() 直接拒绝（调用方
 *   引导 HTTPS）；AudioContext 被自动播放策略挂起时等首次用户手势 resume。
 * 音量滑条（voice.js 设置页）经 setGains 实时生效，无需重建链路。 */
(function() {
	var state = {
		wanted : false, running : false, starting : false,
		sock : null, token : null, tokenTried : false,
		rateDown : 8000, rateUp : 16000,
		playCtx : null, capCtx : null, playNode : null, capNode : null,
		playGain : null, micGain : null, capSink : null, micStream : null,
		upBuf : null, upLen : 0, upSent : 0,
		speaker : 1, mic : 1, timer : null, retryTimer : null,
		key : null, cryptoKey : null, cryptoPromise : null,
		txChain : Promise.resolve()
	};

	function whenLuCI(cb, tries) {
		tries = tries || 0;
		if (window.L && window.L.rpc && window.L.env)
			return cb();
		if (tries > 100)
			return;
		setTimeout(function() { whenLuCI(cb, tries + 1); }, 100);
	}

	function rpcCall(declare) {
		try {
			return window.L.rpc.declare(declare)();
		} catch (e) {
			return Promise.resolve(null);
		}
	}

	function hexToBytes(hex) {
		if (!hex || hex.length % 2)
			return null;
		var out = new Uint8Array(hex.length / 2);
		for (var i = 0; i < out.length; i++) {
			var v = parseInt(hex.substr(i * 2, 2), 16);
			if (isNaN(v))
				return null;
			out[i] = v;
		}
		return out;
	}

	/* 语音专属密钥（与号码加解密同一把，voice_keyinfo 仅登录会话可见）；
	 * 可重试：拉取失败不置一次性标记，后续调用重试 */
	function ensureKey(cb) {
		if (state.key) {
			cb(state.key);
			return;
		}
		rpcCall({ object : 'udx.cellular', method : 'voice_keyinfo',
			  expect : { '' : {} } }).then(function(r) {
			state.key = hexToBytes(r && r.key);
			cb(state.key);
		}).catch(function() { cb(null); });
	}

	function ensureToken(cb) {
		if (state.token) {
			cb(state.token);
			return;
		}
		rpcCall({ object : 'udx_auth', method : 'ws_token',
			  expect : { '' : {} } }).then(function(r) {
			state.token = (r && r.token) || null;
			cb(state.token);
		});
	}

	/* CryptoKey 缓存：importKey 仅做一次，并发调用共享同一 Promise */
	function ensureCryptoKey(cb) {
		if (state.cryptoKey) {
			cb(state.cryptoKey);
			return;
		}
		if (!state.cryptoPromise) {
			state.cryptoPromise = new Promise(function(resolve) {
				ensureKey(function(key) {
					if (!key || !window.crypto || !crypto.subtle) {
						state.cryptoPromise = null;
						return resolve(null);
					}
					crypto.subtle.importKey('raw', key, { name : 'AES-GCM' },
						false, [ 'encrypt', 'decrypt' ])
						.then(function(k) {
							state.cryptoKey = k;
							resolve(k);
						}).catch(function() {
							state.cryptoPromise = null;
							resolve(null);
						});
				});
			});
		}
		state.cryptoPromise.then(cb);
	}

	/* GCM：in(Uint8Array) → Promise<Uint8Array>（iv||ct||tag 或解密明文） */
	function gcm(data, encrypt) {
		return new Promise(function(resolve, reject) {
			ensureCryptoKey(function(k) {
				if (!k)
					return reject(new Error('no-key'));
				var iv = encrypt ? crypto.getRandomValues(new Uint8Array(12)) : null;
				var alg = { name : 'AES-GCM', iv : encrypt ? iv : data.slice(0, 12), tagLength : 128 };
				var body = encrypt ? data : data.slice(12);
				(encrypt ? crypto.subtle.encrypt(alg, k, body)
					 : crypto.subtle.decrypt(alg, k, body)).then(function(buf) {
					if (!encrypt)
						return resolve(new Uint8Array(buf));
					var ct = new Uint8Array(buf);
					var out = new Uint8Array(12 + ct.length);
					out.set(iv);
					out.set(ct, 12);
					resolve(out);
				}).catch(reject);
			});
		});
	}

	function cleanup() {
		state.running = false;
		state.starting = false;
		try { if (state.sock) state.sock.onclose = null; } catch (e) {}
		try { if (state.sock) state.sock.close(); } catch (e) {}
		state.sock = null;
		try { if (state.micStream) state.micStream.getTracks().forEach(function(t) { t.stop(); }); } catch (e) {}
		state.micStream = null;
		try { if (state.playCtx) state.playCtx.close(); } catch (e) {}
		try { if (state.capCtx) state.capCtx.close(); } catch (e) {}
		state.playCtx = state.capCtx = null;
		state.playNode = state.capNode = null;
		state.playGain = state.micGain = state.capSink = null;
		state.upBuf = null;
		state.upLen = 0;
		state.upSent = 0;
		state.txChain = Promise.resolve();
		clearTimeout(state.retryTimer);
		state.retryTimer = null;
	}

	function applyGains() {
		if (state.playGain)
			state.playGain.gain.value = state.speaker;
		if (state.micGain)
			state.micGain.gain.value = state.mic;
	}

	/* 听筒优先：尽力枚举非默认输出设备（Android Chrome 会暴露听筒），
	 * 失败静默保持默认（免提） */
	function tryEarpiece() {
		if (!state.playCtx || !state.playCtx.destination ||
		    !navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices)
			return;
		navigator.mediaDevices.enumerateDevices().then(function(list) {
			var sink = null;
			list.forEach(function(d) {
				if (d.kind !== 'audiooutput')
					return;
				var label = (d.label || '').toLowerCase();
				if (!sink && (label.indexOf('听筒') >= 0 ||
					      label.indexOf('earpiece') >= 0 ||
					      label.indexOf('receiver') >= 0))
					sink = d.deviceId;
			});
			if (sink && state.playNode && state.playNode.setSinkId)
				return state.playNode.setSinkId(sink).catch(function() {});
		}).catch(function() {});
	}

	/* 手势恢复：AudioContext 被自动播放策略挂起时，任意手势补 resume */
	function gestureResume() {
		[ state.playCtx, state.capCtx ].forEach(function(ctx) {
			if (ctx && ctx.state === 'suspended')
				ctx.resume().catch(function() {});
		});
	}
	document.addEventListener('click', gestureResume, true);
	document.addEventListener('pointerdown', gestureResume, true);
	document.addEventListener('keydown', gestureResume, true);

	function openAudio() {
		return Promise.all([
			state.playCtx.audioWorklet.addModule(
				'/luci-static/resources/udx-voice-worklet.js'),
			state.capCtx.audioWorklet.addModule(
				'/luci-static/resources/udx-voice-worklet.js')
		]).then(function() {
			state.playNode = new AudioWorkletNode(state.playCtx, 'udx-voice-play');
			state.playGain = state.playCtx.createGain();
			state.playNode.connect(state.playGain);
			state.playGain.connect(state.playCtx.destination);
			return navigator.mediaDevices.getUserMedia({
				audio : {
					echoCancellation : true,
					noiseSuppression : true,
					autoGainControl : true
				}
			});
		}).then(function(stream) {
			state.micStream = stream;
			state.capNode = new AudioWorkletNode(state.capCtx, 'udx-voice-cap',
				{ numberOfInputs : 1, numberOfOutputs : 1 });
			state.capNode.port.onmessage = function(e) {
				queueUplink(new Int16Array(e.data));
			};
			state.micGain = state.capCtx.createGain();
			/* 关键：Chromium WebAudio 对未连到 destination 的有输出
			 * AudioWorkletNode 可能不拉取 process()，必须经静音节点落地 */
			state.capSink = state.capCtx.createGain();
			state.capSink.gain.value = 0;
			var src = state.capCtx.createMediaStreamSource(stream);
			src.connect(state.micGain);
			state.micGain.connect(state.capNode);
			state.capNode.connect(state.capSink);
			state.capSink.connect(state.capCtx.destination);
			applyGains();
			tryEarpiece();
			return Promise.all([
				state.playCtx.resume().catch(function() {}),
				state.capCtx.resume().catch(function() {})
			]);
		});
	}

	function resampleInt16(samples, srcRate, dstRate) {
		if (!srcRate || srcRate === dstRate)
			return samples;
		var outLen = Math.max(1, Math.round(samples.length * dstRate / srcRate));
		var out = new Int16Array(outLen);
		var ratio = srcRate / dstRate;
		for (var i = 0; i < outLen; i++) {
			var pos = i * ratio;
			var idx = Math.floor(pos);
			var frac = pos - idx;
			var s0 = samples[idx] || 0;
			var s1 = samples[idx + 1 < samples.length ? idx + 1 : idx] || s0;
			out[i] = Math.round(s0 + (s1 - s0) * frac);
		}
		return out;
	}

	/* 加密并上行一帧（20ms）；txChain 串行发送，避免乱序与并发 importKey */
	function sendUplinkChunk(plain) {
		var bytes = new Uint8Array(plain.buffer, plain.byteOffset, plain.byteLength);
		state.txChain = state.txChain.then(function() {
			return gcm(bytes, true).then(function(blob) {
				if (state.running && state.sock && state.sock.readyState === 1)
					state.sock.send(blob);
			});
		}).catch(function() {});
	}

	/* 上行累积 20ms（320 样本@16k）再加密发送，降低 ws 帧率；worklet
	 * 回调块不一定凑满 320 的倍数，按完整帧循环切分，余量留缓冲防丢尾。
	 * sock 未就绪时 break 暂存余量（不能 continue 空转，防死循环） */
	function queueUplink(samples) {
		if (!state.running || !state.capCtx)
			return;
		if (state.capCtx.sampleRate !== state.rateUp)
			samples = resampleInt16(samples, state.capCtx.sampleRate, state.rateUp);
		var off = 0;
		while (off < samples.length) {
			if (!state.upBuf) {
				state.upBuf = new Int16Array(320);
				state.upLen = 0;
			}
			var take = Math.min(samples.length - off, 320 - state.upLen);
			if (!take)
				break;
			state.upBuf.set(samples.subarray(off, off + take), state.upLen);
			state.upLen += take;
			off += take;
			if (state.upLen < 320)
				break;
			if (!state.sock || state.sock.readyState !== 1)
				break;
			var plain = state.upBuf;
			state.upBuf = null;
			state.upLen = 0;
			sendUplinkChunk(plain);
		}
	}

	function connect() {
		if (!state.wanted || state.running || state.starting)
			return;
		ensureToken(function(token) {
			if (!token) {
				/* ws_token 拉取失败（会话过期/服务未就绪）不放弃：
				 * 5 秒后重试（会重新拉 token，LuCI 会话恢复即可续上） */
				scheduleRetry();
				return;
			}
			var url = (location.protocol === 'https:' ? 'wss://' : 'ws://') +
				  location.hostname + ':8701/';
			state.starting = true;
			var sock;
			try {
				sock = new WebSocket(url);
			} catch (e) {
				state.starting = false;
				scheduleRetry();
				return;
			}
			state.sock = sock;
			sock.binaryType = 'arraybuffer';
			var started = false;
			sock.onopen = function() {
				sock.send(JSON.stringify({ type : 'auth', token : token }));
			};
			sock.onmessage = function(ev) {
				if (ev.data instanceof ArrayBuffer) {
					/* 二进制：服务端只发媒体帧（authed 后） */
					var blob = new Uint8Array(ev.data);
					gcm(blob, false).then(function(plain) {
						if (state.playNode && state.running)
							state.playNode.port.postMessage(
								plain.buffer, [plain.buffer]);
					}).catch(function() {});
					return;
				}
				var m;
				try {
					m = JSON.parse(ev.data);
				} catch (e) {
					return;
				}
				if (m.type === 'hello') {
					sock.send(JSON.stringify({ type : 'media_start' }));
				} else if (m.type === 'media_started') {
					started = true;
					state.rateDown = m.rate_down || 8000;
					state.rateUp = m.rate_up || 16000;
					try {
						state.playCtx = new AudioContext({ sampleRate : state.rateDown });
					} catch (e) {
						state.playCtx = new AudioContext();
					}
					try {
						state.capCtx = new AudioContext({ sampleRate : state.rateUp });
					} catch (e) {
						state.capCtx = new AudioContext();
					}
					openAudio().then(function() {
						state.starting = false;
						state.running = true;
					}).catch(function(e) {
						state.starting = false;
						stop();
					});
				} else if (m.type === 'error') {
					/* 服务端拒绝（token 失效/无通话等）：token 可能随
					 * LuCI 会话过期，作废缓存后 5 秒带新 token 重试，
					 * 不再永久放弃（通话还在时会自动恢复媒体） */
					sock.onclose = null;
					state.token = null;
					state.starting = false;
					try { sock.close(); } catch (e) {}
					state.sock = null;
					scheduleRetry();
				}
			};
			sock.onclose = function(ev) {
				state.starting = false;
				if (started || state.running)
					cleanup();
				state.sock = null;
				if (state.wanted)
					scheduleRetry();
			};
			sock.onerror = function() {};
		});
	}

	function scheduleRetry() {
		clearTimeout(state.retryTimer);
		state.retryTimer = setTimeout(connect, 5000);
	}

	function start() {
		if (!window.isSecureContext && !/^(localhost|127\.0\.0\.1)$/.test(location.hostname))
			return Promise.reject(new Error('insecure'));
		if (state.running || state.wanted)
			return Promise.resolve();
		state.wanted = true;
		ensureKey(function(k) {});
		whenLuCI(function() {
			connect();
		});
		return Promise.resolve();
	}

	function stop() {
		state.wanted = false;
		if (state.running || state.sock || state.starting)
			cleanup();
	}

	function setGains(speaker, mic) {
		if (typeof speaker === 'number' && speaker >= 0 && speaker <= 1)
			state.speaker = speaker;
		if (typeof mic === 'number' && mic >= 0 && mic <= 1)
			state.mic = mic;
		applyGains();
	}

	/* ws keepalive：20s 应用层 ping（服务端回 pong），断线走 onclose 重试 */
	setInterval(function() {
		if (state.sock && state.sock.readyState === 1) {
			try { state.sock.send(JSON.stringify({ type : 'ping' })); } catch (e) {}
		}
	}, 20000);

	window.udxVoiceMedia = { start : start, stop : stop, setGains : setGains };
})();
