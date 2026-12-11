/* SPDX-License-Identifier: GPL-2.0-only */
/* 语音通话（第一批：呼叫控制 + UI 对接 + 存储 + 铃声）
 * - URC 状态机：transport.c 的 URC 通道逐行喂给 voice_hook_line，
 *   解析 +CRING/+CLIP/^DSCI/NO CARRIER/^CEND，状态落盘
 *   /run/udx-cellular/voice-status.json（udx-notify 监听 mtime 后
 *   经 ws topic "phone" 推送给前端全局来电条）。
 * - 呼叫操作：voice_dial/voice_answer/voice_hangup 走 controller
 *   队列（worker 线程独占 AT 口），真机已验证通话期间数据会话不受影响。
 * - 存储：/etc/udx-phone/{settings.json,contacts.json,calllog.json,
 *   recordings/}；号码归属地经 curl 调 360 公开接口 + 进程内缓存。
 * - 号码对称加密：语音专属密钥 /etc/udx-phone/voice.key（AES-256-GCM，
 *   首次使用时随机生成、0600 落盘，与登录/邮箱/MSISDN 密钥完全独立，
 *   只用于语音通话号码链路）。通话号码在前端与后端之间、以及落盘
 *   （voice-status.json/calllog.json/contacts.json/settings.json 转移
 *   号码）一律走 v1:<iv>:<ct>:<tag> 密文；密钥经 voice_keyinfo 下发给
 *   已登录会话，前端用 WebCrypto 同规格加解密。非安全上下文（无
 *   crypto.subtle）降级明文，后端对非 v1 前缀按明文透传兼容。
 * 注意：任何日志/存储/注释都不得包含用户真实号码。 */
#include "cellular.h"
#include <ctype.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <openssl/evp.h>
#include <openssl/rand.h>
#include <pthread.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <strings.h>
#include <sys/stat.h>
#include <syslog.h>
#include <time.h>
#include <unistd.h>

#define PHONE_STORE "/etc/udx-phone"
#define PHONE_STATUS CELL_RUN "/voice-status.json"
#define PHONE_SETTINGS PHONE_STORE "/settings.json"
#define PHONE_CONTACTS PHONE_STORE "/contacts.json"
#define PHONE_CALLLOG PHONE_STORE "/calllog.json"
#define PHONE_RECORDINGS PHONE_STORE "/recordings"
#define PHONE_REC_META PHONE_STORE "/recordings.json"
#define PHONE_KEY PHONE_STORE "/voice.key"

/* ---------- 语音专属密钥 + AES-256-GCM（v1:<iv>:<ct>:<tag>） ---------- */

static bool voice_hex_block(const char *in, unsigned char *out, size_t bytes)
{
	if (strlen(in) != bytes * 2)
		return false;
	for (size_t i = 0; i < bytes; i++) {
		char pair[3] = {in[i * 2], in[i * 2 + 1], 0};
		char *end = NULL;
		long value = strtol(pair, &end, 16);
		if (!end || *end || value < 0 || value > 255)
			return false;
		out[i] = (unsigned char)value;
	}
	return true;
}

static void voice_hex_text(const unsigned char *in, size_t bytes, char *out)
{
	static const char digits[] = "0123456789abcdef";
	for (size_t i = 0; i < bytes; i++) {
		out[i * 2] = digits[in[i] >> 4];
		out[i * 2 + 1] = digits[in[i] & 15];
	}
	out[bytes * 2] = 0;
}

/* 语音独立密钥：首次使用随机生成并落盘（0600），仅 voice.c 使用 */
static int voice_secret_key(unsigned char key[32])
{
	char *raw = read_text(PHONE_KEY, 128, true);
	if (raw) {
		bool ok = voice_hex_block(raw, key, 32);
		free(raw);
		if (ok)
			return 0;
	}
	if (RAND_bytes(key, 32) != 1)
		return errorf(CELL_SYSTEM, "Random key generation failed");
	if (mkdir_private(PHONE_STORE) < 0)
		return -1;
	char hex[65];
	voice_hex_text(key, 32, hex);
	int fd = open(PHONE_KEY, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
	if (fd < 0)
		return errorf(CELL_SYSTEM, "Cannot persist voice secret key");
	ssize_t written = write(fd, hex, 64);
	close(fd);
	if (written != 64)
		return errorf(CELL_SYSTEM, "Cannot persist voice secret key");
	return 0;
}

/* encrypt=true 加密并返回 "v1:<iv>:<ct>:<tag>"，否则解密原文；失败返回 NULL */
static char *voice_gcm(const char *plain, bool encrypt)
{
	unsigned char key[32], iv[12] = {0}, tag[16] = {0};
	size_t length = strlen(plain);
	unsigned char *data = malloc(length ? length : 1);
	char *out = NULL;
	EVP_CIPHER_CTX *ctx = EVP_CIPHER_CTX_new();
	if (!data)
		errorf(CELL_SYSTEM, "Out of memory");
	else if (!ctx)
		errorf(CELL_SYSTEM, "Cipher context allocation failed");
	else if (voice_secret_key(key) < 0)
		goto end;
	else if (encrypt) {
		int update = 0, final = 0;
		if (RAND_bytes(iv, sizeof(iv)) != 1 ||
		    EVP_EncryptInit_ex(ctx, EVP_aes_256_gcm(), NULL, NULL, NULL) != 1 ||
		    EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_IVLEN, (int)sizeof(iv), NULL) != 1 ||
		    EVP_EncryptInit_ex(ctx, NULL, NULL, key, iv) != 1 ||
		    EVP_EncryptUpdate(ctx, data, &update, (const unsigned char *)plain,
				      (int)length) != 1 ||
		    EVP_EncryptFinal_ex(ctx, data + update, &final) != 1 ||
		    EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_GET_TAG, (int)sizeof(tag), tag) != 1)
			goto fail;
		size_t body = (size_t)update + (size_t)final;
		out = malloc(64 + body * 2);
		if (!out) {
			errorf(CELL_SYSTEM, "Out of memory");
			goto end;
		}
		char *cursor = out;
		memcpy(cursor, "v1:", 3);
		cursor += 3;
		voice_hex_text(iv, sizeof(iv), cursor);
		cursor += 2 * sizeof(iv);
		*cursor++ = ':';
		voice_hex_text(data, body, cursor);
		cursor += body * 2;
		*cursor++ = ':';
		voice_hex_text(tag, sizeof(tag), cursor);
	} else {
		int update = 0, final = 0;
		char work[512];
		char *iv_hex, *ct_hex, *tag_hex;
		if (strncmp(plain, "v1:", 3) || length >= sizeof(work))
			goto fail;
		snprintf(work, sizeof(work), "%s", plain + 3);
		iv_hex = work;
		ct_hex = strchr(work, ':');
		if (!ct_hex)
			goto fail;
		*ct_hex++ = 0;
		tag_hex = strchr(ct_hex, ':');
		if (!tag_hex)
			goto fail;
		*tag_hex++ = 0;
		size_t cipher = strlen(ct_hex) / 2;
		if (!voice_hex_block(iv_hex, iv, sizeof(iv)) ||
		    !voice_hex_block(tag_hex, tag, sizeof(tag)) ||
		    cipher * 2 != strlen(ct_hex) || cipher > length)
			goto fail;
		if (!voice_hex_block(ct_hex, data, cipher))
			goto fail;
		if (EVP_DecryptInit_ex(ctx, EVP_aes_256_gcm(), NULL, NULL, NULL) != 1 ||
		    EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_IVLEN, (int)sizeof(iv), NULL) != 1 ||
		    EVP_DecryptInit_ex(ctx, NULL, NULL, key, iv) != 1 ||
		    EVP_DecryptUpdate(ctx, data, &update, data, (int)cipher) != 1 ||
		    EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_TAG, (int)sizeof(tag), tag) != 1 ||
		    EVP_DecryptFinal_ex(ctx, data + update, &final) != 1) {
			errorf(CELL_INVALID, "Voice ciphertext authentication failed");
			goto end;
		}
		data[update + final] = 0;
		out = strdup((const char *)data);
		if (!out)
			errorf(CELL_SYSTEM, "Out of memory");
		goto end;
	fail:
		if (!*cell_error)
			errorf(CELL_INVALID, "Invalid voice ciphertext");
	}
