/* SPDX-License-Identifier: GPL-2.0-only */
#include "cellular.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

bool radio_enabled(struct controller *c)
{
	return !text_equal(str(c->config, "radio_enabled"), "0");
}

int radio_state(struct controller *c)
{
	J *row = controller_query(c, "AT+CFUN?", 10, "+CFUN:");
	if (!row)
		return -1;
	int64_t state = -1;
	bool valid =
	    json_object_array_length(row) == 1 &&
	    integer_text(json_object_get_string(json_object_array_get_idx(row, 0)), 0, 4, &state) &&
	    (state == 0 || state == 1 || state == 4);
	json_object_put(row);
	if (!valid)
		return errorf(CELL_INVALID, "Unsupported CFUN state");
	integer(c->status, "cfun", state);
	return (int)state;
}

int radio_command(struct controller *c, const char *wire, double timeout)
{
	char *raw = controller_at(c, wire, timeout);
	if (!raw)
		return -1;
	free(raw);
	return 0;
}

int radio_restore(struct controller *c, bool enabled, bool wanted)
{
	c->restore_radio = enabled && radio_enabled(c);
	c->restore_data = wanted;
	c->radio_restore_pending = true;
	if (c->transport.poisoned)
		return errorf(CELL_UNCERTAIN, "Radio restoration awaits AT recovery");
	int state = radio_state(c);
	if (state < 0)
		return -1;
	if (c->restore_radio) {
		if (controller_radio_on(c) < 0)
			return -1;
	} else if (state == 1) {
		if (radio_command(c, "AT+SFUN=5", 50) < 0)
			return -1;
		state = radio_state(c);
		if (state < 0)
			return -1;
		if (state == 1)
			return errorf(CELL_MODEM, "Radio-off readback mismatch");
	}
	c->want_data = c->restore_data;
	c->radio_restore_pending = false;
	return controller_publish(c);
}

int radio_begin(struct controller *c, struct radio_change *change)
{
	memset(change, 0, sizeof(*change));
	int state = radio_state(c);
	if (state < 0)
		return -1;
	change->active = true;
	change->enabled = state == 1 && radio_enabled(c);
	change->wanted = c->want_data;
	c->want_data = false;
	/* 先 SFUN=5 关射频（飞行模式），再 controller_disconnect 收尾。
	 * 顺序不能反：controller_disconnect() 在 AT+CGACT? 读回 active>0 时
	 * 会发 AT+CGACT=0,1，超时只有 50s。2026-12-17 真机复现：SA-only、
	 * n41 RSRP -108 dBm 时该命令超时（日志 "at-uncertain: AT response
	 * timed out; no command replay (AT+CGACT=0,1)"，操作进入 uncertain），
	 * 后续 radio/at_debug 全部 busy，数据也起不来，只能重启恢复。
	 * 先 SFUN=5 让模组自己拆掉 PDP，切模式流程里 AT+CGACT? 读回 0，
	 * 就不会再发 CGACT=0,1。advanced.c 的注释也一直写的是
	 * "radio_begin() 的第一件事是 AT+SFUN=5"。 */
	if (state == 1 && radio_command(c, "AT+SFUN=5", 50) < 0)
		return -1;
	J *result = controller_disconnect(c, false);
	if (!result)
		return -1;
	json_object_put(result);
	state = radio_state(c);
	if (state < 0)
		return -1;
	return state != 1 ? 0 : errorf(CELL_MODEM, "Radio did not go offline");
}

int radio_end(struct controller *c, struct radio_change *change, bool success)
{
	if (!change->active)
		return success ? 0 : -1;
	char saved[512];
	snprintf(saved, sizeof(saved), "%s", cell_error);
	enum cell_error_kind kind = cell_error_kind;
	int rc = radio_restore(c, change->enabled, change->wanted);
	if (!success) {
		errorf(kind, "%s", saved);
		return -1;
	}
	return rc;
}
