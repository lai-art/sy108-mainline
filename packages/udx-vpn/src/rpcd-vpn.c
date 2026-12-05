/* SPDX-License-Identifier: GPL-2.0-only */
/* VPN 后端（rpcd exec 插件，ubus 对象 udx.vpn）：
 *  - ZeroTier 六方法：zerotier_status/zerotier_switch/zerotier_config/
 *    zerotier_save/zerotier_reveal/zerotier_info
 *  - EasyTier 八方法：easytier_status/easytier_switch/easytier_config/
 *    easytier_save/easytier_import/easytier_reveal/easytier_random_name/
 *    easytier_random_secret
 *  - ZeroTier 网络 ID 存 /etc/vpn/zerotier/network（纯文本 conffile）；
 *    EasyTier 配置存 /etc/vpn/easytier/config.yaml（TOML，conffile）；
 *    开关持久化在 /etc/config/udx-vpn（*.enabled），经 uci 维护，
 *    服务启停走 /etc/init.d/udx-zerotier|udx-easytier
 *  - 隐私字段（ZeroTier 网络 ID / EasyTier 网络名称、网络密钥、ACL 组密钥）
 *    兼容两种入参：明文（LuCI 前端直接上传）与 "v1:<iv32hex>:<cthex>" 密文
 *    （AES-256-CBC/PKCS7，密钥 = /etc/udx-vpn/key 32 字节，RAND_bytes 生成后
 *    0600 落盘，与 udx-cellular mail_key 同款含锁）；回传/明文查询均以 v1 信封
 *    下发，前端软 AES 解密
 *  - zerotier_info 聚合 zerotier-cli -j info/listnetworks/listpeers
 *    与 ifconfig 中 zt* 网卡段落；easytier_status 节点信息解析
 *    easytier-cli peer 文本表格（10 列）；无进程时对应字段为 null/空数组
 *  - EasyTier 配置整体重生成（字段对齐 backend easytier.rs 表单管理键），
 *    内容变化且进程运行中时重启服务生效
 *  - 编译为 /usr/libexec/rpcd/udx.vpn（ubus 对象名 = 插件文件名，须与
 *    acl.d/前端声明的 "udx.vpn" 一致），rpcd 以 "list"/"call <method>" 协议
 *    调用（与 udx-device 同构）；换网 join/leave 的 ID 均先过 16 位
 *    十六进制校验，system()/popen 命令串无用户可控注入 */
/* -std=c11 严格模式下 musl 隐藏 POSIX 函数（popen/pclose/strdup 等），必须放开 */
#define _GNU_SOURCE
#include <ctype.h>
#include <errno.h>
#include <fcntl.h>
#include <json-c/json.h>
#include <openssl/evp.h>
#include <openssl/rand.h>
#include <pthread.h>
#include <signal.h>
#include <stdarg.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <syslog.h>
#include <sys/types.h>
#include <time.h>
#include <unistd.h>

#define ZT_HOME "/etc/vpn/zerotier"
#define ZT_NETWORK_FILE ZT_HOME "/network"
/* daemon 控制面就绪标志：zerotier-one 在身份生成 + 本地端口绑定后才写出此文件 */
#define ZT_PORT_FILE ZT_HOME "/zerotier-one.port"
#define ZT_BIN "/usr/bin/zerotier-one"
/* zerotier-cli 的 -p 是"daemon 本地端口"选项、-D 是"home 目录"选项，均不是
 * 路径传参（home 对 daemon 是位置参数，对 CLI 是 -D）；daemon home 在
 * /etc/vpn/zerotier，CLI 默认去 /var/lib/zerotier-one 找 zerotier-one.port
 * 与 authtoken.secret（本镜像无 /var）会失败，故全部调用显式 -p9993 -D<home> */
#define ZT_CLI "/usr/bin/zerotier-cli"
#define ZT_IDTOOL "/usr/bin/zerotier-idtool"
#define ZT_INIT "/etc/init.d/udx-zerotier"
#define ET_HOME "/etc/vpn/easytier"
#define ET_CONFIG ET_HOME "/config.yaml"
#define ET_BIN "/usr/bin/easytier-core"
#define ET_CLI "/usr/bin/easytier-cli"
#define ET_INIT "/etc/init.d/udx-easytier"
#define VPN_KEY_DIR "/etc/udx-vpn"
#define VPN_KEY_FILE "/etc/udx-vpn/key"

/* 网络密钥/组密钥的脱敏占位值（与前端约定：含 * 的值 = 沿用旧值） */
#define ET_SECRET_PLACEHOLDER "******"

typedef struct json_object J;

static const char *method_description =
    "{\"zerotier_status\":{},\"zerotier_switch\":{\"enabled\":\"\"},"
    "\"zerotier_config\":{},\"zerotier_save\":{\"network_id\":\"\"},"
    "\"zerotier_reveal\":{},\"zerotier_info\":{},"
    "\"easytier_status\":{},\"easytier_switch\":{\"enabled\":\"\"},"
    "\"easytier_config\":{},"
    "\"easytier_save\":{\"hostname\":\"\",\"dhcp\":\"\",\"ipv4\":\"\","
    "\"ipv6_public_addr_auto\":\"\",\"network_name\":\"\","
    "\"network_secret\":\"\",\"peers\":\"\",\"listeners\":\"\","
    "\"mapped_listeners\":\"\",\"exit_nodes\":\"\",\"socks5_proxy\":\"\","
    "\"proxy_network\":\"\",\"routes\":\"\",\"vpn_portal_config\":\"\","
    "\"port_forwards\":\"\",\"flags\":\"\",\"acl\":\"\"},"
    "\"easytier_import\":{\"config\":\"\"},"
    "\"easytier_reveal\":{},\"easytier_random_name\":{},"
    "\"easytier_random_secret\":{}}";

static char vpn_error[256];

static int errorf(const char *fmt, ...)
{
	va_list ap;
	va_start(ap, fmt);
	vsnprintf(vpn_error, sizeof(vpn_error), fmt, ap);
	va_end(ap);
	return -1;
}

/* ---------- JSON 小助手（与 udx-cellular common.c 同构，独立实现） ---------- */

static J *jget(J *o, const char *key)
{
	J *v = NULL;
	if (o && json_object_is_type(o, json_type_object))
		json_object_object_get_ex(o, key, &v);
	return v;
}

static const char *jstr(J *o, const char *key)
{
	J *v = jget(o, key);
	return v && json_object_is_type(v, json_type_string)
		   ? json_object_get_string(v)
		   : NULL;
}

static void jstring(J *o, const char *key, const char *s)
{
	json_object_object_add(o, key, s ? json_object_new_string(s) : NULL);
}

static void jinteger(J *o, const char *key, int64_t n)
{
	json_object_object_add(o, key, json_object_new_int64(n));
}

static void jboolean(J *o, const char *key, bool v)
{
	json_object_object_add(o, key, json_object_new_boolean(v));
}

static bool hex_string(const char *s, size_t n)
{
	if (!s || strlen(s) != n)
		return false;
	for (size_t i = 0; i < n; i++)
		if (!strchr("0123456789abcdef", s[i]))
			return false;
	return true;
}

/* 布尔参数双兼容：前端 LuCI 传 JSON boolean，ubus CLI 惯例传字符串 "0"/"1"，
 * 两种形态都接受（react 后端 serde 布尔契约的等价实现） */
static bool bool_arg(J *args, const char *key, bool *out)
{
	J *v = jget(args, key);
	if (!v)
		return false;
	if (json_object_is_type(v, json_type_boolean)) {
		*out = json_object_get_boolean(v);
		return true;
	}
	if (json_object_is_type(v, json_type_string)) {
		const char *s = json_object_get_string(v);
		if (!strcmp(s, "1")) {
			*out = true;
			return true;
		}
		if (!strcmp(s, "0")) {
			*out = false;
			return true;
		}
	}
	return false;
}

/* json-c 拥有语法；RPC 入参与 zerotier-cli 输出均为本机可信 UTF-8 */
static J *parse_json_len(const char *data, size_t n)
{
	if (!data || !n || n > 2097152 || memchr(data, 0, n))
		return NULL;
	struct json_tokener *t = json_tokener_new_ex(16);
	if (!t)
		return NULL;
	json_tokener_set_flags(t, JSON_TOKENER_STRICT);
	J *o = json_tokener_parse_ex(t, data, (int)n);
	size_t end = json_tokener_get_parse_end(t);
	if (json_tokener_get_error(t) == json_tokener_continue && end == n)
		o = json_tokener_parse_ex(t, " ", 1);
	while (end < n && strchr(" \t\r\n", data[end]))
		end++;
	if (json_tokener_get_error(t) != json_tokener_success || end != n) {
		json_object_put(o);
		o = NULL;
	}
	json_tokener_free(t);
	return o;
}

/* popen 捕获 stdout（至多 max 字节），用后必须 free；失败返回 NULL */
static char *capture_text(const char *cmd, size_t max)
{
	FILE *p = popen(cmd, "r");
	if (!p)
		return NULL;
	char *out = malloc(max + 1);
	size_t n = 0;
	if (out) {
		while (n < max) {
			size_t r = fread(out + n, 1, max - n, p);
			if (!r)
				break;
			n += (size_t)r;
		}
		out[n] = 0;
	}
	pclose(p);
	return out;
}

/* zerotier-cli -j 输出 → JSON 值；失败返回 NULL */
static J *cli_json(const char *cmd, size_t max)
{
	char *out = capture_text(cmd, max);
	if (!out)
		return NULL;
	J *value = parse_json_len(out, strlen(out));
	free(out);
	return value;
}

/* ---------- 文本/文件工具 ---------- */

static void trim(char *s)
{
	size_t n = strlen(s);
	while (n && isspace((unsigned char)s[n - 1]))
		s[--n] = 0;
	size_t start = 0;
	while (start < n && isspace((unsigned char)s[start]))
		start++;
	if (start)
		memmove(s, s + start, n - start + 1);
}

/* 读文件并 strip 两端空白；失败/不存在返回 NULL */
static char *read_file(const char *path, size_t max)
{
	int fd = open(path, O_RDONLY | O_CLOEXEC | O_NOFOLLOW);
	if (fd < 0)
		return NULL;
	char *p = malloc(max + 1);
	if (!p) {
		close(fd);
		return NULL;
	}
	size_t n = 0;
	while (n < max) {
		ssize_t r = read(fd, p + n, max - n);
		if (r < 0 && errno == EINTR)
			continue;
		if (r <= 0)
			break;
		n += (size_t)r;
	}
	close(fd);
	while (n && isspace((unsigned char)p[n - 1]))
		n--;
	size_t start = 0;
	while (start < n && isspace((unsigned char)p[start]))
		start++;
	memmove(p, p + start, n - start);
	p[n - start] = 0;
	return p;
}

/* popen 执行，丢弃输出，仅看退出码（grep -q / pgrep 等探测） */
static bool pipe_ok(const char *cmd)
{
	FILE *p = popen(cmd, "r");
	if (!p)
		return false;
	char sink[256];
	while (fgets(sink, sizeof(sink), p)) {
	}
	return pclose(p) == 0;
}

/* ---------- 十六进制工具（与 mail.c 同构） ---------- */

static void hex_text(const unsigned char *in, size_t bytes, char *out)
{
	static const char digits[] = "0123456789abcdef";
	for (size_t i = 0; i < bytes; i++) {
		out[i * 2] = digits[in[i] >> 4];
		out[i * 2 + 1] = digits[in[i] & 15];
	}
	out[bytes * 2] = 0;
}

static bool hex_block(const char *text, unsigned char *out, size_t bytes)
{
	if (strlen(text) != bytes * 2)
		return false;
	for (size_t i = 0; i < bytes; i++) {
		char pair[3] = {text[i * 2], text[i * 2 + 1], 0};
		char *end = NULL;
		long value = strtol(pair, &end, 16);
		if (!end || *end || value < 0 || value > 255)
			return false;
		out[i] = (unsigned char)value;
	}
	return true;
}

/* 网络 ID：^[0-9a-fA-F]{16}$ */
static bool valid_nwid(const char *s)
{
	if (!s || strlen(s) != 16)
		return false;
	for (size_t i = 0; i < 16; i++)
		if (!isxdigit((unsigned char)s[i]))
			return false;
	return true;
}

static bool file_nwid(const char *path)
{
	char *raw = read_file(path, 128);
	bool ok = valid_nwid(raw);
	free(raw);
	return ok;
}

/* 掩码：前 2 字符 + * + 后 3 字符；空内容返回空串 */
static char *mask_nwid(const char *id)
{
	if (!id || !*id)
		return strdup("");
	size_t length = strlen(id);
	if (length < 6)
		return strdup("***");
	char *out = malloc(7);
	if (!out)
		return NULL;
	memcpy(out, id, 2);
	out[2] = '*';
	memcpy(out + 3, id + length - 3, 3);
	out[6] = 0;
	return out;
}

/* ---------- 进程/服务探测 ---------- */

/* pgrep -f 会匹配到 popen 的 sh -c 自身命令行，用 [z] 字符类规避；
 * daemon 进程 cmdline "/usr/bin/zerotier-one -p..." 仍正常命中 */
static int64_t running_pid(void)
{
	char *out = capture_text("pgrep -f '[z]erotier-one' 2>/dev/null", 4096);
	if (!out)
		return 0;
	char *nl = strchr(out, '\n');
	if (nl)
		*nl = 0;
	trim(out);
	int64_t pid = 0;
	if (out[0] >= '1' && out[0] <= '9') {
		errno = 0;
		char *end = NULL;
		long long value = strtoll(out, &end, 10);
		if (!errno && end && !*end && value > 0)
			pid = value;
	}
	free(out);
	return pid;
}

