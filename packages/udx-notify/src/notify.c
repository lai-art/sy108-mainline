/* SPDX-License-Identifier: GPL-2.0-only */
/* udx-notifyd: 独立 WebSocket 通知守护（WP5）。
 * 单一 ws 通道按类型分类推送（后续其它消息复用），LuCI 会话鉴权，
 * 取代短信页面的轮询。 */
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <json-c/json.h>
#include <libubox/blobmsg.h>
#include <libubox/uloop.h>
#include <libubus.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <openssl/ssl.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <syslog.h>
#include <time.h>
#include <unistd.h>
#include <uci.h>

typedef struct json_object J;

#define MAX_CLIENTS 16
#define MAX_PAYLOAD 8192
#define WS_GUID "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
#define HISTORY "/run/udx-cellular/sms-history.json"
#define VSTATUS "/run/udx-cellular/voice-status.json"
/* voice-status.json 轮询间隔。接听/挂断的状态跳变可能只持续几百毫秒
 * （弱网下呼叫刚建立就被网络释放），2s 会整段漏掉，前端只能停在
 * 上一个状态。500ms 让 push 跟上跳变；stat+mtime 比较本身很轻。 */
#define SCAN_MS 500
#define PING_MS 25000
#define TLS_CERT "/etc/ssl/uhttpd.crt"
#define TLS_KEY "/etc/ssl/uhttpd.key"

/* 同端口自动探测：accept 后窥探首字节区分明文/TLS，见 client_cb */
enum { TLS_PENDING = 0, TLS_PLAIN, TLS_HANDSHAKE, TLS_ACTIVE };

struct client {
	struct uloop_fd fd;
	bool upgraded, authed, closing, write_wanted;
	SSL *ssl; /* wss 连接句柄；明文 ws 为 NULL */
	uint8_t tls_state; /* enum TLS_*，PENDING=0 与 calloc 零值匹配 */
	bool sub_sms; /* 已订阅的 topic；后续新消息类型在此扩展 */
	bool sub_phone; /* topic "phone"：来电/通话状态（udx-cellular voice） */
	long long connected_ms; /* 接入时刻（CLOCK_MONOTONIC），未 auth 超时踢除用 */
	uint8_t inbuf[MAX_PAYLOAD * 2];
	size_t inlen;
	uint8_t outbuf[MAX_PAYLOAD];
	size_t outlen, outoff;
	/* +1: ws_input writes a NUL terminator at frag[fraglen], and fraglen may
	 * legally equal MAX_PAYLOAD. */
	uint8_t frag[MAX_PAYLOAD + 1];
	size_t fraglen;
};

static void handshake(struct client *cl);

static struct client *clients[MAX_CLIENTS];
static struct uloop_fd listener;
static struct uloop_timeout scan, pinger;
static long long last_stamp;
static int port_number = 8700;
static SSL_CTX *g_ssl; /* 证书加载失败时为 NULL，自动降级纯明文 ws */

