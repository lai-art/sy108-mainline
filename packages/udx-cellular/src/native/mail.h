/* SPDX-License-Identifier: GPL-2.0-only */
#ifndef UDX_CELL_MAIL_H
#define UDX_CELL_MAIL_H
#include "common.h"

/* 邮箱服务（SMTP）：配置存 /etc/config/udx-mail，三个敏感字段（SMTP 用户名、
 * 授权密钥、收件邮箱）以独立密钥 /etc/udx-cellular/mail.key 做 AES-256-GCM
 * 加密落盘，与手机号缓存密钥完全分离。ubus 方法挂在独立对象 udx.mail 上：
 *   mail_status  掩码视图（191****@qq.com / *******）
 *   mail_keyinfo RSA-2048 公钥（前端 WebCrypto 混合加密上传用）
 *   mail_save    保存配置（seal 里是前端加密的三字段明文子集）
 *   mail_test    用表单当前值发测试邮件（不落盘）
 *   mail_reveal  查看明文（临时 AES 密钥加密回传，前端解密即焚）
 *   net_status   外网连通性探测（net-check.c，首页复用） */

J *mail_public(void);
J *mail_keyinfo(void);
J *mail_save(J *args);
J *mail_test(J *args);
J *mail_reveal(J *args);
J *mail_net_status(void);
/* 流量阈值告警（udx-trafficed 越限调用）：args 含 scope/threshold/plan/
 * today{up,down}/month{up,down}，账号配置直读存储 */
J *mail_traffic_alert(J *args);

/* 短信落盘钩子：新短信被接受后异步投递（mail.c 内部自行判断总开关/子开关，
 * 永不阻塞短信主流程）。row 由调用方持有，此处内部克隆。 */
void mail_hook_sms(J *row);
/* 服务停机时由 worker 线程调用：终止发送线程（等待在途任务结束）。 */
void mail_shutdown(void);
#endif