/* 进程运行秒数：/proc/<pid>/stat 第 22 字段（starttime，时钟节拍） */
static int64_t process_uptime(int64_t pid)
{
	char path[64];
	snprintf(path, sizeof(path), "/proc/%lld/stat", (long long)pid);
	char *raw = read_file(path, 4096);
	if (!raw)
		return -1;
	char *close_paren = strrchr(raw, ')');
	int64_t start = -1;
	if (close_paren) {
		char *p = close_paren + 1;
		for (int i = 1; i <= 20 && start < 0; i++) {
			while (*p == ' ')
				p++;
			if (!*p)
				break;
			char *token = p;
			while (*p && *p != ' ')
				p++;
			if (*p)
				*p++ = 0;
			if (i == 20)
				start = strtoll(token, NULL, 10);
		}
	}
	free(raw);
	if (start < 0)
		return -1;
	char *up = read_file("/proc/uptime", 64);
	if (!up)
		return -1;
	double uptime = strtod(up, NULL);
	free(up);
	long clk = sysconf(_SC_CLK_TCK);
	if (clk <= 0)
		clk = 100;
	double elapsed = uptime - (double)start / (double)clk;
	return elapsed > 0 ? (int64_t)elapsed : 0;
}

static bool uci_enabled(const char *section)
{
	char cmd[96];
	snprintf(cmd, sizeof(cmd), "uci -q get udx-vpn.%s.enabled 2>/dev/null", section);
	char *out = capture_text(cmd, 64);
	if (!out)
		return false;
	trim(out);
	bool on = !strcmp(out, "1");
	free(out);
	return on;
}

/* ---------- 设备侧密钥 + AES-256-CBC（v1:<iv>:<ct>） ---------- */

static int vpn_key(unsigned char key[32])
{
	/* 进程内缓存；rpcd 每次调用为独立进程，锁与 mail_key 同款保底 */
	static unsigned char cached[32];
	static bool have;
	static pthread_mutex_t key_lock = PTHREAD_MUTEX_INITIALIZER;
	pthread_mutex_lock(&key_lock);
	if (have) {
		memcpy(key, cached, 32);
		pthread_mutex_unlock(&key_lock);
		return 0;
	}
	char *raw = read_file(VPN_KEY_FILE, 128);
	if (raw) {
		bool ok = hex_block(raw, cached, 32);
		free(raw);
		if (ok) {
			have = true;
			memcpy(key, cached, 32);
			pthread_mutex_unlock(&key_lock);
			return 0;
		}
	}
	if (RAND_bytes(cached, 32) != 1) {
		pthread_mutex_unlock(&key_lock);
		return errorf("Random key generation failed");
	}
	if (mkdir(VPN_KEY_DIR, 0755) && errno != EEXIST) {
		pthread_mutex_unlock(&key_lock);
		return errorf("mkdir %s: %s", VPN_KEY_DIR, strerror(errno));
	}
	char hex[65];
	hex_text(cached, 32, hex);
	int fd = open(VPN_KEY_FILE, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0600);
	if (fd < 0) {
		pthread_mutex_unlock(&key_lock);
		return errorf("Cannot persist vpn secret key");
	}
	ssize_t written = write(fd, hex, 64);
	close(fd);
	pthread_mutex_unlock(&key_lock);
	if (written != 64)
		return errorf("Cannot persist vpn secret key");
	have = true;
	memcpy(key, cached, 32);
	return 0;
}

/* encrypt=true 输出密文（PKCS7 已含补齐），false 输出明文长度；失败返回 -1 */
static int cbc_crypt(const unsigned char key[32], unsigned char iv[16],
		     const unsigned char *in, size_t length, unsigned char *out,
		     size_t *outlen, bool encrypt)
{
	EVP_CIPHER_CTX *ctx = EVP_CIPHER_CTX_new();
	int update = 0, final = 0, ok = 0, step = 0;
	if (!ctx)
		return errorf("Cipher context allocation failed");
	if (encrypt)
		ok = ((step = 1), RAND_bytes(iv, 16) == 1) &&
		     ((step = 2), EVP_EncryptInit_ex(ctx, EVP_aes_256_cbc(), NULL, key, iv) == 1) &&
		     ((step = 3), EVP_EncryptUpdate(ctx, out, &update, in, (int)length) == 1) &&
		     ((step = 4), EVP_EncryptFinal_ex(ctx, out + update, &final) == 1);
	else
		ok = ((step = 1), EVP_DecryptInit_ex(ctx, EVP_aes_256_cbc(), NULL, key, iv) == 1) &&
		     ((step = 2), EVP_DecryptUpdate(ctx, out, &update, in, (int)length) == 1) &&
		     ((step = 3), EVP_DecryptFinal_ex(ctx, out + update, &final) == 1);
	EVP_CIPHER_CTX_free(ctx);
	if (!ok)
		return errorf("CBC %s failed at step %d", encrypt ? "encrypt" : "decrypt",
			      step);
	*outlen = (size_t)(update + final);
	return 0;
}

/* 明文 → "v1:<iv hex>:<ct hex>"；失败返回 NULL */
static char *vpn_seal(const char *plain)
{
	unsigned char key[32], iv[16] = {0};
	size_t length = strlen(plain);
	if (vpn_key(key) < 0)
		return NULL;
	unsigned char *data = malloc(length + 16);
	if (!data) {
		memset(key, 0, sizeof(key));
		errorf("Out of memory");
		return NULL;
	}
	size_t clen = 0;
	int rc = cbc_crypt(key, iv, (const unsigned char *)plain, length, data, &clen,
			   true);
	memset(key, 0, sizeof(key));
	if (rc) {
		free(data);
		return NULL;
	}
	char *out = malloc(3 + 32 + 1 + clen * 2 + 1);
	if (!out) {
		free(data);
		errorf("Out of memory");
		return NULL;
	}
	memcpy(out, "v1:", 3);
	hex_text(iv, sizeof(iv), out + 3);
	out[3 + 32] = ':';
	hex_text(data, clen, out + 3 + 32 + 1);
	free(data);
	return out;
}

/* "v1:<iv hex>:<ct hex>" → 明文；失败返回 NULL（含 padding 校验失败）。
 * 明文上限 1024 字节：网络名称/密钥/组密钥均在此范围内 */
static char *vpn_open(const char *blob)
{
	unsigned char key[32], iv[16];
	size_t length = strlen(blob);
	if (strncmp(blob, "v1:", 3) || length < 3 + 32 + 1 + 32 || length > 2 + 2100)
		goto invalid;
	{
		char work[2101];
		snprintf(work, sizeof(work), "%s", blob + 3);
		char *iv_hex = work, *ct_hex = strchr(work, ':');
		if (!ct_hex)
			goto invalid;
		*ct_hex++ = 0;
		if (strlen(iv_hex) != 32 || strlen(ct_hex) < 32 ||
		    strlen(ct_hex) % 2 || strchr(iv_hex, ':'))
			goto invalid;
		size_t cipher = strlen(ct_hex) / 2;
		if (cipher > 1024)
			goto invalid;
		unsigned char *enc = malloc(cipher), *data = malloc(cipher + 16);
		bool hex_ok = enc && data && hex_block(iv_hex, iv, sizeof(iv)) &&
			      hex_block(ct_hex, enc, cipher);
		if (!hex_ok) {
			free(enc);
			free(data);
			goto invalid;
		}
		if (vpn_key(key) < 0) {
			free(enc);
			free(data);
			return NULL;
		}
		size_t plain_len = 0;
		int rc = cbc_crypt(key, iv, enc, cipher, data, &plain_len, false);
		memset(key, 0, sizeof(key));
		free(enc);
		if (rc) {
			free(data);
			return NULL;
		}
		if (plain_len > 1024) {
			free(data);
			goto invalid;
		}
		data[plain_len] = 0;
		/* 嵌入 NUL 视为无效（网络 ID 为纯十六进制文本） */
		if (strlen((char *)data) != plain_len) {
			free(data);
			goto invalid;
		}
		return (char *)data;
	}
invalid:
	errorf("Invalid network id ciphertext");
	return NULL;
}

/* ---------- 网络 ID 文件 / 开关 ---------- */

/* 写明文入 /etc/vpn/zerotier/network（0644） */
static int write_network_file(const char *id)
{
	int fd = open(ZT_NETWORK_FILE, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC, 0644);
	if (fd < 0)
		return errorf("Cannot write %s: %s", ZT_NETWORK_FILE, strerror(errno));
	fchmod(fd, 0644);
	size_t n = strlen(id);
	ssize_t written = write(fd, id, n);
	if (written == (ssize_t)n)
		written = write(fd, "\n", 1);
	close(fd);
	if (written != 1)
		return errorf("Cannot write %s", ZT_NETWORK_FILE);
	return 0;
}

/* ---------- ubus 方法 ---------- */

static J *rejected(const char *error)
{
	J *out = json_object_new_object();
	jboolean(out, "accepted", false);
	jstring(out, "error", error);
	return out;
}

static J *zerotier_status(void)
{
	int64_t pid = running_pid();
	bool running = pid > 0;
	bool enabled = uci_enabled("zerotier");
	bool core = access(ZT_BIN, X_OK) == 0;
	/* 前端文件检查项：zerotier-one / zerotier-cli / zerotier-idtool 存在性 */
	J *checks = json_object_new_object();
	jboolean(checks, "one_ok", core);
	jboolean(checks, "cli_ok", access(ZT_CLI, X_OK) == 0);
	jboolean(checks, "idtool_ok", access(ZT_IDTOOL, X_OK) == 0);
	J *out = json_object_new_object();
	jboolean(out, "enabled", enabled);
	jboolean(out, "running", running);
	if (running) {
		jinteger(out, "pid", pid);
		int64_t uptime = process_uptime(pid);
		if (uptime >= 0)
			jinteger(out, "uptime_secs", uptime);
		/* 节点在线状态：CLI 文本版的 ONLINE 无对应 JSON 字段，-j info
		 * 只有 online 布尔，在此映射；查询失败不写字段（前端回退文案） */
		J *info = cli_json(ZT_CLI " -p9993 -D" ZT_HOME " " "-j info", 16384);
		if (info && json_object_is_type(info, json_type_object)) {
			J *on = jget(info, "online");
			bool online = on && json_object_is_type(on, json_type_boolean) &&
				      json_object_get_boolean(on);
			jstring(out, "node_status", online ? "ONLINE" : "OFFLINE");
		}
		json_object_put(info);
	}
	jstring(out, "base_path", core ? "/usr/bin" : NULL);
	json_object_object_add(out, "checks", checks);
	return out;
}

/* ---------- ZeroTier 防火墙区域（join 成功后自动配置） ---------- */

/* 防火墙 VPN 区域 shell 主体（zerotier/easytier 共用）：依赖调用方就位的
 * $zname（区域名）与 $devs（空格分隔设备列表）。input/output=ACCEPT、
 * forward=DROP（区内丢弃）、device=<devs>，与人工配置同款。幂等：区域
 * 已存在且配置与设备列表完全到位时直接退出，避免轮询期间反复 commit +
 * reload 防火墙；否则补齐（段不存在则新建匿名段），最后 commit + reload。
 * 失败静默，不影响业务本身 */
#define FWZONE_SHELL_BODY \
	/* 先按 name=$zname 查已有段的段名（@zone[N] 或命名段），查不到保持空 \
	 * ——没有这一步 sec 永远为空，幂等检查必失败，每次都新建重复区域。 \
	 * grep 抓出 firewall.<sec> 全路径，${fs#firewall.} 剥掉配置名前缀 */ \
	"sec=; " \
	"for fs in $(uci -q show firewall 2>/dev/null | " \
	"grep -oE '^firewall\\.[^.=]+'); do " \
	"s=${fs#firewall.}; " \
	"[ \"$(uci -q get firewall.$s.name)\" = \"$zname\" ] && sec=$s; " \
	"done; " \
	"ok=1; " \
	"[ -n \"$sec\" ] || ok=0; " \
	"if [ \"$ok\" = 1 ]; then " \
	"cur=$(uci -q get firewall.$sec.device); " \
	"for d in $devs; do echo $cur | grep -qxF $d || ok=0; done; " \
	"[ \"$(uci -q get firewall.$sec.input)\" = ACCEPT ] || ok=0; " \
	"[ \"$(uci -q get firewall.$sec.output)\" = ACCEPT ] || ok=0; " \
	"[ \"$(uci -q get firewall.$sec.forward)\" = DROP ] || ok=0; " \
	"fi; " \
	"[ \"$ok\" = 1 ] && exit 0; " \
	/* 区域不存在（sec 为空）时新建匿名段并取回段名；-q 会吞掉双点段名 \
	 * （firewall..name）的报错，无此行区域永远建不出来 */ \
	"[ -n \"$sec\" ] || sec=$(uci -q add firewall zone); " \
	"uci -q set firewall.$sec.name=$zname; " \
	"uci -q set firewall.$sec.input=ACCEPT; " \
	"uci -q set firewall.$sec.output=ACCEPT; " \
	"uci -q set firewall.$sec.forward=DROP; " \
	"uci -q delete firewall.$sec.device; " \
	"for d in $devs; do uci -q add_list firewall.$sec.device=$d; done; " \
	"uci -q commit firewall; " \
	"/etc/init.d/firewall reload >/dev/null 2>&1"

static void ensure_fwzone(const char *zname, const char *devlist)
{
	/* devs 最长 255（zt_collect_devs），整条命令极端可达 ~1.6KB，
	 * 768 会截断，给足余量 */
	char cmd[2048];
	snprintf(cmd, sizeof(cmd),
		 "zname=%s devs=%s; " FWZONE_SHELL_BODY, zname, devlist);
	system(cmd);
}

static void zt_ensure_zone(const char *devlist)
{
	ensure_fwzone("zerotier", devlist);
}

/* listnetworks 里所有 zt* 网卡名（空格分隔）；无则返回空串。
 * 网卡字段名随版本不同：新版 portDeviceName，旧版 device，两者都取 */
