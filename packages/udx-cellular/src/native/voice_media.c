/* 语音媒体桥（第二批）：WebSocket 双向 PCM 媒体端点 + ALSA 裸 ioctl 桥。
 * 链路：浏览器麦克风 → ws(GCM 帧) → /dev/snd/pcmC0D0p(16k 上行注入)
 *        modem 通话下行 → /dev/snd/pcmC0D0c(8k 抓取) → ws(GCM 帧) → 浏览器
 * - ws 服务（8701）：TLS/明文同端口自动探测、LuCI 会话 token 鉴权，
 *   代码结构取自 udx-notify（同款自研 ws 实现，已真机验证）。
 * - 媒体帧加密：AES-256-GCM 二进制帧 iv(12)||ct||tag(16)，密钥复用
 *   语音专属密钥 voice.key（HTTP 明文 ws 下也满足端到端加密要求）。
 * - 会话管理：单会话独占；仅 voice_state==active 时允许 media_start；
 *   release_locked（挂断/释放/NO CARRIER/BUSY 等）经 voice_media_bridge_stop
 *   唤醒本模块在 uloop 上下文收尾（fd/uloop 操作不允许跨线程）。
 * - 线程模型：抓取/注入各一线程，poll 带超时防永久阻塞；线程退出自标
 *   done，由 500ms 扫描定时器在 uloop 上下文 finalize（不 join）。
 * 注意：任何日志/注释不得包含用户真实号码。 */
#define _GNU_SOURCE
#include "cellular.h"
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
#include <openssl/evp.h>
#include <openssl/rand.h>
#include <openssl/ssl.h>
#include <poll.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/ioctl.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <syslog.h>
#include <time.h>
#include <stdatomic.h>
#include <sound/asound.h>
#include <unistd.h>

typedef struct json_object J;

#define MEDIA_PORT 8701
#define MAX_CLIENTS 4
#define MAX_PAYLOAD 16384
#define WS_GUID "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"
#define PING_MS 25000
#define SWEEP_MS 500
#define TLS_CERT "/etc/ssl/uhttpd.crt"
#define TLS_KEY "/etc/ssl/uhttpd.key"

#define PCM_CAP_DEV "/dev/snd/pcmC0D0c"
#define PCM_PLAY_DEV "/dev/snd/pcmC0D0p"
#define RATE_DOWN 8000  /* 通话下行抓取（rtyyy 真机 #70 验证值） */
#define RATE_UP 16000   /* 上行注入（rtyyy 真机 #70 验证值） */
#define CHANNELS 1
#define GCM_IV_LEN 12
#define GCM_TAG_LEN 16
#define GCM_OVERHEAD (GCM_IV_LEN + GCM_TAG_LEN)
#define RING_BYTES (RATE_UP * 2) /* 1 秒注入缓冲 */

/* 同端口自动探测：accept 后窥探首字节区分明文/TLS，见 client_cb */
enum { TLS_PENDING = 0, TLS_PLAIN, TLS_HANDSHAKE, TLS_ACTIVE };

struct client {
	struct uloop_fd fd;
	bool upgraded, authed, closing, write_wanted, media;
	SSL *ssl;
	uint8_t tls_state;
	long long connected_ms;
	uint8_t inbuf[MAX_PAYLOAD * 2];
	size_t inlen;
	uint8_t outbuf[MAX_PAYLOAD];
	size_t outlen, outoff;
	uint8_t frag[MAX_PAYLOAD];
	size_t fraglen;
};

static struct client *clients[MAX_CLIENTS];
static struct uloop_fd listener;
static struct uloop_timeout sweep, pinger;
static SSL_CTX *g_ssl;
static pthread_mutex_t tx_lock = PTHREAD_MUTEX_INITIALIZER;

/* 发送唤醒管道：其它线程（URC 钩子/worker）请求停止会话时写 1 字节，
 * 唤醒本模块在 uloop 上下文做 fd/uloop 清理；'R' 触发后台自动录音 */
static int wake_fd = -1;

/* 媒体会话：单会话独占；线程只动自己字段，client 指针/停止标志由
 * media.lock 保护。下行发送队列 txq：抓取线程按完整 AES-256-GCM 帧
 * 入队，由 uloop 定时器逐帧弹出经 ws 二进制发送——ws/uloop_fd 操作
 * 绝不允许离开 uloop 线程 */
#define TXQ_SLOTS 32
#define TXQ_MAX_PKT (4096 + GCM_OVERHEAD)
struct tx_pkt {
	uint16_t len;
	uint8_t data[TXQ_MAX_PKT];
};

static struct {
	bool active, stopping;
	struct client *client;
	bool stop_cap, stop_play, cap_done, play_done;
	int cap_fd, play_fd;
	int pre_cap_fd;		/* 预开 cap fd：拨号前打开使 voice_scene_start
				 * 在空闲态执行（open_count=1），通话中 open 不再
				 * 触发 scene_start → SHAREMEM_SET(cmd 11) 超时 */
	int pre_play_fd;	/* 预开 play fd：对齐 rtyyy #70 黄金时序（拨号前
				 * cap+play 双通道就绪），play 通道同样避开通话中
				 * 建流；上行注入更稳 */
	unsigned cap_rate, play_rate;
	unsigned cap_period, play_period;
	unsigned pre_cap_period, pre_play_period;
	uint8_t ring[RING_BYTES];
	size_t rhead, rtail, drops;
	size_t rx_frames, rx_bytes, tx_frames;
	struct tx_pkt txq[TXQ_SLOTS];
	size_t tx_head, tx_tail;
	pthread_mutex_t lock;
} media = {.cap_fd = -1, .play_fd = -1, .pre_cap_fd = -1, .pre_play_fd = -1,
	   .lock = PTHREAD_MUTEX_INITIALIZER};

static struct uloop_timeout txt; /* 下行发送定时器 */

/* ---------- SHA1 + base64（仅用于 ws 握手 Accept） ---------- */

