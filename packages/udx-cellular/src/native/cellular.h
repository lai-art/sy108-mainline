/* SPDX-License-Identifier: GPL-2.0-only */
#ifndef UDX_CELLULAR_H
#define UDX_CELLULAR_H
#include "common.h"
#include <signal.h>
#include <stdatomic.h>
#ifndef CELL_RUN
#define CELL_RUN "/run/udx-cellular"
#endif
#ifndef CELL_STORE
#define CELL_STORE "/etc/udx-cellular"
#endif
#ifndef CELL_BOOT
#define CELL_BOOT "/proc/sys/kernel/random/boot_id"
#endif
#define CELL_TELEMETRY_TASKS 8

struct at_channel {
	char pending[65537];
	size_t used;
	char sms_kind[8];
	unsigned sms_length;
};

struct transport {
	int fd, urc_fd, lock_fd;
	char wwan[32];
	bool session_dead;
	atomic_bool poisoned;
	atomic_bool stopping;
	bool sms_input_pending;
	char boot[37], command[257];
	struct at_channel channel, notifications;
	J *sms_events;
	bool wait_mode;
	J *mode_events;
	double last_log;
	/* 65 KiB scratch line buffer, allocated once. Only the cellular worker
	 * thread calls the transport, so it can be shared by every exchange. */
	char *line;
};

struct controller {
	struct transport transport;
	J *config, *status, *data, *fallback_profile;
	bool fallback_attempted;
	bool want_data, initialized, ims_initialized;
	/* AT+C5GREG=2 只负责「打开 NR 注册状态的上报」，不影响能不能注册 5G。
	 * 它在 initialize() 里被显式容忍失败（模组刚上电时常见），原来失败后
	 * 仍然置 initialized = true，于是整个进程生命周期都不再重试，status 里的
	 * nr_registration 就是永久假值。这里记下未完成状态，由 controller_refresh()
	 * 低频重试，成功后清掉。 */
	bool nr_events_pending;
	double nr_events_last;
	/* 掉线防抖计数：仅在 PDP 仍报告 active 且 SIM READY 时，
	 * 针对瞬时未注册/未附着计数，避免小区重选瞬间误拆连接。 */
	unsigned disconnect_strikes;
	bool radio_restore_pending, restore_radio, restore_data;
	char error[512], sms_instance[33], sms_active_request[33];
	bool background, background_deferred;
	bool (*foreground_pending)(void *);
	void *foreground_context;
	int (*publish_state)(void *, J *);
	int (*retire_network)(void *);
	void *service_context;
	double telemetry_due[CELL_TELEMETRY_TASKS];
	unsigned telemetry_failures[CELL_TELEMETRY_TASKS];
	char telemetry_sim[48];
};

int transport_admit(struct transport *t);
int transport_init(struct transport *t);
int transport_reopen(struct transport *t);
int transport_drain(struct transport *t);
void transport_close(struct transport *t);
char *transport_command(struct transport *t, const char *command, double seconds, const char *pdu,
			bool network_mode);
char *transport_debug_command(struct transport *t, const char *command, double seconds,
			      char **failed_response);
int debug_validate(J *args);
J *debug_execute(struct controller *c, J *args);
int transport_poison(struct transport *t, const char *reason);
int transport_sms_line(struct transport *t, struct at_channel *channel, const char *line);
J *controller_config(void);
int controller_init(struct controller *c);
void controller_destroy(struct controller *c);
int controller_publish(struct controller *c);
J *controller_profile(struct controller *c);
J *controller_execute(struct controller *c, const char *operation, J *args);
int controller_validate(const char *operation, J *args);
J *controller_operations(void);
char *controller_at(struct controller *c, const char *command, double seconds);
J *controller_query(struct controller *c, const char *command, double seconds, const char *prefix);
int controller_set_data(struct controller *c, J *session);
J *controller_disconnect(struct controller *c, bool quiesce);
J *controller_connect(struct controller *c, unsigned wait_seconds);
int controller_refresh(struct controller *c);
int controller_radio_on(struct controller *c);
void controller_invalidate_card(struct controller *c);

struct radio_change {
	bool active, enabled, wanted;
};