static void zt_collect_devs(char *out, size_t n)
{
	out[0] = 0;
	J *list = cli_json(ZT_CLI " -p9993 -D" ZT_HOME " -j listnetworks", 65536);
	if (!list || !json_object_is_type(list, json_type_array)) {
		json_object_put(list);
		return;
	}
	for (size_t i = 0; i < json_object_array_length(list); i++) {
		J *net = json_object_array_get_idx(list, i);
		const char *dev = jstr(net, "portDeviceName");
		if (!dev)
			dev = jstr(net, "device");
		if (dev && !strncmp(dev, "zt", 2) &&
		    strlen(out) + strlen(dev) + 2 <= n) {
			if (*out)
				strcat(out, " ");
			strcat(out, dev);
		}
	}
	json_object_put(list);
}

/* 等 daemon 控制面就绪：port 文件在身份生成 + 本地端口绑定后才写出，而首次
 * 启动要生成身份（弱机可达数十秒）。旧实现固定 sleep 2 会在 port 文件出现前
 * 执行 join → CLI 静默失败 → "首次开启无网卡、关掉重开才好"的根因 */
static int zt_wait_file(const char *path, int timeout_s)
{
	for (int i = 0; i < timeout_s * 4; i++) {
		if (access(path, R_OK) == 0)
			return 0;
		usleep(250000);
	}
	return -1;
}

/* 等 zt* 网卡出现（代替固定 sleep 2），超时返回 -1 */
static int zt_wait_devs(char *devs, size_t cap, int timeout_s)
{
	for (int i = 0; i < timeout_s * 4; i++) {
		devs[0] = 0;
		zt_collect_devs(devs, cap);
		if (devs[0])
			return 0;
		usleep(250000);
	}
	return -1;
}

/* ZeroTier 同步装配（开关开启/换网保存共用）：join（幂等，重试 3 次）→
 * 等 zt* 网卡出现（最长 20 秒）→ 幂等配置防火墙区域。全程同步，完成后
 * ubus 才应答；join 输出丢弃（HANDOFF：system() 子进程输出会污染 rpcd
 * 应答 JSON）。nwid 必须先过 valid_nwid 校验再传入；调用前须确保 port
 * 文件已就绪（switch/save 路径各自先 zt_wait_file） */
static void zt_setup_sync(const char *nwid)
{
	char cmd[256];
	char devs[256];
	for (int i = 0; i < 3; i++) {
		snprintf(cmd, sizeof(cmd),
			 ZT_CLI " -p9993 -D" ZT_HOME " join %s >/dev/null 2>&1", nwid);
		if (system(cmd) == 0)
			break;
		sleep(1);
	}
	if (zt_wait_devs(devs, sizeof(devs), 20) == 0)
		zt_ensure_zone(devs);
	else
		syslog(LOG_WARNING, "zerotier: no zt* device after 20s");
}

/* EasyTier 的 TUN 设备名：读配置 flags 里的 dev_name（带引号字符串），
 * 未配置时用默认 tun0。区域引用设备名不要求网卡已创建，开关开启后
 * 立即可配 */
static void et_ensure_zone(void)
{
	char dev[32];
	snprintf(dev, sizeof(dev), "tun0");
	char *cfg = read_file(ET_CONFIG, 262144);
	if (cfg) {
		char *key = strstr(cfg, "dev_name");
		if (key) {
			char *eq = strchr(key, '=');
			/* dev_name 与取值必须同一行，防止匹配到注释/别的段落 */
			if (eq && !memchr(key, '\n', (size_t)(eq - key))) {
				char *q1 = strchr(eq, '"');
				if (q1) {
					char *q2 = strchr(q1 + 1, '"');
					size_t n = q2 ? (size_t)(q2 - q1 - 1) : 0;
					if (q2 && n > 0 && n < sizeof(dev)) {
						memcpy(dev, q1 + 1, n);
						dev[n] = 0;
					}
				}
			}
		}
		free(cfg);
	}
	ensure_fwzone("easytier", dev);
}

static J *zerotier_switch(J *args)
{
	bool on;
	if (!bool_arg(args, "enabled", &on))
		return rejected("Invalid enabled value");
	if (on && !file_nwid(ZT_NETWORK_FILE))
		return rejected("网络 ID 未配置，无法启动");
	/* 清残留 port 文件：它重新出现才代表本次 daemon 控制面就绪 */
	if (on)
		unlink(ZT_PORT_FILE);
	if (system(on ? "uci set udx-vpn.zerotier.enabled='1'"
		      : "uci set udx-vpn.zerotier.enabled='0'") == -1 ||
	    system("uci commit udx-vpn") == -1 ||
	    system(on ? ZT_INIT " start" : ZT_INIT " stop") == -1)
		return rejected("开关命令执行失败");
	J *out = json_object_new_object();
	jboolean(out, "accepted", true);
	jboolean(out, "enabled", on);
	if (on) {
		/* procd 异步拉起 daemon，首次启动需生成身份（可达数十秒）：
		 * 等 port 文件出现（最长 30 秒）再 join，否则 CLI 静默失败
		 * 导致首次开启无网卡；组网状态由前端 5 秒轮询呈现 */
		char *nwid = read_file(ZT_NETWORK_FILE, 128);
		if (nwid && valid_nwid(nwid)) {
			if (zt_wait_file(ZT_PORT_FILE, 30) == 0)
				zt_setup_sync(nwid);
			else
				syslog(LOG_WARNING,
				       "zerotier: daemon port not ready in 30s, join skipped");
		}
		free(nwid);
	}
	return out;
}

static J *zerotier_config(void)
{
	char *raw = read_file(ZT_NETWORK_FILE, 128);
	char *masked = mask_nwid(raw);
	free(raw);
	unsigned char key[32];
	char key_hex[65];
	if (vpn_key(key) < 0) {
		free(masked);
		return NULL;
	}
	hex_text(key, 32, key_hex);
	memset(key, 0, sizeof(key));
	J *out = json_object_new_object();
	jstring(out, "network_id", masked);
	jstring(out, "key", key_hex);
	free(masked);
	return out;
}

static J *zerotier_save(J *args)
{
	const char *blob = jstr(args, "network_id");
	if (!blob)
		return rejected("网络 ID 必须为 16 位十六进制字符");
	char *plain;
	if (!strncmp(blob, "v1:", 3)) {
		/* 密文入参（AES-256-CBC/PKCS7 信封） */
		plain = vpn_open(blob);
		if (!plain)
			return NULL;
	} else {
		/* 明文入参（LuCI 前端契约） */
		plain = strdup(blob);
		if (!plain) {
			errorf("Out of memory");
			return NULL;
		}
		trim(plain);
	}
	if (!valid_nwid(plain)) {
		free(plain);
		return rejected("网络 ID 必须为 16 位十六进制字符");
	}
	char *old = read_file(ZT_NETWORK_FILE, 128);
	bool enabled = uci_enabled("zerotier");
	bool was_running = running_pid() > 0;
	bool changed = !old || strcmp(old, plain);
	J *out = json_object_new_object();
	if (!changed) {
		/* 与旧值一致：直接返回 accepted */
		jboolean(out, "accepted", true);
		jboolean(out, "enabled", enabled);
		free(old);
		free(plain);
		return out;
	}
	bool ok = true;
	/* 旧 ID 非空且 daemon 运行中：先 leave（daemon 记忆的旧网络） */
	if (old && *old && was_running) {
		char cmd[128];
		snprintf(cmd, sizeof(cmd), ZT_CLI " -p9993 -D" ZT_HOME " " "leave %s", old);
		pipe_ok(cmd); /* leave 失败不阻断落盘 */
	}
	if (write_network_file(plain))
		ok = false;
	/* 只要 daemon 在运行就重启应用新 ID（关掉旧网络、加入新网络），
	 * 与开关状态无关；未运行时仅落盘，等下次 start 生效。
	 * restart 会杀掉旧 daemon：清残留 port 文件 → 等控制面就绪
	 * （身份已存在通常 1-2 秒，兜底 30 秒）→ join + 网卡等待 + 防火墙区域 */
	if (ok && was_running) {
		unlink(ZT_PORT_FILE);
		if (system(ZT_INIT " restart") == -1)
			ok = false;
		if (ok && zt_wait_file(ZT_PORT_FILE, 30) == 0)
			zt_setup_sync(plain);
	}
	free(old);
	if (!ok) {
		free(plain);
		json_object_put(out);
		return NULL;
	}
	jboolean(out, "accepted", true);
	jboolean(out, "enabled", enabled);
	free(plain);
	return out;
}

static J *zerotier_reveal(void)
{
	char *raw = read_file(ZT_NETWORK_FILE, 128);
	if (!raw || !*raw) {
		free(raw);
		return rejected("网络 ID 未配置");
	}
	char *cipher = vpn_seal(raw);
	if (!cipher) {
		free(raw);
		return NULL;
	}
	/* LuCI 前端契约：返回 v1 密文（AES-256-CBC，密钥 /etc/udx-vpn/key），前端 decryptV1 解密回填 */
	J *out = json_object_new_object();
	jstring(out, "network_id", cipher);
	free(raw);
	free(cipher);
	return out;
}

/* ifconfig 输出中抽取 zt* 网卡段落文本 */
static char *zt_ifconfig_text(void)
{
	char *raw = capture_text("ifconfig 2>/dev/null", 65536);
	if (!raw)
		return NULL;
	char *out = malloc(strlen(raw) + 2);
	if (!out) {
		free(raw);
		return NULL;
	}
	size_t olen = 0;
	bool in_zt = false;
	for (char *line = strtok(raw, "\n"); line; line = strtok(NULL, "\n")) {
		if (line[0] && !isspace((unsigned char)line[0])) {
			char name[32];
			if (sscanf(line, "%31s", name) == 1)
				in_zt = !strncmp(name, "zt", 2);
		}
		if (in_zt)
			olen += (size_t)sprintf(out + olen, "%s\n", line);
	}
	free(raw);
	return out;
}

static J *zerotier_info(void)
{
	J *out = json_object_new_object();
	/* 节点信息：zerotier-cli -j info */
	{
		J *parsed = cli_json(ZT_CLI " -p9993 -D" ZT_HOME " " "-j info", 16384);
		J *node = NULL;
		if (parsed && json_object_is_type(parsed, json_type_object)) {
			node = json_object_new_object();
			jstring(node, "node_id", jstr(parsed, "address"));
			/* CLI 文本版的 ONLINE 无对应 JSON 字段，JSON 只有 online 布尔 */
			J *on = jget(parsed, "online");
			bool online = on && json_object_is_type(on, json_type_boolean) &&
				      json_object_get_boolean(on);
			jstring(node, "status", online ? "ONLINE" : "OFFLINE");
			jstring(node, "version", jstr(parsed, "version"));
		}
		json_object_put(parsed);
		json_object_object_add(out, "node", node);
	}
	/* 加入的网络：-j listnetworks → {nwid,name,status,type,portDeviceName,
	 * assignedAddresses}（前端渲染字段） */
	{
		J *networks = json_object_new_array();
		J *parsed = cli_json(ZT_CLI " -p9993 -D" ZT_HOME " " "-j listnetworks", 65536);
		if (parsed && json_object_is_type(parsed, json_type_array)) {
			size_t count = json_object_array_length(parsed);
			for (size_t i = 0; i < count; i++) {
				J *e = json_object_array_get_idx(parsed, i);
				if (!e || !json_object_is_type(e, json_type_object))
					continue;
				const char *id = jstr(e, "nwid");
				if (!id)
					id = jstr(e, "id");
				/* 不同 zerotier 版本的网卡字段名不同：新版
				 * portDeviceName，旧版 device，两者都取 */
				const char *dev = jstr(e, "portDeviceName");
				if (!dev)
					dev = jstr(e, "device");
				J *row = json_object_new_object();
				jstring(row, "nwid", id);
				jstring(row, "name", jstr(e, "name"));
				jstring(row, "status", jstr(e, "status"));
				jstring(row, "type", jstr(e, "type"));
				jstring(row, "portDeviceName", dev);
				J *ips = json_object_new_array();
				J *src = jget(e, "assignedAddresses");
				if (src && json_object_is_type(src, json_type_array)) {
					size_t n = json_object_array_length(src);
					for (size_t k = 0; k < n; k++) {
						J *ip = json_object_array_get_idx(src, k);
						if (ip && json_object_is_type(ip, json_type_string))
							json_object_array_add(
								ips, json_object_new_string(
									json_object_get_string(ip)));
					}
				}
				json_object_object_add(row, "assignedAddresses", ips);
				json_object_array_add(networks, row);
			}
		}
		json_object_put(parsed);
		json_object_object_add(out, "networks", networks);
	}
	/* 网络成员：-j listpeers → {address,version,latency,role,link,last_tx,
	 * last_rx,path}；link/时间由 paths 派生 */
	{
		J *peers = json_object_new_array();
		J *parsed = cli_json(ZT_CLI " -p9993 -D" ZT_HOME " " "-j listpeers", 65536);
		int64_t now_ms = (int64_t)time(NULL) * 1000;
		if (parsed && json_object_is_type(parsed, json_type_array)) {
			size_t count = json_object_array_length(parsed);
			for (size_t i = 0; i < count; i++) {
				J *e = json_object_array_get_idx(parsed, i);
				if (!e || !json_object_is_type(e, json_type_object))
					continue;
				J *row = json_object_new_object();
				jstring(row, "address", jstr(e, "address"));
				jstring(row, "version", jstr(e, "version"));
				J *latency = jget(e, "latency");
				if (latency && (json_object_is_type(latency, json_type_int) ||
						json_object_is_type(latency, json_type_double)))
					jinteger(row, "latency", json_object_get_int64(latency));
				else
					json_object_object_add(row, "latency", NULL);
				jstring(row, "role", jstr(e, "role"));
				J *paths = jget(e, "paths");
				bool direct = false;
				J *best = NULL;
				int best_score = -1;
				if (paths && json_object_is_type(paths, json_type_array)) {
					size_t n = json_object_array_length(paths);
					for (size_t k = 0; k < n; k++) {
						J *p = json_object_array_get_idx(paths, k);
						if (!p || !json_object_is_type(p, json_type_object))
							continue;
						bool active =
							json_object_get_boolean(jget(p, "active"));
						bool preferred = json_object_get_boolean(
							jget(p, "preferred"));
						if (active)
							direct = true;
						int score = (active ? 2 : 0) + (preferred ? 1 : 0);
						if (score > best_score) {
							best = p;
							best_score = score;
						}
					}
				}
				jstring(row, "link", direct ? "DIRECT" : "RELAY");
				if (best) {
					jstring(row, "path", jstr(best, "address"));
					J *sent = jget(best, "lastSend");
					if (sent && json_object_is_type(sent, json_type_int) &&
					    json_object_get_int64(sent) > 0 &&
					    now_ms > json_object_get_int64(sent))
						jinteger(row, "last_tx",
							 now_ms - json_object_get_int64(sent));
					else
						json_object_object_add(row, "last_tx", NULL);
					J *recv = jget(best, "lastReceive");
					if (recv && json_object_is_type(recv, json_type_int) &&
					    json_object_get_int64(recv) > 0 &&
					    now_ms > json_object_get_int64(recv))
						jinteger(row, "last_rx",
							 now_ms - json_object_get_int64(recv));
					else
						json_object_object_add(row, "last_rx", NULL);
				} else {
					jstring(row, "path", NULL);
					json_object_object_add(row, "last_tx", NULL);
					json_object_object_add(row, "last_rx", NULL);
				}
				json_object_array_add(peers, row);
			}
		}
		json_object_put(parsed);
		json_object_object_add(out, "peers", peers);
	}
	/* 网卡段落文本（前端字段 iface_text） */
	{
		char *iface = zt_ifconfig_text();
		jstring(out, "iface_text", iface && *iface ? iface : NULL);
		free(iface);
	}
	return out;
}