static long long now_ms(void)
{
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

/* ---------- SHA1 + base64（仅用于 ws 握手 Accept） ---------- */

static void sha1(const uint8_t *data, size_t len, uint8_t out[20])
{
	uint32_t h[5] = {0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0};
	/* PKCS 填充：0x80 + 零填充 + 8 字节长度，总长对齐 64 字节块 */
	memset(out, 0, 20);
	size_t total = ((len + 1 + 8 + 63) / 64) * 64;
	uint8_t *msg = calloc(total, 1);
	if (!msg)
		return;
	memcpy(msg, data, len);
	msg[len] = 0x80;
	uint64_t bits = (uint64_t)len * 8;
	for (size_t i = 0; i < 8; i++)
		msg[total - 1 - i] = (uint8_t)(bits >> (8 * i));
	for (size_t off = 0; off + 64 <= total; off += 64) {
		uint32_t w[80];
		for (size_t i = 0; i < 16; i++)
			w[i] = (uint32_t)msg[off + i * 4] << 24 |
			       (uint32_t)msg[off + i * 4 + 1] << 16 |
			       (uint32_t)msg[off + i * 4 + 2] << 8 |
			       (uint32_t)msg[off + i * 4 + 3];
		for (size_t i = 16; i < 80; i++)
			w[i] = (w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]) << 1 |
			       ((w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16]) >> 31);
		uint32_t a = h[0], b = h[1], c = h[2], d = h[3], e = h[4];
		for (size_t i = 0; i < 80; i++) {
			uint32_t f, k;
			if (i < 20) {
				f = (b & c) | (~b & d);
				k = 0x5a827999;
			} else if (i < 40) {
				f = b ^ c ^ d;
				k = 0x6ed9eba1;
			} else if (i < 60) {
				f = (b & c) | (b & d) | (c & d);
				k = 0x8f1bbcdc;
			} else {
				f = b ^ c ^ d;
				k = 0xca62c1d6;
			}
			uint32_t tmp = (a << 5 | a >> 27) + f + e + k + w[i];
			e = d;
			d = c;
			c = b << 30 | b >> 2;
			b = a;
			a = tmp;
		}
		h[0] += a;
		h[1] += b;
		h[2] += c;
		h[3] += d;
		h[4] += e;
	}
	free(msg);
	for (size_t i = 0; i < 5; i++)
		for (size_t j = 0; j < 4; j++)
			out[i * 4 + j] = (uint8_t)(h[i] >> (24 - j * 8));
}

static void b64(const uint8_t *in, size_t len, char *out)
{
	static const char tab[] = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
	size_t o = 0;
	for (size_t i = 0; i < len; i += 3) {
		uint32_t v = in[i] << 16 | (i + 1 < len ? in[i + 1] << 8 : 0) |
			     (i + 2 < len ? in[i + 2] : 0);
		out[o++] = tab[v >> 18 & 63];
		out[o++] = tab[v >> 12 & 63];
		out[o++] = i + 1 < len ? tab[v >> 6 & 63] : '=';
		out[o++] = i + 2 < len ? tab[v & 63] : '=';
	}
	out[o] = 0;
}

/* ---------- 会话鉴权（LuCI 会话 SID） ---------- */

static void session_cb(struct ubus_request *req, int type, struct blob_attr *msg)
{
	bool *ok = req->priv;
	(void)type;
	/* rpcd 25.12 的 session.get 只回 { values: {...} }，不回显 sid；
	 * 会话不存在/失效时返回错误码，本回调不会收到消息——因此
	 * 收到任何非空消息即视为会话有效（匿名全 0 已在入口拒绝） */
	if (msg)
		*ok = true;
}

static bool session_valid(const char *sid)
{
	/* 匿名会话（全 0）不具名权限，不得用于 ws 鉴权 */
	if (!strcmp(sid, "00000000000000000000000000000000"))
		return false;
	for (const char *s = sid; *s; s++)
		if (!((*s >= '0' && *s <= '9') || (*s >= 'a' && *s <= 'f')))
			return false;
	if (strlen(sid) != 32)
		return false;
	struct ubus_context *ctx = ubus_connect(NULL);
	if (!ctx)
		return false;
	bool ok = false;
	uint32_t id;
	if (ubus_lookup_id(ctx, "session", &id) == 0) {
		struct blob_buf b = {0};
		blob_buf_init(&b, 0);
		blobmsg_add_string(&b, "ubus_rpc_session", sid);
		ubus_invoke(ctx, id, "get", b.head, session_cb, &ok, 2000);
		blob_buf_free(&b);
	}
	ubus_free(ctx);
	return ok;
}

/* ---------- 低层收发 ---------- */

static void client_close(struct client *cl)
{
	if (cl->closing)
		return;
	cl->closing = true;
	uloop_fd_delete(&cl->fd);
	if (cl->ssl) {
		SSL_shutdown(cl->ssl); /* best-effort，非阻塞下返回值忽略 */
		SSL_free(cl->ssl);
		cl->ssl = NULL;
	}
	close(cl->fd.fd);
}

