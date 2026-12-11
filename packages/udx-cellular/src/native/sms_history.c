/* SPDX-License-Identifier: GPL-2.0-only */
#include "cellular.h"
#include "mail.h"
#include <ctype.h>
#include <errno.h>
#include <pthread.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/statvfs.h>
#include <time.h>
#include <unistd.h>

static J *load(void)
{
	char *raw = read_text(CELL_STORE "/sms.json", 2097152, false);
	int saved = errno;
	J *data = raw ? parse_json_document(raw, strlen(raw)) : NULL;
	if (raw && !data)
		saved = EINVAL;
	if (!raw && saved != ENOENT)
		errorf(CELL_SYSTEM, "Read SMS history: %s", strerror(saved));
	free(raw);
	if (!data && saved == ENOENT) {
		data = json_object_new_object();
		json_object_object_add(data, "inbox", json_object_new_array());
		json_object_object_add(data, "sent", json_object_new_array());
	}
	const char *const names[] = {"inbox", "sent"};
	if (!data)
		return NULL;
	/* "contacts"（号码到联系人的映射）为可选扩展，供联系人搜索使用。 */
	if (!json_object_is_type(get(data, "inbox"), json_type_array) ||
	    !json_object_is_type(get(data, "sent"), json_type_array) ||
	    (get(data, "contacts") &&
	     !json_object_is_type(get(data, "contacts"), json_type_object))) {
		json_object_put(data);
		errorf(CELL_INVALID, "Invalid SMS history file");
		return NULL;
	}
	for (size_t f = 0; f < 2; f++) {
		J *rows = get(data, names[f]);
		for (size_t i = 0; i < json_object_array_length(rows); i++) {
			J *row = json_object_array_get_idx(rows, i);
			if (!hex_string(str(row, "id"), f ? 32 : 64)) {
				json_object_put(data);
				errorf(CELL_INVALID, "Invalid SMS history identity");
				return NULL;
			}
		}
	}
	return data;
}

int sms_settings_validate(J *value)
{
	const char *const names[] = {"store_to_device", "max_count", "max_sent_count"};
	if (!keys(value, names, 3) ||
	    !json_object_is_type(get(value, "store_to_device"), json_type_boolean) ||
	    !json_object_is_type(get(value, "max_count"), json_type_int) ||
	    !json_object_is_type(get(value, "max_sent_count"), json_type_int))
		return errorf(CELL_INVALID, "Invalid SMS settings");
	int64_t in = json_object_get_int64(get(value, "max_count")),
		sent = json_object_get_int64(get(value, "max_sent_count"));
	/* 0 表示不限制（仅在存储空间耗尽时停止写入） */
	if ((in && (in < 10 || in > 500)) || (sent && (sent < 1 || sent > 500)))
		return errorf(CELL_INVALID, "Invalid SMS history limits");
	return 0;
}

J *sms_configuration(void)
{
	J *sections = cell_config_sections();
	if (!sections)
		return NULL;
	J *row = get(sections, "sms"), *value = json_object_new_object();
	int64_t in = 50, sent = 10;
	const char *s = str(row, "max_count");
	if (s && !text_equal(s, "0") && (!*s || !integer_text(s, 10, 500, &in)))
		goto fail;
	if (s && text_equal(s, "0"))
		in = 0;
	s = str(row, "max_sent_count");
	if (s && !text_equal(s, "0") && (!*s || !integer_text(s, 1, 500, &sent)))
		goto fail;
	if (s && text_equal(s, "0"))
		sent = 0;
	const char *d = str(row, "store_to_device");
	if (d && strcmp(d, "0") && strcmp(d, "1"))
		goto fail;
	/* 默认存储到设备；旧的 direct_receive 选项已废弃（接收模式固定为 mode 2） */
	boolean(value, "store_to_device", !d || text_equal(d, "1"));
	integer(value, "max_count", in);
	integer(value, "max_sent_count", sent);
	json_object_put(sections);
	return value;
fail:
	json_object_put(value);
	json_object_put(sections);
	errorf(CELL_INVALID, "Invalid SMS configuration");
	return NULL;
}

/* 存储分区剩余空间是否不足以再写入短信（预留 1 MiB 兜底）。 */
static bool store_full(void)
{
	struct statvfs fs;
	if (statvfs(CELL_STORE, &fs) < 0)
		return false;
	return (unsigned long long)fs.f_bavail * fs.f_frsize < 1024ULL * 1024ULL;
}

/* 发送方签名提取：内容开头【XX】→ out 存 XX（不含括号）；
 * rest 返回】后正文起点（跳过紧随空白），调用方可据此剥离签名；
 * 无签名返回 NULL。 */
static const char *sms_sender(const char *text, char out[64], const char **rest)
{
	const char *s = text;
	if (!s)
		return NULL;
	while (*s == ' ' || *s == '\t' || *s == '\r' || *s == '\n')
		s++;
	if (strncmp(s, "\xe3\x80\x90", 3))
		return NULL;
	const char *close = strstr(s, "\xe3\x80\x91");
	size_t len = close ? (size_t)(close - s - 3) : 0;
	if (!close || len < 3 || len > 60)
		return NULL;
	memcpy(out, s + 3, len);
	out[len] = 0;
	if (rest) {
		const char *r = close + 3;
		while (*r == ' ' || *r == '\t' || *r == '\r' || *r == '\n')
			r++;
		*rest = r;
	}
	return out;
}

/* 存量数据归一：旧落盘格式 sender 带【前缀（如“【中国联通”），剥掉括号取纯名 */
static const char *sender_plain(const char *s, char out[64])
{
	if (!s || strncmp(s, "\xe3\x80\x90", 3))
		return s;
	const char *close = strstr(s, "\xe3\x80\x91");
	size_t len = close ? (size_t)(close - s - 3) : strlen(s) - 3;
	if (len > 63)
		len = 63;
	memcpy(out, s + 3, len);
	out[len] = 0;
	return out;
}