/* ---------- EasyTier（config.yaml 为 TOML，字段对齐 backend easytier.rs） ---------- */

/* easytier-core 进程探测（pgrep 自命中规避同 zerotier） */
static int64_t et_running_pid(void)
{
	char *out = capture_text("pgrep -f '[e]asytier-core' 2>/dev/null", 4096);
	if (!out)
		return 0;
	char *nl = strchr(out, '\n');
	if (nl)
		*nl = 0;
	trim(out);
	int64_t pid = 0;
	if (out[0] >= '1' && out[0] <= '9') {
		errno = 0;
		char *end = NULL;
		long long value = strtoll(out, &end, 10);
		if (!errno && end && !*end && value > 0)
			pid = value;
	}
	free(out);
	return pid;
}

/* 网络名称脱敏：保留首字符（UTF-8 首字符）+ 固定 6 星号 */
static char *et_mask_name(const char *s)
{
	if (!s || !*s)
		return strdup("");
	size_t n = 1;
	unsigned char c = (unsigned char)s[0];
	if ((c & 0xF0) == 0xF0)
		n = 4;
	else if ((c & 0xF0) == 0xE0)
		n = 3;
	else if ((c & 0xE0) == 0xC0)
		n = 2;
	if (n > strlen(s))
		n = strlen(s);
	char *out = malloc(n + 7);
	if (!out)
		return NULL;
	memcpy(out, s, n);
	out[n] = 0;
	strcat(out, "******");
	return out;
}

/* ---------- TOML 迷你解析（仅覆盖本插件自写入格式） ----------
 * 支持：[table] / [[AOT]] 头、key = value（basic string / bool / 整数 /
 * 一维数组）。解析为 json-c 树：表 → object，AOT → array(object)。 */

/* 按路径逐段下钻；中间段遇到 AOT 时进入其最后一个元素（对齐 [[a.b]] 后
 * [a.b.c] 的 TOML 语义），失败返回 NULL */
static J *et_descend(J *parent, const char *key)
{
	J *v = NULL;
	if (!json_object_object_get_ex(parent, key, &v) || !v)
		return NULL;
	if (json_object_is_type(v, json_type_object))
		return v;
	if (json_object_is_type(v, json_type_array)) {
		size_t n = json_object_array_length(v);
		if (!n)
			return NULL;
		J *last = json_object_array_get_idx(v, n - 1);
		if (json_object_is_type(last, json_type_object))
			return last;
	}
	return NULL;
}

static J *et_ensure_obj(J *parent, const char *key)
{
	J *v = et_descend(parent, key);
	if (v && json_object_is_type(v, json_type_object))
		return v;
	v = json_object_new_object();
	json_object_object_add(parent, key, v);
	return v;
}

/* 带转义的 basic string → 纯文本（不含两端引号），失败返回 false */
static bool et_unquote(const char *s, char *out, size_t cap)
{
	if (*s != '"')
		return false;
	s++;
	size_t o = 0;
	while (*s && *s != '"') {
		unsigned char c = (unsigned char)*s;
		if (c == '\\') {
			s++;
			switch (*s) {
			case '"': c = '"'; break;
			case '\\': c = '\\'; break;
			case 'n': c = '\n'; break;
			case 't': c = '\t'; break;
			case 'r': c = '\r'; break;
			case 'b': c = '\b'; break;
			case 'f': c = '\f'; break;
			case 'u': {
				if (!isxdigit((unsigned char)s[1]) ||
				    !isxdigit((unsigned char)s[2]) ||
				    !isxdigit((unsigned char)s[3]) ||
				    !isxdigit((unsigned char)s[4]))
					return false;
				unsigned cp = (unsigned)strtoul((char[]){s[1], s[2], s[3], s[4], 0},
							       NULL, 16);
				s += 4;
				if (cp < 0x80) {
					if (o + 1 >= cap)
						return false;
					out[o++] = (char)cp;
				} else if (cp < 0x800) {
					if (o + 2 >= cap)
						return false;
					out[o++] = (char)(0xC0 | (cp >> 6));
					out[o++] = (char)(0x80 | (cp & 0x3F));
				} else {
					if (o + 3 >= cap)
						return false;
					out[o++] = (char)(0xE0 | (cp >> 12));
					out[o++] = (char)(0x80 | ((cp >> 6) & 0x3F));
					out[o++] = (char)(0x80 | (cp & 0x3F));
				}
				s++;
				continue;
			}
			default:
				return false;
			}
			s++;
		} else {
			s++;
		}
		if (o + 1 >= cap)
			return false;
		out[o++] = (char)c;
	}
	if (*s != '"')
		return false;
	out[o] = 0;
	return true;
}

/* 值片段 → json-c 值（string/bool/整数/一维数组） */
static J *et_toml_value(const char *s);

static J *et_toml_value(const char *s)
{
	while (isspace((unsigned char)*s))
		s++;
	if (*s == '"') {
		char plain[4096];
		if (!et_unquote(s, plain, sizeof(plain)))
			return NULL;
		return json_object_new_string(plain);
	}
	if (!strncmp(s, "true", 4))
		return json_object_new_boolean(true);
	if (!strncmp(s, "false", 5))
		return json_object_new_boolean(false);
	if (*s == '[') {
		/* 找配对 ']'（引号内忽略），再按引号外逗号切分 */
		const char *p = s + 1, *end = NULL;
		bool in_quote = false;
		for (; *p; p++) {
			if (*s && p > s && p[-1] == '\\' && in_quote)
				continue;
			if (*p == '"')
				in_quote = !in_quote;
			else if (*p == ']' && !in_quote) {
				end = p;
				break;
			}
		}
		if (!end)
			return NULL;
		J *arr = json_object_new_array();
		char item[4096];
		const char *q = s + 1;
		while (q < end) {
			const char *comma = NULL;
			bool iq = false;
			for (p = q; p < end; p++) {
				if (p > q && p[-1] == '\\' && iq)
					continue;
				if (*p == '"')
					iq = !iq;
				else if (*p == ',' && !iq) {
					comma = p;
					break;
				}
			}
			size_t n = (comma ? comma : end) - q;
			if (n >= sizeof(item))
				n = sizeof(item) - 1;
			memcpy(item, q, n);
			item[n] = 0;
			trim(item);
			if (*item) {
				J *v = et_toml_value(item);
				if (!v) {
					json_object_put(arr);
					return NULL;
				}
				json_object_array_add(arr, v);
			}
			q = comma ? comma + 1 : end;
		}
		return arr;
	}
	/* 整数（可带负号） */
	{
		const char *p = *s == '-' ? s + 1 : s;
		if (*p) {
			bool all = true;
			for (const char *d = p; *d; d++)
				if (!isdigit((unsigned char)*d))
					all = false;
			if (all) {
				errno = 0;
				long long v = strtoll(s, NULL, 10);
				if (!errno)
					return json_object_new_int64(v);
			}
		}
	}
	return NULL;
}

/* TOML 文本 → json-c 树；失败/空文本返回 NULL */
static J *et_toml_parse(const char *text)
{
	if (!text || !*text)
		return NULL;
	J *root = json_object_new_object();
	J *cur = root;
	const char *p = text;
	char line[8192], buf[8192];
	while (*p) {
		size_t n = 0;
		while (p[n] && p[n] != '\n' && n < sizeof(line) - 1)
			n++;
		memcpy(line, p, n);
		line[n] = 0;
		p += n + (p[n] ? 1 : 0);
		trim(line);
		if (!line[0] || line[0] == '#')
			continue;
		if (line[0] == '[') {
			bool aot = line[1] == '[';
			char *end = strrchr(line, ']');
			/* 表名区间：[name] 为 [1, end-1]；[[name]] 为 [2, end-2]
			 * （末尾两个 ']'，倒数第二个属于表名定界）。长度多算一位会
			 * 把 ']' 吃进表名（键变成 "chains]"/"peer]"，AOT 回读全空） */
			size_t off = aot ? 2 : 1;
			if (!end || end <= line + off - (aot ? 1 : 0))
				goto bad;
			size_t len = (size_t)(end - line) - off - (aot ? 1 : 0);
			if (len >= sizeof(buf))
				goto bad;
			memcpy(buf, line + (aot ? 2 : 1), len);
			buf[len] = 0;
			trim(buf);
			cur = root;
			char *seg = strtok(buf, ".");
			char *next_seg;
			/* 中间段逐级下钻（AOT 进入末元素），最后一段建表/AOT */
			while (seg && (next_seg = strtok(NULL, ".")) != NULL) {
				J *v = et_descend(cur, seg);
				if (!v) {
					J *nv = json_object_new_object();
					json_object_object_add(cur, seg, nv);
					v = nv;
				}
				cur = v;
				seg = next_seg;
			}
			if (!seg)
				goto bad;
			if (aot) {
				J *arr = NULL;
				if (!json_object_object_get_ex(cur, seg, &arr) ||
				    !arr || !json_object_is_type(arr, json_type_array)) {
					arr = json_object_new_array();
					json_object_object_add(cur, seg, arr);
				}
				J *elem = json_object_new_object();
				json_object_array_add(arr, elem);
				cur = elem;
			} else {
				cur = et_ensure_obj(cur, seg);
			}
			continue;
		}
		{
			char *eq = strchr(line, '=');
			if (!eq)
				continue;
			*eq = 0;
			char *key = line;
			char *val = eq + 1;
			trim(key);
			J *v = et_toml_value(val);
			if (v && key[0])
				json_object_object_add(cur, key, v);
		}
		continue;
	bad:
		json_object_put(root);
		return NULL;
	}
	return root;
}

/* 读 config.yaml 并解析；文件缺失/解析失败返回 NULL */
static J *et_doc(void)
{
	char *text = read_file(ET_CONFIG, 262144);
	J *doc = et_toml_parse(text);
	free(text);
	return doc;
}

/* doc 根下 network_identity 表 */
static J *et_doc_ni(J *doc)
{
	return doc ? jget(doc, "network_identity") : NULL;
}

/* doc 下字符串数组键 → 新 json 字符串数组（缺失/空返回空数组） */
static J *et_doc_str_array(J *doc, const char *key)
{
	J *out = json_object_new_array();
	J *v = jget(doc, key);
	if (v && json_object_is_type(v, json_type_array)) {
		size_t n = json_object_array_length(v);
		for (size_t i = 0; i < n; i++) {
			J *e = json_object_array_get_idx(v, i);
			if (e && json_object_is_type(e, json_type_string))
				json_object_array_add(out,
						      json_object_new_string(json_object_get_string(e)));
		}
	}
	return out;
}

/* doc 下 acl.acl_v1（可能为 NULL） */
static J *et_doc_acl_v1(J *doc)
{
	J *acl = jget(doc, "acl");
	J *v1 = acl ? jget(acl, "acl_v1") : NULL;
	return v1 && json_object_is_type(v1, json_type_object) ? v1 : NULL;
}

/* ---------- TOML 生成（整体重生成，顺序对齐 toml crate：标量在前字母序，
 * 表/AOT 在后字母序；表头前空行） ---------- */

typedef struct {
	char *p;
	size_t len, cap;
} sbuf;

static bool sb_reserve(sbuf *b, size_t need)
{
	if (b->len + need + 1 <= b->cap)
		return true;
	size_t cap = b->cap ? b->cap : 4096;
	while (cap < b->len + need + 1)
		cap *= 2;
	char *np = realloc(b->p, cap);
	if (!np)
		return false;
	b->p = np;
	b->cap = cap;
	return true;
}

static void sb_add(sbuf *b, const char *s)
{
	if (!sb_reserve(b, strlen(s)))
		return;
	memcpy(b->p + b->len, s, strlen(s));
	b->len += strlen(s);
	b->p[b->len] = 0;
}

static void sb_fmt(sbuf *b, const char *fmt, ...)
{
	va_list ap;
	va_start(ap, fmt);
	int need = vsnprintf(NULL, 0, fmt, ap);
	va_end(ap);
	if (need < 0 || !sb_reserve(b, (size_t)need))
		return;
	va_start(ap, fmt);
	vsnprintf(b->p + b->len, (size_t)need + 1, fmt, ap);
	va_end(ap);
	b->len += (size_t)need;
}

static void sb_free(sbuf *b)
{
	free(b->p);
	b->p = NULL;
	b->len = b->cap = 0;
}