end:
	EVP_CIPHER_CTX_free(ctx);
	free(data);
	return out;
}

/* 密文解密：非 v1 前缀按明文透传（未加密通道兼容）；v1 解密失败返回 NULL */
static char *voice_number_plain(const char *blob)
{
	if (!blob)
		return NULL;
	if (strncmp(blob, "v1:", 3))
		return strdup(blob);
	return voice_gcm(blob, false);
}

/* 校验通过的明文号码加密回填（替换对象里的指定字段）；空号直接回填 */
static int voice_number_replace(J *obj, const char *key, const char *plain)
{
	if (!plain[0]) {
		json_object_object_add(obj, key, json_object_new_string(""));
		return 0;
	}
	char *enc = voice_gcm(plain, true);
	if (!enc)
		return -1;
	json_object_object_add(obj, key, json_object_new_string(enc));
	free(enc);
	return 0;
}

static pthread_mutex_t voice_lock = PTHREAD_MUTEX_INITIALIZER;
static char voice_state[10] = "idle"; /* idle | incoming | dialing | active */
static char voice_number[32];
static char voice_dir[4] = "in"; /* in | out */
static bool voice_was_active;
static long voice_ring_at;   /* 响铃开始 epoch（0=未响铃；MT 来电 / MO 振铃态） */
static long voice_talk_at;   /* 接通 epoch（0=未接通） */
static long voice_ring_secs; /* 释放时算好：响铃时长（秒） */
static long voice_dur_secs;  /* 释放时算好：通话时长（秒） */

/* 通话结束快照：release_locked 在锁内填好；落盘由 calllog_commit 在
 * 锁外查完归属地（curl 最长 4 秒）后进行，不能占 voice_lock 拖住 URC 线程 */
static struct {
	bool used;
	char number[32];
	char dir[4];
	char status[10];
	long ring, dur;
} calllog_pending;

/* 前向声明：归属地查询（定义在 voice_location 前），calllog_commit 用 */
static void loc_query(const char *digits, char *location, size_t lsize,
		      char *sp, size_t ssize);

/* 号码白名单：数字与 DTMF 字符，拨号盘可输入的完整集合 */
static bool number_ok(const char *number)
{
	size_t n = number ? strlen(number) : 0;
	if (!n || n > 20)
		return false;
	for (size_t i = 0; i < n; i++)
		if (!isdigit((unsigned char)number[i]) && number[i] != '+' &&
		    number[i] != '*' && number[i] != '#')
			return false;
	return true;
}

/* 状态落盘（调用方持锁）。state=idle 时 number 为空。
 * 号码以语音专属密钥加密落盘（ws 全量转发文件内容，前端解密展示） */
static void publish_locked(void)
{
	J *o = json_object_new_object();
	string(o, "state", voice_state);
	char *enc = voice_number[0] ? voice_gcm(voice_number, true) : NULL;
	string(o, "number", enc);
	free(enc);
	string(o, "direction", voice_dir);
	real(o, "uptime", mono());
	atomic_json(PHONE_STATUS, o, false);
	json_object_put(o);
}

/* 通话结束：锁内算出响铃/通话时长并暂存快照（锁外由 calllog_commit
 * 查完归属地后落盘，最新在前，上限 200 条） */
static void calllog_record_locked(const char *status)
{
	long now = time(NULL);

	if (!voice_number[0])
		return;
	voice_ring_secs =
		voice_ring_at && voice_talk_at ?
			(voice_talk_at > voice_ring_at ?
				 voice_talk_at - voice_ring_at : 0) :
		voice_ring_at ? now - voice_ring_at : 0;
	voice_dur_secs = voice_talk_at ? now - voice_talk_at : 0;
	voice_ring_at = 0;
	voice_talk_at = 0;

	calllog_pending.used = true;
	snprintf(calllog_pending.number, sizeof(calllog_pending.number),
		 "%s", voice_number);
	snprintf(calllog_pending.dir, sizeof(calllog_pending.dir), "%s",
		 voice_dir);
	snprintf(calllog_pending.status, sizeof(calllog_pending.status),
		 "%s", status);
	calllog_pending.ring = voice_ring_secs;
	calllog_pending.dur = voice_dur_secs;
}

/* 锁外落盘：查归属地（curl）后带 ring/dur/loc/sp 一起写入通话记录。
 * 归属地随记录落盘，前端通讯录分组头直接展示，无需展开再查 */
static void calllog_commit(void)
{
	char number[32], dir[4], status[10];
	char location[64] = "", sp[16] = "";
	char digits[24];
	size_t n = 0;
	long ring, dur;
	char stamp[24];
	time_t now;
	struct tm tm;
	J *old, *out, *row;
	char *enc;

	pthread_mutex_lock(&voice_lock);
	if (!calllog_pending.used) {
		pthread_mutex_unlock(&voice_lock);
		return;
	}
	calllog_pending.used = false;
	snprintf(number, sizeof(number), "%s", calllog_pending.number);
	snprintf(dir, sizeof(dir), "%s", calllog_pending.dir);
	snprintf(status, sizeof(status), "%s", calllog_pending.status);
	ring = calllog_pending.ring;
	dur = calllog_pending.dur;
	pthread_mutex_unlock(&voice_lock);

	for (const char *p = number; p && *p && n + 1 < sizeof(digits); p++)
		if (isdigit((unsigned char)*p))
			digits[n++] = *p;
	digits[n] = 0;
	/* 数字位足够才查归属地；失败留空（前端按无归属地展示） */
	if (n >= 7 && n <= 16)
		loc_query(digits, location, sizeof(location), sp, sizeof(sp));

	enc = voice_gcm(number, true);
	now = time(NULL);
	localtime_r(&now, &tm);
	strftime(stamp, sizeof(stamp), "%Y-%m-%d %H:%M:%S", &tm);
	row = json_object_new_object();
	string(row, "number", enc ? enc : "");
	free(enc);
	string(row, "time", stamp);
	string(row, "dir", dir);
	string(row, "status", status);
	integer(row, "ring", (int64_t)ring);
	integer(row, "dur", (int64_t)dur);
	string(row, "loc", location[0] ? location : "");
	string(row, "sp", sp[0] ? sp : "");

	pthread_mutex_lock(&voice_lock);
	old = read_json(PHONE_CALLLOG, 262144);
	out = json_object_new_array();
	json_object_array_add(out, row);
	if (old && json_object_is_type(old, json_type_array))
		for (size_t i = 0;
		     i < json_object_array_length(old) && i < 199; i++)
			json_object_array_add(out,
					      json_object_get(
						      json_object_array_get_idx(old, i)));
	json_object_put(old);
	atomic_json(PHONE_CALLLOG, out, true);
	pthread_mutex_unlock(&voice_lock);
	json_object_put(out);
}