/* 关闭只做标记，内存由扫描周期统一回收：
 * 回调栈内直接 free 会让调用方拿到悬垂指针（崩溃循环根因） */
static void sweep_clients(void)
{
	for (size_t i = 0; i < MAX_CLIENTS; i++)
		if (clients[i] && clients[i]->closing) {
			free(clients[i]);
			clients[i] = NULL;
		}
}

/* uloop 是水平触发：WRITE 事件按需动态挂载，避免空闲连接忙轮询 */
static void watch_write(struct client *cl, bool want)
{
	if (cl->write_wanted == want)
		return;
	uloop_fd_delete(&cl->fd);
	uloop_fd_add(&cl->fd, ULOOP_READ | (want ? ULOOP_WRITE : 0));
	cl->write_wanted = want;
}

/* ---------- TLS 读写包装 ----------
 * SSL 的 WANT_READ/WANT_WRITE 统一映射为 EAGAIN，复用明文路径的
 * watch_write 重试机制；SSL_write WANT_READ（重协商类）依赖
 * client_cb 中“outbuf 有积压即在 READ 事件续传 flush”兜底。
 * 未启用部分写模式时 SSL_write 成功即全部写完，重试参数一致 */
static ssize_t x_read(struct client *cl, void *buf, size_t len)
{
	if (!cl->ssl)
		return read(cl->fd.fd, buf, len);
	int n = SSL_read(cl->ssl, buf, (int)len);
	if (n > 0)
		return n;
	int e = SSL_get_error(cl->ssl, n);
	if (e == SSL_ERROR_WANT_READ || e == SSL_ERROR_WANT_WRITE) {
		if (e == SSL_ERROR_WANT_WRITE)
			watch_write(cl, true);
		errno = EAGAIN;
		return -1;
	}
	errno = EIO;
	return -1;
}

static ssize_t x_write(struct client *cl, const void *buf, size_t len)
{
	if (!cl->ssl)
		return write(cl->fd.fd, buf, len);
	int n = SSL_write(cl->ssl, buf, (int)len);
	if (n > 0)
		return n;
	int e = SSL_get_error(cl->ssl, n);
	if (e == SSL_ERROR_WANT_READ || e == SSL_ERROR_WANT_WRITE) {
		if (e == SSL_ERROR_WANT_WRITE)
			watch_write(cl, true);
		errno = EAGAIN;
		return -1;
	}
	errno = EIO;
	return -1;
}

static bool out_flush(struct client *cl)
{
	while (cl->outoff < cl->outlen) {
		ssize_t n = x_write(cl, cl->outbuf + cl->outoff, cl->outlen - cl->outoff);
		if (n < 0) {
			if (errno == EAGAIN || errno == EWOULDBLOCK) {
				watch_write(cl, true);
				return true;
			}
			client_close(cl);
			return false;
		}
		cl->outoff += (size_t)n;
	}
	cl->outlen = cl->outoff = 0;
	watch_write(cl, false);
	return true;
}

static bool out_push(struct client *cl, const uint8_t *data, size_t len)
{
	if (cl->closing || cl->outlen + len > sizeof(cl->outbuf)) {
		if (!cl->closing)
			client_close(cl);
		return false;
	}
	memcpy(cl->outbuf + cl->outlen, data, len);
	cl->outlen += len;
	return out_flush(cl);
}

/* 发送一个文本帧（服务端帧不加掩码） */
static bool ws_send_text(struct client *cl, const char *text)
{
	size_t len = strlen(text);
	uint8_t head[10];
	size_t h = 0;
	head[h++] = 0x81; /* FIN + text */
	if (len < 126) {
		head[h++] = (uint8_t)len;
	} else if (len < 65536) {
		head[h++] = 126;
		head[h++] = (uint8_t)(len >> 8);
		head[h++] = (uint8_t)len;
	} else {
		return false; /* 消息都很小，不支持 64 位长度 */
	}
	if (!out_push(cl, head, h))
		return false;
	return out_push(cl, (const uint8_t *)text, len);
}