static void sha1(const uint8_t *data, size_t len, uint8_t out[20])
{
	uint32_t h[5] = {0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0};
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

/* ---------- 会话鉴权（LuCI 会话 SID，notify.c 同款） ---------- */

static void session_cb(struct ubus_request *req, int type, struct blob_attr *msg)
{
	bool *ok = req->priv;
	(void)type;
	if (msg)
		*ok = true;
}

static bool session_valid(const char *sid)
{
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

/* ---------- 低层收发（notify.c 同款） ---------- */

static void handshake(struct client *cl);
static void session_stop(void);

static long long now_ms(void)
{
	struct timespec ts;
	clock_gettime(CLOCK_MONOTONIC, &ts);
	return (long long)ts.tv_sec * 1000 + ts.tv_nsec / 1000000;
}

static void client_close(struct client *cl, const char *reason)
{
	if (cl->closing)
		return;
	cl->closing = true;
	if (media.active && media.client == cl)
		session_stop();
	/* 诊断埋点：1006 静默断连排查（close 都经此处，可见触发源） */
	syslog(LOG_NOTICE,
	       "udx-cellular voice media: client_close reason=%s authed=%u media=%u upgraded=%u",
	       reason, cl->authed, cl->media, cl->upgraded);
	uloop_fd_delete(&cl->fd);
	if (cl->ssl) {
		SSL_shutdown(cl->ssl);
		SSL_free(cl->ssl);
		cl->ssl = NULL;
	}
	close(cl->fd.fd);
}

static void watch_write(struct client *cl, bool want)
{
	if (cl->write_wanted == want)
		return;
	uloop_fd_delete(&cl->fd);
	uloop_fd_add(&cl->fd, ULOOP_READ | (want ? ULOOP_WRITE : 0));
	cl->write_wanted = want;
}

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

/* 发送互斥：ws 帧可能来自 uloop 回调，也可能来自抓取线程 */
static bool out_flush(struct client *cl)
{
	while (cl->outoff < cl->outlen) {
		ssize_t n = x_write(cl, cl->outbuf + cl->outoff, cl->outlen - cl->outoff);
		if (n < 0) {
			if (errno == EAGAIN || errno == EWOULDBLOCK) {
				watch_write(cl, true);
				return true;
			}
			/* 失败不在此关闭：调用方可能在抓取线程上下文，
			 * uloop_fd 操作必须留在 uloop 线程（由 client_cb 下一
			 * 次读写事件或会话停止统一 close） */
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
	bool ok;
	pthread_mutex_lock(&tx_lock);
	if (cl->closing || cl->outlen + len > sizeof(cl->outbuf)) {
		ok = false;
	} else {
		memcpy(cl->outbuf + cl->outlen, data, len);
		cl->outlen += len;
		ok = out_flush(cl);
	}
	pthread_mutex_unlock(&tx_lock);
	return ok;
}

static bool ws_send_text(struct client *cl, const char *text)
{
	size_t len = strlen(text);
	uint8_t head[10];
	size_t h = 0;
	head[h++] = 0x81;
	if (len < 126) {
		head[h++] = (uint8_t)len;
	} else if (len < 65536) {
		head[h++] = 126;
		head[h++] = (uint8_t)(len >> 8);
		head[h++] = (uint8_t)len;
	} else {
		return false;
	}
	if (!out_push(cl, head, h))
		return false;
	return out_push(cl, (const uint8_t *)text, len);
}

/* 二进制媒体帧（服务端不加掩码） */
static bool ws_send_binary(struct client *cl, const uint8_t *data, size_t len)
{
	uint8_t head[10];
	size_t h = 0;
	head[h++] = 0x82;
	if (len < 126) {
		head[h++] = (uint8_t)len;
	} else if (len < 65536) {
		head[h++] = 126;
		head[h++] = (uint8_t)(len >> 8);
		head[h++] = (uint8_t)len;
	} else {
		return false;
	}
	if (!out_push(cl, head, h))
		return false;
	return out_push(cl, data, len);
}

/* ---------- AES-256-GCM 二进制媒体帧（iv||ct||tag，复用语音密钥） ---------- */

static unsigned char media_key[32];
static bool media_key_ok;

static bool media_gcm(const uint8_t *in, size_t len, uint8_t *out,
		      size_t *outlen, bool encrypt)
{
	EVP_CIPHER_CTX *ctx = EVP_CIPHER_CTX_new();
	bool ok = false;
	if (!ctx || !media_key_ok)
		goto end;
	if (encrypt) {
		uint8_t iv[GCM_IV_LEN];
		if (RAND_bytes(iv, sizeof(iv)) != 1)
			goto end;
		memcpy(out, iv, sizeof(iv));
		int update = 0, final = 0;
		if (EVP_EncryptInit_ex(ctx, EVP_aes_256_gcm(), NULL, NULL, NULL) != 1 ||
		    EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_IVLEN, GCM_IV_LEN, NULL) != 1 ||
		    EVP_EncryptInit_ex(ctx, NULL, NULL, media_key, iv) != 1 ||
		    EVP_EncryptUpdate(ctx, out + sizeof(iv), &update, in, (int)len) != 1 ||
		    EVP_EncryptFinal_ex(ctx, out + sizeof(iv) + update, &final) != 1)
			goto end;
		size_t body = (size_t)update + (size_t)final;
		if (EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_GET_TAG, GCM_TAG_LEN,
					out + sizeof(iv) + body) != 1)
			goto end;
		*outlen = sizeof(iv) + body + GCM_TAG_LEN;
		ok = true;
	} else {
		if (len < GCM_OVERHEAD)
			goto end;
		const uint8_t *iv = in;
		const uint8_t *body = in + GCM_IV_LEN;
		size_t body_len = len - GCM_OVERHEAD;
		uint8_t tag[GCM_TAG_LEN];
		uint8_t finbuf[16];
		memcpy(tag, in + len - GCM_TAG_LEN, GCM_TAG_LEN);
		int update = 0, final = 0;
		if (EVP_DecryptInit_ex(ctx, EVP_aes_256_gcm(), NULL, NULL, NULL) == 1 &&
		    EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_IVLEN, GCM_IV_LEN, NULL) == 1 &&
		    EVP_DecryptInit_ex(ctx, NULL, NULL, media_key, iv) == 1 &&
		    EVP_DecryptUpdate(ctx, out, &update, body, (int)body_len) == 1 &&
		    EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_TAG, GCM_TAG_LEN, tag) == 1 &&
		    EVP_DecryptFinal_ex(ctx, finbuf, &final) == 1) {
			*outlen = (size_t)update + (size_t)final;
			ok = true;
		}
	}
end:
	if (ctx)
		EVP_CIPHER_CTX_free(ctx);
	return ok;
}

/* ---------- PCM（裸 ioctl，rtyyy 工具同款，无 alsa-lib 依赖） ---------- */

static void pcm_set_mask(struct snd_pcm_hw_params *p, int var, unsigned int val)
{
	struct snd_mask *m = &p->masks[var - SNDRV_PCM_HW_PARAM_FIRST_MASK];
	memset(m->bits, 0, sizeof(m->bits));
	m->bits[val / 32] = 1U << (val % 32);
}

static void pcm_set_interval(struct snd_pcm_hw_params *p, int var,
			     unsigned int min, unsigned int max)
{
	struct snd_interval *i = &p->intervals[var - SNDRV_PCM_HW_PARAM_FIRST_INTERVAL];
	i->min = min;
	i->max = max;
	i->openmin = 0;
	i->openmax = 0;
	i->integer = 1;
	i->empty = 0;
}

/* 返回实际 period 帧数；失败返回 -1。打开必须 O_RDWR——rtyyy 的
 * alsa_play/alsa_rec 工具同款（本驱动 open 回调对 O_RDONLY/O_WRONLY
 * 会失败，2026-12-08 真机 cap=-1 play=-1 定位） */
static int pcm_open_dev(const char *dev, unsigned int rate, int capture,
			unsigned int *period_out)
{
	int fd = open(dev, O_RDWR);
	if (fd < 0) {
		syslog(LOG_ERR, "udx-cellular voice media: open %s: %s",
		       dev, strerror(errno));
		return -1;
	}
	struct snd_pcm_hw_params hp;
	memset(&hp, 0, sizeof(hp));
	for (int k = SNDRV_PCM_HW_PARAM_FIRST_MASK; k <= SNDRV_PCM_HW_PARAM_LAST_MASK; k++) {
		struct snd_mask *m = &hp.masks[k - SNDRV_PCM_HW_PARAM_FIRST_MASK];
		memset(m->bits, 0xff, sizeof(m->bits));
	}
	for (int k = SNDRV_PCM_HW_PARAM_FIRST_INTERVAL; k <= SNDRV_PCM_HW_PARAM_LAST_INTERVAL; k++) {
		struct snd_interval *i = &hp.intervals[k - SNDRV_PCM_HW_PARAM_FIRST_INTERVAL];
		i->min = 0;
		i->max = ~0U;
	}
	hp.rmask = ~0U;
	hp.cmask = 0;
	hp.info = ~0U;
	pcm_set_mask(&hp, SNDRV_PCM_HW_PARAM_ACCESS, SNDRV_PCM_ACCESS_RW_INTERLEAVED);
	pcm_set_mask(&hp, SNDRV_PCM_HW_PARAM_FORMAT, SNDRV_PCM_FORMAT_S16_LE);
	pcm_set_mask(&hp, SNDRV_PCM_HW_PARAM_SUBFORMAT, SNDRV_PCM_SUBFORMAT_STD);
	pcm_set_interval(&hp, SNDRV_PCM_HW_PARAM_CHANNELS, CHANNELS, CHANNELS);
	pcm_set_interval(&hp, SNDRV_PCM_HW_PARAM_RATE, rate, rate);
	/* period 上限限 rate/10：线程缓冲按 20ms 帧收发， hw period 过大
	 * 也不会让单次传输超过缓冲 */
	pcm_set_interval(&hp, SNDRV_PCM_HW_PARAM_PERIOD_SIZE, rate / 50, rate / 10);
	pcm_set_interval(&hp, SNDRV_PCM_HW_PARAM_PERIODS, 8, 16);
	if (ioctl(fd, SNDRV_PCM_IOCTL_HW_PARAMS, &hp) < 0) {
		syslog(LOG_ERR, "udx-cellular voice media: %s HW_PARAMS: %s",
		       dev, strerror(errno));
		goto fail;
	}
	unsigned int period = hp.intervals[SNDRV_PCM_HW_PARAM_PERIOD_SIZE -
					   SNDRV_PCM_HW_PARAM_FIRST_INTERVAL].min;
	unsigned int periods = hp.intervals[SNDRV_PCM_HW_PARAM_PERIODS -
					    SNDRV_PCM_HW_PARAM_FIRST_INTERVAL].min;
	unsigned int buf_frames = period * periods;
	struct snd_pcm_sw_params sp;
	memset(&sp, 0, sizeof(sp));
	sp.tstamp_mode = SNDRV_PCM_TSTAMP_NONE;
	sp.period_step = 1;
	sp.avail_min = period;
	sp.start_threshold = capture ? 1 : period * 2;
	sp.stop_threshold = buf_frames;
	sp.silence_threshold = 0;
	sp.silence_size = 0;
	sp.boundary = buf_frames;
	while (sp.boundary * 2 <= 0x40000000UL)
		sp.boundary *= 2;
	if (ioctl(fd, SNDRV_PCM_IOCTL_SW_PARAMS, &sp) < 0) {
		syslog(LOG_ERR, "udx-cellular voice media: %s SW_PARAMS: %s",
		       dev, strerror(errno));
		goto fail;
	}
	if (ioctl(fd, SNDRV_PCM_IOCTL_PREPARE) < 0) {
		syslog(LOG_ERR, "udx-cellular voice media: %s PREPARE: %s",
		       dev, strerror(errno));
		goto fail;
	}
	*period_out = period;
	return fd;
fail:
	close(fd);
	return -1;
}

