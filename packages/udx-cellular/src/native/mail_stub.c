/* SPDX-License-Identifier: GPL-2.0-only */
/* mail 子系统未随本构建编译时的空桩：短信照常入库，仅不转发邮件。
 * 完整邮件功能（packages/msmtp + mail.c）为后续批次。 */
#include "mail.h"

void mail_hook_sms(J *row)
{
	(void)row;
}