/* ---------- 帧解析 ---------- */

static void handle_message(struct client *cl, const char *text)
{
	J *root = json_tokener_parse(text);
	if (!root || !json_object_is_type(root, json_type_object)) {
		if (root)
			json_object_put(root);
		client_close(cl);
		return;
	}
	const char *type = json_object_get_string(json_object_object_get(root, "type"));
	if (!cl->authed) {
		if (type && !strcmp(type, "auth")) {
			const char *token =
				json_object_get_string(json_object_object_get(root, "token"));
			if (token && session_valid(token)) {
				cl->authed = true;
				ws_send_text(cl, "{\"type\":\"hello\"}");
			} else {
				ws_send_text(cl, "{\"type\":\"error\",\"error\":\"auth\"}");
				client_close(cl);
			}
		} else {
			client_close(cl);
		}
		json_object_put(root);
		return;
	}
	if (type && !strcmp(type, "subscribe")) {
		J *topics = json_object_object_get(root, "topics");
		size_t n = json_object_is_type(topics, json_type_array)
				   ? json_object_array_length(topics)
				   : 0;
		cl->sub_sms = false;
		cl->sub_phone = false;
		for (size_t i = 0; i < n; i++) {
			const char *t = json_object_get_string(json_object_array_get_idx(topics, i));
			/* 类型分类：sms / phone，后续类型在此登记 */
			if (t && !strcmp(t, "sms"))
				cl->sub_sms = true;
			if (t && !strcmp(t, "phone"))
				cl->sub_phone = true;
		}
		ws_send_text(cl, "{\"type\":\"subscribed\"}");
	} else if (type && !strcmp(type, "ping")) {
		ws_send_text(cl, "{\"type\":\"pong\"}");
	} else if (type && !strcmp(type, "auth")) {
		/* 握手期已用 cookie 鉴权（或客户端重复 auth）：幂等忽略，
		 * hello 已在握手成功后主动推送 */
	}
	json_object_put(root);
}

static void ws_input(struct client *cl)
{
	for (;;) {
		if (cl->inlen < 2)
			return;
		uint8_t *p = cl->inbuf;
		bool fin = p[0] & 0x80;
		uint8_t opcode = p[0] & 0x0f;
		bool masked = p[1] & 0x80;
		uint64_t len = p[1] & 0x7f;
		size_t h = 2;
		if (len == 126) {
			if (cl->inlen < 4)
				return;
			len = (uint64_t)p[2] << 8 | p[3];
			h = 4;
		} else if (len == 127) {
			if (cl->inlen < 10)
				return;
			len = 0;
			for (size_t i = 2; i < 10; i++)
				len = len << 8 | p[i];
			h = 10;
		}
		if (len > MAX_PAYLOAD) {
			client_close(cl);
			return;
		}
		uint8_t mask[4] = {0};
		if (masked) {
			if (cl->inlen < h + 4)
				return;
			memcpy(mask, p + h, 4);
			h += 4;
		}
		if (cl->inlen < h + len)
			return;
		for (uint64_t i = 0; i < len; i++)
			p[h + i] ^= mask[i % 4];
		if (opcode == 9) { /* ping → pong（长度 >125 需用 126 扩展头格式） */
			uint8_t pong[10 + MAX_PAYLOAD];
			size_t pl;
			if (len < 126) {
				pong[0] = 0x8a;
				pong[1] = (uint8_t)len;
				memcpy(pong + 2, p + h, len);
				pl = 2 + (size_t)len;
			} else {
				pong[0] = 0x8a;
				pong[1] = 126;
				pong[2] = (uint8_t)((len >> 8) & 0xff);
				pong[3] = (uint8_t)(len & 0xff);
				memcpy(pong + 4, p + h, len);
				pl = 4 + (size_t)len;
			}
			out_push(cl, pong, pl);
		} else if (opcode == 8) { /* close */
			uint8_t closef[4] = {0x88, 0x00};
			out_push(cl, closef, 2);
			client_close(cl);
			return;
		} else if (opcode == 1 || opcode == 2 || opcode == 0) {
			if (cl->fraglen + len > MAX_PAYLOAD) {
				client_close(cl);
				return;
			}
			memcpy(cl->frag + cl->fraglen, p + h, len);
			cl->fraglen += len;
			if (fin && opcode != 0) {
				cl->frag[cl->fraglen] = 0;
				handle_message(cl, (char *)cl->frag);
				if (cl->closing)
					return;
			} else if (fin && opcode == 0) {
				cl->frag[cl->fraglen] = 0;
				handle_message(cl, (char *)cl->frag);
				if (cl->closing)
					return;
			}
			if (fin)
				cl->fraglen = 0;
		}
		memmove(cl->inbuf, p + h + len, cl->inlen - h - len);
		cl->inlen -= h + len;
	}
}