/* ---------- 抓取模式 kctl（VBC_DSP_VOICE_CAPTURE_TYPE） ----------
 * 真机 2026-12-09 实测语义（注入 440Hz + 10010 对照验证）：
 *   0 = 纯下行：浏览器只听到对端，AP 注入音不混回 → 无自回声
 *   1 = 纯上行：只抓 AP 注入/本端上行
 *   2 = 上下行混音（内核默认）：注入音混回下行 → 浏览器听到自己的
 *       声音（延迟回声），且浏览器 AEC 会把相关延迟信号当作回声从
 *       麦克风里减掉 → “对端听不到我说话”的元凶之一
 * ⚠️ 仅在空闲（voice scene 未启动）时设置：通话中改抓取路由会直接
 * 打断语音通路（2026-12-08 真机验证：呼出立即被释放）。daemon 启动
 * 时（init，必然空闲、open_count=0）置 0。代价：自动录音只录对端。 */
static void ctl_set_capture_type(long val)
{
	int fd = open("/dev/snd/controlC0", O_RDWR);
	if (fd < 0)
		return;
	struct snd_ctl_elem_list list;
	memset(&list, 0, sizeof(list));
	if (ioctl(fd, SNDRV_CTL_IOCTL_ELEM_LIST, &list) == 0 && list.count) {
		struct snd_ctl_elem_id *ids = calloc(list.count, sizeof(*ids));
		if (ids) {
			list.offset = 0;
			list.space = list.count;
			list.pids = ids;
			if (ioctl(fd, SNDRV_CTL_IOCTL_ELEM_LIST, &list) == 0) {
				for (unsigned int i = 0; i < list.used; i++) {
					if (strcmp((const char *)ids[i].name,
						   "VBC_DSP_VOICE_CAPTURE_TYPE"))
						continue;
					struct snd_ctl_elem_value v;
					memset(&v, 0, sizeof(v));
					v.id = ids[i];
					v.value.integer.value[0] = val;
					if (ioctl(fd, SNDRV_CTL_IOCTL_ELEM_WRITE, &v) == 0)
						syslog(LOG_NOTICE,
						       "udx-cellular voice media: capture_type=%ld", val);
					break;
				}
			}
			free(ids);
		}
	}
	close(fd);
}

/* ---------- 自动通话录音落盘（/etc/udx-phone/recordings WAV 文件） ---------- */

static bool dsp_hard_reset(void);

static struct {
	FILE *fp;
	uint32_t bytes;
	int keep;
	char name[128];
	char tmp[320];
	char final_path[320];
	char dir[4];
	char number[32];
	int bg_fd;
	unsigned bg_period;
	pthread_t tid;
	atomic_bool thread_running;
	atomic_bool thread_stop;
} rec = {.bg_fd = -1};

static pthread_mutex_t rec_io_lock = PTHREAD_MUTEX_INITIALIZER;

static void rec_wav_header(uint8_t hdr[44], uint32_t rate, uint32_t data_bytes)
{
	uint32_t riff = data_bytes + 36;
	uint32_t byte_rate = rate * 2 * CHANNELS;
	uint16_t align = 2 * CHANNELS;
	uint16_t ch = CHANNELS;
	uint16_t bits = 16;
	memcpy(hdr, "RIFF", 4);
	memcpy(hdr + 4, &riff, 4);
	memcpy(hdr + 8, "WAVEfmt ", 8);
	uint32_t fmt_sz = 16;
	uint16_t pcm_fmt = 1;
	memcpy(hdr + 16, &fmt_sz, 4);
	memcpy(hdr + 20, &pcm_fmt, 2);
	memcpy(hdr + 22, &ch, 2);
	memcpy(hdr + 24, &rate, 4);
	memcpy(hdr + 28, &byte_rate, 4);
	memcpy(hdr + 32, &align, 2);
	memcpy(hdr + 34, &bits, 2);
	memcpy(hdr + 36, "data", 4);
	memcpy(hdr + 40, &data_bytes, 4);
}

static void rec_build_filename(const char *fmt, const char *dir, const char *number,
			       char *out, size_t out_sz)
{
	time_t now = time(NULL);
	struct tm tm;
	localtime_r(&now, &tm);
	char stamp[24];
	strftime(stamp, sizeof(stamp), "%Y%m%d-%H%M%S", &tm);

	char suffix[24] = "";
	if (fmt && !strcmp(fmt, "time-number") && number && number[0]) {
		char digits[24];
		size_t dn = 0;
		for (const char *p = number; *p && dn + 1 < sizeof(digits); p++)
			if (isdigit((unsigned char)*p))
				digits[dn++] = *p;
		digits[dn] = 0;
		if (dn > 0) {
			/* 隐私边界：文件名最多保留后 4 位数字，完整号码走 recordings.json 密文 */
			const char *tail = dn > 5 ? digits + dn - 4 : digits;
			snprintf(suffix, sizeof(suffix), "-%s", tail);
		}
	}

	const char *dstr = (dir && !strcmp(dir, "out")) ? "out" : "in";
	for (int seq = 0; seq < 20; seq++) {
		if (!seq)
			snprintf(out, out_sz, "%s-%s%s.wav", stamp, dstr, suffix);
		else
			snprintf(out, out_sz, "%s-%s%s-%d.wav", stamp, dstr, suffix, seq);
		char probe[320];
		snprintf(probe, sizeof(probe), "/etc/udx-phone/recordings/%s", out);
		struct stat st;
		if (stat(probe, &st) != 0)
			return;
	}
}

static bool rec_ensure_open(void)
{
	pthread_mutex_lock(&rec_io_lock);
	if (rec.fp) {
		pthread_mutex_unlock(&rec_io_lock);
		return true;
	}
	pthread_mutex_unlock(&rec_io_lock);

	bool enabled = false;
	int keep = 20;
	char fmt[24] = "time", dir[4] = "in", number[32] = "";
	voice_recording_config(&enabled, &keep, fmt, sizeof(fmt), dir, sizeof(dir),
			       number, sizeof(number));
	if (!enabled)
		return false;

	mkdir("/etc/udx-phone", 0700);
	mkdir("/etc/udx-phone/recordings", 0700);

	char name[128];
	rec_build_filename(fmt, dir, number, name, sizeof(name));
	char tmp[320], final_path[320];
	snprintf(tmp, sizeof(tmp), "/etc/udx-phone/recordings/.%s.tmp", name);
	snprintf(final_path, sizeof(final_path), "/etc/udx-phone/recordings/%s", name);

	FILE *fp = fopen(tmp, "wb");
	if (!fp) {
		syslog(LOG_ERR, "udx-cellular voice media: open rec %s: %s",
		       tmp, strerror(errno));
		return false;
	}
	chmod(tmp, 0600);
	uint8_t hdr[44];
	rec_wav_header(hdr, RATE_DOWN, 0);
	fwrite(hdr, 1, sizeof(hdr), fp);

	pthread_mutex_lock(&rec_io_lock);
	if (rec.fp) {
		pthread_mutex_unlock(&rec_io_lock);
		fclose(fp);
		unlink(tmp);
		return true;
	}
	rec.fp = fp;
	rec.bytes = 0;
	rec.keep = keep;
	snprintf(rec.name, sizeof(rec.name), "%s", name);
	snprintf(rec.tmp, sizeof(rec.tmp), "%s", tmp);
	snprintf(rec.final_path, sizeof(rec.final_path), "%s", final_path);
	snprintf(rec.dir, sizeof(rec.dir), "%s", dir);
	snprintf(rec.number, sizeof(rec.number), "%s", number);
	pthread_mutex_unlock(&rec_io_lock);
	syslog(LOG_NOTICE, "udx-cellular voice media: recording started (%s)", name);
	return true;
}

