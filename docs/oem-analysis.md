# 原厂固件（v3.5.6）、BROM 转储与 host_patches 逆向分析报告

本报告记录对用户提供的三份材料的离线分析（提取与字符串/接口逆向，未在真机执行任何刷写操作），以及对本项目固件可借鉴接口与不可直接移植部分的结论。

## 1. 材料构成

### 1.1 `udx710-full-v3.5.6 (1).rar`（36 MB）

Unisoc 原厂/BSP 刷机包（Yocto Linux + 定制 Project CPE Web 应用）：

- 分区镜像：`system.bin`（24.25 MB，**UBIFS**，LEB 尺寸 126,976 B，共 191 LEB，LZO 压缩）与 `userdata.bin`（15.49 MB，122 LEB，UBIFS+LZO）。无 UBI `UBI#` EC 头，是可直接按 LEB 读取的 UBIFS 逻辑卷数据。本报告通过自写 Python UBIFS 节点扫描 + LZO1X 解压器完整提取（system 1,594 文件、userdata 1,322 文件，解压失败数为 0）。
- 刷机工具：`fdl1`、`fdl2`（Unisoc 下载加载器，FDL1 加载地址 `0x28007000`）、`spd_dump`（Windows 与 Linux 版）、`custom_exec_no_verify_3f28.bin`（136 字节，加载到 `0x3f28` 的刷机期数据结构，含 `0x20004f90`/`0x20008124` 等 BootROM/SRAM 地址指针，属 BROM 刷机阶段验签绕过材料，非 Linux 运行态程序）。
- 脚本与说明：
  - `install.bat`：`spd_dump --wait 600 skip_confirm 1 exec_addr 0x3f28 fdl fdl1 0x28007000 fdl fdl2 0x9efffe00 exec w system system.bin w userdata userdata.bin reset`；提示刷完后访问 `192.168.66.1`。
  - `重置usb模式/re_usb.bat`（作者署名 Voodoo）：用 ADB 把 `1`（CDC-NCM）/ `2`（CDC-ECM）/ `3`（RNDIS）写入 `/mnt/data/mode.cfg`（永久）或 `/mnt/data/mode_tmp.cfg`（临时），再 `adb shell /sbin/reboot`。
- 挂载布局（`etc/fstab`）：`userdata` UBIFS 挂在 `/mnt/userdata`，再 bind 到 `/mnt/data`、`/home`、`/var`；`prodnv` → `/etc/productinfo`，`m_data`/`m_webui` 等独立 UBIFS 卷。
- 基础系统组件：BusyBox、opkg、ofono、connman、dbus、sprdrild、mbim-daemon、adbd、engpc/atrouter、mosquitto。
- 定制增强（来自 Project CPE，`github.com/1orz/project-cpe`，版本 `3.5.6` / 提交 `17d9362`）：
  - `/home/root/udx710`：Rust 静态编译（axum 0.8 + tokio + zbus），外层 UPX 压缩（2.66 MB → 7.55 MB）。离线脱壳后得到完整 HTTP 路由与字符串。
  - `/home/root/www/`：React + MUI 前端，含 `ATConsole`、`Configuration`、`DeviceInfo`、`InitScript`、`Network`、`OtaUpdate`、`Phone`、`SMS`、`Terminal` 等页面。
  - `/home/root/loader.sh`：启动 `ttyd`（7681 端口，`-W` 可写 shell）与 `udx710 -p 80`，并把 `/home/root/init.sh` 作为开机脚本钩子。

### 1.2 `UDX710_BROM_MemDump.bin`（66,560 字节）

BootROM/下载器代码片段内存转储：开头为 32 个 `mov x0,#0..7`（`00 00 80 d2`…）的向量表风格入口，含 `SPRD3` 标识、OpenSSL `SHA256 block transform for ARMv8`、`DATE:2017-05-08`，以及大量 `USB30_PHY_TUN - 0xE416_0298/0xE416_2298` 等 USB 3.0 PHY 寄存器地址调试字符串（`0xE416_02A0/02A4/02A8/02B0/00E8/00EC/02B4/02B8/0038/8000…815C/8244/808C–8094`）。

结论：它属于 BootROM/底层加载阶段的 USB PHY 调试材料，**没有 Linux 用户态服务接口可直接移植**；仅在排查 USB3 PHY/链路问题时可作寄存器调试参考，不建议盲写 PHY 寄存器。

### 1.3 `host_patches (1).zip`（77 KB）

包含：
- `0001-wifi-host.patch` 与 `0002-ncm-gadget.patch`：一对互逆补丁，用于在“USB Host Wi-Fi 固件（host-only + rtw88/mt76）”与“NCM gadget 固件”之间切换；将 Recovery 也改成 host-only USB Wi-Fi。
- `sy108-mainline-0266f72-code.patch`（20.7 KB）与 `sy108-mainline-0266f72-complete.patch`（218 KB，38 个新增文件，含大量实验记录文档）。