/* ---------- uloop 回调 ---------- */

/* 非阻塞 TLS 握手；WANT_READ/WANT_WRITE 挂相应事件待重试 */
static bool tls_handshake(struct client *cl)
{
	int r = SSL_accept(cl->ssl);
	if (r == 1) {
		cl->tls_state = TLS_ACTIVE;
		watch_write(cl, false);
		return true;
	}
	int e = SSL_get_error(cl->ssl, r);
	if (e == SSL_ERROR_WANT_READ) {
		watch_write(cl, false);
		return true;
	}
	if (e == SSL_ERROR_WANT_WRITE) {
		watch_write(cl, true);
		return true;
	}
	client_close(cl);
	return false;
}

static void client_cb(struct uloop_fd *fd, unsigned events)
{
	struct client *cl = container_of(fd, struct client, fd);
	/* 协议探测：MSG_PEEK 窥探首字节但不消费，TLS ClientHello 记录头
	 * 固定 0x16，明文 ws 以 "GET " 开头；g_ssl 为空（证书加载失败）
	 * 一律按明文处理 */
	if (cl->tls_state == TLS_PENDING) {
		uint8_t b;
		ssize_t k = recv(cl->fd.fd, &b, 1, MSG_PEEK);
		if (k < 0) {
			if (errno == EAGAIN || errno == EWOULDBLOCK)
				return;
			client_close(cl);
			return;
		}
		if (k == 0) {
			client_close(cl);
			return;
		}
		cl->tls_state = (b == 0x16 && g_ssl) ? TLS_HANDSHAKE : TLS_PLAIN;
		if (cl->tls_state == TLS_HANDSHAKE) {
			cl->ssl = SSL_new(g_ssl);
			if (!cl->ssl) {
				cl->tls_state = TLS_PLAIN;
			} else {
				SSL_set_fd(cl->ssl, cl->fd.fd);
				if (!tls_handshake(cl) || cl->tls_state != TLS_ACTIVE)
					return;
			}
		}
	} else if (cl->tls_state == TLS_HANDSHAKE) {
		/* 握手未完成时被挂起（WANT_READ/WRITE），事件再次触发后重试；
		 * 握手期 out_flush 不可介入，避免误清 write 事件 */
		if (!tls_handshake(cl) || cl->tls_state != TLS_ACTIVE)
			return;
	}
	if ((events & ULOOP_WRITE) || cl->outlen > cl->outoff) {
		if (!out_flush(cl))
			return;
	}
	if (cl->closing)
		return;
	ssize_t n;
	while ((n = x_read(cl, cl->inbuf + cl->inlen, sizeof(cl->inbuf) - cl->inlen)) > 0) {
		cl->inlen += (size_t)n;
		if (cl->inlen >= sizeof(cl->inbuf))
			break;
	}
	if (n == 0 || (n < 0 && errno != EAGAIN && errno != EWOULDBLOCK)) {
		client_close(cl);
		return;
	}
	if (!cl->upgraded) {
		handshake(cl);
		if (!cl->upgraded || cl->closing)
			return;
	}
	ws_input(cl);
}