static void rec_write_pcm(const uint8_t *pcm, size_t bytes)
{
	if (!bytes)
		return;
	pthread_mutex_lock(&rec_io_lock);
	if (rec.fp) {
		size_t w = fwrite(pcm, 1, bytes, rec.fp);
		rec.bytes += (uint32_t)w;
	}
	pthread_mutex_unlock(&rec_io_lock);
}

static void rec_bg_stop(void)
{
	if (!atomic_load(&rec.thread_running))
		return;
	atomic_store(&rec.thread_stop, true);
	pthread_join(rec.tid, NULL);
	atomic_store(&rec.thread_running, false);
	if (rec.bg_fd >= 0) {
		close(rec.bg_fd);
		rec.bg_fd = -1;
	}
}

static void rec_finalize(void)
{
	rec_bg_stop();
	FILE *fp = NULL;
	uint32_t bytes = 0;
	int keep = 20;
	char tmp[320], final_path[320], name[128], dir[4], number[32];

	pthread_mutex_lock(&rec_io_lock);
	fp = rec.fp;
	rec.fp = NULL;
	bytes = rec.bytes;
	rec.bytes = 0;
	keep = rec.keep;
	snprintf(tmp, sizeof(tmp), "%s", rec.tmp);
	snprintf(final_path, sizeof(final_path), "%s", rec.final_path);
	snprintf(name, sizeof(name), "%s", rec.name);
	snprintf(dir, sizeof(dir), "%s", rec.dir);
	snprintf(number, sizeof(number), "%s", rec.number);
	pthread_mutex_unlock(&rec_io_lock);

	if (!fp)
		return;
	if (bytes > 0) {
		uint8_t hdr[44];
		rec_wav_header(hdr, RATE_DOWN, bytes);
		fseek(fp, 0, SEEK_SET);
		fwrite(hdr, 1, sizeof(hdr), fp);
		fflush(fp);
		fclose(fp);
		if (rename(tmp, final_path) == 0) {
			chmod(final_path, 0600);
			voice_recording_commit(name, dir, number, keep);
			syslog(LOG_NOTICE,
			       "udx-cellular voice media: recording saved (%s, %u bytes)",
			       name, bytes);
		} else {
			unlink(tmp);
		}
	} else {
		fclose(fp);
		unlink(tmp);
	}
}

/* ---------- 会话控制 ---------- */

static void rec_bg_start(void);

static void session_teardown(void) /* uloop 上下文 */
{
	pthread_mutex_lock(&media.lock);
	if (media.cap_fd >= 0) {
		close(media.cap_fd);
		media.cap_fd = -1;
	}
	if (media.play_fd >= 0) {
		close(media.play_fd);
		media.play_fd = -1;
	}
	if (media.pre_cap_fd >= 0) {
		close(media.pre_cap_fd);
		media.pre_cap_fd = -1;
		media.pre_cap_period = 0;
	}
	if (media.pre_play_fd >= 0) {
		close(media.pre_play_fd);
		media.pre_play_fd = -1;
		media.pre_play_period = 0;
	}
	media.active = false;
	media.stopping = false;
	media.client = NULL;
	size_t tx = media.tx_frames, rx = media.rx_frames,
	       rxb = media.rx_bytes, drops = media.drops;
	media.drops = media.rx_frames = media.rx_bytes = media.tx_frames = 0;
	media.rhead = media.rtail = 0;
	media.tx_head = media.tx_tail = 0;
	pthread_mutex_unlock(&media.lock);
	syslog(LOG_NOTICE,
	       "udx-cellular voice media: session closed (tx=%zu rx=%zu rx_bytes=%zu drops=%zu)",
	       tx, rx, rxb, drops);
	if (voice_call_active())
		rec_bg_start();
	else
		rec_finalize();
}

/* 请求停止：任何上下文可调（URC 钩子线程 / worker / ws 断开），经
 * 唤醒管道转到 uloop 上下文实际收尾 */
void voice_media_bridge_stop(void)
{
	pthread_mutex_lock(&media.lock);
	bool need = media.active && !media.stopping;
	if (need)
		media.stopping = true;
	pthread_mutex_unlock(&media.lock);
	pthread_mutex_lock(&rec_io_lock);
	bool rec_need = rec.fp != NULL;
	pthread_mutex_unlock(&rec_io_lock);
	if ((need || rec_need || atomic_load(&rec.thread_running)) && wake_fd >= 0) {
		char c = 'S';
		ssize_t r = write(wake_fd, &c, 1);
		(void)r;
	}
}

void voice_media_rec_trigger(void)
{
	if (wake_fd >= 0) {
		char c = 'R';
		ssize_t r = write(wake_fd, &c, 1);
		(void)r;
	}
}

static void session_stop(void) /* uloop 上下文 */
{
	pthread_mutex_lock(&media.lock);
	if (!media.active) {
		pthread_mutex_unlock(&media.lock);
		return;
	}
	media.stop_cap = media.stop_play = true;
	media.stopping = true;
	struct client *cl = media.client;
	media.client = NULL;
	pthread_mutex_unlock(&media.lock);
	/* 线程自行退出（poll 超时/数据耗尽），sweep 定时器检测双 done 后
	 * session_teardown；客户端连接随会话一并断开 */
	if (cl && !cl->closing)
		client_close(cl, "session-stop");
}

/* 共用 ALSA 采集一帧辅助函数（ws 会话与后台录音复用）：
 * 返回 >0 表示读到 PCM 字节数，0 表示重试/无数据，-1 表示需退出 */
static ssize_t pcm_read_period(int fd, uint8_t *buf, unsigned int period, long *idle)
{
	struct pollfd p = {.fd = fd, .events = POLLIN};
	int pr = poll(&p, 1, 200);
	if (pr < 0)
		return errno == EINTR ? 0 : -1;
	if (pr == 0) {
		if (++(*idle) > 15) {
			syslog(LOG_WARNING,
			       "udx-cellular voice media: cap poll timeout");
			return -1;
		}
		return 0;
	}
	*idle = 0;
	struct snd_xferi xf;
	xf.buf = buf;
	xf.frames = period;
	xf.result = 0;
	if (ioctl(fd, SNDRV_PCM_IOCTL_READI_FRAMES, &xf) < 0) {
		if (errno == EPIPE) {
			ioctl(fd, SNDRV_PCM_IOCTL_PREPARE);
			ioctl(fd, SNDRV_PCM_IOCTL_START);
			return 0;
		}
		if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)
			return 0;
		syslog(LOG_WARNING, "udx-cellular voice media: cap READI: %s",
		       strerror(errno));
		return -1;
	}
	return (ssize_t)xf.result * 2 * CHANNELS;
}

static void *rec_thread(void *arg)
{
	(void)arg;
	int fd = rec.bg_fd;
	unsigned int period = rec.bg_period ? rec.bg_period : RATE_DOWN / 50;
	uint8_t buf[8192];
	long idle = 0;
	if (ioctl(fd, SNDRV_PCM_IOCTL_START) < 0)
		syslog(LOG_WARNING, "udx-cellular voice media: rec START: %s",
		       strerror(errno));
	while (!atomic_load(&rec.thread_stop)) {
		ssize_t bytes = pcm_read_period(fd, buf, period, &idle);
		if (bytes < 0)
			break;
		if (bytes > 0)
			rec_write_pcm(buf, (size_t)bytes);
	}
	return NULL;
}