/* 结束当前通话：算响铃/通话时长并暂存记录快照（calllog_commit 在
 * 锁外查归属地后落盘），状态复位 idle；媒体桥随释放停止 */
static void release_locked(void)
{
	voice_media_bridge_stop();
	if (!strcmp(voice_state, "incoming"))
		calllog_record_locked(voice_was_active ? "answered" : "missed");
	else if (!strcmp(voice_state, "dialing"))
		calllog_record_locked(voice_was_active ? "answered" : "missed");
	else if (!strcmp(voice_state, "active"))
		calllog_record_locked("answered");
	voice_state[0] = 0;
	strcat(voice_state, "idle");
	voice_number[0] = 0;
	voice_was_active = false;
}

static void set_locked(const char *state, const char *number, const char *dir)
{
	snprintf(voice_state, sizeof(voice_state), "%s", state);
	snprintf(voice_number, sizeof(voice_number), "%s",
		 number && number[0] ? number : "");
	snprintf(voice_dir, sizeof(voice_dir), "%s", dir);
	if (!strcmp(state, "incoming") && !voice_ring_at)
		voice_ring_at = time(NULL); /* MT 响铃起点 */
	if (!strcmp(state, "active") && !voice_talk_at)
		voice_talk_at = time(NULL); /* 接通起点 */
	voice_was_active = !strcmp(state, "active");
}

/* ^DSCI: <id>,<dir>,<state>,<mode>,<ton>,<number>,...
 * dir: 0=MO 1=MT；state: 2=拨打中 3=振铃(主叫) 4=来电 0=通话 6=释放 */
static void dsci_line(const char *line, bool *changed)
{
	char f[8][40];
	int n = 0;
	const char *p = line + 6;
	while (*p && n < 8) {
		const char *q = strchr(p, ',');
		size_t l = q ? (size_t)(q - p) : strlen(p);
		if (l >= sizeof(f[0]))
			l = sizeof(f[0]) - 1;
		memcpy(f[n], p, l);
		f[n][l] = 0;
		n++;
		if (!q)
			break;
		p = q + 1;
	}
	if (n < 3)
		return;
	if (!strcmp(f[2], "4")) { /* MT 来电振铃 */
		if (strcmp(voice_state, "idle") && strcmp(voice_state, "incoming"))
			return;
		char number[32];
		snprintf(number, sizeof(number), "%s", n > 5 ? f[5] : "");
		if (!number_ok(number))
			number[0] = 0;
		set_locked("incoming", number, "in");
		*changed = true;
		syslog(LOG_NOTICE, "udx-cellular voice: incoming call");
	} else if (!strcmp(f[2], "6")) { /* 释放 */
		syslog(LOG_NOTICE, "udx-cellular voice: released via DSCI");
		release_locked();
		*changed = true;
	} else if (!strcmp(f[1], "0") && !strcmp(voice_state, "idle")) {
		if (!strcmp(f[2], "2") || !strcmp(f[2], "3")) {
			set_locked("dialing", n > 5 ? f[5] : "", "out");
			*changed = true;
		} else if (!strcmp(f[2], "0")) {
			set_locked("active", n > 5 ? f[5] : "", "out");
			*changed = true;
		}
	} else if (!strcmp(f[1], "0") && !strcmp(voice_state, "dialing") &&
		   !strcmp(f[2], "3")) {
		/* MO 振铃：状态仍按呼叫中展示，只记响铃起点 */
		if (!voice_ring_at)
			voice_ring_at = time(NULL);
	} else if (!strcmp(f[1], "0") && !strcmp(voice_state, "dialing") &&
		   !strcmp(f[2], "0")) {
		voice_was_active = true;
		if (!voice_talk_at)
			voice_talk_at = time(NULL);
		snprintf(voice_state, sizeof(voice_state), "active");
		*changed = true;
	}
}

/* URC 逐行钩子：transport.c 在 URC 通道解析出完整行后调用。
 * 呼出结束原因除 ^DSCI 释放/^CEND/NO CARRIER 外，对端拒接/无应答/
 * 占线时 modem 直接回 BUSY/NO ANSWER/NO DIALTONE——不接住会永远
 * 卡在呼叫中（2026-12-07 真机复现） */
void voice_hook_line(const char *line)
{
	bool changed = false;
	if (strncmp(line, "+CRING:", 7) && strncmp(line, "+CLIP:", 6) &&
	    strncmp(line, "^DSCI:", 6) && strncmp(line, "^CEND:", 6) &&
	    strcmp(line, "NO CARRIER") && strcmp(line, "BUSY") &&
	    strcmp(line, "NO ANSWER") && strcmp(line, "NO DIALTONE"))
		return;
	pthread_mutex_lock(&voice_lock);
	if (!strncmp(line, "+CRING:", 7)) {
		if (strstr(line, "VOICE") && !strcmp(voice_state, "idle")) {
			set_locked("incoming", voice_number, "in");
			changed = true;
			syslog(LOG_NOTICE, "udx-cellular voice: incoming call");
		}
	} else if (!strncmp(line, "+CLIP:", 6)) {
		/* 来电号码：+CLIP: "num",<type>,... */
		const char *start = strchr(line + 6, '"');
		if (start && !strcmp(voice_state, "incoming")) {
			const char *end = strchr(++start, '"');
			size_t l = end ? (size_t)(end - start) : strlen(start);
			char number[32];
			if (l < sizeof(number)) {
				memcpy(number, start, l);
				number[l] = 0;
				if (number_ok(number) && strcmp(voice_number, number)) {
					snprintf(voice_number, sizeof(voice_number), "%s", number);
					changed = true;
				}
			}
		}
	} else if (!strncmp(line, "^DSCI:", 6)) {
		dsci_line(line, &changed);
	} else { /* NO CARRIER / ^CEND / BUSY / NO ANSWER / NO DIALTONE：
		  * 这些行不含号码，可安全落日志，用于定位释放原因；
		  * 忽略非语音呼叫 ID（cid 11/17/18 为 IMS/数据承载，
		  * 否则通话中收到 ^CEND: 18 会误断音频会话） */
		if (!strncmp(line, "^CEND:", 6)) {
			int cid = atoi(line + 6);
			if (cid < 1 || cid > 7) {
				pthread_mutex_unlock(&voice_lock);
				return;
			}
		}
		syslog(LOG_NOTICE, "udx-cellular voice: released via %s", line);
		release_locked();
		changed = true;
	}
	if (changed)
		publish_locked();
	pthread_mutex_unlock(&voice_lock);
	calllog_commit();
}