/* 预留：收信黑名单过滤 / 邮箱转发钩子。返回 false 丢弃该短信。 */
static bool sms_accept_incoming(J *row)
{
	(void)row;
	/* TODO: 黑名单过滤与邮件转发在此接入 */
	return true;
}

static int save(J *data)
{
	J *config = sms_configuration();
	if (!config)
		return -1;
	const char *names[] = {"inbox", "sent"}, *limits[] = {"max_count", "max_sent_count"};
	for (size_t i = 0; i < 2; i++) {
		size_t max = (size_t)json_object_get_int(get(config, limits[i]));
		if (!max)
			continue; /* 0 = 不限制 */
		J *a = get(data, names[i]);
		size_t n = json_object_array_length(a);
		if (n > max)
			json_object_array_del_idx(a, 0, n - max);
	}
	json_object_put(config);
	if (mkdir_private(CELL_STORE) < 0)
		return -1;
	return atomic_json(CELL_STORE "/sms.json", data, true);
}

struct group {
	const char *peer;
	int reference, total;
	time_t stamp;
	J *row;
	J *parts[256];
};

J *sms_inbox(J *rows)
{
	size_t n = json_object_array_length(rows), used = 0;
	struct group *groups = calloc(n ? n : 1, sizeof(*groups));
	J *messages = json_object_new_array();
	if (!groups) {
		json_object_put(messages);
		errorf(CELL_SYSTEM, "SMS group allocation failed");
		return NULL;
	}
	for (size_t i = 0; i < n; i++) {
		J *row = jclone(json_object_array_get_idx(rows, i));
		json_object_object_del(row, "raw_pdu");
		J *concat = get(row, "concat");
		int total = json_object_get_int(get(concat, "total")),
		    part = json_object_get_int(get(concat, "part"));
		struct tm tm = {0};
		const char *stamp = str(row, "timestamp"), *end = NULL;
		if (stamp)
			end = strptime(stamp, "%Y-%m-%d %H:%M:%S", &tm);
		/* 收件箱行（received）与同步到存储区的副本行（submitted，
		 * CMGW 写入读回）都按 UDH 分片重组；副本读回无时间戳，
		 * 窗口匹配对它们放行（同一引用/号码 + 存储区槽位不重排） */
		bool copy = text_equal(str(row, "kind"), "submitted");
		if (!concat || (!text_equal(str(row, "kind"), "received") && !copy) ||
		    part < 1 ||
		    part > total || total > 255 || (!copy && (!end || *end))) {
			json_object_array_add(messages, row);
			continue;
		}
		time_t timestamp = timegm(&tm);
		struct group *g = NULL;
		int ref = json_object_get_int(get(concat, "reference"));
		const char *peer = str(row, "peer");
		for (size_t j = used; j > 0; j--) {
			struct group *test = &groups[j - 1];
			/* SIM 副本无 peer（modem 写入器错位丢失 DA），NULL 视为相等，
			 * 否则同一长短信的两片各自成组、互报 Missing part */
			if (((!test->peer && !peer) ||
			     (test->peer && peer && !strcmp(test->peer, peer))) &&
			    test->reference == ref && test->total == total &&
			    llabs((long long)timestamp - test->stamp) <= 600 &&
			    !test->parts[part]) {
				g = test;
				break;
			}
		}
		if (!g) {
			g = &groups[used++];
			g->row = row;
			g->peer = str(row, "peer");
			g->reference = ref;
			g->total = total;
			g->stamp = timestamp;
			json_object_array_add(messages, row);
		}
		g->parts[part] = jclone(row);
		if (g->row != row)
			json_object_put(row);
	}
	for (size_t i = 0; i < used; i++) {
		struct group *g = &groups[i];
		J *ids = json_object_new_array();
		J *items = json_object_new_array();
		bool read = true;
		size_t count = 0, capacity = 1, used_text = 0;
		/* 重组行基行 = 该 reference 首个到达的分片，其 sender 可能为空
		 * （签名在分片 1，但分片到达顺序不保证）——从任一分片补非空 sender */
		const char *sender = str(g->row, "sender");
		if (!sender || !*sender)
			sender = NULL;
		for (int p = 1; p <= g->total; p++) {
			J *r = g->parts[p];
			capacity += r && str(r, "text")
					? (size_t)json_object_get_string_len(get(r, "text")) + 80
					: 80;
		}
		char *text = calloc(capacity, 1);
		if (!text) {
			for (size_t j = 0; j < used; j++)
				for (int k = 1; k <= groups[j].total; k++)
					json_object_put(groups[j].parts[k]);
			free(groups);
			json_object_put(ids);
			json_object_put(items);
			json_object_put(messages);
			errorf(CELL_SYSTEM, "SMS text allocation failed");
			return NULL;
		}
		for (int p = 1; p <= g->total; p++) {
			J *r = g->parts[p];
			const char *s;
			size_t length;
			char missing[80];
			if (r) {
				count++;
				json_object_array_add(ids, json_object_get(get(r, "id")));
				read &= json_object_get_boolean(get(r, "read"));
				/* 存储区分片删除需要每片的 {index,pdu_sha256}
				 * （sms_delete 逐片核对，SIM 槽位不重排） */
				const char *psha = str(r, "pdu_sha256");
				if (get(r, "index") && psha && *psha) {
					J *it = json_object_new_object();
					json_object_object_add(it, "index",
							       json_object_get(get(r, "index")));
					string(it, "pdu_sha256", psha);
					json_object_array_add(items, it);
				}
				if (!sender) {
					const char *ps = str(r, "sender");
					if (ps && *ps)
						sender = ps;
				}
				s = str(r, "text");
				length = s ? (size_t)json_object_get_string_len(get(r, "text")) : 0;
				if (!length) {
					s = "[This message part could not be decoded]";
					length = strlen(s);
				}
			} else {
				snprintf(missing, sizeof(missing), "[Missing part %d]", p);
				s = missing;
				length = strlen(s);
			}
			memcpy(text + used_text, s, length);
			used_text += length;
		}
		json_object_object_add(g->row, "part_ids", ids);
		if (json_object_array_length(items))
			json_object_object_add(g->row, "part_items", items);
		else
			json_object_put(items);
		boolean(g->row, "read", read);
		if (sender)
			string(g->row, "sender", sender);
		integer(get(g->row, "concat"), "received", (int64_t)count);
		boolean(get(g->row, "concat"), "complete", count == (size_t)g->total);
		json_object_object_add(g->row, "text",
				       json_object_new_string_len(text, (int)used_text));
		free(text);
		for (int p = 1; p <= g->total; p++)
			json_object_put(g->parts[p]);
	}
	free(groups);
	return messages;
}