/* basic string 输出（含转义；控制字符拒绝于校验层） */
static void sb_toml_str(sbuf *b, const char *s)
{
	sb_add(b, "\"");
	for (; *s; s++) {
		unsigned char c = (unsigned char)*s;
		if (c == '"' || c == '\\') {
			sb_add(b, "\\");
			sb_fmt(b, "%c", c);
		} else if (c == '\n') {
			sb_add(b, "\\n");
		} else if (c == '\r') {
			sb_add(b, "\\r");
		} else if (c == '\t') {
			sb_add(b, "\\t");
		} else if (c < 0x20) {
			sb_fmt(b, "\\u%04X", c);
		} else {
			sb_fmt(b, "%c", c);
		}
	}
	sb_add(b, "\"");
}

/* json 字符串数组 → TOML 数组（非字符串元素跳过） */
static void sb_toml_strarr(sbuf *b, J *arr)
{
	sb_add(b, "[");
	bool first = true;
	if (arr && json_object_is_type(arr, json_type_array)) {
		size_t n = json_object_array_length(arr);
		for (size_t i = 0; i < n; i++) {
			J *e = json_object_array_get_idx(arr, i);
			if (!e || !json_object_is_type(e, json_type_string))
				continue;
			if (!first)
				sb_add(b, ", ");
			sb_toml_str(b, json_object_get_string(e));
			first = false;
		}
	}
	sb_add(b, "]");
}

/* 表块头（非文件首行前补空行），name 直接给 "[xxx]" / "[[xxx]]" 全文 */
static void et_header(sbuf *b, const char *name)
{
	if (b->len)
		sb_add(b, "\n");
	sb_fmt(b, "%s\n", name);
}

/* ---------- 校验助手（对齐 easytier.rs set_config_handler） ---------- */

static bool parse_ipv4_octet(const char **pp, int *out)
{
	const char *p = *pp;
	int v = 0, d = 0;
	while (isdigit((unsigned char)*p) && d < 3) {
		v = v * 10 + (*p - '0');
		p++;
		d++;
	}
	if (!d || (d == 3 && v > 255))
		return false;
	if (isdigit((unsigned char)*p))
		return false;
	*pp = p;
	*out = v;
	return true;
}

/* 严格 IPv4：四个 0-255 数字、三个点分隔 */
static bool valid_ipv4(const char *s)
{
	const char *p = s;
	int v;
	if (!parse_ipv4_octet(&p, &v))
		return false;
	for (int i = 0; i < 3; i++) {
		if (*p != '.')
			return false;
		p++;
		if (!parse_ipv4_octet(&p, &v))
			return false;
	}
	return *p == 0;
}

/* IPv4[/0-32] */
static bool valid_cidr(const char *s)
{
	char buf[128];
	snprintf(buf, sizeof(buf), "%s", s);
	char *slash = strchr(buf, '/');
	if (slash) {
		*slash = 0;
		const char *prefix = slash + 1;
		if (!*prefix)
			return false;
		for (const char *d = prefix; *d; d++)
			if (!isdigit((unsigned char)*d))
				return false;
		if (atoi(prefix) > 32)
			return false;
	}
	return valid_ipv4(buf);
}

/* 端口段：1-65535 纯数字 */
static bool valid_port_str(const char *p)
{
	if (!isdigit((unsigned char)*p))
		return false;
	const char *d = p;
	while (isdigit((unsigned char)*d))
		d++;
	if (*d || d - p > 5)
		return false;
	long v = strtol(p, NULL, 10);
	return v >= 1 && v <= 65535;
}

/* "addr:port"（addr 允许任意 IP/主机名，取最后一个冒号切分） */
static bool valid_addr_port(const char *s)
{
	const char *colon = strrchr(s, ':');
	if (!colon || colon == s || !colon[1])
		return false;
	return valid_port_str(colon + 1);
}

/* ---------- EasyTier 入参助手 ---------- */

/* 校验/业务失败：前端按 res.status !== 'ok' 展示 message */
static J *et_fail(const char *fmt, ...)
{
	char msg[512];
	va_list ap;
	va_start(ap, fmt);
	vsnprintf(msg, sizeof(msg), fmt, ap);
	va_end(ap);
	J *out = json_object_new_object();
	jstring(out, "status", "error");
	jstring(out, "message", msg);
	return out;
}

/* 字符串参数（缺失/非字符串按空串），已 trim；用后 free */
static char *et_arg_str(J *args, const char *key)
{
	const char *s = jstr(args, key);
	char *out = strdup(s ? s : "");
	if (out)
		trim(out);
	return out;
}

/* 隐私字段入参：v1 信封解密（密文优先），兼容明文直传；失败返回 NULL */
static char *et_resolve_input(const char *raw)
{
	if (!strncmp(raw, "v1:", 3)) {
		char *out = vpn_open(raw);
		if (out)
			trim(out);
		return out;
	}
	char *out = strdup(raw);
	if (out)
		trim(out);
	return out;
}

/* 字符串数组参数：逐项 trim、去空项；缺失/类型不符返回空数组 */
static J *et_arg_str_array(J *args, const char *key)
{
	J *out = json_object_new_array();
	J *v = jget(args, key);
	if (v && json_object_is_type(v, json_type_array)) {
		size_t n = json_object_array_length(v);
		for (size_t i = 0; i < n; i++) {
			J *e = json_object_array_get_idx(v, i);
			if (!e || !json_object_is_type(e, json_type_string))
				continue;
			const char *s = json_object_get_string(e);
			while (isspace((unsigned char)*s))
				s++;
			size_t len = strlen(s);
			while (len && isspace((unsigned char)s[len - 1]))
				len--;
			if (len)
				json_object_array_add(out, json_object_new_string_len(s, len));
		}
	}
	return out;
}

/* flags 布尔键：enable_ipv6 / enable_encryption 缺失按 EasyTier 默认（true） */
static bool et_flag_bool(J *flags, const char *key, bool def)
{
	J *v = jget(flags, key);
	return v && json_object_is_type(v, json_type_boolean)
		   ? json_object_get_boolean(v)
		   : def;
}

/* 白名单归一化：按空白切分后以单空格拼接 */
static char *et_normalize_ws(const char *s)
{
	char *out = malloc(strlen(s) + 1);
	if (!out)
		return NULL;
	size_t o = 0;
	const char *p = s;
	while (*p) {
		while (*p && isspace((unsigned char)*p))
			p++;
		if (!*p)
			break;
		if (o)
			out[o++] = ' ';
		while (*p && !isspace((unsigned char)*p))
			out[o++] = *p++;
	}
	out[o] = 0;
	return out;
}

/* 归一化配置文本（去行尾空白、去空行），用于新旧内容等价比较 */
static char *et_normalize_text(const char *s)
{
	size_t cap = strlen(s) + 2;
	char *out = malloc(cap);
	if (!out)
		return NULL;
	size_t o = 0;
	const char *p = s;
	while (*p) {
		size_t n = 0;
		while (p[n] && p[n] != '\n')
			n++;
		while (n && isspace((unsigned char)p[n - 1]))
			n--;
		if (n) {
			memcpy(out + o, p, n);
			o += n;
			out[o++] = '\n';
		}
		p += n;
		if (*p)
			p++;
	}
	out[o] = 0;
	return out;
}

/* 按给定键序输出对象中标量/一维数组键（缺失键跳过；字符串/布尔/整数/数组） */
static void et_toml_pairs(sbuf *b, J *obj, const char *const *keys, size_t nkeys)
{
	if (!obj || !json_object_is_type(obj, json_type_object))
		return;
	for (size_t i = 0; i < nkeys; i++) {
		J *v = jget(obj, keys[i]);
		if (!v)
			continue;
		if (json_object_is_type(v, json_type_string)) {
			sb_fmt(b, "%s = ", keys[i]);
			sb_toml_str(b, json_object_get_string(v));
			sb_add(b, "\n");
		} else if (json_object_is_type(v, json_type_boolean)) {
			sb_fmt(b, "%s = %s\n", keys[i],
			       json_object_get_boolean(v) ? "true" : "false");
		} else if (json_object_is_type(v, json_type_int)) {
			sb_fmt(b, "%s = %lld\n", keys[i],
			       (long long)json_object_get_int64(v));
		} else if (json_object_is_type(v, json_type_array)) {
			sb_fmt(b, "%s = ", keys[i]);
			sb_add(b, "[");
			bool first = true;
			size_t n = json_object_array_length(v);
			for (size_t k = 0; k < n; k++) {
				J *e = json_object_array_get_idx(v, k);
				if (!e)
					continue;
				if (!first)
					sb_add(b, ", ");
				if (json_object_is_type(e, json_type_string))
					sb_toml_str(b, json_object_get_string(e));
				else if (json_object_is_type(e, json_type_int))
					sb_fmt(b, "%lld", (long long)json_object_get_int64(e));
				else if (json_object_is_type(e, json_type_boolean))
					sb_add(b, json_object_get_boolean(e) ? "true" : "false");
				first = false;
			}
			sb_add(b, "]\n");
		}
	}
}

/* easytier-cli peer 文本表格行 → 10 字段对象（ipv4/hostname/cost/latency/
 * loss/rx/tx/tunnel/nat/version）；表头与分隔线跳过 */
static const char *ET_PEER_KEYS[10] = { "ipv4", "hostname", "cost", "latency",
					"loss", "rx",       "tx",   "tunnel",
					"nat",  "version" };

static bool et_peer_row(char *line, J *arr)
{
	char *fields[12];
	int nf = 0;
	char *p = line;
	if (*p == '|')
		p++;
	while (nf < 12) {
		char *bar = strchr(p, '|');
		if (bar)
			*bar = 0;
		fields[nf++] = p;
		if (!bar)
			break;
		p = bar + 1;
		if (!*p)
			break;
	}
	if (nf < 10)
		return false;
	for (int i = 0; i < 10; i++)
		trim(fields[i]);
	/* 表头（首格 "ipv4"）与分隔线（"---..."）跳过 */
	if (!strcmp(fields[0], "ipv4") || strchr(fields[0], '-'))
		return false;
	J *row = json_object_new_object();
	for (int i = 0; i < 10; i++)
		jstring(row, ET_PEER_KEYS[i], fields[i]);
	json_object_array_add(arr, row);
	return true;
}

/* easytier-cli peer 输出 → peers 数组（无 daemon/无输出返回空数组） */
static J *et_cli_peers(void)
{
	J *arr = json_object_new_array();
	char *out = capture_text(ET_CLI " peer 2>/dev/null", 65536);
	if (!out)
		return arr;
	char *save = out;
	for (char *line = strtok(out, "\n"); line; line = strtok(NULL, "\n"))
		et_peer_row(line, arr);
	free(save);
	return arr;
}

/* ---------- EasyTier ubus 方法 ---------- */

static J *easytier_status(void)
{
	int64_t pid = et_running_pid();
	bool running = pid > 0;
	bool enabled = uci_enabled("easytier");
	bool core = access(ET_BIN, X_OK) == 0;
	/* 前端文件检查项：easytier-core 与 config.yaml 存在性（start.sh 不展示） */
	J *checks = json_object_new_object();
	jboolean(checks, "core_ok", core);
	jboolean(checks, "config_ok", access(ET_CONFIG, F_OK) == 0);
	J *out = json_object_new_object();
	jboolean(out, "enabled", enabled);
	jboolean(out, "running", running);
	if (running) {
		jinteger(out, "pid", pid);
		int64_t uptime = process_uptime(pid);
		if (uptime >= 0)
			jinteger(out, "uptime_secs", uptime);
	}
	jstring(out, "base_path", core ? "/usr/bin" : NULL);
	jstring(out, "config_file", "config.yaml");
	/* 网络名称脱敏（首字符 + ******） */
	{
		J *doc = et_doc();
		J *ni = et_doc_ni(doc);
		char *name = et_mask_name(jstr(ni, "network_name"));
		jstring(out, "network_name", name);
		free(name);
		json_object_put(doc);
	}
	json_object_object_add(out, "checks", checks);
	json_object_object_add(out, "peers", et_cli_peers());
	return out;
}

static J *easytier_switch(J *args)
{
	bool on;
	if (!bool_arg(args, "enabled", &on))
		return et_fail("enabled 参数不合法");
	if (on && access(ET_BIN, X_OK) != 0)
		return et_fail("easytier-core 未安装，无法启动");
	if (on && access(ET_CONFIG, F_OK) != 0)
		return et_fail("配置文件不存在，请先保存配置生成");
	/* 开启前置校验：网络名称/网络密码/初始节点必须有值且不为空字符串，
	 * 缺一即拒绝（空名称/空密钥等同开放网络，无初始节点无法入网）。
	 * 注意 name/secret 指向 doc 内部，判空必须在 json_object_put(doc) 之前 */
	if (on) {
		J *doc = et_doc();
		J *ni = et_doc_ni(doc);
		const char *name = ni ? jstr(ni, "network_name") : NULL;
		const char *secret = ni ? jstr(ni, "network_secret") : NULL;
		bool has_peer = false, bad;
		J *peers = doc ? jget(doc, "peer") : NULL;
		if (peers && json_object_is_type(peers, json_type_array)) {
			size_t n = json_object_array_length(peers);
			for (size_t i = 0; i < n && !has_peer; i++) {
				J *e = json_object_array_get_idx(peers, i);
				const char *uri = e ? jstr(e, "uri") : NULL;
				while (uri && (*uri == ' ' || *uri == '\t'))
					uri++;
				has_peer = uri && *uri;
			}
		}
		bad = !(name && *name) || !(secret && *secret) || !has_peer;
		json_object_put(doc);
		if (bad)
			return et_fail("网络名称、网络密码与初始节点均须先配置，才能开启");
	}
	if (system(on ? "uci set udx-vpn.easytier.enabled='1'"
		      : "uci set udx-vpn.easytier.enabled='0'") == -1 ||
	    system("uci commit udx-vpn") == -1 ||
	    system(on ? ET_INIT " start" : ET_INIT " stop") == -1)
		return et_fail("开关命令执行失败");
	/* 开启即配置防火墙 easytier 区域（幂等）：设备名取配置 dev_name
	 * 或默认 tun0，网卡稍后由 daemon 创建，区域先行引用同名设备 */
	if (on)
		et_ensure_zone();
	J *out = json_object_new_object();
	jboolean(out, "accepted", true);
	jboolean(out, "enabled", on);
	return out;
}