有价值的实测结论：
- **USB2 Host 下行瓶颈**：Wi-Fi AP 经 USB2（VIA `2109:2817` Hub）实测下行约 182–190 Mbps、上行约 261–280 Mbps；`usbmon` 显示 Bulk OUT URB 平均完成延迟约 11.36 ms、在途约 85 个、错误为 0；直插根口测试同样约 17 MB/s。结论为底层 DWC3/xHCI host OUT 或 Hub 硬件完成能力限制，**软件调参无法变成 30–40 MB/s**。
- **IRQ 绑核反效果**：把 `xhci-hcd` IRQ 绑到 CPU1（`smp_affinity_list=1`）后，Wi-Fi 下行从 ~185 Mbps 掉到 ~152 Mbps 甚至瞬断，恢复 `0-1` 后恢复。因此 OEM `/api/perf-tune` 的“xhci IRQ 绑 CPU1”不建议照搬。
- **PAMU3 不支持 Host DMA**：`dwc3_pamu3_attach()` 要求 gadget/peripheral，PAM 端点固定 EP2 OUT/EP3 IN 且硬编码 `SIPA_EP_USB`；Host 模式只能走 CPU/xHCI。
- **SIPA flowtable 限制**：`wwan0` 可加入 `flags offload` flowtable，但 `br-usb` 加入时报 `Not supported`，SIPA 硬件流不能卸载到普通 USB 桥口。
- 代码 diff 中有 NV payload 大小与 `trial_pending` 的改动：经核对本项目源码，`nv_vendor_payload_size()` 与 `nv_vendor_backend.c` 已支持按头部长度解析并按 7MB/9MB 布局读写，`trial_pending` 的 `!= 0` 仅为等价布尔写法，故不采纳这些旧实验 diff。

## 2. 逆向出的可用接口清单

### 2.1 USB 模式文件与脚本接口

- 配置文件：
  - `/mnt/data/mode.cfg`：持久 USB 模式（`1`=NCM、`2`=ECM、`3`=RNDIS）。
  - `/mnt/data/mode_tmp.cfg`：临时 USB 模式，优先级高于 `mode.cfg`，应用后删除。
  - `/mnt/data/mode`：`PRJ_SRT880.sh` 运行时写入的当前模式标记。
  - `/mnt/data/usbenum.ini`：`virtualcn` 扩展模式 0–13（0-rndis, 1-ecm, 2-ncm, 3-mbim, 4-8*AT, 5..8-1*ecm..4*ecm, 9..12-1*ncm..4*ncm, 13-test），由原厂 `usbenum` 机制使用。
- 命令行：`/usr/bin/switch_usb temp|const <1..8>`；内部调用 `/usr/bin/PRJ_SRT880.sh`（后台执行，免重启重建 configfs gadget）。
- `PRJ_SRT880.sh` 支持的 mode 编号（VID:PID 与组合形态）：

| 值 | 协议 | VID:PID | 形态 | PAMU3 |
|---|---|---|---|---|
| 1 | NCM | `0x1782:0x4040` | 复合（NCM+gser/vser+ADB） | `NCM` |
| 2 | ECM | `0x1782:0x4039` | 复合 | 不设置 |
| 3 | RNDIS | `0x1782:0x4038` | 复合 | `RNDIS` |
| 4 | NCM | `0x3426:0x2999` | 纯 NCM 单网卡 | `NCM` |
| 5 | ECM | `0x2dee:0x4d2c` | 纯 ECM 单网卡 | 不设置 |
| 6 | RNDIS | `0x2dee:0x4d42` | 纯 RNDIS 单网卡 | `RNDIS` |
| 7 | MBIM | `0x2dee:0x4d2b` | 纯 MBIM 单网卡 | `MBIM` |
| 8 | NCM | `0x3426:0x2999` | 复合 | `NCM` |

- PAMU3 接口（OEM）：`/sys/devices/platform/soc/soc:ipa/2b300000.pamu3/pamu3_protocol` 与 `max_dl_pkts=7`。**本项目使用自有 configfs 属性 `functions/ncm.usb0/pamu3` 与 `rndis.usb0/pamu3`（见 `gadget.sh`），不直接照搬 OEM 的 `pamu3_protocol` 节点写法。**

### 2.2 Project CPE HTTP API（监听端口 80，前缀 `/api`，JSON 包装 `{status, data, message}`）