J *sms_publish(struct controller *c)
{
	J *data = load(), *settings = NULL, *inbox = NULL, *value = NULL;
	if (!data)
		return NULL;
	settings = sms_configuration();
	if (!settings)
		goto fail;
	inbox = sms_inbox(get(data, "inbox"));
	if (!inbox)
		goto fail;
	J *sent = get(data, "sent");
	for (size_t i = 0; i < json_object_array_length(sent); i++) {
		J *row = json_object_array_get_idx(sent, i);
		if (text_equal(str(row, "state"), "sending") &&
		    (!text_equal(str(row, "sender_instance"), c->sms_instance) ||
		     !text_equal(str(row, "id"), c->sms_active_request))) {
			string(row, "state", "uncertain");
			string(row, "error",
			       "Sender ended before final confirmation; no automatic replay");
		}
		json_object_object_del(row, "sender_instance");
	}
	value = json_object_new_object();
	string(value, "boot_id", c->transport.boot);
	real(value, "uptime", mono());
	json_object_object_add(value, "settings", settings);
	settings = NULL;
	json_object_object_add(value, "inbox", inbox);
	inbox = NULL;
	json_object_object_add(value, "sent", json_object_get(sent));
	if (atomic_json(CELL_RUN "/sms-history.json", value, false) < 0) {
		json_object_put(value);
		value = NULL;
	}
fail:
	json_object_put(settings);
	json_object_put(inbox);
	json_object_put(data);
	return value;
}

/* inbox 落盘写互斥：archive() 在短信 worker 线程执行，邮件降级补写
 * （sms_fallback_store）在 mail 发送线程执行，二者共享 sms.json。 */
static pthread_mutex_t history_lock = PTHREAD_MUTEX_INITIALIZER;

/* 邮件降级补落盘：按 id 去重后追加进 inbox；row 引用转移给本函数 */
int sms_fallback_store(J *row)
{
	pthread_mutex_lock(&history_lock);
	J *data = load();
	if (!data) {
		pthread_mutex_unlock(&history_lock);
		json_object_put(row);
		return -1;
	}
	J *rows = get(data, "inbox");
	bool duplicate = false;
	for (size_t i = 0; i < json_object_array_length(rows); i++)
		if (text_equal(str(json_object_array_get_idx(rows, i), "id"), str(row, "id")))
			duplicate = true;
	int rc = 0;
	if (!duplicate) {
		string(row, "source", "mail_fallback");
		json_object_array_add(rows, row);
		rc = save(data);
	}
	json_object_put(data);
	pthread_mutex_unlock(&history_lock);
	json_object_put(row);
	return rc;
}

static int archive(const char *pdu, const char *source, J *index)
{
	char *upper = strdup(pdu);
	if (!upper)
		return errorf(CELL_SYSTEM, "SMS allocation failed");
	for (char *s = upper; *s; s++)
		*s = (char)toupper((unsigned char)*s);
	char digest[65];
	int hash_error = sha256_hex(upper, strlen(upper), digest);
	free(upper);
	if (hash_error)
		return -1;
	/* 落盘开关只影响存储分支；邮件转发与其并行，开关由 mail.c 依据
	 * /etc/config/udx-mail 自行判断（对应架构：新短信 → 读取ME →
	 * 现有落盘 ∥ SMTP 同步） */
	J *config = sms_configuration();
	if (!config)
		return -1;
	bool store = json_object_get_boolean(get(config, "store_to_device"));
	json_object_put(config);
	J *decoded = sms_decode(pdu);
	if (!decoded) {
		decoded = json_object_new_object();
		string(decoded, "kind", "unknown");
		string(decoded, "decode_error", cell_error);
	}
	J *row = json_object_new_object();
	const char *names[] = {"peer", "text", "timestamp", "concat", "kind", "decode_error"};
	for (size_t i = 0; i < 6; i++)
		json_object_object_add(row, names[i], json_object_get(get(decoded, names[i])));
	string(row, "id", digest);
	integer(row, "received_at", time(NULL));
	boolean(row, "read", false);
	string(row, "source", source);
	string(row, "raw_pdu", pdu);
	if (index)
		json_object_object_add(row, "modem_index", json_object_get(index));
	char sender[64];
	const char *rest = NULL;
	if (sms_sender(str(row, "text"), sender, &rest)) {
		string(row, "sender", sender);
		/* 落盘剥离签名：正文只存】后内容，签名不重复出现在正文里 */
		string(row, "text", rest);
	} else {
		/* 兜底：无【XX】签名 → 发送方置空（前端显示 —），正文原文落盘 */
		string(row, "sender", "");
	}
	if (!sms_accept_incoming(row)) {
		json_object_put(decoded);
		json_object_put(row);
		return 0;
	}
	/* 邮件转发异步排队（内部克隆 row），绝不阻塞短信主流程 */
	mail_hook_sms(row);
	int rc = 0;
	if (store) {
		if (store_full()) {
			json_object_put(decoded);
			json_object_put(row);
			return errorf(CELL_SYSTEM, "No free space for SMS storage");
		}
		pthread_mutex_lock(&history_lock);
		J *data = load();
		if (data) {
			J *rows = get(data, "inbox");
			bool duplicate = false;
			for (size_t i = 0; i < json_object_array_length(rows); i++)
				if (text_equal(str(json_object_array_get_idx(rows, i), "id"),
					       digest))
					duplicate = true;
			if (!duplicate) {
				json_object_array_add(rows, row);
				rc = save(data);
			}
			json_object_put(data);
		} else
			rc = -1;
		pthread_mutex_unlock(&history_lock);
	}
	json_object_put(decoded);
	json_object_put(row);
	return rc;
}