/* 初始化：打开来电号码显示（CLIP），失败不阻塞注网流程 */
int voice_init(struct controller *c)
{
	char *raw = controller_at(c, "AT+CLIP=1", 8);
	free(raw);
	/* 开机先把初始状态落盘。voice-status.json 原先只在通话状态"变化"时写
	 * （publish_locked 的调用点全在 dial/answer/hangup/来电/挂断/DTMF 路径），
	 * 于是刷完机、第一次通话之前这个文件根本不存在 —— 2026-12-11 设备实测
	 * /run/udx-cellular/ 下只有 apn-status.json / sms-history.json /
	 * transport.json，没有 voice-status.json。后果是 voice_status 只能走
	 * voice_status_load() 的兜底对象：没有 uptime，前端与来电条无法判断
	 * "服务已就绪但待机"还是"服务刚起/没发布过状态"。
	 * 这里补一次真实 idle 落盘，代价是一次小文件写。
	 * 只在确实 idle 时写：若 modem 重连恰好发生在通话中，宁可保留旧的
	 * active 状态，不要把通话状态覆盖成 idle（覆盖会让来电条提前收条）。 */
	pthread_mutex_lock(&voice_lock);
	if (!strcmp(voice_state, "idle"))
		publish_locked();
	pthread_mutex_unlock(&voice_lock);
	return 0;
}

int voice_validate(const char *name, J *args)
{
	if (!strcmp(name, "voice_dial")) {
		/* 请求侧号码为 v1 密文（语音专属密钥），解密后原地回填供 execute 使用 */
		char *plain = voice_number_plain(str(args, "number"));
		if (!plain)
			return -1;
		if (!number_ok(plain)) {
			free(plain);
			return errorf(CELL_INVALID, "Invalid voice number");
		}
		json_object_object_add(args, "number", json_object_new_string(plain));
		free(plain);
	}
	return 0;
}

J *voice_execute(struct controller *c, const char *name, J *args)
{
	if (!strcmp(name, "voice_dial")) {
		const char *number = str(args, "number");
		char wire[32];
		pthread_mutex_lock(&voice_lock);
		bool idle = !strcmp(voice_state, "idle");
		pthread_mutex_unlock(&voice_lock);
		if (!idle) {
			errorf(CELL_INVALID, "A call is already in progress");
			return NULL;
		}
		/* 预开 PCM capture：使内核 voice_scene_start 在 AGDSP 空闲态
		 * 执行（profile/cmd 11 下发），open_count=1。通话中 media_start
		 * 再 open 不触发 scene_start，避免 cmd 11 超时 */
		voice_media_preopen();
		snprintf(wire, sizeof(wire), "ATD%s;", number);
		char *raw = controller_at(c, wire, 40);
		if (!raw)
			return NULL;
		/* ATD 本身失败（号码错/注网未就绪）不能置 dialing，
		 * 否则没有任何后续 URC 能把它带回 idle（卡死呼叫中） */
		bool ok = strstr(raw, "OK") && !strstr(raw, "ERROR");
		free(raw);
		if (!ok) {
			syslog(LOG_NOTICE, "udx-cellular voice: ATD rejected by modem");
			errorf(CELL_INVALID, "Dial command failed");
			return NULL;
		}
		syslog(LOG_NOTICE, "udx-cellular voice: ATD accepted");
		pthread_mutex_lock(&voice_lock);
		if (!strcmp(voice_state, "idle") || !strcmp(voice_state, "dialing"))
			set_locked("dialing", number, "out");
		publish_locked();
		pthread_mutex_unlock(&voice_lock);
	} else if (!strcmp(name, "voice_answer")) {
		char *raw;
		pthread_mutex_lock(&voice_lock);
		bool incoming = !strcmp(voice_state, "incoming");
		pthread_mutex_unlock(&voice_lock);
		if (!incoming) {
			errorf(CELL_INVALID, "No incoming call to answer");
			return NULL;
		}
		/* 预开 PCM capture（同 voice_dial：ATA 前在空闲态执行 scene_start） */
		voice_media_preopen();
		raw = controller_at(c, "ATA", 40);
		if (!raw)
			return NULL;
		free(raw);
		pthread_mutex_lock(&voice_lock);
		voice_was_active = true;
		if (!voice_talk_at)
			voice_talk_at = time(NULL);
		snprintf(voice_state, sizeof(voice_state), "active");
		publish_locked();
		pthread_mutex_unlock(&voice_lock);
	} else if (!strcmp(name, "voice_hangup")) {
		char *raw = controller_at(c, "AT+CHUP", 15);
		if (!raw)
			return NULL;
		free(raw);
		pthread_mutex_lock(&voice_lock);
		release_locked();
		publish_locked();
		pthread_mutex_unlock(&voice_lock);
		calllog_commit();
	} else if (!strcmp(name, "voice_dtmf")) {
		/* 通话中 DTMF 按键（IVR 语音菜单导航，如 10010 按 1 查
		 * 流量）：modem 带外发送 AT+VTS=<digit>（VTS=? 已确认支持
		 * 0-9,*,#,A-D），不占用音频通路 */
		const char *digit = str(args, "digit");
		pthread_mutex_lock(&voice_lock);
		bool active = !strcmp(voice_state, "active");
		pthread_mutex_unlock(&voice_lock);
		if (!active) {
			errorf(CELL_INVALID, "No active call");
			return NULL;
		}
		char d = digit[0];
		bool valid = digit[0] && !digit[1] &&
			     ((d >= '0' && d <= '9') || d == '*' || d == '#' ||
			      (d >= 'A' && d <= 'D'));
		if (!valid) {
			errorf(CELL_INVALID, "Invalid DTMF digit");
			return NULL;
		}
		char wire[16];
		snprintf(wire, sizeof(wire), "AT+VTS=%c", d);
		char *raw = controller_at(c, wire, 10);
		if (!raw)
			return NULL;
		bool ok = strstr(raw, "OK") && !strstr(raw, "ERROR");
		free(raw);
		if (!ok) {
			syslog(LOG_NOTICE,
			       "udx-cellular voice: VTS rejected by modem");
			errorf(CELL_INVALID, "DTMF command failed");
			return NULL;
		}
	} else {
		errorf(CELL_INVALID, "Unknown voice operation");
		return NULL;
	}
	J *out = json_object_new_object();
	boolean(out, "accepted", true);
	return out;
}

J *voice_status_load(void)
{
	J *o = read_json(PHONE_STATUS, 16384);
	if (o && !json_object_is_type(o, json_type_object)) {
		json_object_put(o);
		o = NULL;
	}
	/* 文件不存在分两种：服务还没起来（voice_init 之前），或 /run 被清过。
	 * 原来这里无条件 available:true，等于把"从没采样过"报成"可用"，与
	 * sms_status 的口径（stored_status 找不到就 available:false +
	 * "Not sampled yet"）不一致，运维/前端也没法区分。
	 * state 仍给 idle：来电条只读 state，缺字段会让它以为状态异常。 */
	if (!o) {
		o = json_object_new_object();
		string(o, "state", "idle");
		boolean(o, "available", false);
		string(o, "error", "Not published yet");
		return o;
	}
	boolean(o, "available", true);
	return o;
}

