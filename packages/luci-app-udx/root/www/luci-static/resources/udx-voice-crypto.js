'use strict';
/* 语音号码对称加密共享模块（三主题 header 全站注入，voice.js 与
 * udx-phone-bar.js 共用，与 udx-phone-bar.js 同款加载方式）。
 * - 密钥：设备侧语音专属密钥（udx-cellular voice.key，AES-256-GCM，
 *   首启随机生成，与登录/邮箱/MSISDN 密钥独立），经 ubus voice_keyinfo
 *   下发给已登录会话，本模块每会话拉取一次并仅存内存。
 * - 密文格式 v1:<iv>:<ct>:<tag>（hex），与后端 udx-cellular 一致；
 *   WebCrypto GCM 输出为 ct||tag，打包时拆出 tag、解密时拼回。
 * - 非安全上下文（HTTP）无 crypto.subtle，回退到内置纯 JS AES-256-GCM
 *   实现（crypto.getRandomValues 在 HTTP 下仍可用，仅 subtle 受限），
 *   两套实现对同一密文格式互通。 */
(function() {
	var state = { bytes : null, pending : null };

	function subtleOk() {
		return typeof crypto !== 'undefined' && crypto.subtle != null &&
			typeof crypto.subtle.encrypt === 'function';
	}

	function whenLuCI(cb, tries) {
		tries = tries || 0;
		if (window.L && window.L.rpc && window.L.env)
			return cb();
		if (tries > 100)
			return;
		setTimeout(function() { whenLuCI(cb, tries + 1); }, 100);
	}

	function toHex(bytes) {
		return Array.prototype.map.call(bytes,
			function(b) { return (b < 16 ? '0' : '') + b.toString(16); }).join('');
	}

	function fromHex(hex) {
		var out = new Uint8Array(hex.length / 2);
		for (var i = 0; i < out.length; i++)
			out[i] = parseInt(hex.substr(i * 2, 2), 16);
		return out;
	}

	function ensureKey(cb) {
		if (state.bytes)
			return cb(state.bytes);
		if (state.pending)
			return state.pending.then(function() { cb(state.bytes); },
						  function() { cb(null); });
		whenLuCI(function() {
			state.pending = window.L.rpc.declare({
				object : 'udx.cellular',
				method : 'voice_keyinfo',
				expect : { '' : {} }
			})().then(function(r) {
				if (r && typeof r.key === 'string' && r.key.length === 64)
					state.bytes = fromHex(r.key);
				cb(state.bytes);
			}).catch(function() { cb(null); });
		});
	}

	/* ---------- 纯 JS AES-256-GCM（非安全上下文回退；仅服务 ≤20 字节号码，不做性能优化） ---------- */

	function xtime(a) {
		return ((a << 1) ^ ((a & 0x80) ? 0x1b : 0)) & 255;
	}

	/* SBOX 由 GF(2^8) 逆元 + 仿射变换程序化生成，避免 256 字节字面量抄错 */
	var SBOX = (function() {
		var exp = new Array(256), log = new Array(256), s = new Uint8Array(256);
		var x = 1;
		for (var i = 0; i < 255; i++) {
			exp[i] = x;
			log[x] = i;
			x ^= xtime(x);   /* 生成元 3 连乘 */
		}
		exp[255] = exp[0];   /* 3^255 = 3^0，逆元查表回绕 */
		for (var v = 0; v < 256; v++) {
			var b = v ? exp[255 - log[v]] : 0, r = b;
			for (var k = 0; k < 4; k++) {
				b = ((b << 1) | (b >>> 7)) & 255;
				r ^= b;
			}
			s[v] = (r ^ 0x63) & 255;
		}
		return s;
	})();

	function expandKey(key) {   /* AES-256：60 个 32 位字（240 字节展开） */
		var w = new Uint8Array(240);
		w.set(key);
		var rcon = 1;
		for (var i = 8; i < 60; i++) {
			var t0 = w[(i - 1) * 4], t1 = w[(i - 1) * 4 + 1],
			    t2 = w[(i - 1) * 4 + 2], t3 = w[(i - 1) * 4 + 3];
			if (i % 8 === 0) {
				var n0 = SBOX[t1] ^ rcon, n1 = SBOX[t2],
				    n2 = SBOX[t3], n3 = SBOX[t0];
				rcon = xtime(rcon);
				t0 = n0; t1 = n1; t2 = n2; t3 = n3;
			} else if (i % 8 === 4) {
				t0 = SBOX[t0]; t1 = SBOX[t1]; t2 = SBOX[t2]; t3 = SBOX[t3];
			}
			w[i * 4]     = w[(i - 8) * 4]     ^ t0;
			w[i * 4 + 1] = w[(i - 8) * 4 + 1] ^ t1;
			w[i * 4 + 2] = w[(i - 8) * 4 + 2] ^ t2;
			w[i * 4 + 3] = w[(i - 8) * 4 + 3] ^ t3;
		}
		return w;
	}

	function aesBlock(w, block) {   /* AES-256 单块加密（CTR / J0 / GHASH-H） */
		var s = new Uint8Array(block);
		var i, j, r, a, b, c, d;
		for (i = 0; i < 16; i++)
			s[i] ^= w[i];
		for (r = 1; r <= 14; r++) {
			for (i = 0; i < 16; i++)
				s[i] = SBOX[s[i]];
			/* shiftRows（列主序 s[4*c + r]，行 r 左旋 r 字节；14 轮全有） */
			for (i = 1; i < 4; i++)
				for (j = 0; j < i; j++) {
					a = s[i]; b = s[4 + i]; c = s[8 + i]; d = s[12 + i];
					s[i] = b; s[4 + i] = c; s[8 + i] = d; s[12 + i] = a;
				}
			/* mixColumns（末轮没有） */
			if (r < 14) {
				for (i = 0; i < 16; i += 4) {
					a = s[i]; b = s[i + 1]; c = s[i + 2]; d = s[i + 3];
					s[i]     = xtime(a) ^ (xtime(b) ^ b) ^ c ^ d;
					s[i + 1] = a ^ xtime(b) ^ (xtime(c) ^ c) ^ d;
					s[i + 2] = a ^ b ^ xtime(c) ^ (xtime(d) ^ d);
					s[i + 3] = (xtime(a) ^ a) ^ b ^ c ^ xtime(d);
				}
			}
			for (i = 0; i < 16; i++)
				s[i] ^= w[r * 16 + i];
		}
		return s;
	}

	/* GCM 128 位域乘（NIST SP 800-38D 位序：byte0 的 MSB 为 x_0） */
	function gfMul(x, y) {
		var z = new Uint8Array(16), v = new Uint8Array(y);
		for (var i = 0; i < 128; i++) {
			if ((x[i >> 3] >> (7 - (i & 7))) & 1)
				for (var j = 0; j < 16; j++)
					z[j] ^= v[j];
			var carry = v[15] & 1;
			for (var j = 15; j > 0; j--)
				v[j] = ((v[j] >>> 1) | (v[j - 1] << 7)) & 255;
			v[0] = (v[0] >>> 1) & 255;
			if (carry)
				v[0] ^= 0xe1;
		}
		return z;
	}

	/* 返回 ct||tag（加密）或明文（解密，tag 校验失败抛错）。
	 * iv 必须 12 字节；AAD 恒为空。 */
	function pureGcm(key, iv, data, isEncrypt) {
		var w = expandKey(key);
		var j0 = new Uint8Array(16);
		j0.set(iv);
		j0[15] = 1;
		var src = isEncrypt ? data : data.subarray(0, data.length - 16);
		var tagIn = isEncrypt ? null : data.subarray(data.length - 16);
		/* CTR 先行（加密：明文→密文；解密：密文→明文）。
		 * 首个数据块用 inc32(J0)；J0 本身只用于 tag 的 E(K,J0)。 */
		var out = new Uint8Array(src.length);
		var c = j0.slice();
		for (var k = 15; k >= 12; k--) {
			c[k] = (c[k] + 1) & 255;
			if (c[k])
				break;
		}
		var off, j;
		for (off = 0; off < src.length; off += 16) {
			var ks = aesBlock(w, c);
			var n = Math.min(16, src.length - off);
			for (j = 0; j < n; j++)
				out[off + j] = src[off + j] ^ ks[j];
			for (var k2 = 15; k2 >= 12; k2--) {
				c[k2] = (c[k2] + 1) & 255;
				if (c[k2])
					break;
			}
		}
		/* GHASH 输入恒为密文：加密取 CTR 输出，解密取输入密文（AAD 空） */
		var mac = isEncrypt ? out : src;
		var h = aesBlock(w, new Uint8Array(16));
		var acc = new Uint8Array(16);
		for (off = 0; off + 16 <= mac.length; off += 16) {
			for (j = 0; j < 16; j++)
				acc[j] ^= mac[off + j];
			acc = gfMul(acc, h);
		}
		if (mac.length % 16) {
			/* 尾部残块零填充后同样进 GHASH（号码普遍 <16 字节，必经路径） */
			var tail = new Uint8Array(16);
			tail.set(mac.subarray(off));
			for (j = 0; j < 16; j++)
				acc[j] ^= tail[j];
			acc = gfMul(acc, h);
		}
		var lenb = new Uint8Array(16);
		var bits = mac.length * 8;
		lenb[8]  = Math.floor(bits / 4294967296) & 255;
		lenb[12] = (bits >>> 24) & 255;
		lenb[13] = (bits >>> 16) & 255;
		lenb[14] = (bits >>> 8) & 255;
		lenb[15] = bits & 255;
		for (j = 0; j < 16; j++)
			acc[j] ^= lenb[j];
		acc = gfMul(acc, h);
		var ej0 = aesBlock(w, j0);
		var tag = new Uint8Array(16);
		for (j = 0; j < 16; j++)
			tag[j] = ej0[j] ^ acc[j];
		if (isEncrypt) {
			var all = new Uint8Array(out.length + 16);
			all.set(out);
			all.set(tag, out.length);
			return all;
		}
		for (j = 0; j < 16; j++)
			if (tag[j] !== tagIn[j])
				throw new Error('GCM tag mismatch');
		return out;
	}

	/* crypto.getRandomValues 在非安全上下文同样可用 */
	function randBytes(n) {
		return crypto.getRandomValues(new Uint8Array(n));
	}

	function packBlob(iv, ctTag) {
		return 'v1:' + toHex(iv) + ':' +
			toHex(ctTag.subarray(0, ctTag.length - 16)) + ':' +
			toHex(ctTag.subarray(ctTag.length - 16));
	}

	/* 明文号码 → "v1:iv:ct:tag"；无密钥时原样返回（明文兼容通道） */
	function encrypt(number) {
		if (!number)
			return Promise.resolve('');
		return new Promise(function(resolve) {
			ensureKey(function(bytes) {
				if (!bytes)
					return resolve(number);
				var data = new TextEncoder().encode(number);
				if (subtleOk()) {
					var iv = randBytes(12);
					importKey(bytes).then(function(key) {
						return crypto.subtle.encrypt(
							{ name : 'AES-GCM', iv : iv, tagLength : 128 },
							key, data);
					}).then(function(ct) {
						resolve(packBlob(iv, new Uint8Array(ct)));
					}).catch(function() { resolve(number); });
				} else {
					try {
						var iv = randBytes(12);
						resolve(packBlob(iv, pureGcm(bytes, iv, data, true)));
					} catch (e) {
						resolve(number);
					}
				}
			});
		});
	}

	function importKey(raw) {
		return crypto.subtle.importKey('raw', raw,
			{ name : 'AES-GCM' }, false, [ 'encrypt', 'decrypt' ]);
	}

	/* "v1:iv:ct:tag" → 明文；非 v1 前缀原样透传（后端明文兼容通道） */
	function decrypt(blob) {
		if (!blob || typeof blob !== 'string' || blob.substring(0, 3) !== 'v1:')
			return Promise.resolve(blob || '');
		return new Promise(function(resolve) {
			ensureKey(function(bytes) {
				if (!bytes)
					return resolve(blob);
				var parts = blob.split(':');
				if (parts.length !== 4)
					return resolve(blob);
				var iv = fromHex(parts[1]);
				var body = fromHex(parts[2]);
				var tag = fromHex(parts[3]);
				var data = new Uint8Array(body.length + tag.length);
				data.set(body);
				data.set(tag, body.length);
				if (subtleOk()) {
					importKey(bytes).then(function(key) {
						return crypto.subtle.decrypt(
							{ name : 'AES-GCM', iv : iv, tagLength : 128 },
							key, data);
					}).then(function(plain) {
						resolve(new TextDecoder().decode(plain));
					}).catch(function() { resolve(blob); });
				} else {
					try {
						resolve(new TextDecoder().decode(
							pureGcm(bytes, iv, data, false)));
					} catch (e) {
						resolve(blob);
					}
				}
			});
		});
	}

	window.udxVoiceCrypto = { encrypt : encrypt, decrypt : decrypt, subtleOk : subtleOk };
})();