int sms_configure(struct controller *c, J *settings)
{
	J *value = settings ? json_object_get(settings) : sms_configuration();
	if (!value)
		return -1;
	/* 接收模式固定为 mode 2（直接上报到设备）；是否落盘由 store_to_device
	 * 设置在 archive() 中决定，与 modem 侧配置无关。 */
	int mode = 2;
	json_object_put(value);
	char command[64];
	snprintf(command, sizeof(command), "AT+CNMI=3,%d,0,1,0", mode);
	const char *commands[] = {"AT+CMGF=0", "AT+CSMS=1", command};
	for (size_t i = 0; i < 3; i++) {
		char *r = controller_at(c, commands[i], i ? 10 : 5);
		if (!r)
			return -1;
		free(r);
	}
	J *r = controller_query(c, "AT+CNMI?", 5, "+CNMI:");
	if (!r)
		return -1;
	bool valid = json_object_array_length(r) == 5;
	const char *wanted[] = {"3", "2", "0", "1", "0"};
	for (size_t i = 0; i < 5; i++)
		valid &=
		    text_equal(json_object_get_string(json_object_array_get_idx(r, i)), wanted[i]);
	json_object_put(r);
	return valid ? 0 : errorf(CELL_MODEM, "SMS receive settings readback mismatch");
}

J *sms_refresh(struct controller *c)
{
	J *r = controller_query(c, "AT+CMGF?", 5, "+CMGF:");
	if (!r)
		return NULL;
	bool valid = json_object_array_length(r) == 1 &&
		     text_equal(json_object_get_string(json_object_array_get_idx(r, 0)), "0");
	json_object_put(r);
	if (!valid) {
		errorf(CELL_MODEM, "SMS PDU mode is not active");
		return NULL;
	}
	char *raw = controller_at(c, "AT+CMGL=4", 30);
	if (!raw)
		return NULL;
	J *rows = sms_list(raw);
	free(raw);
	if (!rows)
		return NULL;
	for (size_t i = 0; i < json_object_array_length(rows); i++) {
		J *item = json_object_array_get_idx(rows, i);
		const char *pdu = str(item, "raw_pdu");
		if (text_equal(str(item, "kind"), "received") ||
		    text_equal(str(item, "kind"), "status_report"))
			if (archive(pdu, "modem_storage", get(item, "index")) < 0) {
				json_object_put(rows);
				return NULL;
			}
		char *upper = strdup(pdu);
		if (!upper) {
			json_object_put(rows);
			errorf(CELL_SYSTEM, "SMS allocation failed");
			return NULL;
		}
		for (char *s = upper; *s; s++)
			*s = (char)toupper((unsigned char)*s);
		char digest[65];
		int hash_error = sha256_hex(upper, strlen(upper), digest);
		free(upper);
		if (hash_error) {
			json_object_put(rows);
			return NULL;
		}
		string(item, "pdu_sha256", digest);
		json_object_object_del(item, "raw_pdu");
	}
	J *published = sms_publish(c);
	if (!published) {
		json_object_put(rows);
		return NULL;
	}
	json_object_put(published);
	J *value = json_object_new_object();
	string(value, "boot_id", c->transport.boot);
	real(value, "uptime", mono());
	json_object_object_add(value, "messages", rows);
	if (atomic_json(CELL_RUN "/sms-status.json", value, false) < 0) {
		json_object_put(value);
		return NULL;
	}
	return value;
}

int sms_process_events(struct controller *c)
{
	J *events = c->transport.sms_events;
	size_t n = json_object_array_length(events);
	if (!n)
		return 0;
	if (n > 128)
		n = 128;
	for (size_t i = 0; i < n; i++) {
		J *event = json_object_array_get_idx(events, 0);
		const char *pdu = str(event, "pdu");
		if (pdu) {
			if (archive(pdu, "direct", NULL) < 0)
				return -1;
			json_object_array_del_idx(events, 0, 1);
			char *r = controller_at(c, "AT+CNMA=1", 10);
			if (!r)
				return -1;
			free(r);
		} else {
			const char *storage = str(event, "storage");
			if (!storage || (!text_equal(storage, "SM") && !text_equal(storage, "ME") &&
					 !text_equal(storage, "MT")))
				return errorf(CELL_INVALID, "Invalid SMS storage event");
			char command[32];
			snprintf(command, sizeof(command), "AT+CPMS=\"%s\"", storage);
			char *r = controller_at(c, command, 10);
			if (!r)
				return -1;
			free(r);
			J *value = sms_refresh(c);
			if (!value)
				return -1;
			json_object_put(value);
			json_object_array_del_idx(events, 0, 1);
		}
	}
	J *published = sms_publish(c);
	if (!published)
		return -1;
	json_object_put(published);
	return 0;
}