/* chains（TOML 形态）→ 前端形态：rules 内 ports → destination_ports、去 priority */
static J *et_chains_to_frontend(J *v1)
{
	J *arr = jget(v1, "chains");
	if (!arr || !json_object_is_type(arr, json_type_array))
		return json_object_new_array();
	/* json-c 无深拷贝，经 JSON 文本中转 */
	const char *text = json_object_to_json_string_ext(arr, JSON_C_TO_STRING_PLAIN |
								 JSON_C_TO_STRING_NOSLASHESCAPE);
	J *copy = parse_json_len(text, strlen(text));
	if (!copy)
		return json_object_new_array();
	size_t n = json_object_array_length(copy);
	for (size_t i = 0; i < n; i++) {
		J *chain = json_object_array_get_idx(copy, i);
		J *rules = jget(chain, "rules");
		if (!rules || !json_object_is_type(rules, json_type_array))
			continue;
		size_t rn = json_object_array_length(rules);
		for (size_t k = 0; k < rn; k++) {
			J *rule = json_object_array_get_idx(rules, k);
			J *ports = jget(rule, "ports");
			if (ports) {
				json_object_get(ports); /* 迁移引用，避免删除时释放 */
				json_object_object_add(rule, "destination_ports", ports);
				json_object_object_del(rule, "ports");
			}
			json_object_object_del(rule, "priority");
		}
	}
	return copy;
}

/* doc 下 acl.acl_v1.group.declares → [{name, secret 占位}]（空密钥原样空串） */
static J *et_groups_to_frontend(J *v1)
{
	J *out = json_object_new_array();
	J *group = jget(v1, "group");
	J *declares = jget(group, "declares");
	if (declares && json_object_is_type(declares, json_type_array)) {
		size_t n = json_object_array_length(declares);
		for (size_t i = 0; i < n; i++) {
			J *d = json_object_array_get_idx(declares, i);
			const char *name = jstr(d, "group_name");
			if (!name || !*name)
				continue;
			const char *secret = jstr(d, "group_secret");
			J *row = json_object_new_object();
			jstring(row, "name", name);
			jstring(row, "secret",
				secret && *secret ? ET_SECRET_PLACEHOLDER : "");
			json_object_array_add(out, row);
		}
	}
	return out;
}

/* doc 下 acl.acl_v1.group.members → 字符串数组 */
static J *et_members_to_frontend(J *v1)
{
	return et_doc_str_array(jget(v1, "group"), "members");
}

/* 读取配置（隐私字段以 v1 信封/占位下发，密钥随 key 字段下发） */
static J *easytier_config(void)
{
	J *doc = et_doc();
	J *out = json_object_new_object();
	J *ni = et_doc_ni(doc);
	const char *name = jstr(ni, "network_name");
	jstring(out, "hostname", jstr(doc, "hostname"));
	{
		J *dhcp = jget(doc, "dhcp");
		jboolean(out, "dhcp", dhcp && json_object_is_type(dhcp, json_type_boolean)
					  ? json_object_get_boolean(dhcp)
					  : false);
	}
	jstring(out, "ipv4", jstr(doc, "ipv4"));
	{
		J *v6auto = jget(doc, "ipv6_public_addr_auto");
		jboolean(out, "ipv6_public_addr_auto",
			 v6auto && json_object_is_type(v6auto, json_type_boolean)
				   ? json_object_get_boolean(v6auto)
				   : false);
	}
	if (name && *name) {
		char *cipher = vpn_seal(name);
		jstring(out, "network_name", cipher);
		free(cipher);
	} else {
		jstring(out, "network_name", "");
	}
	jstring(out, "network_secret", ET_SECRET_PLACEHOLDER);
	{
		/* [[peer]] 表数组逐项取 uri */
		J *arr = json_object_new_array();
		J *peers = jget(doc, "peer");
		if (peers && json_object_is_type(peers, json_type_array)) {
			size_t n = json_object_array_length(peers);
			for (size_t i = 0; i < n; i++) {
				const char *uri = jstr(json_object_array_get_idx(peers, i), "uri");
				if (uri && *uri)
					json_object_array_add(arr, json_object_new_string(uri));
			}
		}
		json_object_object_add(out, "peers", arr);
	}
	json_object_object_add(out, "listeners", et_doc_str_array(doc, "listeners"));
	json_object_object_add(out, "mapped_listeners", et_doc_str_array(doc, "mapped_listeners"));
	json_object_object_add(out, "exit_nodes", et_doc_str_array(doc, "exit_nodes"));
	jstring(out, "socks5_proxy", jstr(doc, "socks5_proxy"));
	{
		J *arr = json_object_new_array();
		J *pns = jget(doc, "proxy_network");
		if (pns && json_object_is_type(pns, json_type_array)) {
			size_t n = json_object_array_length(pns);
			for (size_t i = 0; i < n; i++) {
				const char *cidr = jstr(json_object_array_get_idx(pns, i), "cidr");
				if (cidr && *cidr)
					json_object_array_add(arr, json_object_new_string(cidr));
			}
		}
		json_object_object_add(out, "proxy_network", arr);
	}
	json_object_object_add(out, "routes", et_doc_str_array(doc, "routes"));
	{
		J *vpc = jget(doc, "vpn_portal_config");
		bool has = false;
		if (vpc && json_object_is_type(vpc, json_type_object)) {
			const char *cidr = jstr(vpc, "client_cidr");
			const char *listen = jstr(vpc, "wireguard_listen");
			has = (cidr && *cidr) || (listen && *listen);
		}
		if (has) {
			J *portal = json_object_new_object();
			jstring(portal, "client_cidr", jstr(vpc, "client_cidr"));
			jstring(portal, "wireguard_listen", jstr(vpc, "wireguard_listen"));
			json_object_object_add(out, "vpn_portal_config", portal);
		} else {
			json_object_object_add(out, "vpn_portal_config", NULL);
		}
	}
	{
		J *arr = json_object_new_array();
		J *pfs = jget(doc, "port_forward");
		if (pfs && json_object_is_type(pfs, json_type_array)) {
			size_t n = json_object_array_length(pfs);
			for (size_t i = 0; i < n; i++) {
				J *pf = json_object_array_get_idx(pfs, i);
				const char *bind = jstr(pf, "bind_addr");
				const char *dst = jstr(pf, "dst_addr");
				if (!bind && !dst)
					continue;
				J *row = json_object_new_object();
				const char *proto = jstr(pf, "proto");
				jstring(row, "proto", proto && *proto ? proto : "tcp");
				jstring(row, "bind_addr", bind);
				jstring(row, "dst_addr", dst);
				json_object_array_add(arr, row);
			}
		}
		json_object_object_add(out, "port_forwards", arr);
	}
	{
		J *flags = json_object_new_object();
		J *src = jget(doc, "flags");
		static const char *BOOL_KEYS[] = {
			"latency_first", "accept_dns", "enable_ipv6", "enable_encryption",
			"enable_kcp_proxy", "disable_kcp_input", "enable_quic_proxy",
			"disable_quic_input", "disable_p2p", "p2p_only", "lazy_p2p",
			"enable_exit_node", "relay_all_peer_rpc", "need_p2p",
			"proxy_forward_by_system", "disable_tcp_hole_punching",
			"disable_udp_hole_punching", "disable_upnp",
			"disable_sym_hole_punching", "private_mode", "use_smoltcp",
			"no_tun", "multi_thread", "bind_device"
		};
		for (size_t i = 0; i < sizeof(BOOL_KEYS) / sizeof(BOOL_KEYS[0]); i++) {
			bool def = !strcmp(BOOL_KEYS[i], "enable_ipv6") ||
				   !strcmp(BOOL_KEYS[i], "enable_encryption");
			jboolean(flags, BOOL_KEYS[i], et_flag_bool(src, BOOL_KEYS[i], def));
		}
		jstring(flags, "dev_name", jstr(src, "dev_name"));
		{
			J *mtu = jget(src, "mtu");
			if (mtu && json_object_is_type(mtu, json_type_int)) {
				char buf[24];
				snprintf(buf, sizeof(buf), "%lld",
					 (long long)json_object_get_int64(mtu));
				jstring(flags, "mtu", buf);
			} else {
				jstring(flags, "mtu", jstr(src, "mtu"));
			}
		}
		jstring(flags, "instance_recv_bps_limit", jstr(src, "instance_recv_bps_limit"));
		jstring(flags, "relay_network_whitelist", jstr(src, "relay_network_whitelist"));
		json_object_object_add(out, "flags", flags);
	}
	{
		J *acl = json_object_new_object();
		J *v1 = et_doc_acl_v1(doc);
		json_object_object_add(acl, "chains", et_chains_to_frontend(v1));
		json_object_object_add(acl, "groups", et_groups_to_frontend(v1));
		json_object_object_add(acl, "joined", et_members_to_frontend(v1));
		json_object_object_add(out, "acl", acl);
	}
	/* vpn 专用密钥（64 位 hex），前端软 AES 加解密使用 */
	{
		unsigned char key[32];
		char key_hex[65];
		if (vpn_key(key) != 0) {
			json_object_put(out);
			json_object_put(doc);
			return NULL;
		}
		hex_text(key, 32, key_hex);
		memset(key, 0, sizeof(key));
		jstring(out, "key", key_hex);
	}
	json_object_put(doc);
	return out;
}

/* ---------- config.yaml 生成（整体重生成；字段与顺序对齐 easytier.rs
 * 写入路径 + toml crate 输出：标量在前字母序，表/AOT 在后字母序，表头前空行） ---------- */

static const char *ET_CHAIN_KEYS[] = { "chain_type", "default_action",
				       "description", "enabled", "name" };
static const char *ET_RULE_KEYS[] = { "action", "description", "destination_ips",
				      "enabled", "name", "ports", "priority",
				      "protocol", "source_ips", "source_ports" };
static const char *ET_FLAG_BOOLS[] = {
	"accept_dns", "bind_device", "disable_kcp_input", "disable_p2p",
	"disable_quic_input", "disable_sym_hole_punching",
	"disable_tcp_hole_punching", "disable_udp_hole_punching",
	"disable_upnp", "enable_encryption", "enable_exit_node", "enable_ipv6",
	"enable_kcp_proxy", "enable_quic_proxy", "latency_first", "lazy_p2p",
	"multi_thread", "need_p2p", "no_tun", "p2p_only", "private_mode",
	"proxy_forward_by_system", "relay_all_peer_rpc", "use_smoltcp"
};