/* ---------- 号码归属地（360 公开接口 + 进程内缓存） ---------- */

/* 环形缓存：64 条 */
static struct {
	char num[20];
	char location[48];
	char sp[16];
} loc_cache[64];
static size_t loc_cache_next;

/* 归属地查询：先查环形缓存，未命中走 360 公开接口（curl）。
 * ubus voice_location 与通话记录落盘（calllog_commit）共用 */
static void loc_query(const char *digits, char *location, size_t lsize,
		      char *sp, size_t ssize)
{
	for (size_t i = 0; i < 64; i++)
		if (!strcmp(loc_cache[i].num, digits)) {
			snprintf(location, lsize, "%s", loc_cache[i].location);
			snprintf(sp, ssize, "%s", loc_cache[i].sp);
			return;
		}
	char url[128];
	snprintf(url, sizeof(url),
		 "https://cx.shouji.360.cn/phonearea.php?number=%s", digits);
	char *body = NULL;
	/* execv 不走 PATH，必须绝对路径；-k：嵌入式设备时钟/CA 常不齐，
	 * 与后端其它 HTTPS 调用一致放宽校验 */
	if (command_run((const char *const[]){"/usr/bin/curl", "-s", "-m", "4", "-k", url, NULL}, NULL,
			6000, 4096, &body) < 0 || !body) {
		free(body);
		snprintf(location, lsize, "未知");
		snprintf(sp, ssize, "未知");
		return;
	}
	J *root = parse_json(body, strlen(body));
	free(body);
	/* json-c 字符串指针指向树内部，必须先读后 put（use-after-free 教训） */
	J *data = get(root, "data");
	const char *province = str(data, "province");
	const char *city = str(data, "city");
	const char *spc = str(data, "sp");
	json_object_put(root);
	snprintf(location, lsize, "%s%s", province ? province : "",
		 city ? city : "");
	if (!location[0])
		snprintf(location, lsize, "未知");
	snprintf(sp, ssize, "%s", spc && spc[0] ? spc : "未知");
	snprintf(loc_cache[loc_cache_next].num, sizeof(loc_cache[loc_cache_next].num), "%s", digits);
	snprintf(loc_cache[loc_cache_next].location, sizeof(loc_cache[loc_cache_next].location),
		 "%s", location);
	snprintf(loc_cache[loc_cache_next].sp, sizeof(loc_cache[loc_cache_next].sp), "%s", sp);
	loc_cache_next = (loc_cache_next + 1) % 64;
}

J *voice_location(J *args)
{
	/* 请求号码为 v1 密文（兼容明文透传），解密后取数字位 */
	char *raw = voice_number_plain(str(args, "number"));
	if (!raw)
		return NULL;
	char digits[24];
	size_t n = 0;
	for (const char *p = raw; p && *p && n + 1 < sizeof(digits); p++)
		if (isdigit((unsigned char)*p))
			digits[n++] = *p;
	digits[n] = 0;
	free(raw);
	J *out = json_object_new_object();
	/* 应答号码同样加密下发；加密失败退化为明文（仅展示用） */
	char *enc = digits[0] ? voice_gcm(digits, true) : NULL;
	string(out, "number", enc ? enc : digits);
	free(enc);
	char location[64] = "", sp[16] = "";
	if (n < 7 || n > 16) {
		snprintf(location, sizeof(location), "未知");
		snprintf(sp, sizeof(sp), "未知");
	} else {
		loc_query(digits, location, sizeof(location), sp, sizeof(sp));
	}
	string(out, "location", location);
	string(out, "sp", sp);
	return out;
}

/* ---------- 设置 / 通讯录 / 通话记录 / 录音列表 ---------- */

static const char *const setting_fields[] = {
    "dnd",	       "speaker_volume", "mic_volume", "recording_enabled",
    "recording_keep", "recording_format", "fwd_in", "fwd_out"};

static J *settings_default(void)
{
	J *o = json_object_new_object();
	boolean(o, "dnd", false);
	integer(o, "speaker_volume", 50);
	integer(o, "mic_volume", 50);
	boolean(o, "recording_enabled", false);
	integer(o, "recording_keep", 20);
	string(o, "recording_format", "time");
	J *fwd = json_object_new_object();
	string(fwd, "mode", "off");
	string(fwd, "number", "");
	json_object_object_add(o, "fwd_in", fwd);
	fwd = json_object_new_object();
	string(fwd, "mode", "off");
	string(fwd, "number", "");
	json_object_object_add(o, "fwd_out", fwd);
	return o;
}

/* 转移号码：请求为 v1 密文（兼容明文透传），解密校验后以密文回填待存 */
static int fwd_prepare(J *fwd)
{
	const char *mode = str(fwd, "mode");
	char *plain = voice_number_plain(str(fwd, "number"));
	if (!mode || !plain)
		return errorf(CELL_INVALID, "Invalid voice settings");
	bool ok = strlen(plain) <= 20;
	for (size_t i = 0; ok && i < strlen(plain); i++)
		if (!isdigit((unsigned char)plain[i]) && plain[i] != '+' &&
		    plain[i] != '*')
			ok = false;
	bool mode_ok = !strcmp(mode, "off") || !strcmp(mode, "busy") ||
		       !strcmp(mode, "noanswer") || !strcmp(mode, "unreachable");
	if (!ok || !mode_ok) {
		free(plain);
		return errorf(CELL_INVALID, "Invalid voice settings");
	}
	int rc = voice_number_replace(fwd, "number", plain);
	free(plain);
	return rc;
}

J *voice_settings_get(void)
{
	J *o = read_json(PHONE_SETTINGS, 16384);
	if (o && json_object_is_type(o, json_type_object))
		return o;
	json_object_put(o);
	return settings_default();
}

J *voice_settings_save(J *args)
{
	for (size_t i = 0; i < 6; i++)
		if (!get(args, setting_fields[i])) {
			errorf(CELL_INVALID, "Invalid voice settings");
			return NULL;
		}
	if (!json_object_is_type(get(args, "dnd"), json_type_boolean) ||
	    !json_object_is_type(get(args, "recording_enabled"), json_type_boolean) ||
	    !json_object_is_type(get(args, "speaker_volume"), json_type_int) ||
	    !json_object_is_type(get(args, "mic_volume"), json_type_int) ||
	    json_object_get_int(get(args, "speaker_volume")) < 0 ||
	    json_object_get_int(get(args, "speaker_volume")) > 100 ||
	    json_object_get_int(get(args, "mic_volume")) < 0 ||
	    json_object_get_int(get(args, "mic_volume")) > 100 ||
	    json_object_get_int(get(args, "recording_keep")) < 1 ||
	    json_object_get_int(get(args, "recording_keep")) > 20) {
		errorf(CELL_INVALID, "Invalid voice settings");
		return NULL;
	}
	const char *format = str(args, "recording_format");
	if ((!format || (strcmp(format, "time") && strcmp(format, "time-number"))) ||
	    !json_object_is_type(get(args, "fwd_in"), json_type_object) ||
	    !json_object_is_type(get(args, "fwd_out"), json_type_object) ||
	    fwd_prepare(get(args, "fwd_in")) < 0 || fwd_prepare(get(args, "fwd_out")) < 0) {
		errorf(CELL_INVALID, "Invalid voice settings");
		return NULL;
	}
	J *o = jclone(args);
	if (!o)
		return NULL;
	mkdir_private(PHONE_STORE);
	if (atomic_json(PHONE_SETTINGS, o, true) < 0) {
		json_object_put(o);
		return NULL;
	}
	return o;
}