static int sent_update(struct controller *c, const char *id, J *updates)
{
	J *data = load();
	if (!data)
		return -1;
	J *sent = get(data, "sent"), *selected = NULL;
	for (size_t i = 0; i < json_object_array_length(sent); i++) {
		J *row = json_object_array_get_idx(sent, i);
		if (text_equal(str(row, "id"), id)) {
			selected = row;
			break;
		}
	}
	if (!selected) {
		json_object_put(data);
		return errorf(CELL_INVALID, "SMS request is missing from history");
	}
	merge(selected, updates);
	int rc = save(data);
	json_object_put(data);
	if (rc < 0)
		return -1;
	J *value = sms_publish(c);
	if (!value)
		return -1;
	json_object_put(value);
	return 0;
}

static int sent_start(struct controller *c, J *args)
{
	if (!*c->sms_instance && random_hex(c->sms_instance, 16) < 0)
		return -1;
	J *data = load();
	if (!data)
		return -1;
	J *sent = get(data, "sent");
	const char *id = str(args, "request_id");
	for (size_t i = 0; i < json_object_array_length(sent); i++)
		if (text_equal(str(json_object_array_get_idx(sent, i), "id"), id)) {
			json_object_put(data);
			return errorf(CELL_INVALID, "SMS request already exists; no replay");
		}
	J *row = json_object_new_object();
	string(row, "id", id);
	string(row, "number", str(args, "number"));
	string(row, "text", str(args, "text"));
	integer(row, "timestamp", time(NULL));
	string(row, "state", "sending");
	json_object_object_add(row, "parts", json_object_new_array());
	string(row, "error", NULL);
	boolean(row, "delivery_confirmed", false);
	string(row, "sender_instance", c->sms_instance);
	snprintf(c->sms_active_request, sizeof(c->sms_active_request), "%s", id);
	json_object_array_add(sent, row);
	int rc = save(data);
	json_object_put(data);
	if (rc < 0)
		return -1;
	J *value = sms_publish(c);
	if (!value)
		return -1;
	json_object_put(value);
	return 0;
}

static J *summary(struct controller *c)
{
	J *value = sms_publish(c);
	if (!value)
		return NULL;
	J *out = json_object_new_object();
	boolean(out, "refreshed", true);
	json_object_object_add(out, "settings", json_object_get(get(value, "settings")));
	integer(out, "inbox_count", json_object_array_length(get(value, "inbox")));
	integer(out, "sent_count", json_object_array_length(get(value, "sent")));
	json_object_put(value);
	return out;
}

static bool id_in(J *ids, const char *id)
{
	for (size_t i = 0; i < json_object_array_length(ids); i++)
		if (text_equal(json_object_get_string(json_object_array_get_idx(ids, i)), id))
			return true;
	return false;
}

/* 大小写不敏感子串匹配；needle 为空视为不过滤。 */
static bool contains(const char *haystack, const char *needle)
{
	if (!needle || !*needle)
		return true;
	return haystack && strcasestr(haystack, needle) != NULL;
}

/* "YYYY-MM-DD" 转当日边界 epoch（end_of_day 时为 23:59:59）。 */
static time_t day_edge(const char *text, bool end_of_day)
{
	struct tm tm = {0};
	if (!text || !*text || !strptime(text, "%Y-%m-%d", &tm))
		return 0;
	time_t t = timegm(&tm);
	return end_of_day ? t + 86399 : t;
}

static int64_t row_time(J *row, const char *folder)
{
	return json_object_get_int64(get(row, text_equal(folder, "inbox") ? "received_at"
									  : "timestamp"));
}

/* 分页查询（WP3/WP4）：模糊搜索号码/联系人/内容、时间范围、状态过滤。
 * inbox/sent 纯存储查询，不经 modem，长短信分片同样重组。rows 按时间
 * 倒序并附加 sender 字段。 */