static void rec_bg_start(void) /* uloop 上下文 */
{
	if (!voice_call_active() || atomic_load(&rec.thread_running))
		return;
	pthread_mutex_lock(&media.lock);
	bool busy = media.active || media.stopping;
	pthread_mutex_unlock(&media.lock);
	if (busy || !rec_ensure_open())
		return;

	/* 优先复用预开的 cap fd（空闲态已执行 voice_scene_start） */
	pthread_mutex_lock(&media.lock);
	unsigned int cap_period = media.pre_cap_period;
	int fd = media.pre_cap_fd;
	media.pre_cap_fd = -1;
	media.pre_cap_period = 0;
	pthread_mutex_unlock(&media.lock);
	if (fd < 0) {
		fd = pcm_open_dev(PCM_CAP_DEV, RATE_DOWN, 1, &cap_period);
		/* 通话中 open 失败不 hard-reset（会破坏正在进行的通话） */
		if (fd < 0 && !voice_call_active() && dsp_hard_reset())
			fd = pcm_open_dev(PCM_CAP_DEV, RATE_DOWN, 1, &cap_period);
	}
	if (fd < 0)
		return;
	rec.bg_fd = fd;
	rec.bg_period = cap_period;
	atomic_store(&rec.thread_stop, false);
	if (pthread_create(&rec.tid, NULL, rec_thread, NULL) == 0) {
		atomic_store(&rec.thread_running, true);
	} else {
		close(rec.bg_fd);
		rec.bg_fd = -1;
	}
}

static void *cap_thread(void *arg)
{
	(void)arg;
	pthread_mutex_lock(&media.lock);
	int fd = media.cap_fd;
	unsigned int rate = media.cap_rate;
	unsigned int period = media.cap_period ? media.cap_period : rate / 50;
	pthread_mutex_unlock(&media.lock);
	uint8_t blob[8192 + GCM_OVERHEAD];
	uint8_t buf[8192];
	long idle = 0;
	if (ioctl(fd, SNDRV_PCM_IOCTL_START) < 0)
		syslog(LOG_WARNING, "udx-cellular voice media: cap START: %s",
		       strerror(errno));
	while (1) {
		pthread_mutex_lock(&media.lock);
		bool stop = media.stop_cap;
		pthread_mutex_unlock(&media.lock);
		if (stop)
			break;
		ssize_t bytes = pcm_read_period(fd, buf, period, &idle);
		if (bytes < 0)
			break;
		if (!bytes)
			continue;
		rec_write_pcm(buf, (size_t)bytes);
		size_t bloblen = 0;
		if (!media_gcm(buf, (size_t)bytes, blob, &bloblen, true) ||
		    bloblen > TXQ_MAX_PKT)
			continue;
		/* 入队由 uloop 定时器逐帧发出；队满丢最旧（实时流） */
		pthread_mutex_lock(&media.lock);
		size_t next = (media.tx_tail + 1) % TXQ_SLOTS;
		if (next == media.tx_head)
			media.tx_head = (media.tx_head + 1) % TXQ_SLOTS;
		media.txq[media.tx_tail].len = (uint16_t)bloblen;
		memcpy(media.txq[media.tx_tail].data, blob, bloblen);
		media.tx_tail = next;
		pthread_mutex_unlock(&media.lock);
	}
	pthread_mutex_lock(&media.lock);
	media.cap_done = true;
	pthread_mutex_unlock(&media.lock);
	return NULL;
}

static void *play_thread(void *arg)
{
	(void)arg;
	pthread_mutex_lock(&media.lock);
	int fd = media.play_fd;
	unsigned int rate = media.play_rate;
	unsigned int period = media.play_period ? media.play_period : rate / 50;
	pthread_mutex_unlock(&media.lock);
	size_t frame_bytes = 2 * CHANNELS;
	uint8_t buf[8192];
	long idle = 0;
	while (1) {
		pthread_mutex_lock(&media.lock);
		bool stop = media.stop_play;
		size_t avail = (media.rtail + sizeof(media.ring) - media.rhead) %
			       sizeof(media.ring);
		size_t want = (size_t)period * frame_bytes;
		size_t take = avail < want ? avail : want;
		size_t head = media.rhead;
		pthread_mutex_unlock(&media.lock);
		if (stop && !take)
			break;
		struct pollfd p = {.fd = fd, .events = POLLOUT};
		int pr = poll(&p, 1, 200);
		if (pr < 0) {
			if (errno == EINTR)
				continue;
			break;
		}
		if (pr == 0) {
			if (stop || ++idle > 15)
				break;
			continue;
		}
		idle = 0;
		pthread_mutex_lock(&media.lock);
		stop = media.stop_play;
		avail = (media.rtail + sizeof(media.ring) - media.rhead) %
			sizeof(media.ring);
		if (avail > 0 && avail < want && !stop) {
			/* 兼容前端 20ms(640B) 与 HW 40ms(1280B) period 节拍：
			 * 半帧时稍等 1 帧避免插零卡顿 */
			pthread_mutex_unlock(&media.lock);
			usleep(22000);
			pthread_mutex_lock(&media.lock);
			stop = media.stop_play;
			avail = (media.rtail + sizeof(media.ring) - media.rhead) %
				sizeof(media.ring);
		}
		take = avail < want ? avail : want;
		head = media.rhead;
		if (take) {
			for (size_t i = 0; i < take; i++)
				buf[i] = media.ring[(head + i) % sizeof(media.ring)];
			media.rhead = (head + take) % sizeof(media.ring);
		}
		pthread_mutex_unlock(&media.lock);
		if (stop && !take)
			break;
		if (take < want)
			memset(buf + take, 0, want - take); /* 静音续跑防 underrun */
		struct snd_xferi xf;
		xf.buf = buf;
		xf.frames = period;
		xf.result = 0;
		if (ioctl(fd, SNDRV_PCM_IOCTL_WRITEI_FRAMES, &xf) < 0) {
			if (errno == EPIPE) {
				ioctl(fd, SNDRV_PCM_IOCTL_PREPARE);
				continue;
			}
			if (errno == EAGAIN || errno == EWOULDBLOCK || errno == EINTR)
				continue;
			break;
		}
	}
	pthread_mutex_lock(&media.lock);
	media.play_done = true;
	pthread_mutex_unlock(&media.lock);
	return NULL;
}

/* 下行发送定时器：抓取线程按帧入队，由本回调（uloop 上下文）逐帧经
 * ws 发出；每帧独立一个 AES-GCM 密文包，与前端解密契约一一对应 */
static void tx_cb(struct uloop_timeout *t)
{
	(void)t;
	for (;;) {
		struct tx_pkt pkt;
		bool has = false;
		pthread_mutex_lock(&media.lock);
		struct client *cl = media.client;
		bool live = media.active && cl && !cl->closing;
		if (live && media.tx_head != media.tx_tail) {
			pkt = media.txq[media.tx_head];
			media.tx_head = (media.tx_head + 1) % TXQ_SLOTS;
			has = true;
		}
		pthread_mutex_unlock(&media.lock);
		if (!has)
			break;
		if (!ws_send_binary(cl, pkt.data, pkt.len))
			break;
		pthread_mutex_lock(&media.lock);
		media.tx_frames++;
		pthread_mutex_unlock(&media.lock);
	}
	pthread_mutex_lock(&media.lock);
	bool again = media.active;
	pthread_mutex_unlock(&media.lock);
	if (again)
		uloop_timeout_set(&txt, 20);
}

/* ---------- DSP 硬复位（rtyyy 阶段 3 官方恢复手段） ----------
 * AUDCP 有硬件空闲电源管理：休眠后 SMSG 命令超时（voice cmd 11 timeout
 * / PCM open ETIMEDOUT）。官方恢复 = stop → 重灌固件 → start 硬复位。
 * 阻塞最长约 20 秒（SMSG 超时上限 + 就绪轮询），仅 uloop 上下文调用 */

static bool dsp_status_has(const char *needle)
{
	char buf[256] = {0};
	FILE *f = fopen("/sys/bus/platform/devices/udx710-voice/status", "r");
	if (!f)
		return false;
	size_t n = fread(buf, 1, sizeof(buf) - 1, f);
	fclose(f);
	return n > 0 && strstr(buf, needle) != NULL;
}