static void broadcast(const char *text)
{
	for (size_t i = 0; i < MAX_CLIENTS; i++) {
		struct client *cl = clients[i];
		if (cl && cl->authed && cl->sub_sms && !cl->closing)
			ws_send_text(cl, text);
	}
}

/* topic "phone" 广播：来电/挂断等通话状态变化 */
static void broadcast_phone(const char *text)
{
	for (size_t i = 0; i < MAX_CLIENTS; i++) {
		struct client *cl = clients[i];
		if (cl && cl->authed && cl->sub_phone && !cl->closing)
			ws_send_text(cl, text);
	}
}

static void scan_cb(struct uloop_timeout *t)
{
	struct stat st;
	(void)t;
	sweep_clients();
	/* 未 auth 的连接 10s 踢除：防僵尸占坑（MAX_CLIENTS 满员后 accept 直接拒绝）。
	 * 正常客户端握手后立即 auth，不受影响；auth 失败本就即时关闭 */
	long long now = now_ms();
	for (size_t i = 0; i < MAX_CLIENTS; i++) {
		struct client *cl = clients[i];
		if (cl && !cl->authed && !cl->closing && now - cl->connected_ms > 10000)
			client_close(cl);
	}
	if (stat(HISTORY, &st) == 0) {
		long long stamp = (long long)st.st_mtim.tv_sec * 1000 + st.st_mtim.tv_nsec / 1000000;
		if (last_stamp && stamp != last_stamp)
			broadcast("{\"type\":\"sms\",\"event\":\"changed\"}");
		last_stamp = stamp;
	}
	/* 通话状态：voice-status.json 变化即读取并整体推送（来电/振铃/挂断） */
	static long long last_vstamp;
	if (stat(VSTATUS, &st) == 0) {
		long long stamp = (long long)st.st_mtim.tv_sec * 1000 + st.st_mtim.tv_nsec / 1000000;
		if (last_vstamp && stamp != last_vstamp) {
			char *text = NULL;
			FILE *fp = fopen(VSTATUS, "rb");
			if (fp) {
				char buffer[4096];
				size_t n = fread(buffer, 1, sizeof(buffer) - 1, fp);
				buffer[n] = 0;
				fclose(fp);
				J *status = json_tokener_parse(buffer);
				if (status && json_object_is_type(status, json_type_object)) {
					J *root = json_object_new_object();
					json_object_object_add(root, "type",
							       json_object_new_string("phone"));
					json_object_object_add(root, "status", status);
					text = strdup(json_object_to_json_string_ext(
					    root, JSON_C_TO_STRING_PLAIN));
					json_object_put(root);
				} else if (status) {
					json_object_put(status);
				}
			}
			if (text) {
				broadcast_phone(text);
				free(text);
			}
		}
		last_vstamp = stamp;
	}
	uloop_timeout_set(&scan, SCAN_MS);
}

static void ping_cb(struct uloop_timeout *t)
{
	(void)t;
	for (size_t i = 0; i < MAX_CLIENTS; i++) {
		struct client *cl = clients[i];
		if (cl && cl->authed && !cl->closing && !ws_send_text(cl, "{\"type\":\"ping\"}"))
			continue;
	}
	uloop_timeout_set(&pinger, PING_MS);
}

/* 注：rpcd 会话空闲计时只能由 HTTP 侧的 ubus 会话调用触碰（前端 sms.js
 * 定期 session.access 保活）；守护进程直连 ubus 的 session.set 无法续期 */