- 状态/设备：`GET /api/device`、`GET /api/device/imeisv`、`GET /api/sim`、`GET /api/sim/slot`、`POST /api/sim/slot/switch`（`{slot}`，AT 为 `AT+SPCONFIGSIMSLOT=<n>`，查询 `AT+SPCONFIGSIMSLOT?`）、`GET /api/sim` 等。
- 网络：`/api/network`、`/api/network/interfaces`、`/api/network/signal-strength`、`/api/network/nitz`（网络时间 NITZ）、`/api/network/operators`、`/api/network/operators/scan`、`POST /api/network/register-manual`、`POST /api/network/register-auto`、`GET /api/cells`、`GET /api/location/cell-info`（蜂窝小区定位，后端调用 OpenCellID 外部服务）、`/api/data`（`{active}`）、`/api/roaming`（`{allowed}`）、`/api/airplane-mode`（`{enabled}`，AT 包含 `AT+SFUN=4`）、`/api/radio-mode`（`4G/5G Auto` / `4G LTE Only` / `5G NR Only`）。
- 小区/QoS/频段：`/api/qos`（AT 使用 `AT+CGEQOSRDP` 查询 bearer QoS）、`/api/band-lock`、`/api/cell-lock`、`POST /api/cell-lock/unlock-all`。
- 通话与 IMS：`/api/calls`、`POST /api/call/dial`、`POST /api/call/hangup`、`POST /api/call/hangup-all`、`POST /api/call/answer`、`/api/call/forwarding`（无应答/忙/不可及/无条件）、`/api/call/settings`（CLIR/来电显示/呼叫等待等）、`/api/call/volume`（扬声器/麦克风音量、静音）、`/api/call/history`（`limit`/`offset`，`DELETE /api/call/history/{id}`，`POST /api/call/history/clear`）、`/api/ims/status`、`/api/voicemail/status`（留言数/留言箱号码，来自 ofono `MessageWaiting`）。
- USB：`GET /api/usb-mode` → `{current_mode, permanent_mode, temporary_mode}`；`POST /api/usb-mode` `{mode:1|2|3, permanent:bool}` 写 `mode.cfg`/`mode_tmp.cfg` 并提示重启生效。注意：前端还有 `POST /api/usb-advance` `{mode}`（标称“热切换立即生效”），但在本版 `udx710` 二进制路由表中**未找到该路由**，属于前端存在而后端未实现的接口。
- 系统/工具：`POST /api/at` `{cmd}` 返回原始文本；`/api/stats`、`/api/stats/cpu`；`/api/connectivity`（ping `223.5.5.5` / `2400:3200::1`）；`POST /api/system/reboot` `{delay_seconds}`；`/api/health`；`GET/POST /api/perf-tune` `{enabled}`（xhci IRQ 绑核 + `rps_sock_flow_entries=32768` + `rps_cpus`）。
- 通知推送：`/api/webhook/config`、`POST /api/webhook/test`（HMAC 签名头 `X-Webhook-Signature`）；`/api/sms-push/config`、`POST /api/sms-push/test`（provider：`serverchan`、`pushdeer`、`bark`、`ntfy`、`pushplus`、`webhook`；字段含 `enabled`、`forward_sms`、`forward_calls`、`server_url`、`credential`、`topic`、`title_template`、`body_template`、`headers`、`secret`）。
- 心跳与动态刷新：`/api/refresh/config`（`{interval_ms}`）、`/api/refresh/heartbeat`（前端在线心跳；后端有 `watchdog_active_interval_ms`、`watchdog_idle_interval_ms`、`heartbeat_timeout_ms` 字段，按前端是否在线调整状态拉取间隔）。
- 开机脚本与 OTA：`/api/init-script`（`{script}` 写 `/home/root/init.sh`）；`/api/ota/status`、`/api/ota/upload`（tar.gz 或 zip，含 `meta.json`，检查 `arch` 与 `aarch64-unknown-linux-musl`）、`/api/ota/apply`（`{restart_now}` 调用 `sh /home/root/ota.sh`）、`/api/ota/cancel`。

### 2.3 原厂蜂窝底层接口

- 模组接口走 **ofono D-Bus**（`org.ofono`，路径 `/ril_0`）：`Modem`、`NetworkRegistration`、`MessageManager`、`VoiceCallManager`、`CallVolume`、`CallSettings`、`CallForwarding`、`ConnectionManager`、`MessageWaiting`、`IpMultimediaSystem`。
- 设备节点（`data/modem.ini`）：`/dev/stty_lte`（AT 口）、`/dev/sdiag_lte`、`/dev/slog_lte`、`/dev/slog_v3_phy`、`/dev/slog_nr_phy`、`/dev/slog_xc4500_0/1`、`/dev/spipe_lte0`、`/dev/spipe_lte2`（assert/alive）、`/dev/spipe_lte6`（VBC）；`fixnv_size=0x700000`（7 MB）、`runnv_size=0x900000`（9 MB），`halostatus=0`。本项目的 `udx-cpnvd`/`udx-cellulard` 已使用自有 AT/remoteproc/NV 管理路径，**不依赖也不接入 ofono**。