static bool dsp_write_attr(const char *name, const char *data, size_t len)
{
	char path[128];
	snprintf(path, sizeof(path),
		 "/sys/bus/platform/devices/udx710-voice/%s", name);
	FILE *f = fopen(path, "w");
	if (!f)
		return false;
	bool ok = fwrite(data, 1, len, f) == len;
	fclose(f);
	return ok;
}

static void dsp_write_trigger(const char *name)
{
	char path[128];
	snprintf(path, sizeof(path),
		 "/sys/bus/platform/devices/udx710-voice/%s", name);
	FILE *f = fopen(path, "w");
	if (!f)
		return;
	fputs("1", f);
	fclose(f);
}

/* stop 复位（清熔断/smsg/状态，firmware_pos 归零）→ 重灌 5MB 裸固件
 * （/vendor/firmware/agdsp 软链，由 /usr/libexec/udx-voice-fw 从 nr_agdsp
 * 卷剥 512B DHTB 头提取到 /tmp/udx-voice-fw/agdsp）→
 * start → 轮询 running=1 ready=1（最多 5 秒） */
static bool dsp_hard_reset(void)
{
	dsp_write_trigger("stop");

	FILE *fw = fopen("/vendor/firmware/agdsp", "rb");
	if (!fw) {
		syslog(LOG_ERR, "udx-cellular voice media: hard reset: missing /vendor/firmware/agdsp");
		return false;
	}
	char chunk[65536];
	bool ok = true;
	while (ok && !feof(fw)) {
		size_t n = fread(chunk, 1, sizeof(chunk), fw);
		if (n)
			ok = dsp_write_attr("agdsp", chunk, n);
	}
	fclose(fw);
	if (!ok) {
		syslog(LOG_ERR, "udx-cellular voice media: hard reset: firmware upload failed");
		return false;
	}
	dsp_write_trigger("start");
	for (int i = 0; i < 25; i++) {
		if (dsp_status_has("running=1") && dsp_status_has("ready=1")) {
			syslog(LOG_NOTICE, "udx-cellular voice media: DSP hard reset ok");
			return true;
		}
		usleep(200000);
	}
	syslog(LOG_ERR, "udx-cellular voice media: hard reset boot timeout");
	return false;
}

/* 预开 PCM capture 设备：在拨号/接听前（AGDSP 空闲态）调用。
 * 内核 voice_pcm_open 只在 open_count==0 时执行 voice_scene_start
 * （含 profile 下发 SHAREMEM_SET/cmd 11）。空闲态 AGDSP 未被 modem
 * 占用，命令毫秒级通过。预开后 open_count=1，通话中再 open 不触发
 * scene_start，不再发 cmd 11，避免通话中控制通道冲突超时。
 *
 * 预开的 fd 由后续 session_start 或 rec_bg_start 接管（从 media.pre_cap_fd
 * 取走）；通话结束未接管则由 session_teardown / wake_cb stop 关闭。
 *
 * 本函数可在任意线程调用（voice.c worker/ubus 上下文），仅 open + 保存
 * fd，不动 uloop_fd。空闲态 open 毫秒级返回，不阻塞 AT 口。 */
void voice_media_preopen(void)
{
	pthread_mutex_lock(&media.lock);
	if (media.pre_cap_fd >= 0 || media.active || media.stopping) {
		pthread_mutex_unlock(&media.lock);
		return;
	}
	pthread_mutex_unlock(&media.lock);

	unsigned int cap_period = 0;
	int fd = pcm_open_dev(PCM_CAP_DEV, RATE_DOWN, 1, &cap_period);
	if (fd < 0) {
		syslog(LOG_WARNING,
		       "udx-cellular voice media: preopen cap failed "
		       "(scene will start in-call, risk cmd 11 timeout)");
		return;
	}
	pthread_mutex_lock(&media.lock);
	if (media.pre_cap_fd >= 0 || media.active || media.stopping) {
		pthread_mutex_unlock(&media.lock);
		close(fd);
		return;
	}
	media.pre_cap_fd = fd;
	media.pre_cap_period = cap_period;
	pthread_mutex_unlock(&media.lock);
	syslog(LOG_NOTICE,
	       "udx-cellular voice media: preopen cap fd=%d (scene pre-started)",
	       fd);

	/* play 通道同样预开（rtyyy #70 黄金时序：拨号前 cap+play 双通道
	 * 就绪）。scene_start 已由上面的 cap open 触发，这里 open 只增加
	 * open_count 不再下发控制命令，通话中注入通道就绪且无 cmd 风险 */
	pthread_mutex_lock(&media.lock);
	bool play_ready = media.pre_play_fd >= 0;
	pthread_mutex_unlock(&media.lock);
	if (play_ready)
		return;
	unsigned int play_period = 0;
	int pfd = pcm_open_dev(PCM_PLAY_DEV, RATE_UP, 0, &play_period);
	if (pfd < 0) {
		syslog(LOG_WARNING,
		       "udx-cellular voice media: preopen play failed "
		       "(play will open in-call)");
		return;
	}
	pthread_mutex_lock(&media.lock);
	if (media.pre_play_fd >= 0 || media.active || media.stopping) {
		pthread_mutex_unlock(&media.lock);
		close(pfd);
		return;
	}
	media.pre_play_fd = pfd;
	media.pre_play_period = play_period;
	pthread_mutex_unlock(&media.lock);
	syslog(LOG_NOTICE,
	       "udx-cellular voice media: preopen play fd=%d", pfd);
}

/* media_start（uloop 上下文）：通话中才允许；单会话独占。
 * PCM 打开失败时：通话中不 hard-reset（会破坏正在进行的通话），
 * 仅空闲态才自动硬复位 DSP 并重试一次 */