bool radio_enabled(struct controller *c);
int radio_state(struct controller *c);
int radio_command(struct controller *c, const char *wire, double timeout);
int radio_restore(struct controller *c, bool enabled, bool wanted);
int radio_begin(struct controller *c, struct radio_change *change);
int radio_end(struct controller *c, struct radio_change *change, bool success);
char *controller_sim(struct controller *c);
J *registration(const char *raw, const char *prefix);
J *parse_pdp(const char *raw, J *profile);
bool apn_matches(const char *requested, const char *actual);
int profile_validate(J *p);
int bearer_active(const char *raw);
J *bearer_default(const char *raw, J *profile);
J *sms_execute(struct controller *c, const char *operation, J *args);
int sms_settings_validate(J *args);
J *sms_configuration(void);
int sms_configure(struct controller *c, J *settings);
J *sms_publish(struct controller *c);
int sms_process_events(struct controller *c);
J *sms_refresh(struct controller *c);
J *sms_inbox(J *rows);
J *receipt_reserve(const char *operation, J *args, J *row, int *result);
int receipt_finish(J *row);
int ims_initialize(struct controller *c);
int ims_refresh(struct controller *c);
J *advanced_execute(struct controller *c, const char *operation, J *args);
int advanced_validate(const char *operation, J *args);
int advanced_set_mode(struct controller *c, const char *mode, J **result);
int advanced_mode_matches(struct controller *c, const char *mode);
int identity_validate(const char *operation, J *args);
J *identity_parse(const char *raw);
J *identity_execute(struct controller *c, const char *operation, J *args);
const char *operator_brand(const char *plmn);
int operator_validate(const char *op, J *args);
J *operator_catalog(struct controller *c);
J *operator_parse_scan(const char *raw);
J *operator_execute(struct controller *c, const char *op, J *args);
int operator_fallback(struct controller *c);
J *apn_execute(struct controller *c, const char *operation, J *args);
int apn_validate(const char *operation, J *args);
int apn_auth_validate(J *args);
J *apn_public_auth(J *config);
int apn_configure(struct controller *c);
J *apn_publish(struct controller *c);
J *apn_direct(struct controller *c, J *args);
J *info_execute(struct controller *c, const char *operation);
char *info_identifier(const char *raw, const char *command, const char *prefix, size_t minimum,
		      size_t maximum, bool hexadecimal);
int info_sim_identity(struct controller *c);
J *info_signal(struct controller *c);
int telemetry_step(struct controller *c);
int telemetry_publish(struct controller *c);
J *decode_cells(const char *raw, const char *rat, bool serving);
J *mode_set_nr(struct controller *c, const char *mode);
int mode_nr_matches(struct controller *c, const char *mode);
J *mode_execute(struct controller *c, const char *operation, J *args);
int mode_validate(const char *operation, J *args);
/* 短信历史重构：分页/统计/接收入库/降级落盘 */
int sms_fallback_store(J *row);
J *sms_page(struct controller *c, J *args);
J *sms_stats(void);
/* 语音通话：URC 钩子 + 呼叫控制（voice.c） */
void voice_hook_line(const char *line);
int voice_init(struct controller *c);
/* 通话音频媒体桥（voice_media.c）：ws 8701 + PCM 桥 + GCM 帧 */
int voice_media_init(void);
void voice_media_bridge_stop(void);
bool voice_call_active(void);
void voice_audio_rearm(void);
void voice_media_rec_trigger(void);
void voice_media_preopen(void);
int voice_media_key(unsigned char key[32]);
void voice_dial_watchdog(struct controller *c);
int voice_validate(const char *name, J *args);
J *voice_execute(struct controller *c, const char *name, J *args);
J *voice_status_load(void);
J *voice_location(J *args);
J *voice_settings_get(void);
J *voice_settings_save(J *args);
J *voice_contacts_get(void);
J *voice_contacts_save(J *args);
J *voice_calllog(void);
J *voice_calllog_clear(J *args);
J *voice_calllog_delete(J *args);
J *voice_recordings_list(void);
J *voice_recording_delete(J *args);
J *voice_recording_read(J *args);
/* 通话自动录音配置（settings.json auto_record/keep/naming）与元数据回写 */
void voice_recording_config(bool *enabled, int *keep, char *fmt, size_t fmt_sz,
			    char *dir, size_t dir_sz, char *number, size_t number_sz);
void voice_recording_commit(const char *name, const char *dir, const char *number,
			    int keep);
J *voice_keyinfo(void);
/* SMTP 转发钩子（mail.c 提供；本构建为 mail_stub.c 空实现） */
void mail_hook_sms(J *row);
#endif