/* ubus 直连应答顶层必须是 object：reply_finish 会先 json_object_object_add(pid)
 * 再走 blobmsg_add_json_from_string，json-c 对数组按哈希表解引用、libubox
 * blobmsg_add_object 也只兼容 object，顶层数组一律段错误。数组应答统一包
 * {"list":[...]}（落盘文件格式不受影响，仍是纯数组）。 */
static J *voice_list_wrap(J *arr)
{
	J *out = json_object_new_object();
	/* json-c 0.18: object_add 直接接管 arr 的引用（内部不 get），
	 * 不能再 put(arr)——否则 out->list 成悬空指针，ubus 序列化时 UAF。
	 * 若需独立持有 arr，须先 json_object_get(arr) 再 add。 */
	json_object_object_add(out, "list", arr);
	return out;
}

J *voice_contacts_get(void)
{
	J *o = read_json(PHONE_CONTACTS, 262144);
	if (!o || !json_object_is_type(o, json_type_array)) {
		json_object_put(o);
		o = json_object_new_array();
	}
	return voice_list_wrap(o);
}

J *voice_contacts_save(J *args)
{
	J *list = get(args, "contacts");
	if (!json_object_is_type(list, json_type_array) ||
	    json_object_array_length(list) > 200) {
		errorf(CELL_INVALID, "Invalid contacts");
		return NULL;
	}
	for (size_t i = 0; i < json_object_array_length(list); i++) {
		J *row = json_object_array_get_idx(list, i);
		const char *name = str(row, "name");
		const char *type = str(row, "type");
		/* 号码为 v1 密文（兼容明文透传），解密校验后加密落盘 */
		char *number = voice_number_plain(str(row, "number"));
		if (!name || strlen(name) > 32 || !type || strlen(type) > 16 || !number) {
			free(number);
			errorf(CELL_INVALID, "Invalid contact entry");
			return NULL;
		}
		bool ok = strlen(number) <= 20;
		for (size_t k = 0; ok && k < strlen(number); k++)
			if (!isdigit((unsigned char)number[k]) && number[k] != '+' &&
			    number[k] != '*' && number[k] != '#' && number[k] != '-')
				ok = false;
		if (!ok) {
			free(number);
			errorf(CELL_INVALID, "Invalid contact number");
			return NULL;
		}
		if (voice_number_replace(row, "number", number) < 0) {
			free(number);
			return NULL;
		}
		free(number);
	}
	J *copy = jclone(list);
	if (!copy)
		return NULL;
	mkdir_private(PHONE_STORE);
	if (atomic_json(PHONE_CONTACTS, copy, true) < 0) {
		json_object_put(copy);
		return NULL;
	}
	return copy;
}

J *voice_calllog(void)
{
	J *o = read_json(PHONE_CALLLOG, 262144);
	if (!o || !json_object_is_type(o, json_type_array)) {
		json_object_put(o);
		o = json_object_new_array();
	}
	return voice_list_wrap(o);
}

/* 通话记录删除（清空指定号码全部记录 / 删除单条）。请求 number 为密文
 * （前端 encNum 加密），记录行号码逐条解密后比对明文——GCM 每次随机
 * IV，同一号码两次加密的密文不同，不能直接比对密文。single 时还需
 * time+dir 完全一致。解密失败的行视为不匹配保留（密钥异常时不误删
 * 整份记录）；写回持 voice_lock，防与 URC 侧通话结束补记录并发写 */
static J *calllog_drop(J *args, bool single)
{
	const char *enc = str(args, "number");
	const char *want_time = single ? str(args, "time") : NULL;
	const char *want_dir = single ? str(args, "dir") : NULL;
	char *want;
	J *old, *out, *o;
	size_t dropped = 0;

	if (!enc || !enc[0] || strlen(enc) > 512) {
		errorf(CELL_INVALID, "Invalid number");
		return NULL;
	}
	if (single && (!want_time || strlen(want_time) != 19 ||
		       (want_dir && strcmp(want_dir, "in") &&
			strcmp(want_dir, "out")))) {
		errorf(CELL_INVALID, "Invalid calllog entry");
		return NULL;
	}
	want = voice_number_plain(enc);
	if (!want || !number_ok(want)) {
		free(want);
		errorf(CELL_INVALID, "Invalid number");
		return NULL;
	}

	pthread_mutex_lock(&voice_lock);
	old = read_json(PHONE_CALLLOG, 262144);
	out = json_object_new_array();
	if (old && json_object_is_type(old, json_type_array)) {
		for (size_t i = 0; i < json_object_array_length(old); i++) {
			J *row = json_object_array_get_idx(old, i);
			const char *blob = str(row, "number");
			char *plain = blob ? voice_number_plain(blob) : NULL;
			bool match = plain && !strcmp(plain, want);
			free(plain);
			if (match && single) {
				const char *t = str(row, "time");
				const char *d = str(row, "dir");
				match = t && !strcmp(t, want_time) &&
					d && want_dir &&
					!strcmp(d, want_dir);
			}
			if (match)
				dropped++;
			else
				json_object_array_add(out,
						      json_object_get(row));
		}
	}
	json_object_put(old);
	if (dropped) {
		mkdir_private(PHONE_STORE);
		atomic_json(PHONE_CALLLOG, out, true);
	}
	pthread_mutex_unlock(&voice_lock);
	json_object_put(out);

	o = json_object_new_object();
	if (single)
		boolean(o, "deleted", dropped > 0);
	else
		boolean(o, "cleared", true);
	integer(o, "count", (int64_t)dropped);
	return o;
}

J *voice_calllog_clear(J *args)
{
	return calllog_drop(args, false);
}

J *voice_calllog_delete(J *args)
{
	return calllog_drop(args, true);
}

static bool rec_name_valid(const char *name)
{
	return name && name[0] && name[0] != '.' && strlen(name) <= 96 &&
	       !strchr(name, '/') && !strchr(name, '\\') && !strstr(name, "..");
}

static bool rec_is_wav(const char *name)
{
	size_t n = name ? strlen(name) : 0;
	return name && name[0] != '.' && n > 4 && !strcmp(name + n - 4, ".wav");
}

struct rec_file_entry {
	char name[128];
	off_t size;
	time_t mtime;
};

static int rec_entry_cmp_desc(const void *a, const void *b)
{
	const struct rec_file_entry *x = a, *y = b;
	if (y->mtime != x->mtime)
		return y->mtime > x->mtime ? 1 : -1;
	return strcmp(y->name, x->name);
}