static void accept_cb(struct uloop_fd *fd, unsigned events)
{
	(void)events;
	for (;;) {
		int s = accept(fd->fd, NULL, NULL);
		if (s < 0)
			return;
		struct client *cl = calloc(1, sizeof(*cl));
		if (!cl) {
			close(s);
			continue;
		}
		cl->connected_ms = now_ms();
		size_t slot = MAX_CLIENTS;
		for (size_t i = 0; i < MAX_CLIENTS; i++)
			if (!clients[i]) {
				slot = i;
				break;
			}
		if (slot == MAX_CLIENTS) {
			free(cl);
			close(s); /* 满员直接拒绝 */
			continue;
		}
		int one = 1;
		setsockopt(s, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
		fcntl(s, F_SETFL, fcntl(s, F_GETFL, 0) | O_NONBLOCK);
		cl->fd.fd = s;
		cl->fd.cb = client_cb;
		clients[slot] = cl;
		uloop_fd_add(&cl->fd, ULOOP_READ);
	}
}

/* ---------- HTTP 升级握手 ---------- */

/* 有界查找 CRLF：inbuf 不是以 NUL 结尾，禁止 strstr/memmem 之外的扫描 */
static char *find_crlf(uint8_t *buf, size_t len, uint8_t *from)
{
	for (uint8_t *q = from; q + 1 < buf + len; q++)
		if (q[0] == '\r' && q[1] == '\n')
			return (char *)q;
	return NULL;
}

static void handshake(struct client *cl)
{
	char *end = memmem(cl->inbuf, cl->inlen, "\r\n\r\n", 4);
	if (!end)
		return;
	/* 只接受 GET 升级请求 */
	if (cl->inlen < 14 || strncmp((char *)cl->inbuf, "GET ", 4)) {
		client_close(cl);
		return;
	}
	char key[128] = {0};
	char cookie[512] = {0};
	char *p = (char *)cl->inbuf;
	while (p && p < end) {
		char *line_end = find_crlf(cl->inbuf, cl->inlen, (uint8_t *)p);
		if (!line_end || line_end > end)
			break;
		if (!strncasecmp(p, "Sec-WebSocket-Key:", 18)) {
			const char *v = p + 18;
			while (*v == ' ' || *v == '\t')
				v++;
			size_t l = (size_t)(line_end - v);
			if (l >= sizeof(key))
				l = sizeof(key) - 1;
			memcpy(key, v, l);
			key[l] = 0;
		} else if (!strncasecmp(p, "Cookie:", 7)) {
			const char *v = p + 7;
			while (*v == ' ' || *v == '\t')
				v++;
			size_t l = (size_t)(line_end - v);
			if (l >= sizeof(cookie))
				l = sizeof(cookie) - 1;
			memcpy(cookie, v, l);
			cookie[l] = 0;
		}
		p = line_end + 2;
	}
	if (!key[0]) {
		client_close(cl);
		return;
	}
	char material[256];
	snprintf(material, sizeof(material), "%s%s", key, WS_GUID);
	uint8_t digest[20];
	sha1((uint8_t *)material, strlen(material), digest);
	char accept[32];
	b64(digest, 20, accept);
	char reply[256];
	int n = snprintf(reply, sizeof(reply),
			 "HTTP/1.1 101 Switching Protocols\r\n"
			 "Upgrade: websocket\r\n"
			 "Connection: Upgrade\r\n"
			 "Sec-WebSocket-Accept: %s\r\n\r\n",
			 accept);
	memmove(cl->inbuf, end + 4, cl->inlen - (size_t)(end + 4 - (char *)cl->inbuf));
	cl->inlen -= (size_t)(end + 4 - (char *)cl->inbuf);
	cl->upgraded = true;
	out_push(cl, (uint8_t *)reply, (size_t)n);
	/* 浏览器 ws 握手自动携带同源 Cookie——luci.js v26 不再注入
	 * env.sessionid（/ubus 由 uhttpd-mod-ubus 以 sysauth cookie 鉴权），
	 * 消息层 auth 无从取 token。此处从 sysauth_http(s) cookie 提取
	 * rpcd 会话 token 鉴权，通过即标记 authed 并主动推 hello，
	 * 客户端收到 hello 后才会 subscribe */
	static const char *const cookie_names[] = { "sysauth_http=", "sysauth_https=" };
	for (size_t i = 0; i < 2 && !cl->authed; i++) {
		const char *c = strstr(cookie, cookie_names[i]);
		if (!c)
			continue;
		c += strlen(cookie_names[i]);
		char token[33];
		size_t k = 0;
		while (*c && isxdigit((unsigned char)*c) && k < 32)
			token[k++] = *c++;
		token[k] = 0;
		if (k == 32 && session_valid(token)) {
			cl->authed = true;
			ws_send_text(cl, "{\"type\":\"hello\"}");
		}
	}
	/* 握手完成后剩余字节按帧处理 */
}

/* ---------- 配置 ---------- */

static int read_port(void)
{
	struct uci_context *ctx = uci_alloc_context();
	if (!ctx)
		return port_number;
	struct uci_package *pkg = NULL;
	if (uci_load(ctx, "udx-notify", &pkg) == 0 && pkg) {
		struct uci_element *e;
		uci_foreach_element(&pkg->sections, e)
		{
			struct uci_section *s = uci_to_section(e);
			const char *v = uci_lookup_option_string(ctx, s, "port");
			if (v) {
				int n = atoi(v);
				if (n > 0 && n < 65536)
					port_number = n;
			}
		}
		uci_unload(ctx, pkg);
	}
	uci_free_context(ctx);
	return port_number;
}

/* wss 证书/私钥复用 uhttpd 的 HTTPS 凭据，与管理页保持同源信任 */
static SSL_CTX *ssl_ctx_init(void)
{
	SSL_CTX *ctx = SSL_CTX_new(TLS_server_method());
	if (!ctx)
		return NULL;
	SSL_CTX_set_min_proto_version(ctx, TLS1_2_VERSION);
	if (SSL_CTX_use_certificate_chain_file(ctx, TLS_CERT) != 1 ||
	    SSL_CTX_use_PrivateKey_file(ctx, TLS_KEY, SSL_FILETYPE_PEM) != 1 ||
	    SSL_CTX_check_private_key(ctx) != 1) {
		SSL_CTX_free(ctx);
		return NULL;
	}
	return ctx;
}

int main(void)
{
	signal(SIGPIPE, SIG_IGN);
	openlog("udx-notify", LOG_PID, LOG_DAEMON);
	g_ssl = ssl_ctx_init();
	if (g_ssl)
		syslog(LOG_INFO, "wss enabled on same port, certificate " TLS_CERT);
	else
		syslog(LOG_WARNING,
		       "wss disabled: load " TLS_CERT "/" TLS_KEY " failed, plain ws only");
	uloop_init();
	int port = read_port();
	int s = socket(AF_INET, SOCK_STREAM, 0);
	if (s < 0) {
		syslog(LOG_ERR, "socket: %s", strerror(errno));
		return 1;
	}
	int one = 1;
	setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
	struct sockaddr_in addr = {.sin_family = AF_INET,
				   .sin_addr.s_addr = htonl(INADDR_ANY),
				   .sin_port = htons((uint16_t)port)};
	if (bind(s, (struct sockaddr *)&addr, sizeof(addr)) < 0 || listen(s, 8) < 0) {
		syslog(LOG_ERR, "bind/listen port %d: %s", port, strerror(errno));
		return 1;
	}
	fcntl(s, F_SETFL, fcntl(s, F_GETFL, 0) | O_NONBLOCK);
	listener.fd = s;
	listener.cb = accept_cb;
	uloop_fd_add(&listener, ULOOP_READ);
	scan.cb = scan_cb;
	uloop_timeout_set(&scan, SCAN_MS);
	pinger.cb = ping_cb;
	uloop_timeout_set(&pinger, PING_MS);
	syslog(LOG_INFO, "listening on port %d", port);
	uloop_run();
	uloop_done();
	close(s);
	closelog();
	return 0;
}