J *sms_page(struct controller *c, J *args)
{
	(void)c;
	const char *folder = str(args, "folder");
	if (!text_equal(folder, "inbox") && !text_equal(folder, "sent")) {
		errorf(CELL_INVALID, "Invalid SMS folder");
		return NULL;
	}
	int64_t page = json_object_get_int64(get(args, "page")),
		size = json_object_get_int64(get(args, "page_size"));
	if (page < 1 || size < 1 || size > 100) {
		errorf(CELL_INVALID, "Invalid SMS pagination");
		return NULL;
	}
	const char *number = str(args, "number"),
		   *textq = str(args, "text"), *senderq = str(args, "sender"),
		   *state = str(args, "state");
	time_t from = day_edge(str(args, "start"), false),
	       to = day_edge(str(args, "end"), true);
	bool inbox = text_equal(folder, "inbox");
	J *owner = load();
	if (!owner)
		return NULL;
	J *rows = get(owner, folder);
	J *visible = inbox ? sms_inbox(rows) : jclone(rows);
	if (!visible) {
		json_object_put(owner);
		return NULL;
	}
	size_t count = json_object_array_length(visible);
	bool failed_folder = !inbox;
	int64_t unread = 0, failed = 0;
	J **matched = calloc(count ? count : 1, sizeof(*matched));
	size_t used = 0;
	if (!matched) {
		json_object_put(visible);
		json_object_put(owner);
		errorf(CELL_SYSTEM, "SMS page allocation failed");
		return NULL;
	}
	for (size_t i = 0; i < count; i++) {
		J *row = json_object_array_get_idx(visible, i);
		bool failed_row =
			inbox ? false
			      : (text_equal(str(row, "state"), "failed") ||
				 text_equal(str(row, "state"), "uncertain"));
		if (inbox && !json_object_get_boolean(get(row, "read")))
			unread++;
		if (failed_row)
			failed++;
		if (inbox && text_equal(state, "unread") &&
		    json_object_get_boolean(get(row, "read")))
			continue;
		if (inbox && text_equal(state, "read") &&
		    !json_object_get_boolean(get(row, "read")))
			continue;
		if (failed_folder && ((text_equal(state, "failed") && !failed_row) ||
				      (text_equal(state, "sent") && failed_row)))
			continue;
		/* 号码：收件箱匹配对端 peer，已发送记录落盘字段是 number（收件人） */
		const char *peer = str(row, "peer");
		if (!contains(inbox ? (peer ? peer : str(row, "number"))
				    : str(row, "number"), number))
			continue;
		if (!contains(str(row, "text"), textq))
			continue;
		int64_t t = row_time(row, folder);
		if ((from && t < from) || (to && t > to))
			continue;
		/* 发送方：优先取已存储签名，否则从内容现算；旧格式括号归一 */
		char computed[64], plain[64];
		const char *s = str(row, "sender") ? str(row, "sender")
						   : sms_sender(str(row, "text"), computed, NULL);
		const char *shown = sender_plain(s, plain);
		if (!contains(shown, senderq))
			continue;
		/* 输出行附带 sender（纯签名名，无括号），供发送方展示与搜索 */
		J *out = jclone(row);
		json_object_object_del(out, "raw_pdu");
		string(out, "sender", shown ? shown : "");
		matched[used++] = out;
	}
	json_object_put(visible);
	json_object_put(owner);
	/* 按时间倒序插入排序（数据量小，无需 qsort） */
	for (size_t i = 1; i < used; i++) {
		J *v = matched[i];
		int64_t tv = row_time(v, folder);
		size_t j = i;
		for (; j && row_time(matched[j - 1], folder) < tv; j--)
			matched[j] = matched[j - 1];
		matched[j] = v;
	}
	size_t total = used, first = (size_t)(page - 1) * (size_t)size;
	if (first > total)
		first = total;
	size_t last = first + (size_t)size;
	if (last > total)
		last = total;
	J *out_rows = json_object_new_array();
	for (size_t i = first; i < last; i++)
		json_object_array_add(out_rows, matched[i]);
	for (size_t i = 0; i < first; i++)
		json_object_put(matched[i]);
	for (size_t i = last; i < total; i++)
		json_object_put(matched[i]);
	free(matched);
	J *out = json_object_new_object();
	string(out, "folder", folder);
	integer(out, "page", page);
	integer(out, "page_size", size);
	integer(out, "total", (int64_t)total);
	integer(out, "unread", unread);
	integer(out, "failed", failed);
	json_object_object_add(out, "rows", out_rows);
	return out;
}

/* 未读/失败全量统计（独立于分页，喂导航徽标；无参数、无行数据）。
 * 口径与 sms_page 一致：收件箱走可见过滤（黑名单不计），失败含 uncertain */
J *sms_stats(void)
{
	J *data = load();
	if (!data)
		return NULL;
	int64_t unread = 0, failed = 0;
	J *rows = get(data, "inbox");
	J *visible = rows ? sms_inbox(rows) : NULL;
	if (visible) {
		size_t count = json_object_array_length(visible);
		for (size_t i = 0; i < count; i++)
			if (!json_object_get_boolean(get(json_object_array_get_idx(visible, i), "read")))
				unread++;
		json_object_put(visible);
	}
	rows = get(data, "sent");
	if (rows) {
		size_t count = json_object_array_length(rows);
		for (size_t i = 0; i < count; i++) {
			const char *state = str(json_object_array_get_idx(rows, i), "state");
			if (text_equal(state, "failed") || text_equal(state, "uncertain"))
				failed++;
		}
	}
	json_object_put(data);
	J *out = json_object_new_object();
	integer(out, "unread", unread);
	integer(out, "failed", failed);
	return out;
}

static J *history_execute(struct controller *c, const char *operation, J *args)
{
	if (!strcmp(operation, "sms_history"))
		return summary(c);
	J *data = load();
	if (!data)
		return NULL;
	if (!strcmp(operation, "sms_settings")) {
		if (sms_configure(c, args) < 0)
			goto fail;
		J *values = json_object_new_object();
		string(values, "sms", "sms");
		integer(values, "sms.max_count", json_object_get_int(get(args, "max_count")));
		integer(values, "sms.max_sent_count",
			json_object_get_int(get(args, "max_sent_count")));
		string(values, "sms.store_to_device",
		       json_object_get_boolean(get(args, "store_to_device")) ? "1" : "0");
		int rc = cell_config_commit(values, NULL);
		json_object_put(values);
		if (rc < 0)
			goto fail;
	} else {
		const char *folder =
		    !strcmp(operation, "sms_mark_read") ? "inbox" : str(args, "folder");
		J *rows = get(data, folder),
		  *visible = !strcmp(folder, "inbox") ? sms_inbox(rows) : jclone(rows);
		if (!visible)
			goto fail;
		J *selected = NULL;
		for (size_t i = 0; i < json_object_array_length(visible); i++) {
			J *row = json_object_array_get_idx(visible, i);
			if (text_equal(str(row, "id"), str(args, "id"))) {
				selected = row;
				break;
			}
		}
		if (!selected) {
			json_object_put(visible);
			errorf(CELL_INVALID, "SMS history selection no longer exists");
			goto fail;
		}
		J *ids = get(selected, "part_ids") ? json_object_get(get(selected, "part_ids"))
						   : json_object_new_array();
		if (!get(selected, "part_ids"))
			json_object_array_add(ids, json_object_get(get(selected, "id")));
		for (size_t i = json_object_array_length(rows); i > 0; i--) {
			J *row = json_object_array_get_idx(rows, i - 1);
			if (id_in(ids, str(row, "id"))) {
				if (!strcmp(operation, "sms_mark_read"))
					boolean(row, "read", true);
				else
					json_object_array_del_idx(rows, i - 1, 1);
			}
		}
		json_object_put(ids);
		json_object_put(visible);
	}
	if (save(data) < 0)
		goto fail;
	json_object_put(data);
	return summary(c);
fail:
	json_object_put(data);
	return NULL;
}