static char *et_generate(bool dhcp, const char *hostname, const char *ipv4,
			 bool v6auto, const char *name, const char *secret,
			 J *peers, J *listeners, J *mapped, J *exit_nodes,
			 const char *socks5, J *proxy_cidrs, J *routes,
			 bool portal, const char *portal_cidr,
			 const char *portal_listen, J *port_forwards,
			 J *flags_in, J *chains, J *groups, J *joined)
{
	sbuf b = { 0 };
	sb_fmt(&b, "dhcp = %s\n", dhcp ? "true" : "false");
	if (exit_nodes && json_object_array_length(exit_nodes)) {
		sb_add(&b, "exit_nodes = ");
		sb_toml_strarr(&b, exit_nodes);
		sb_add(&b, "\n");
	}
	if (hostname && *hostname) {
		sb_add(&b, "hostname = ");
		sb_toml_str(&b, hostname);
		sb_add(&b, "\n");
	}
	if (name && *name) {
		sb_add(&b, "instance_name = ");
		sb_toml_str(&b, name);
		sb_add(&b, "\n");
	}
	if (!dhcp && ipv4 && *ipv4) {
		sb_add(&b, "ipv4 = ");
		sb_toml_str(&b, ipv4);
		sb_add(&b, "\n");
	}
	sb_fmt(&b, "ipv6_public_addr_auto = %s\n", v6auto ? "true" : "false");
	if (listeners && json_object_array_length(listeners)) {
		sb_add(&b, "listeners = ");
		sb_toml_strarr(&b, listeners);
		sb_add(&b, "\n");
	}
	if (mapped && json_object_array_length(mapped)) {
		sb_add(&b, "mapped_listeners = ");
		sb_toml_strarr(&b, mapped);
		sb_add(&b, "\n");
	}
	if (routes && json_object_array_length(routes)) {
		sb_add(&b, "routes = ");
		sb_toml_strarr(&b, routes);
		sb_add(&b, "\n");
	}
	if (socks5 && *socks5) {
		sb_add(&b, "socks5_proxy = ");
		sb_toml_str(&b, socks5);
		sb_add(&b, "\n");
	}
	/* ACL：chains AOT + group（members + declares AOT） */
	if (chains && json_object_is_type(chains, json_type_array) &&
	    json_object_array_length(chains)) {
		size_t n = json_object_array_length(chains);
		for (size_t i = 0; i < n; i++) {
			J *chain = json_object_array_get_idx(chains, i);
			if (!chain || !json_object_is_type(chain, json_type_object))
				continue;
			et_header(&b, "[[acl.acl_v1.chains]]");
			et_toml_pairs(&b, chain, ET_CHAIN_KEYS,
				      sizeof(ET_CHAIN_KEYS) / sizeof(ET_CHAIN_KEYS[0]));
			J *rules = jget(chain, "rules");
			if (rules && json_object_is_type(rules, json_type_array)) {
				size_t rn = json_object_array_length(rules);
				for (size_t k = 0; k < rn; k++) {
					J *rule = json_object_array_get_idx(rules, k);
					if (!rule || !json_object_is_type(rule, json_type_object))
						continue;
					et_header(&b, "[[acl.acl_v1.chains.rules]]");
					et_toml_pairs(&b, rule, ET_RULE_KEYS,
						      sizeof(ET_RULE_KEYS) / sizeof(ET_RULE_KEYS[0]));
				}
			}
		}
	}
	bool has_members = joined && json_object_is_type(joined, json_type_array) &&
			   json_object_array_length(joined);
	bool has_declares = groups && json_object_is_type(groups, json_type_array) &&
			    json_object_array_length(groups);
	if (has_members || has_declares) {
		et_header(&b, "[acl.acl_v1.group]");
		if (has_members) {
			sb_add(&b, "members = ");
			sb_toml_strarr(&b, joined);
			sb_add(&b, "\n");
		}
		if (has_declares) {
			size_t n = json_object_array_length(groups);
			for (size_t i = 0; i < n; i++) {
				J *g = json_object_array_get_idx(groups, i);
				const char *gname = jstr(g, "group_name");
				const char *gsec = jstr(g, "group_secret");
				if (!gname || !*gname)
					continue;
				et_header(&b, "[[acl.acl_v1.group.declares]]");
				sb_add(&b, "group_name = ");
				sb_toml_str(&b, gname);
				sb_add(&b, "\n");
				sb_add(&b, "group_secret = ");
				sb_toml_str(&b, gsec ? gsec : "");
				sb_add(&b, "\n");
			}
		}
	}
	et_header(&b, "[flags]");
	for (size_t i = 0; i < sizeof(ET_FLAG_BOOLS) / sizeof(ET_FLAG_BOOLS[0]); i++)
		sb_fmt(&b, "%s = %s\n", ET_FLAG_BOOLS[i],
		       et_flag_bool(flags_in, ET_FLAG_BOOLS[i],
				    !strcmp(ET_FLAG_BOOLS[i], "enable_ipv6") ||
					    !strcmp(ET_FLAG_BOOLS[i], "enable_encryption"))
			   ? "true"
			   : "false");
	{
		char *dev = jstr(flags_in, "dev_name");
		if (dev && *dev) {
			sb_add(&b, "dev_name = ");
			sb_toml_str(&b, dev);
			sb_add(&b, "\n");
		}
		char *rx = jstr(flags_in, "instance_recv_bps_limit");
		if (rx && *rx) {
			sb_add(&b, "instance_recv_bps_limit = ");
			sb_toml_str(&b, rx);
			sb_add(&b, "\n");
		}
		char *mtu = jstr(flags_in, "mtu");
		if (mtu && *mtu)
			sb_fmt(&b, "mtu = %lld\n", strtoll(mtu, NULL, 10));
		char *wl = jstr(flags_in, "relay_network_whitelist");
		if (wl && *wl) {
			char *norm = et_normalize_ws(wl);
			if (norm) {
				sb_add(&b, "relay_network_whitelist = ");
				sb_toml_str(&b, norm);
				sb_add(&b, "\n");
				free(norm);
			}
		}
	}
	et_header(&b, "[network_identity]");
	sb_add(&b, "network_name = ");
	sb_toml_str(&b, name ? name : "");
	sb_add(&b, "\n");
	sb_add(&b, "network_secret = ");
	sb_toml_str(&b, secret ? secret : "");
	sb_add(&b, "\n");
	if (peers && json_object_is_type(peers, json_type_array)) {
		size_t n = json_object_array_length(peers);
		for (size_t i = 0; i < n; i++) {
			J *e = json_object_array_get_idx(peers, i);
			if (!e || !json_object_is_type(e, json_type_string) ||
			    !*json_object_get_string(e))
				continue;
			et_header(&b, "[[peer]]");
			sb_add(&b, "uri = ");
			sb_toml_str(&b, json_object_get_string(e));
			sb_add(&b, "\n");
		}
	}
	if (port_forwards && json_object_is_type(port_forwards, json_type_array)) {
		size_t n = json_object_array_length(port_forwards);
		for (size_t i = 0; i < n; i++) {
			J *pf = json_object_array_get_idx(port_forwards, i);
			const char *bind = jstr(pf, "bind_addr");
			const char *dst = jstr(pf, "dst_addr");
			if (!bind || !*bind || !dst || !*dst)
				continue;
			const char *proto = jstr(pf, "proto");
			et_header(&b, "[[port_forward]]");
			sb_add(&b, "bind_addr = ");
			sb_toml_str(&b, bind);
			sb_add(&b, "\n");
			sb_add(&b, "dst_addr = ");
			sb_toml_str(&b, dst);
			sb_add(&b, "\n");
			sb_add(&b, "proto = ");
			sb_toml_str(&b, proto && *proto ? proto : "tcp");
			sb_add(&b, "\n");
		}
	}
	if (proxy_cidrs && json_object_is_type(proxy_cidrs, json_type_array)) {
		size_t n = json_object_array_length(proxy_cidrs);
		for (size_t i = 0; i < n; i++) {
			J *e = json_object_array_get_idx(proxy_cidrs, i);
			if (!e || !json_object_is_type(e, json_type_string) ||
			    !*json_object_get_string(e))
				continue;
			et_header(&b, "[[proxy_network]]");
			sb_add(&b, "cidr = ");
			sb_toml_str(&b, json_object_get_string(e));
			sb_add(&b, "\n");
		}
	}
	if (portal && ((portal_cidr && *portal_cidr) || (portal_listen && *portal_listen))) {
		et_header(&b, "[vpn_portal_config]");
		if (portal_cidr && *portal_cidr) {
			sb_add(&b, "client_cidr = ");
			sb_toml_str(&b, portal_cidr);
			sb_add(&b, "\n");
		}
		if (portal_listen && *portal_listen) {
			sb_add(&b, "wireguard_listen = ");
			sb_toml_str(&b, portal_listen);
			sb_add(&b, "\n");
		}
	}
	return b.p; /* 缓冲指针即返回值，调用方 free */
}

/* doc 中已有 ACL 组密钥（name → secret 明文映射表），用于占位沿用 */
static J *et_declares_map(J *doc)
{
	J *map = json_object_new_object();
	J *v1 = et_doc_acl_v1(doc);
	J *declares = jget(jget(v1, "group"), "declares");
	if (declares && json_object_is_type(declares, json_type_array)) {
		size_t n = json_object_array_length(declares);
		for (size_t i = 0; i < n; i++) {
			J *d = json_object_array_get_idx(declares, i);
			const char *name = jstr(d, "group_name");
			const char *secret = jstr(d, "group_secret");
			if (name && *name && secret && *secret)
				jstring(map, name, secret);
		}
	}
	return map;
}

/* doc 中已有网络密钥（明文），缺失返回 NULL */
static char *et_existing_secret(J *doc)
{
	const char *sec = jstr(et_doc_ni(doc), "network_secret");
	return sec && *sec ? strdup(sec) : NULL;
}

/* 保存配置：隐私字段解密（占位沿用旧值）→ 校验 → 整体重生成 → 落盘 →
 * 进程运行中则重启应用 */
static J *easytier_save(J *args)
{
	J *ret = NULL;
	J *doc = et_doc();
	J *peers = NULL, *listeners = NULL, *mapped = NULL, *exit_nodes = NULL;
	J *proxy_cidrs = NULL, *routes = NULL, *port_rows = NULL, *groups = NULL;
	J *joined = NULL, *declares_map = NULL;
	char *normalized_old = NULL;
	char *name = NULL, *secret = NULL, *hostname = NULL, *ipv4 = NULL;
	char *socks5 = NULL, *portal_cidr = NULL, *portal_listen = NULL;

	/* 网络名称：必填；含 * 的占位值沿用旧名称 */
	{
		char *raw = et_arg_str(args, "network_name");
		if (!*raw || strchr(raw, '*')) {
			const char *old = jstr(et_doc_ni(doc), "network_name");
			name = old ? strdup(old) : NULL;
		} else {
			name = et_resolve_input(raw);
		}
		free(raw);
	}
	if (!name || !*name) {
		ret = et_fail("网络名称为必填项");
		goto out;
	}
	/* 网络密钥：必填；空或含 * 沿用旧密钥 */
	{
		char *raw = et_arg_str(args, "network_secret");
		if (!*raw || strchr(raw, '*'))
			secret = et_existing_secret(doc);
		else
			secret = et_resolve_input(raw);
		free(raw);
	}
	if (!secret || !*secret) {
		ret = et_fail("网络密码为必填项");
		goto out;
	}
	hostname = et_arg_str(args, "hostname");
	{
		J *v = jget(args, "dhcp");
		bool dhcp = v && json_object_is_type(v, json_type_boolean)
				? json_object_get_boolean(v)
				: false;
		ipv4 = et_arg_str(args, "ipv4");
		if (!dhcp) {
			if (!*ipv4) {
				ret = et_fail("未启用 DHCP 时必须填写虚拟 IPv4 地址");
				goto out;
			}
			if (!valid_cidr(ipv4)) {
				ret = et_fail("IPv4 地址不合法：%s", ipv4);
				goto out;
			}
		}
		peers = et_arg_str_array(args, "peers");
		listeners = et_arg_str_array(args, "listeners");
		mapped = et_arg_str_array(args, "mapped_listeners");
		exit_nodes = et_arg_str_array(args, "exit_nodes");
		proxy_cidrs = et_arg_str_array(args, "proxy_network");
		routes = et_arg_str_array(args, "routes");
		socks5 = et_arg_str(args, "socks5_proxy");
		{
			char *err = NULL;
			for (size_t i = 0; i < json_object_array_length(exit_nodes); i++) {
				const char *s =
					json_object_get_string(json_object_array_get_idx(exit_nodes, i));
				if (!valid_ipv4(s)) {
					err = strdup(s);
					break;
				}
			}
			if (err) {
				ret = et_fail("出口节点地址不合法：%s", err);
				free(err);
				goto out;
			}
			for (size_t i = 0; i < json_object_array_length(proxy_cidrs); i++) {
				const char *s =
					json_object_get_string(json_object_array_get_idx(proxy_cidrs, i));
				if (!valid_cidr(s)) {
					err = strdup(s);
					break;
				}
			}
			if (err) {
				ret = et_fail("子网代理 CIDR IPv4 地址不合法：%s", err);
				free(err);
				goto out;
			}
			for (size_t i = 0; i < json_object_array_length(routes); i++) {
				const char *s =
					json_object_get_string(json_object_array_get_idx(routes, i));
				if (!valid_cidr(s)) {
					err = strdup(s);
					break;
				}
			}
			if (err) {
				ret = et_fail("自定义路由 IPv4 地址不合法：%s", err);
				free(err);
				goto out;
			}
		}
		if (*socks5) {
			const char *prefix = "socks5://";
			if (strncmp(socks5, prefix, strlen(prefix)) ||
			    !valid_addr_port(socks5 + strlen(prefix))) {
				ret = et_fail("socks5_proxy 格式不正确：%s", socks5);
				goto out;
			}
		}
	}
	{
		/* VPN Portal：两字段全空视为关闭 */
		J *vpc = jget(args, "vpn_portal_config");
		if (vpc && json_object_is_type(vpc, json_type_object)) {
			portal_cidr = et_arg_str(vpc, "client_cidr");
			portal_listen = et_arg_str(vpc, "wireguard_listen");
		} else {
			portal_cidr = strdup("");
			portal_listen = strdup("");
		}
		if ((*portal_cidr && !valid_cidr(portal_cidr)) ||
		    (*portal_listen && !valid_addr_port(portal_listen))) {
			ret = et_fail("VPN Portal 配置不正确（客户端地址段需为 CIDR，"
				      "监听需为 addr:port）");
			goto out;
		}
	}
	{
		/* 端口转发：全空行丢弃，其余逐行校验 */
		J *in = jget(args, "port_forwards");
		if (in && json_object_is_type(in, json_type_array)) {
			size_t n = json_object_array_length(in);
			for (size_t i = 0; i < n; i++) {
				J *pf = json_object_array_get_idx(in, i);
				char *bind = et_arg_str(pf, "bind_addr");
				char *dst = et_arg_str(pf, "dst_addr");
				const char *proto = jstr(pf, "proto");
				if (!*bind && !*dst) {
					free(bind);
					free(dst);
					continue;
				}
				if ((proto && *proto && strcmp(proto, "tcp") &&
				     strcmp(proto, "udp")) ||
				    !valid_addr_port(bind) || !valid_addr_port(dst)) {
					ret = et_fail("端口转发配置不正确：proto 仅支持 "
						      "tcp/udp，绑定/目标需为 addr:port");
					free(bind);
					free(dst);
					goto out;
				}
				J *row = json_object_new_object();
				jstring(row, "proto",
					proto && *proto ? proto : "tcp");
				jstring(row, "bind_addr", bind);
				jstring(row, "dst_addr", dst);
				json_object_array_add(port_rows ? port_rows :
								   (port_rows = json_object_new_array()),
						      row);
				free(bind);
				free(dst);
			}
		}
		if (!port_rows)
			port_rows = json_object_new_array();
	}
	{
		/* 功能开关附加字段校验 */
		J *flags = jget(args, "flags");
		char *dev = flags ? et_arg_str(flags, "dev_name") : strdup("");
		for (const char *p = dev; *p; p++) {
			if (isspace((unsigned char)*p)) {
				ret = et_fail("TUN 接口名称不能包含空白字符：%s", dev);
				free(dev);
				goto out;
			}
		}
		char *mtu = flags ? et_arg_str(flags, "mtu") : strdup("");
		if (*mtu) {
			for (const char *p = mtu; *p; p++) {
				if (!isdigit((unsigned char)*p)) {
					ret = et_fail("TUN 接口 MTU 必须为纯数字：%s", mtu);
					free(dev);
					free(mtu);
					goto out;
				}
			}
			long v = strtol(mtu, NULL, 10);
			if (v < 400 || v > 1380) {
				ret = et_fail("TUN 接口 MTU 取值范围为 400-1380：%s", mtu);
				free(dev);
				free(mtu);
				goto out;
			}
		}
		char *rx = flags ? et_arg_str(flags, "instance_recv_bps_limit") : strdup("");
		for (const char *p = rx; *p; p++) {
			if (!isdigit((unsigned char)*p)) {
				ret = et_fail("实例接收限速必须为纯数字（bps）：%s", rx);
				free(dev);
				free(mtu);
				free(rx);
				goto out;
			}
		}
		free(dev);
		free(mtu);
		free(rx);
	}
	{
		/* ACL：chains 原样透传；组密钥占位沿用/解密；joined 归一化 */
		J *acl = jget(args, "acl");
		declares_map = et_declares_map(doc);
		groups = json_object_new_array();
		joined = et_arg_str_array(acl, "joined");
		J *groups_in = jget(acl, "groups");
		if (groups_in && json_object_is_type(groups_in, json_type_array)) {
			size_t n = json_object_array_length(groups_in);
			for (size_t i = 0; i < n; i++) {
				J *g = json_object_array_get_idx(groups_in, i);
				char *gname = et_arg_str(g, "group_name");
				if (!*gname) {
					free(gname);
					continue;
				}
				char *raw = et_arg_str(g, "group_secret");
				char *sec = NULL;
				if (!*raw || strchr(raw, '*')) {
					const char *old = jstr(declares_map, gname);
					sec = old ? strdup(old) : NULL;
				} else {
					sec = et_resolve_input(raw);
				}
				free(raw);
				if (!sec || !*sec) {
					ret = et_fail("组密钥为必填项：%s", gname);
					free(gname);
					free(sec);
					goto out;
				}
				J *row = json_object_new_object();
				jstring(row, "group_name", gname);
				jstring(row, "group_secret", sec);
				json_object_array_add(groups, row);
				free(gname);
				free(sec);
			}
		}
	}
	{
		/* 生成 → 内容实际变化才落盘 → 运行中则重启应用 */
		J *flags_in = jget(args, "flags");
		J *acl = jget(args, "acl");
		J *chains = jget(acl, "chains");
		char *generated = et_generate(
			jget(args, "dhcp") &&
				json_object_is_type(jget(args, "dhcp"), json_type_boolean)
			    ? json_object_get_boolean(jget(args, "dhcp"))
			    : false,
			hostname, ipv4,
			jget(args, "ipv6_public_addr_auto") &&
				json_object_is_type(jget(args, "ipv6_public_addr_auto"),
						    json_type_boolean)
			    ? json_object_get_boolean(jget(args, "ipv6_public_addr_auto"))
			    : false,
			name, secret, peers, listeners, mapped, exit_nodes, socks5,
			proxy_cidrs, routes, true, portal_cidr, portal_listen,
			port_rows, flags_in, chains, groups, joined);
		if (!generated) {
			ret = et_fail("配置生成失败");
			goto out;
		}
		char *old_text = read_file(ET_CONFIG, 262144);
		if (old_text)
			normalized_old = et_normalize_text(old_text);
		else
			normalized_old = strdup("");
		char *normalized_new = et_normalize_text(generated);
		bool changed = !normalized_old || !normalized_new ||
			       strcmp(normalized_old, normalized_new);
		free(normalized_old);
		free(normalized_new);
		free(old_text);
		if (changed) {
			mkdir(ET_HOME, 0755);
			int fd = open(ET_CONFIG, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC,
				      0644);
			if (fd < 0) {
				free(generated);
				ret = et_fail("无法写入配置文件 %s", ET_CONFIG);
				goto out;
			}
			size_t len = strlen(generated);
			ssize_t written = 0;
			while (written < (ssize_t)len) {
				ssize_t w = write(fd, generated + written, len - written);
				if (w < 0 && errno == EINTR)
					continue;
				if (w <= 0)
					break;
				written += w;
			}
			close(fd);
			if (written != (ssize_t)len) {
				free(generated);
				ret = et_fail("配置文件写入不完整");
				goto out;
			}
		}
		free(generated);
		const char *message = "EasyTier 配置保存成功";
		if (changed && et_running_pid() > 0) {
			message = system(ET_INIT " restart") != -1
					  ? "EasyTier 配置保存成功，程序已应用新的配置启动"
					  : "EasyTier 配置保存成功，但重启失败：重启命令执行失败";
			et_ensure_zone();
		}
		ret = json_object_new_object();
		jboolean(ret, "accepted", true);
		jstring(ret, "message", message);
	}

out:
	json_object_put(doc);
	json_object_put(peers);
	json_object_put(listeners);
	json_object_put(mapped);
	json_object_put(exit_nodes);
	json_object_put(proxy_cidrs);
	json_object_put(routes);
	json_object_put(port_rows);
	json_object_put(groups);
	json_object_put(joined);
	json_object_put(declares_map);
	free(name);
	free(secret);
	free(hostname);
	free(ipv4);
	free(socks5);
	free(portal_cidr);
	free(portal_listen);
	return ret;
}