## 3. 对现有固件的落地方案（本次已实施）

1. **修复 HOST 内核试启动确认失败的关键 BUG**（`packages/udx-upgrade/src/boot-state.c`）：
   - `boot_management_ready()` 原先强制要求 UDC 绑定与 `/run/udx-usb/applied`，导致切到 host-only 内核（无 UDC）后 `udx-boot-confirm` 连续失败、日志告警“watchdog Recovery fallback remains active”，若处于 trial 状态还可能回退 Recovery。
   - 现改为：无 `/sys/class/udc/29100000.usb`（host-only 内核）时，检查 SSH(22) 或 Web(80+443) 监听/网络管理就绪即可通过；device 内核仍走原严格 gadget 检查。
2. **在 LuCI「系统 → USB 模式」补齐 Gadget Profile 切换**（对应 OEM `/api/usb-mode` 的 NCM/ECM/RNDIS，且更完整）：
   - 支持 `ncm`（PAM 硬件加速）、`ncm-software`、`rndis`、`rndis-software`、`ecm`，以及 ACM 串口开关。
   - 直接复用经过验证的 `udx-usbctl switch <profile> <acm|no-acm>`（由 procd 后台实例执行，立即返回，并在页面轮询 `pending` 状态）。同协议启停 ACM 热重绑；跨协议保存后正常重启。
   - 与前面新增的 HOST/device 双内核手动后台切换位于同一页，方便后台用户统一操作。
3. **短信/来电多通道推送与 Webhook**（借鉴 OEM SMS Push / Webhook，但基于我们自己的守护实现）：
   - `packages/udx-cellular/files/usr/sbin/udx-mail-notify` 新增 `push` 配置段，支持 Bark、Server酱、PushDeer、PushPlus、ntfy 与自定义 Webhook；支持标题/正文模板（`{title}/{body}` 与 `{{title}}/{{body}}`）、自定义 HTTP 头与 `X-Webhook-Signature`（HMAC-SHA256）。
   - 可独立于 SMTP 邮件单独开启，共用 `events.voice` / `events.sms` 事件开关；只使用 Python 标准库 `urllib`/`hmac`，零新依赖。
   - LuCI 短信页新增「推送 / Webhook 通知」配置卡片（含完整中文翻译）以及「启用并启动通知服务」按钮。
4. **顺带修复 `udx-mail-notify` 的高频进程开销与自启问题**：
   - 原实现每秒循环调用 11 次 `uci -q get`（每天 fork 约 95 万次子进程）。现改为缓存配置（仅在 `/etc/config/udx-mail` mtime/size 变化时执行一次 `uci -q show`）。
   - 邮件和推送均未启用时进入 5 秒休眠，不做 `ubus`/短信扫描；因此可安全地默认开机启动（在 `udx-cellular/Makefile` 安装 `S97udx-mail-notify` 软链），从停用切到启用时重设基线避免历史短信轰炸。
   - 清理 `packages/luci-app-udx/po/zh_Hans/udx.po` 中已有的重复 `msgid`（避免后续 `po2lmo`/msgfmt 歧义）。

## 4. 不建议直接照搬或已列入台账后续评估的项

- **ofono 接口**：我们不运行 ofono；如需扩展语音信箱状态、呼叫等待/CLIR、通话音量调节等，可在 `udx-cellulard` 中按 AT 命令实现（登记 `docs/TODO.md` T-19 对照评估）。
- **OEM `perf-tune` 的 IRQ 单核绑定**：与 `host_patches` 实测的负优化结论冲突；如做 IRQ/RPS 调优应保持 `0-1` 双核，不绑单核（T-21）。
- **更多 USB Wi-Fi 驱动（rtw88 等）进 host 内核**：需核对 108 LEB（约 13.7 MB）boot 卷容量预算与固件 blob 打包；且 host USB2 物理下行受硬件限制在约 185 Mbps，PAMU3 不提供 Host DMA（T-21）。
- **ttyd `-W` 无鉴权 Web 终端与无签名 `/api/init-script` 开机任意脚本**：安全暴露面大，不建议默认引入；远程维护优先用已鉴权的 SSH（dropbear）。如需要开机自定义脚本，可在受限的 `root` 登录权限下提供 UCI 管理脚本。
- **`BROM_MemDump`、`custom_exec_no_verify_3f28.bin`、`fdl1`/`fdl2`、`spd_dump`**：属于 BootROM/刷机阶段工具链与数据结构，不进入 Linux 运行态固件；可单独整理用于救砖刷机说明。