int ims_initialize(struct controller *c)
{
	const char *commands[] = {"AT+CIREG=2", "AT+IMSEN=1"};
	J *rows = json_object_new_array();
	bool accepted = true;
	for (size_t i = 0; i < 2; i++) {
		char *raw = controller_at(c, commands[i], 15);
		if (!raw && cell_error_kind != CELL_MODEM && cell_error_kind != CELL_INVALID) {
			json_object_put(rows);
			return -1;
		}
		J *r = json_object_new_object();
		string(r, "command", commands[i]);
		boolean(r, "accepted", raw != NULL);
		if (!raw) {
			accepted = false;
			string(r, "error", cell_error);
		}
		free(raw);
		json_object_array_add(rows, r);
	}
	J *result = json_object_new_object();
	boolean(result, "accepted", accepted);
	json_object_object_add(result, "commands", rows);
	json_object_object_add(c->status, "ims_initialization", result);
	return 0;
}

int ims_refresh(struct controller *c)
{
	J *row = controller_query(c, "AT+CIREG?", 5, "+CIREG:");
	if (!row && (cell_error_kind != CELL_MODEM && cell_error_kind != CELL_INVALID))
		return -1;
	json_object_object_add(c->status, "ims", row);
	return 0;
}

static J *delete_inbox_message(struct controller *c, J *args)
{
	J *data = load();
	if (!data)
		return NULL;
	J *visible = sms_inbox(get(data, "inbox"));
	json_object_put(data);
	if (!visible)
		return NULL;
	J *ids = NULL;
	for (size_t i = 0; i < json_object_array_length(visible); i++) {
		J *row = json_object_array_get_idx(visible, i);
		if (text_equal(str(row, "id"), str(args, "id"))) {
			ids = get(row, "part_ids") ? jclone(get(row, "part_ids"))
						   : json_object_new_array();
			if (!get(row, "part_ids"))
				json_object_array_add(ids, json_object_get(get(row, "id")));
			break;
		}
	}
	json_object_put(visible);
	if (!ids) {
		errorf(CELL_INVALID, "SMS history selection no longer exists");
		return NULL;
	}
	J *snapshot = sms_refresh(c);
	if (!snapshot) {
		json_object_put(ids);
		return NULL;
	}
	J *rows = get(snapshot, "messages");
	bool ok = true;
	for (size_t i = 0; i < json_object_array_length(rows); i++) {
		J *row = json_object_array_get_idx(rows, i);
		if (!id_in(ids, str(row, "pdu_sha256")))
			continue;
		J *selection = json_object_new_object();
		json_object_object_add(selection, "index", json_object_get(get(row, "index")));
		string(selection, "pdu_sha256", str(row, "pdu_sha256"));
		J *deleted = sms_execute(c, "sms_delete", selection);
		json_object_put(selection);
		if (!deleted) {
			ok = false;
			break;
		}
		json_object_put(deleted);
	}
	json_object_put(snapshot);
	json_object_put(ids);
	return ok ? history_execute(c, "sms_delete_history", args) : NULL;
}

/* sms_delete：refresh → 核对 index+sha → CMGD → readback，删除成功返回
 * deleted_index。在当前 CPMS 区执行。 */
static J *sms_delete_current(struct controller *c, J *args)
{
	J *value = sms_refresh(c);
	if (!value)
		return NULL;
	J *rows = get(value, "messages");
	bool match = false;
	int index = json_object_get_int(get(args, "index"));
	for (size_t i = 0; i < json_object_array_length(rows); i++) {
		J *r = json_object_array_get_idx(rows, i);
		if (json_object_get_int(get(r, "index")) == index &&
		    text_equal(str(r, "pdu_sha256"), str(args, "pdu_sha256")))
			match = true;
	}
	json_object_put(value);
	if (!match) {
		errorf(CELL_INVALID, "SMS selection changed; refresh before deleting");
		return NULL;
	}
	char command[48];
	snprintf(command, sizeof(command), "AT+CMGD=%d", index);
	char *raw = controller_at(c, command, 5);
	if (!raw)
		return NULL;
	free(raw);
	value = sms_refresh(c);
	if (!value)
		return NULL;
	rows = get(value, "messages");
	match = false;
	for (size_t i = 0; i < json_object_array_length(rows); i++) {
		J *r = json_object_array_get_idx(rows, i);
		if (json_object_get_int(get(r, "index")) == index &&
		    text_equal(str(r, "pdu_sha256"), str(args, "pdu_sha256")))
			match = true;
	}
	json_object_put(value);
	if (match) {
		errorf(CELL_MODEM, "SMS deletion readback failed");
		return NULL;
	}
	J *result = json_object_new_object();
	integer(result, "deleted_index", index);
	return result;
}