static void session_start(struct client *cl)
{
	pthread_mutex_lock(&media.lock);
	if (media.active || media.stopping) {
		pthread_mutex_unlock(&media.lock);
		ws_send_text(cl, "{\"type\":\"error\",\"error\":\"busy\"}");
		return;
	}
	pthread_mutex_unlock(&media.lock);
	if (!voice_call_active()) {
		ws_send_text(cl, "{\"type\":\"error\",\"error\":\"no-call\"}");
		return;
	}
	/* 若后台自动录音线程正在占用采集设备，先平滑交接（保留 rec.fp 继续追加） */
	rec_bg_stop();
	rec_ensure_open();

	media.stop_cap = media.stop_play = false;
	media.cap_done = media.play_done = false;
	media.rhead = media.rtail = 0;
	media.tx_head = media.tx_tail = 0;
	media.drops = media.rx_frames = media.rx_bytes = media.tx_frames = 0;

	/* PCM 打开不持 media.lock：硬复位可能阻塞 ~20 秒，期间 URC 线程
	 * 的 release_locked → voice_media_bridge_stop 需要拿 media.lock */
	unsigned int cap_period = 0, play_period = 0;

	/* 优先复用预开的 cap/play fd（空闲态已执行 voice_scene_start，
	 * 对齐 #70 黄金时序），避免通话中 open 触发 scene_start →
	 * SHAREMEM_SET(cmd 11) 超时 */
	pthread_mutex_lock(&media.lock);
	int cap_fd = media.pre_cap_fd;
	cap_period = media.pre_cap_period;
	media.pre_cap_fd = -1;
	media.pre_cap_period = 0;
	int play_fd = media.pre_play_fd;
	play_period = media.pre_play_period;
	media.pre_play_fd = -1;
	media.pre_play_period = 0;
	pthread_mutex_unlock(&media.lock);
	if (cap_fd < 0)
		cap_fd = pcm_open_dev(PCM_CAP_DEV, RATE_DOWN, 1, &cap_period);
	if (play_fd < 0 && cap_fd >= 0)
		play_fd = pcm_open_dev(PCM_PLAY_DEV, RATE_UP, 0, &play_period);
	if (cap_fd < 0 || play_fd < 0) {
		if (voice_call_active()) {
			/* 通话中 open 失败不 hard-reset——会 stop→重灌→start
			 * AGDSP，直接破坏 modem 正在进行的语音场景 */
			syslog(LOG_ERR,
			       "udx-cellular voice media: pcm open failed during call, no hard-reset");
		} else {
			syslog(LOG_NOTICE,
			       "udx-cellular voice media: pcm open failed, hard-reset DSP and retry");
			if (cap_fd >= 0) {
				close(cap_fd);
				cap_fd = -1;
			}
			if (play_fd >= 0) {
				close(play_fd);
				play_fd = -1;
			}
			if (dsp_hard_reset()) {
				cap_fd = pcm_open_dev(PCM_CAP_DEV, RATE_DOWN, 1, &cap_period);
				if (cap_fd >= 0)
					play_fd = pcm_open_dev(PCM_PLAY_DEV, RATE_UP, 0, &play_period);
			}
		}
	}
	syslog(LOG_NOTICE,
	       "udx-cellular voice media: session_start pcm cap=%d(p=%u) play=%d(p=%u)",
	       cap_fd, cap_period, play_fd, play_period);
	if (cap_fd < 0 || play_fd < 0) {
		if (cap_fd >= 0)
			close(cap_fd);
		if (play_fd >= 0)
			close(play_fd);
		syslog(LOG_ERR, "udx-cellular voice media: pcm open failed");
		ws_send_text(cl, "{\"type\":\"error\",\"error\":\"pcm\"}");
		return;
	}
	voice_audio_rearm();
	if (!voice_call_active()) {
		/* PCM 打开/硬复位期间（可能 ~20 秒）通话已结束 */
		close(cap_fd);
		close(play_fd);
		ws_send_text(cl, "{\"type\":\"error\",\"error\":\"no-call\"}");
		return;
	}

	pthread_mutex_lock(&media.lock);
	if (media.active || media.stopping) {
		/* 极小概率竞态：打开期间会话已被叫停 */
		pthread_mutex_unlock(&media.lock);
		close(cap_fd);
		close(play_fd);
		ws_send_text(cl, "{\"type\":\"error\",\"error\":\"busy\"}");
		return;
	}
	media.cap_fd = cap_fd;
	media.play_fd = play_fd;
	media.cap_rate = RATE_DOWN;
	media.play_rate = RATE_UP;
	media.cap_period = cap_period;
	media.play_period = play_period;
	media.active = true;
	media.stopping = false;
	media.client = cl;
	cl->media = true;
	pthread_mutex_unlock(&media.lock);

	pthread_t t1, t2;
	bool ok1 = pthread_create(&t1, NULL, cap_thread, NULL) == 0;
	bool ok2 = ok1 && pthread_create(&t2, NULL, play_thread, NULL) == 0;
	if (!ok1 || !ok2) {
		/* 已启动的线程会自行退出并标 done；未启动的直接补标，
		 * 否则 sweep 永远等不到双 done（fd 泄漏、会话卡死） */
		pthread_mutex_lock(&media.lock);
		if (!ok1)
			media.cap_done = true;
		if (!ok2)
			media.play_done = true;
		pthread_mutex_unlock(&media.lock);
		if (ok1)
			pthread_detach(t1);
		if (ok2)
			pthread_detach(t2);
		syslog(LOG_ERR, "udx-cellular voice media: thread spawn failed");
		session_stop();
		return;
	}
	pthread_detach(t1);
	pthread_detach(t2);
	txt.cb = tx_cb;
	uloop_timeout_set(&txt, 20);
	char reply[160];
	snprintf(reply, sizeof(reply),
		 "{\"type\":\"media_started\",\"rate_down\":%u,\"rate_up\":%u,"
		 "\"channels\":%u,\"format\":\"s16le\",\"crypto\":\"aes-256-gcm\"}",
		 RATE_DOWN, RATE_UP, CHANNELS);
	ws_send_text(cl, reply);
	syslog(LOG_NOTICE, "udx-cellular voice media: session started");
}

/* ---------- ws 消息 ---------- */

static void handle_message(struct client *cl, const char *text)
{
	J *root = parse_json(text, strlen(text));
	if (!root || !json_object_is_type(root, json_type_object)) {
		if (root)
			json_object_put(root);
		client_close(cl, "bad-json");
		return;
	}
	const char *type = json_object_get_string(json_object_object_get(root, "type"));
	syslog(LOG_NOTICE, "udx-cellular voice media: msg type=%s authed=%u",
	       type ? type : "(null)", cl->authed);
	if (!cl->authed) {
		if (type && !strcmp(type, "auth")) {
			const char *token =
				json_object_get_string(json_object_object_get(root, "token"));
			if (token && session_valid(token)) {
				cl->authed = true;
				ws_send_text(cl, "{\"type\":\"hello\"}");
			} else {
				ws_send_text(cl, "{\"type\":\"error\",\"error\":\"auth\"}");
				client_close(cl, "auth-fail");
			}
		} else {
			client_close(cl, "unauth-msg");
		}
	} else if (type && !strcmp(type, "media_start")) {
		session_start(cl);
	} else if (type && !strcmp(type, "media_stop")) {
		if (cl->media)
			session_stop();
	} else if (type && !strcmp(type, "ping")) {
		ws_send_text(cl, "{\"type\":\"pong\"}");
	} else if (type && (!strcmp(type, "auth") || !strcmp(type, "pong"))) {
		/* 重复 auth / 客户端心跳应答：幂等忽略 */
	} else {
		client_close(cl, "unknown-msg");
	}
	json_object_put(root);
}

/* 上行二进制帧：GCM 解密 → 注入环形缓冲 */
static void handle_binary(struct client *cl, const uint8_t *data, size_t len)
{
	pthread_mutex_lock(&media.lock);
	bool mine = cl->media && cl == media.client;
	pthread_mutex_unlock(&media.lock);
	if (!mine)
		return;
	uint8_t plain[8192];
	size_t plainlen = 0;
	if (!media_gcm(data, len, plain, &plainlen, false) || !plainlen) {
		syslog(LOG_WARNING, "udx-cellular voice media: bad uplink frame");
		return;
	}
	pthread_mutex_lock(&media.lock);
	size_t avail = (media.rtail + sizeof(media.ring) - media.rhead) %
		       sizeof(media.ring);
	size_t free_space = sizeof(media.ring) - 1 - avail;
	if (plainlen > free_space) {
		media.drops++;
		size_t excess = plainlen - free_space;
		media.rhead = (media.rhead + excess) % sizeof(media.ring); /* 丢最旧 */
	}
	for (size_t i = 0; i < plainlen; i++)
		media.ring[(media.rtail + i) % sizeof(media.ring)] = plain[i];
	media.rtail = (media.rtail + plainlen) % sizeof(media.ring);
	media.rx_frames++;
	media.rx_bytes += plainlen;
	bool first = media.rx_frames == 1;
	pthread_mutex_unlock(&media.lock);
	if (first)
		syslog(LOG_NOTICE, "udx-cellular voice media: first uplink frame (%zu bytes)",
		       plainlen);
}

/* ---------- 帧解析（notify.c 同款，二进制分派 handle_binary） ---------- */

static void ws_input(struct client *cl)
{
	uint8_t *p = cl->inbuf;
	while (cl->inlen >= 2) {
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
			client_close(cl, "oversize");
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
		if (opcode == 9) { /* ping → pong */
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
			client_close(cl, "ws-close-frame");
			return;
		} else if (opcode == 1 || opcode == 2 || opcode == 0) {
			/* 预留 1 字节给 NUL：frag 是复用缓冲，上一条长消息
			 * （auth 带 token）的尾部残留会让下一条短消息
			 * （media_start）JSON 解析失败 → bad-json 断连死循环
			 * （2026-12-08 真机定位的根因，notify.c 原版有 NUL
			 * 终结，移植时弄丢了） */
			if (cl->fraglen + len >= MAX_PAYLOAD) {
				client_close(cl, "frag-oversize");
				return;
			}
			memcpy(cl->frag + cl->fraglen, p + h, len);
			cl->fraglen += len;
			if (fin && opcode == 1) {
				cl->frag[cl->fraglen] = 0;
				handle_message(cl, (char *)cl->frag);
			} else if (fin && opcode == 2)
				handle_binary(cl, cl->frag, cl->fraglen);
			/* opcode 0 continuation：类型由首个分片决定，媒体分片
			 * 不分片（单帧 <1KB），文本分片由 fin 落 handle_message */
			if (fin)
				cl->fraglen = 0;
			if (cl->closing)
				return;
		}
		memmove(cl->inbuf, p + h + len, cl->inlen - h - len);
		cl->inlen -= h + len;
	}
}