static size_t rec_scan_files(struct rec_file_entry *out, size_t max_entries)
{
	size_t count = 0;
	DIR *dir = opendir(PHONE_RECORDINGS);
	if (!dir)
		return 0;
	struct dirent *entry;
	while (count < max_entries && (entry = readdir(dir))) {
		const char *name = entry->d_name;
		if (!rec_is_wav(name) || strlen(name) >= sizeof(out[0].name))
			continue;
		char path[320];
		snprintf(path, sizeof(path), PHONE_RECORDINGS "/%s", name);
		struct stat st;
		if (stat(path, &st) || !S_ISREG(st.st_mode))
			continue;
		snprintf(out[count].name, sizeof(out[count].name), "%s", name);
		out[count].size = st.st_size;
		out[count].mtime = st.st_mtime;
		count++;
	}
	closedir(dir);
	if (count > 1)
		qsort(out, count, sizeof(out[0]), rec_entry_cmp_desc);
	return count;
}

static J *rec_meta_find(J *meta, const char *name)
{
	if (!meta || !json_object_is_type(meta, json_type_array))
		return NULL;
	for (size_t i = 0; i < json_object_array_length(meta); i++) {
		J *row = json_object_array_get_idx(meta, i);
		const char *n = str(row, "name");
		if (n && !strcmp(n, name))
			return row;
	}
	return NULL;
}

static void rec_meta_remove(const char *name)
{
	J *old = read_json(PHONE_REC_META, 65536);
	if (!old || !json_object_is_type(old, json_type_array)) {
		json_object_put(old);
		return;
	}
	J *next = json_object_new_array();
	for (size_t i = 0; i < json_object_array_length(old); i++) {
		J *row = json_object_array_get_idx(old, i);
		const char *n = str(row, "name");
		if (!n || strcmp(n, name))
			json_object_array_add(next, json_object_get(row));
	}
	json_object_put(old);
	atomic_json(PHONE_REC_META, next, true);
	json_object_put(next);
}

void voice_recording_config(bool *enabled, int *keep, char *fmt, size_t fmt_sz,
			    char *dir, size_t dir_sz, char *number, size_t num_sz)
{
	J *s = voice_settings_get();
	if (enabled)
		*enabled = s ? json_object_get_boolean(get(s, "recording_enabled")) : false;
	if (keep) {
		int k = s ? json_object_get_int(get(s, "recording_keep")) : 20;
		*keep = k < 1 ? 1 : (k > 20 ? 20 : k);
	}
	if (fmt && fmt_sz) {
		const char *f = s ? str(s, "recording_format") : NULL;
		snprintf(fmt, fmt_sz, "%s", f && f[0] ? f : "time");
	}
	json_object_put(s);
	pthread_mutex_lock(&voice_lock);
	if (dir && dir_sz)
		snprintf(dir, dir_sz, "%s", voice_dir[0] ? voice_dir : "in");
	if (number && num_sz)
		snprintf(number, num_sz, "%s", voice_number);
	pthread_mutex_unlock(&voice_lock);
}

void voice_recording_commit(const char *name, const char *dir, const char *number,
			    int keep)
{
	if (!rec_name_valid(name))
		return;
	if (keep < 1)
		keep = 1;
	if (keep > 20)
		keep = 20;
	mkdir_private(PHONE_STORE);
	mkdir_private(PHONE_RECORDINGS);

	pthread_mutex_lock(&voice_lock);
	struct rec_file_entry files[64];
	size_t count = rec_scan_files(files, 64);
	for (size_t i = (size_t)keep; i < count; i++) {
		char path[320];
		snprintf(path, sizeof(path), PHONE_RECORDINGS "/%s", files[i].name);
		unlink(path);
	}
	count = rec_scan_files(files, 64);

	J *old = read_json(PHONE_REC_META, 65536);
	J *next = json_object_new_array();
	J *entry = json_object_new_object();
	string(entry, "name", name);
	string(entry, "dir", dir && dir[0] ? dir : "");
	char *enc = (number && number[0]) ? voice_gcm(number, true) : NULL;
	string(entry, "number", enc ? enc : "");
	free(enc);
	integer(entry, "time", (int64_t)time(NULL));
	json_object_array_add(next, entry);

	if (old && json_object_is_type(old, json_type_array)) {
		for (size_t i = 0; i < json_object_array_length(old); i++) {
			J *row = json_object_array_get_idx(old, i);
			const char *rn = str(row, "name");
			if (!rn || !strcmp(rn, name))
				continue;
			bool exists = false;
			for (size_t k = 0; k < count; k++) {
				if (!strcmp(files[k].name, rn)) {
					exists = true;
					break;
				}
			}
			if (exists)
				json_object_array_add(next, json_object_get(row));
		}
	}
	json_object_put(old);
	atomic_json(PHONE_REC_META, next, true);
	json_object_put(next);
	pthread_mutex_unlock(&voice_lock);
}

J *voice_recordings_list(void)
{
	mkdir_private(PHONE_RECORDINGS);
	struct rec_file_entry files[64];
	pthread_mutex_lock(&voice_lock);
	size_t count = rec_scan_files(files, 64);
	J *meta = read_json(PHONE_REC_META, 65536);
	pthread_mutex_unlock(&voice_lock);

	J *out = json_object_new_array();
	for (size_t i = 0; i < count; i++) {
		J *row = json_object_new_object();
		string(row, "name", files[i].name);
		integer(row, "size", (int64_t)files[i].size);
		integer(row, "mtime", (int64_t)files[i].mtime);
		J *m = rec_meta_find(meta, files[i].name);
		string(row, "dir", m && str(m, "dir") ? str(m, "dir") : "");
		string(row, "number", m && str(m, "number") ? str(m, "number") : "");
		json_object_array_add(out, row);
	}
	json_object_put(meta);
	return voice_list_wrap(out);
}

J *voice_recording_delete(J *args)
{
	const char *name = str(args, "name");
	if (!rec_name_valid(name)) {
		errorf(CELL_INVALID, "Invalid recording name");
		return NULL;
	}
	char path[320];
	snprintf(path, sizeof(path), PHONE_RECORDINGS "/%s", name);
	if (unlink(path) < 0) {
		errorf(CELL_SYSTEM, "Delete recording failed: %s", strerror(errno));
		return NULL;
	}
	pthread_mutex_lock(&voice_lock);
	rec_meta_remove(name);
	pthread_mutex_unlock(&voice_lock);
	J *out = json_object_new_object();
	boolean(out, "deleted", true);
	return out;
}