J *sms_execute(struct controller *c, const char *operation, J *args)
{
	if (transport_admit(&c->transport) < 0)
		return NULL;
	/* sms_refresh 由 operation 表登记（controller.c:57，family 5、无参数），但这里
	 * 一直漏了分支，落到文件末尾的兜底 -> "Unknown SMS operation"。后果不只是报错：
	 * sms-status.json 只在 sms_refresh() 里写（本文件 :581），所以「刷新」永远
	 * 生成不出状态文件，sms_status 一直回 {available:false, "Not sampled yet"}，
	 * 前端短信页永远空。2026-12-11 设备实测复现（operation_id 3/5 均为 accepted
	 * 但 last_error=Unknown SMS operation、/run/udx-cellular/sms-status.json 不存在）。 */
	if (!strcmp(operation, "sms_refresh"))
		return sms_refresh(c);
	if (!strcmp(operation, "sms_history") || !strcmp(operation, "sms_settings") ||
	    !strcmp(operation, "sms_mark_read") || !strcmp(operation, "sms_delete_history"))
		return history_execute(c, operation, args);
	if (!strcmp(operation, "sms_delete_batch")) {
		J *items = get(args, "items"), *out = json_object_new_object(),
		  *rows = json_object_new_array();
		bool complete = true;
		for (size_t i = 0; i < json_object_array_length(items); i++) {
			J *item = json_object_array_get_idx(items, i),
			  *row = json_object_new_object();
			J *result = text_equal(str(item, "folder"), "inbox")
					? delete_inbox_message(c, item)
					: sms_execute(c,
						      get(item, "index") ? "sms_delete"
									 : "sms_delete_history",
						      item);
			json_object_object_add(row, "selection", jclone(item));
			boolean(row, "deleted", result != NULL);
			if (!result) {
				complete = false;
				string(row, "error", cell_error);
			}
			json_object_put(result);
			json_object_array_add(rows, row);
			if (c->transport.poisoned) {
				complete = false;
				break;
			}
		}
		boolean(out, "complete", complete);
		json_object_object_add(out, "items", rows);
		return out;
	}
	if (!strcmp(operation, "sms_send")) {
		if (sent_start(c, args) < 0) {
			c->sms_active_request[0] = 0;
			return NULL;
		}
		J *replies = json_object_new_array(), *parts = NULL;
		char *raw = controller_at(c, "AT+CMGF=0", 5);
		if (!raw)
			goto send_fail;
		free(raw);
		char random[3];
		if (random_hex(random, 1) < 0)
			goto send_fail;
		parts = sms_encode(str(args, "number"), str(args, "text"),
				   (unsigned)strtoul(random, NULL, 16));
		if (!parts)
			goto send_fail;
		double deadline = mono() + 200;
		for (size_t i = 0; i < json_object_array_length(parts); i++) {
			double remaining = deadline - mono();
			if (remaining <= 0) {
				errorf(CELL_UNCERTAIN, "Multipart SMS deadline reached; confirmed "
						       "parts recorded, no replay");
				goto send_fail;
			}
			J *part = json_object_array_get_idx(parts, i);
			char command[48];
			snprintf(command, sizeof(command), "AT+CMGS=%d",
				 json_object_get_int(get(part, "tpdu_length")));
			raw = transport_command(&c->transport, command,
						remaining < 138 ? remaining : 138, str(part, "pdu"),
						false);
			if (!raw)
				goto send_fail;
			J *row = at_one(raw, "+CMGS:");
			free(raw);
			int64_t reference;
			if (!row ||
			    !integer_text(json_object_get_string(json_object_array_get_idx(row, 0)),
					  0, 65535, &reference)) {
				json_object_put(row);
				transport_poison(&c->transport,
						 "SMS submission reference is invalid");
				goto send_fail;
			}
			json_object_put(row);
			J *reply = json_object_new_object();
			integer(reply, "part", i + 1);
			integer(reply, "total", json_object_array_length(parts));
			integer(reply, "reference", reference);
			json_object_array_add(replies, reply);
			J *update = json_object_new_object();
			json_object_object_add(update, "parts", json_object_get(replies));
			int rc = sent_update(c, str(args, "request_id"), update);
			json_object_put(update);
			if (rc < 0)
				goto send_fail;
			J *progress = json_object_new_object();
			string(progress, "request_id", str(args, "request_id"));
			json_object_object_add(progress, "confirmed_parts",
					       json_object_get(replies));
			boolean(progress, "delivery_confirmed", false);
			rc = atomic_json(CELL_RUN "/sms-send-progress.json", progress, false);
			json_object_put(progress);
			if (rc < 0)
				goto send_fail;
		}
		J *update = json_object_new_object();
		string(update, "state", "submitted");
		int rc = sent_update(c, str(args, "request_id"), update);
		json_object_put(update);
		if (rc < 0)
			goto send_fail;
		c->sms_active_request[0] = 0;
		J *result = json_object_new_object();
		boolean(result, "accepted", true);
		json_object_object_add(result, "parts", replies);
		boolean(result, "modem_submission_confirmed", true);
		boolean(result, "delivery_confirmed", false);
		json_object_put(parts);
		return result;
	send_fail:;
		char saved[512];
		snprintf(saved, sizeof(saved), "%s", cell_error);
		enum cell_error_kind kind = cell_error_kind;
		J *failed = json_object_new_object();
		string(failed, "state",
		       c->transport.poisoned || json_object_array_length(replies) ? "uncertain"
										  : "failed");
		string(failed, "error", saved);
		json_object_object_add(failed, "parts", json_object_get(replies));
		sent_update(c, str(args, "request_id"), failed);
		json_object_put(failed);
		c->sms_active_request[0] = 0;
		json_object_put(replies);
		json_object_put(parts);
		errorf(kind, "%s", saved);
		return NULL;
	}
	if (!strcmp(operation, "sms_delete"))
		return sms_delete_current(c, args);
	errorf(CELL_INVALID, "Unknown SMS operation");
	return NULL;
}