/* ---------- uloop 回调（notify.c 同款） ---------- */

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
	client_close(cl, "tls-handshake");
	return false;
}

static void client_cb(struct uloop_fd *fd, unsigned events)
{
	struct client *cl = container_of(fd, struct client, fd);
	if (cl->tls_state == TLS_PENDING) {
		uint8_t b;
		ssize_t k = recv(cl->fd.fd, &b, 1, MSG_PEEK);
		if (k < 0) {
			if (errno == EAGAIN || errno == EWOULDBLOCK)
				return;
			client_close(cl, "tls-peek-err");
			return;
		}
		if (k == 0) {
			client_close(cl, "tls-peek-eof");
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
		if (!tls_handshake(cl) || cl->tls_state != TLS_ACTIVE)
			return;
	}
	/* Serialise SSL_write with the capture thread's out_push/out_flush:
	 * OpenSSL does not allow two concurrent writers on the same SSL object. */
	pthread_mutex_lock(&tx_lock);
	bool flush_failed = ((events & ULOOP_WRITE) || cl->outlen > cl->outoff) &&
			    !out_flush(cl);
	pthread_mutex_unlock(&tx_lock);
	if (flush_failed) {
		client_close(cl, "flush-fail");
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
		client_close(cl, "read-eof");
		return;
	}
	if (!cl->upgraded) {
		handshake(cl);
		if (!cl->upgraded || cl->closing)
			return;
	}
	ws_input(cl);
}

/* 会话认证前 10s 踢除 + 关闭连接内存回收 + 线程收尾检测 */
static void sweep_cb(struct uloop_timeout *t)
{
	(void)t;
	for (size_t i = 0; i < MAX_CLIENTS; i++)
		if (clients[i] && clients[i]->closing) {
			free(clients[i]);
			clients[i] = NULL;
		}
	long long now = now_ms();
	for (size_t i = 0; i < MAX_CLIENTS; i++) {
		struct client *cl = clients[i];
		if (cl && !cl->authed && !cl->closing && now - cl->connected_ms > 10000)
			client_close(cl, "kick-unauth");
	}
	pthread_mutex_lock(&media.lock);
	bool done = media.stopping && media.cap_done && media.play_done;
	pthread_mutex_unlock(&media.lock);
	if (done)
		session_teardown();
	uloop_timeout_set(&sweep, SWEEP_MS);
}

static void ping_cb(struct uloop_timeout *t)
{
	(void)t;
	for (size_t i = 0; i < MAX_CLIENTS; i++) {
		struct client *cl = clients[i];
		if (cl && cl->authed && !cl->closing)
			ws_send_text(cl, "{\"type\":\"ping\"}");
	}
	uloop_timeout_set(&pinger, PING_MS);
}

static void wake_cb(struct uloop_fd *fd, unsigned events)
{
	(void)events;
	char buf[64];
	bool stop = false, start_rec = false;
	ssize_t r;
	while ((r = read(fd->fd, buf, sizeof(buf))) > 0) {
		for (ssize_t i = 0; i < r; i++) {
			if (buf[i] == 'S')
				stop = true;
			else if (buf[i] == 'R')
				start_rec = true;
		}
	}
	/* 通话释放 → 停止媒体会话并收尾 WAV 录音 */
	if (stop) {
		if (media.active)
			session_stop();
		else {
			/* 无 active session：关闭可能残留的预开 fd */
			pthread_mutex_lock(&media.lock);
			if (media.pre_cap_fd >= 0) {
				close(media.pre_cap_fd);
				media.pre_cap_fd = -1;
				media.pre_cap_period = 0;
			}
			if (media.pre_play_fd >= 0) {
				close(media.pre_play_fd);
				media.pre_play_fd = -1;
				media.pre_play_period = 0;
			}
			pthread_mutex_unlock(&media.lock);
			rec_finalize();
		}
	} else if (start_rec) {
		rec_bg_start();
	}
}

static struct uloop_fd wake_ufd;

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
			close(s);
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

/* ---------- HTTP 升级握手（notify.c 同款，去掉 cookie 鉴权：
 * 8701 端口 ws 不携带受限 path 的 sysauth cookie，走消息层 token） ---------- */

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
	if (cl->inlen < 14 || strncmp((char *)cl->inbuf, "GET ", 4)) {
		client_close(cl, "not-get");
		return;
	}
	char key[128] = {0};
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
		}
		p = line_end + 2;
	}
	if (!key[0]) {
		client_close(cl, "no-ws-key");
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
}

/* ---------- 初始化 ---------- */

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

int voice_media_init(void)
{
	signal(SIGPIPE, SIG_IGN);
	/* 前置条件：UDX710Voice 声卡必须已注册（rtyyy 内核补丁 0001..0006
	 * 集成进固件内核 + AGDSP 固件加载后才有 /dev/snd/pcmC0D0c/p）。
	 * 声卡缺失时直接不启动媒体服务——2026-12-08 真机验证：/proc/asound
	 * 无声卡时 media_start 会出现无回包异常断连的迷惑行为，这里显式
	 * 拒绝并落日志 */
	if (access(PCM_CAP_DEV, F_OK) != 0 || access(PCM_PLAY_DEV, F_OK) != 0) {
		syslog(LOG_WARNING,
		       "udx-cellular voice media: sound card absent (%s), kernel "
		       "voice driver not integrated, media bridge disabled",
		       PCM_CAP_DEV);
		return -1;
	}
	/* 抓取模式置 0（纯下行）：此处必然空闲（open_count=0、scene 未启动），
	 * 安全。否则内核默认 2 会把注入音混回下行 → 浏览器听到自己的
	 * 延迟回声，且浏览器 AEC 会把麦克风信号当作回声消掉 */
	ctl_set_capture_type(0);
	if (voice_media_key(media_key) == 0)
		media_key_ok = true;
	if (!media_key_ok) {
		syslog(LOG_WARNING, "udx-cellular voice media: voice key unavailable");
		return -1;
	}
	g_ssl = ssl_ctx_init();
	if (g_ssl)
		syslog(LOG_INFO, "udx-cellular voice media: wss enabled, cert " TLS_CERT);
	else
		syslog(LOG_WARNING,
		       "udx-cellular voice media: tls disabled, plain ws only");
	int fds[2];
	if (pipe(fds) < 0)
		return -1;
	fcntl(fds[0], F_SETFL, fcntl(fds[0], F_GETFL, 0) | O_NONBLOCK);
	fcntl(fds[1], F_SETFL, fcntl(fds[1], F_GETFL, 0) | O_NONBLOCK);
	wake_fd = fds[1];
	wake_ufd.fd = fds[0];
	wake_ufd.cb = wake_cb;
	uloop_fd_add(&wake_ufd, ULOOP_READ);

	int s = socket(AF_INET, SOCK_STREAM, 0);
	if (s < 0) {
		syslog(LOG_ERR, "udx-cellular voice media: socket: %s", strerror(errno));
		return -1;
	}
	int one = 1;
	setsockopt(s, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));
	struct sockaddr_in addr = {.sin_family = AF_INET,
				   .sin_addr.s_addr = htonl(INADDR_ANY),
				   .sin_port = htons(MEDIA_PORT)};
	if (bind(s, (struct sockaddr *)&addr, sizeof(addr)) < 0 || listen(s, 8) < 0) {
		syslog(LOG_ERR, "udx-cellular voice media: bind %d: %s", MEDIA_PORT,
		       strerror(errno));
		close(s);
		return -1;
	}
	fcntl(s, F_SETFL, fcntl(s, F_GETFL, 0) | O_NONBLOCK);
	listener.fd = s;
	listener.cb = accept_cb;
	uloop_fd_add(&listener, ULOOP_READ);
	sweep.cb = sweep_cb;
	uloop_timeout_set(&sweep, SWEEP_MS);
	pinger.cb = ping_cb;
	uloop_timeout_set(&pinger, PING_MS);
	syslog(LOG_INFO, "udx-cellular voice media: listening on port %d", MEDIA_PORT);
	return 0;
}