/* 配置文件导入：官方配置助手等外部工具导出的整份 YAML 配置直写
 * ET_CONFIG（明文落盘，与 easytier_save 生成的文件同权）。归一化对比
 * 内容无变化则不落盘不重启；有变化且进程运行中则重启应用。外部配置
 * 结构不受控，仅校验非空/大小上限/控制字符，语法合法性由
 * easytier-core 自行裁决（非法配置会导致启动失败，见 status 页） */
static J *easytier_import(J *args)
{
	const char *config = jstr(args, "config");
	if (!config || !*config)
		return et_fail("配置内容为空");
	size_t len = strlen(config);
	/* ubus 单次调用上限 64KB，取 60KB 给 JSON 转义与元数据留余量 */
	if (len > 61440)
		return et_fail("配置文件过大（超过 60KB，受 ubus 单次调用上限约束）");
	for (size_t i = 0; i < len; i++) {
		unsigned char ch = (unsigned char)config[i];
		if (ch < 0x20 && ch != '\t' && ch != '\r' && ch != '\n')
			return et_fail("配置内容包含非法控制字符");
	}
	char *old_text = read_file(ET_CONFIG, 262144);
	char *normalized_old = old_text ? et_normalize_text(old_text) : strdup("");
	free(old_text);
	char *normalized_new = et_normalize_text(config);
	bool changed = !normalized_old || !normalized_new ||
		       strcmp(normalized_old, normalized_new);
	free(normalized_old);
	free(normalized_new);
	const char *message = "EasyTier 配置导入成功，内容未变化";
	if (changed) {
		mkdir(ET_HOME, 0755);
		int fd = open(ET_CONFIG, O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC,
			      0644);
		if (fd < 0)
			return et_fail("无法写入配置文件 %s", ET_CONFIG);
		size_t written = 0;
		while (written < len) {
			ssize_t w = write(fd, config + written, len - written);
			if (w < 0 && errno == EINTR)
				continue;
			if (w <= 0)
				break;
			written += (size_t)w;
		}
		close(fd);
		if (written != len)
			return et_fail("配置文件写入不完整");
		if (et_running_pid() > 0) {
			message = system(ET_INIT " restart") != -1
					  ? "EasyTier 配置导入成功，程序已应用新的配置启动"
					  : "EasyTier 配置导入成功，但重启失败：重启命令执行失败";
			et_ensure_zone();
		} else {
			message = "EasyTier 配置导入成功";
		}
	}
	J *out = json_object_new_object();
	jboolean(out, "accepted", true);
	jstring(out, "message", message);
	return out;
}

/* 明文查询：网络名称/网络密钥/各 ACL 组密钥均以 v1 信封返回（空值原样空串） */
static J *easytier_reveal(void)
{
	J *doc = et_doc();
	J *out = json_object_new_object();
	{
		const char *name = jstr(et_doc_ni(doc), "network_name");
		if (name && *name) {
			char *cipher = vpn_seal(name);
			jstring(out, "network_name", cipher);
			free(cipher);
		} else {
			jstring(out, "network_name", "");
		}
	}
	{
		char *secret = et_existing_secret(doc);
		if (secret && *secret) {
			char *cipher = vpn_seal(secret);
			jstring(out, "network_secret", cipher);
			free(cipher);
		} else {
			jstring(out, "network_secret", "");
		}
		free(secret);
	}
	{
		J *map = json_object_new_object();
		J *v1 = et_doc_acl_v1(doc);
		J *declares = jget(jget(v1, "group"), "declares");
		if (declares && json_object_is_type(declares, json_type_array)) {
			size_t n = json_object_array_length(declares);
			for (size_t i = 0; i < n; i++) {
				J *d = json_object_array_get_idx(declares, i);
				const char *name = jstr(d, "group_name");
				const char *secret = jstr(d, "group_secret");
				if (!name || !*name || !secret || !*secret)
					continue;
				char *cipher = vpn_seal(secret);
				if (cipher) {
					jstring(map, name, cipher);
					free(cipher);
				}
			}
		}
		json_object_object_add(out, "group_secrets", map);
	}
	json_object_put(doc);
	return out;
}

/* 随机网络名称：32 位十六进制（openssl rand -hex 16 等价），v1 信封返回 */
static J *easytier_random_name(void)
{
	unsigned char raw[16];
	char hex[33];
	if (RAND_bytes(raw, sizeof(raw)) != 1)
		return NULL;
	hex_text(raw, sizeof(raw), hex);
	memset(raw, 0, sizeof(raw));
	char *cipher = vpn_seal(hex);
	if (!cipher)
		return NULL;
	J *out = json_object_new_object();
	jstring(out, "name", cipher);
	free(cipher);
	return out;
}

/* 随机网络密钥：与 openssl rand -base64 32 | tr -dc 'A-Za-z0-9' 同构——
 * 32 字节随机数先 base64（44 字符），再仅保留字母数字（+ / = 剔除后
 * 长度 ~33 随机浮动，与 react 后端 easytier.rs 的 shell 管道一致），
 * v1 信封返回 */
static J *easytier_random_secret(void)
{
	unsigned char raw[32];
	char b64[45];
	char out[45];
	size_t n = 0;
	if (RAND_bytes(raw, sizeof(raw)) != 1)
		return NULL;
	EVP_EncodeBlock((unsigned char *)b64, raw, (int)sizeof(raw));
	memset(raw, 0, sizeof(raw));
	for (size_t i = 0; b64[i]; i++)
		if (isalnum((unsigned char)b64[i]))
			out[n++] = b64[i];
	memset(b64, 0, sizeof(b64));
	out[n] = 0;
	char *cipher = vpn_seal(out);
	memset(out, 0, sizeof(out));
	if (!cipher)
		return NULL;
	J *ret = json_object_new_object();
	jstring(ret, "secret", cipher);
	free(cipher);
	return ret;
}

static J *dispatch(const char *method, J *args)
{
	J *methods = parse_json_len(method_description, strlen(method_description));
	J *schema = jget(methods, method);
	bool valid = schema && json_object_is_type(args, json_type_object) &&
		     (size_t)json_object_object_length(schema) ==
			     (size_t)json_object_object_length(args);
	if (valid) {
		json_object_object_foreach(schema, key, value)
		{
			(void)value;
			J *entry;
			if (!json_object_object_get_ex(args, key, &entry))
				valid = false;
		}
	}
	json_object_put(methods);
	if (!valid) {
		errorf("Unknown method or fields");
		return NULL;
	}
	if (!strcmp(method, "zerotier_status"))
		return zerotier_status();
	if (!strcmp(method, "zerotier_switch"))
		return zerotier_switch(args);
	if (!strcmp(method, "zerotier_config"))
		return zerotier_config();
	if (!strcmp(method, "zerotier_save"))
		return zerotier_save(args);
	if (!strcmp(method, "zerotier_reveal"))
		return zerotier_reveal();
	if (!strcmp(method, "zerotier_info"))
		return zerotier_info();
	if (!strcmp(method, "easytier_status"))
		return easytier_status();
	if (!strcmp(method, "easytier_switch"))
		return easytier_switch(args);
	if (!strcmp(method, "easytier_config"))
		return easytier_config();
	if (!strcmp(method, "easytier_save"))
		return easytier_save(args);
	if (!strcmp(method, "easytier_import"))
		return easytier_import(args);
	if (!strcmp(method, "easytier_reveal"))
		return easytier_reveal();
	if (!strcmp(method, "easytier_random_name"))
		return easytier_random_name();
	if (!strcmp(method, "easytier_random_secret"))
		return easytier_random_secret();
	return NULL;
}

int main(int argc, char **argv)
{
	signal(SIGPIPE, SIG_IGN);
	if (argc == 2 && !strcmp(argv[1], "list")) {
		puts(method_description);
		return 0;
	}
	if (argc != 3 || strcmp(argv[1], "call"))
		return 2;
	/* easytier_save 携带 ACL 规则链等大载荷，缓冲需远大于普通 RPC 入参 */
	static char input[262145];
	size_t n = fread(input, 1, sizeof(input), stdin);
	J *args = NULL, *result = NULL;
	if (n > 262144)
		errorf("Request too large");
	else if (ferror(stdin))
		errorf("Request read failed");
	else {
		args = parse_json_len(n ? input : "{}", n ? n : 2);
		if (!args && !vpn_error[0])
			errorf("Invalid JSON request");
		if (args) {
			if (!json_object_is_type(args, json_type_object))
				errorf("Expected object");
			else {
				J *session = NULL;
				bool has = json_object_object_get_ex(args,
								     "ubus_rpc_session",
								     &session);
				if (has && !hex_string(jstr(args, "ubus_rpc_session"), 32))
					errorf("Invalid RPC session metadata");
				else {
					if (has)
						json_object_object_del(args,
								       "ubus_rpc_session");
					result = dispatch(argv[2], args);
				}
			}
		}
	}
	if (!result)
		result = rejected(vpn_error[0] ? vpn_error : "Internal error");
	puts(json_object_to_json_string_ext(result, JSON_C_TO_STRING_PLAIN |
							JSON_C_TO_STRING_NOSLASHESCAPE));
	json_object_put(result);
	json_object_put(args);
	return 0;
}