J *voice_recording_read(J *args)
{
	const char *name = str(args, "name");
	if (!rec_name_valid(name) || !rec_is_wav(name)) {
		errorf(CELL_INVALID, "Invalid recording name");
		return NULL;
	}
	int64_t offset = get(args, "offset") ? json_object_get_int64(get(args, "offset")) : 0;
	int64_t length = get(args, "length") ? json_object_get_int64(get(args, "length")) : 32768;
	if (offset < 0 || length < 1) {
		errorf(CELL_INVALID, "Invalid recording read range");
		return NULL;
	}
	if (length > 32768)
		length = 32768;
	char path[320];
	snprintf(path, sizeof(path), PHONE_RECORDINGS "/%s", name);
	FILE *fp = fopen(path, "rb");
	if (!fp) {
		errorf(CELL_SYSTEM, "Cannot open recording: %s", strerror(errno));
		return NULL;
	}
	struct stat st;
	if (fstat(fileno(fp), &st) < 0 || !S_ISREG(st.st_mode)) {
		fclose(fp);
		errorf(CELL_SYSTEM, "Invalid recording file");
		return NULL;
	}
	int64_t total = (int64_t)st.st_size;
	if (offset > total)
		offset = total;
	if (fseeko(fp, (off_t)offset, SEEK_SET) < 0) {
		fclose(fp);
		errorf(CELL_SYSTEM, "Seek failed");
		return NULL;
	}
	size_t want = (size_t)length;
	if (offset + (int64_t)want > total)
		want = (size_t)(total - offset);
	unsigned char *raw = malloc(want ? want : 1);
	char *b64 = malloc(((want + 2) / 3) * 4 + 4);
	if (!raw || !b64) {
		free(raw);
		free(b64);
		fclose(fp);
		errorf(CELL_SYSTEM, "Out of memory");
		return NULL;
	}
	size_t got = want ? fread(raw, 1, want, fp) : 0;
	fclose(fp);
	int b64len = got ? EVP_EncodeBlock((unsigned char *)b64, raw, (int)got) : 0;
	b64[b64len] = 0;

	J *out = json_object_new_object();
	string(out, "name", name);
	integer(out, "size", total);
	integer(out, "offset", offset);
	integer(out, "length", (int64_t)got);
	boolean(out, "eof", offset + (int64_t)got >= total);
	string(out, "data", b64);
	free(raw);
	free(b64);
	return out;
}

/* 语音号码对称密钥下发（仅限已登录 ubus 会话；HTTPS 下由传输层保护）。
 * 前端用它对号码做 AES-256-GCM 加解密，密钥与登录/邮箱/MSISDN 密钥独立 */
J *voice_keyinfo(void)
{
	unsigned char key[32];
	if (voice_secret_key(key) < 0)
		return NULL;
	char hex[65];
	voice_hex_text(key, 32, hex);
	memset(key, 0, sizeof(key));
	J *out = json_object_new_object();
	string(out, "key", hex);
	string(out, "mode", "gcm");
	return out;
}

/* 媒体桥（voice_media.c）：通话状态查询与语音密钥复用 */
bool voice_call_active(void)
{
	pthread_mutex_lock(&voice_lock);
	bool active = !strcmp(voice_state, "active");
	pthread_mutex_unlock(&voice_lock);
	return active;
}

static bool voice_audio_on;
static bool voice_audio_rearm_pending;

/* 媒体重连重触发：媒体会话建立（或 PCM 重开）后由 voice_media.c 在
 * 自有线程调用，置位标志等 worker 节拍重新下发音频路由 AT */
void voice_audio_rearm(void)
{
	pthread_mutex_lock(&voice_lock);
	if (!strcmp(voice_state, "active"))
		voice_audio_rearm_pending = true;
	pthread_mutex_unlock(&voice_lock);
}

int voice_media_key(unsigned char key[32])
{
	return voice_secret_key(key);
}

/* worker 节拍驱动（voice_dial_watchdog 顶部调用）：接通下发开路 AT
 * （黄金时序：接通后 AP 须显式 SPAPAUDMODE/SPAUDRECORD，DSP 才把下行
 * 送进 PCM 抓取口）；非 active 时自动关路。仅在 worker 线程（AT 口
 * 独占上下文）调用，禁止在 transport 泵内嵌套发送 */
static void voice_audio_sync(struct controller *c)
{
	pthread_mutex_lock(&voice_lock);
	bool active = !strcmp(voice_state, "active");
	bool rearm = voice_audio_rearm_pending;
	voice_audio_rearm_pending = false;
	pthread_mutex_unlock(&voice_lock);

	if (active && (!voice_audio_on || rearm)) {
		char *r1 = controller_at(c, "AT+SPAPAUDMODE=1", 8);
		char *r2 = controller_at(c, "AT+SPAUDRECORD=1,0,0,0", 8);
		bool ok1 = r1 && strstr(r1, "OK") && !strstr(r1, "ERROR");
		bool ok2 = r2 && strstr(r2, "OK") && !strstr(r2, "ERROR");
		free(r1);
		free(r2);
		voice_audio_on = true;
		syslog(LOG_NOTICE,
		       "udx-cellular voice: modem audio route enabled (mode=%d rec=%d rearm=%d)",
		       ok1, ok2, rearm);
		voice_media_rec_trigger();
	} else if (!active && voice_audio_on) {
		char *r = controller_at(c, "AT+SPAUDRECORD=0,0,0,0", 8);
		free(r);
		voice_audio_on = false;
		syslog(LOG_NOTICE, "udx-cellular voice: modem audio route disabled");
	}
}

/* 呼出看门狗（worker 线程节流调用）：本 modem 对呼出被拒/无应答/对端
 * 释放不产生任何 URC（真机 2026-12-08 验证，rtyyy 验收脚本亦靠轮询
 * CLCC 判断接通），状态会永远卡在呼叫中。dialing 期间周期轮询
 * AT+CLCC：呼叫列表空 = 呼叫已结束 → 释放并补记录；列表里出现
 * stat 0（接通）→ 兜底置 active（防 DSCI 0 丢失）。CLCC 应答含号码，
 * 严禁落日志。同时维护通话中 AP 录音/注入 AT 路由（SPAPAUDMODE/SPAUDRECORD）。 */
void voice_dial_watchdog(struct controller *c)
{
	static double next_probe;
	static int empty_streak;

	voice_audio_sync(c);

	pthread_mutex_lock(&voice_lock);
	bool dialing = !strcmp(voice_state, "dialing");
	pthread_mutex_unlock(&voice_lock);
	if (!dialing) {
		next_probe = 0;
		empty_streak = 0;
		return;
	}
	double now = mono();
	if (!next_probe) {
		/* ATD 后先给 3 秒走正常 URC/接通路径，再开始轮询 */
		next_probe = now + 3;
		return;
	}
	if (now < next_probe)
		return;
	next_probe = now + 2;

	char *raw = controller_at(c, "AT+CLCC", 8);
	if (!raw)
		return;
	bool listed = strstr(raw, "+CLCC:") != NULL;
	bool answered = strstr(raw, "+CLCC: 1,0,0,") != NULL;
	free(raw);

	if (answered) {
		pthread_mutex_lock(&voice_lock);
		if (!strcmp(voice_state, "dialing")) {
			voice_was_active = true;
			if (!voice_talk_at)
				voice_talk_at = time(NULL);
			snprintf(voice_state, sizeof(voice_state), "active");
			publish_locked();
		}
		pthread_mutex_unlock(&voice_lock);
		empty_streak = 0;
		return;
	}
	if (listed) {
		empty_streak = 0;
		return;
	}
	/* 连续两次空列表才判结束（防 ATD 刚挂完列表尚未就绪的瞬时态） */
	if (++empty_streak < 2)
		return;
	empty_streak = 0;
	syslog(LOG_NOTICE, "udx-cellular voice: CLCC empty while dialing, releasing");
	pthread_mutex_lock(&voice_lock);
	release_locked();
	publish_locked();
	pthread_mutex_unlock(&voice_lock);
	calllog_commit();
}
