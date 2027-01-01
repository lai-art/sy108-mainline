# 待处理问题台账

本文件统一登记 SY108 固件当前基线之后仍需处理、验证或持续跟踪的问题。基线见 `manifests/openwrt.json`（OpenWrt v25.12.7）与 `manifests/kernel.json`（Linux v7.4 / `lai-art/linux-udx710@07a8c669`）。

状态说明：`待确认` = 依赖构建/真机结果；`待办` = 已明确但尚未实施；`已完成` = 已提交并推送。

## 近期已完成

| 提交 | 内容 |
|---|---|
| `18ad712` | 通知 frag 越界与 sha1 初始化、AT 行缓冲复用、首页 devinfo/dump/调试快照与截屏轮询优化 |
| `aa12796` | OpenWrt v25.12.7、Linux v7.4、APK 软件包管理与 LuCI 软件页面、双内核 USB 角色适配 |
| `6413395` | README 首页自述更新到 v25.12.7 / v7.4 / APK 基线 |
| `13e3b70` | 修复 `010-kernel-7.4-build.patch` 中 Perl 误展开 `$(` 为 `197609` 导致 `defconfig` 失败的问题 |
| `a3e6080` | 统一登记待处理问题、补齐内核补丁表与过时文档注释、归档哈希对齐 CI |
| `593a92e` | 优化 HOST/device 双内核切换：sysupgrade 后刷新 `device.kernel`、全量回读、跳过重复写入、日志轮转与 `boot_kernel` 状态 |
| `cfc64df` | 改为默认手动切换：`sy108-usbmode switch host\|device` 后台执行并立即返回，状态输出 `switching`/`switch_target`，自动探测改为 `auto on` 可选 |
| `61a00a4` | 新增 LuCI「系统 → USB 模式」页面（`luci-app-sy108-usbmode`），后台页面手动触发切换并轮询后台进度 |
| `11fe45d` | 修复 `50-udx-usb-lan` 入库 CRLF、WSS 并发写 SSL 锁、CI `workflow_dispatch.profile`、APK/架构门禁与首页 fit 隐藏门控 |
| `eeab66d` | 内核 7.4 PCIe `msi_irq_domain` 适配（内核仓 `07a8c669`）与 HOST 内核无 UDC 下试启动确认修复 |
| `c2c70a2` | Bark/Server酱/PushDeer/PushPlus/ntfy/Webhook 多通道推送、LuCI「USB 模式」Gadget profile 面板、原厂三文件逆向报告 `docs/oem-analysis.md` |
| `0d44fa5` | 修复语音栈出厂自举断链：新增 `/usr/libexec/udx-voice-fw` 从 `nr_agdsp` 剥 512B DHTB 头提取 5MiB 载荷到 tmpfs，并在 `/vendor/firmware` 补齐 `agdsp` 与三个 VBC profile（原 `/lib/firmware`）链接，开机非运行态自动启动 AGDSP |
| `e020abe` | Main 内置 `kmod-zram` 与 `zram-swap`（默认约 99 MiB、lzo、不读写闪存），显式固定依赖的 BusyBox 交换选项 |
| CI `53113749466` | OpenWrt v25.12.7 + Linux v7.4（含内核 `07a8c669` 的 `msi_irq_domain` 修复）双剖面 `build-main`/`build-recovery` 构建成功，产物 `sy108-main-20270101-1633`（161.7 MB）与 `sy108-recovery-20270101-1633`（33.2 MB）已上传 |
| `4058748` | 修复工具链兜底缓存预建无 `.git` 目录导致 `bootstrap.py` 误判源码已存在、并误用外层仓库 `.git` 报 `cat-file` 128 的问题；工具链缓存仅在构建树缓存未命中时兜底恢复、按 profile 分 key 保存且防空目录重复保存 |

## 待处理清单

| ID | 优先级 | 状态 | 模块 | 问题 / 目标 | 定位与依据 | 验收方式 |
|---|---|---|---|---|---|---|
| T-02 | P0 | 待确认 | 内核配置 | `config-7.4`、`config-7.4-host`、`config-recovery` 从 7.3 沿用，需核对 7.4 新增/删除 Kconfig 符号（`sprd,orca-*` compatible 已逐一确认在 7.4 驱动 match 表中存在；UIS8520 5.15 里的 `udx710` 字符串属共用驱动树残留，不适用于 SY108） | `integration/openwrt/target/linux/sprd/udx710/config-7.4*` | 构建无 `__unmet direct dependencies` / 未知符号告警；关键功能项在 `.config` 中保留 |
| T-03 | P1 | 待验证 | CI | `workflow_dispatch` 的 `profile` 输入已接入矩阵表达式（`11fe45d`），待验证单剖面运行 | `.github/workflows/build-firmware.yml` | 选择 `main` 时仅运行 `build-main`，选择 `recovery` 时仅运行 `build-recovery` |
| T-04 | P1 | 待验证 | CI | 已增加 APK/签名/架构门禁（`11fe45d`），待下次构建验证 | `.github/workflows/build-firmware.yml` | 缺少关键配置时构建失败 |
| T-05 | P1 | 待办 | 文档 | 说明 APK 软件源边界：官方 `aarch64_generic` feed 只适用于用户态包，自定义内核的 `kmod-*` 需本地 `.apk` 安装 | `README.md`、`docs/build.md` | 用户在 LuCI「软件」页不会误装不兼容内核模块 |
| T-06 | P1 | 待办 | 文档 | 说明 Recovery 的 APK 安装在 RAM 根，重启后失效，仅作救援临时工具使用 | `README.md`、`docs/build.md` | Recovery 使用说明中包含该限制 |
| T-07 | P2 | 待办 | 性能 | CPU 调频默认未启用，需在真机查看 `scaling_available_governors` 与当前 governor 后决定是否默认开启 | `packages/udx-device/files/etc/config/udx-hardware`（`enabled '0'`）、`config-7.4` | 明确默认调频策略或记录不启用理由 |
| T-08 | P2 | 待办 | 蜂窝 | `udx-cellulard` 单 AT 通道 200ms worker 轮询，遥测与交互命令串行；评估事件唤醒与低优先级遥测避让 | `packages/udx-cellular/src/native/service.c`、`telemetry.c` | 高负载遥测下交互 AT 延迟稳定、无通道 poison 增多 |
| T-09 | P2 | 待办 | 首页 | fit 布局定时器已加 `document.hidden` 门控（`11fe45d`）；modem 4s、hnat/router3d 5s、播报 sample 2s 仍可合并/降频 | `packages/luci-app-udx-home/root/www/luci-static/resources/mwrt-home.js` | 后台标签页无高频轮询；前台数据刷新不受影响 |
| T-10 | P2 | 待办 | 流量统计 | `udx-netusage` 每 5 分钟写 `/etc/udx-netusage/state.json`（flash 层），评估写入频率与磨损，必要时改按变更或小时落盘 | `packages/luci-app-udx-home/root/usr/libexec/udx-netusage` | 不影响跨重启统计，减少 flash 写入 |
| T-11 | P2 | 待验证 | 语音 | `voice_media.c` 的 `client_cb` 已将 `out_flush` 纳入 `tx_lock`，与抓取线程串行写 `SSL *`（`11fe45d`）；待 WSS 并发场景验证 | `packages/udx-cellular/src/native/voice_media.c` | 通话/媒体桥并发场景无 SSL 状态破坏 |
| T-12 | P2 | 待办 | 真机回归 | Main/Recovery 启动、CPNV/HALO/NV、双栈、AT/短信/通话、USB3 LPM、试启动看门狗回退 | 全链路 | Main → Recovery → Main 与刷机流程验收通过 |
| T-13 | P2 | 待验证 | USB 角色 | `003-sy108-usb-fixed-role.patch`、`900-usb-host.patch` 与 `593a92e`/`cfc64df`/`61a00a4` 切换优化已落地，仍需真机验证固定角色及 LuCI/CLI 手动后台切换与回退 | `patches-7.4/003-*`、`patches-7.4-host/900-*`、`packages/udx-usbmode`、`packages/luci-app-sy108-usbmode` | device 内核 DTB 固定 peripheral，host 内核固定 host；LuCI「系统 → USB 模式」与 `switch host` 均立即返回且后台切完重启；sysupgrade 后切 host 再切回不会写回旧内核；`status` 正确反映后台状态 |
| T-14 | P2 | 待办 | 网络/软件源 | 真机验证 `ipv6ra` RS 心跳/失败升级链与 LuCI APK 软件源更新/本地 `.apk` 上传 | `packages/udx-runtime/files/usr/sbin/ipv6ra`、`080-sy108-apk-feeds.patch` | IPv6 断链可自动恢复；`apk update` 与安装测试通过 |
| T-15 | P3 | 待办 | 上游同步 | 跟踪 `sy108-uboot-spl`、`lai-art/linux-udx710` 与 OpenWrt 稳定版后续更新 | `manifests/*.json`、`docs/build.md` | 有安全/驱动修复时按基线升级流程合并并整机构建 |
| T-16 | P3 | 待办 | README | 已知限制中运营商覆盖、SIM 热插拔、极限吞吐与启动链文档仍为历史描述，后续按实机结果更新 | `README.md`「现状、已知限制与待办」 | 限制条目与当前固件能力一致 |
| T-17 | P3 | 待办 | 历史文档 | `docs/plans/`、`docs/upstream-issue-usb3-lpm.md`、`docs/verified-changes.md` 已加归档说明；后续可逐步把已实现项从“未决/方案”中标注完成 | `docs/plans/README.md` 等 | 历史文档不再误导当前实现状态 |
| T-18 | P3 | 待办 | CI 稳定性 | GitHub fork 曾因 Actions 用量被自动禁用；保留非 fork 镜像仓库或父仓库构建预案 | `.github/workflows/build-firmware.yml` | fork 再次被禁用时可快速切换构建通道 |
| T-19 | P2 | 待办 | 蜂窝扩展 | 对照 OEM Project CPE API 补齐原生 `udx-cellulard` 缺的语音信箱状态（AT+CMGR/CCWA 查询）、呼叫转移/呼叫等待开关、通话音量/静音、网络 NITZ 时间的 UI 展示；不引入 ofono | `docs/oem-analysis.md` §2.2–§2.3 | 每项在 `udx.cellular` 有实现并在真机验证 |
| T-20 | P2 | 待办 | IPv6 共享 | 借鉴 OEM `ipv6_share` 自愈：补充 `usbmgmt`/`br-usb` IPv6 前缀与 RA 自愈检查（清除冲突别名、确认 USB 侧不劫持默认路由）；与 `95-udx-usb-wan` 和 `ipv6ra` 协同 | `docs/oem-analysis.md` §1.1、`95-udx-usb-wan` | 拔插/重连后客户端 IPv6 默认路由与 NAT 正常 |
| T-21 | P3 | 待办 | Host Wi-Fi | 评估 host 内核增加 USB Wi-Fi 驱动（rtw88 等）：受 108 LEB（~13.7 MB）boot 预算与固件 blob 约束；注意实测 USB2 host OUT ~17–23 MB/s 硬件瓶颈、xHCI IRQ 绑单核反而更慢、PAMU3 无 Host DMA | `docs/oem-analysis.md` §1.3 | 明确支持清单且 host 内核不超额，吞吐实测达标 |
| T-22 | P3 | 待办 | 救砖/刷机文档 | 整理原厂 `spd_dump`/`fdl1`/`fdl2`/`custom_exec_no_verify_3f28.bin`/`install.bat` 刷机流程文档（仅用于 BROM 刷机救砖，不进入运行态固件） | `docs/oem-analysis.md` §1.1–§1.2 | 形成安全、有校验的救砖说明 |
| T-23 | P1 | 待验证 | 推送通知 | 新增 Bark/Server酱/PushDeer/PushPlus/ntfy/Webhook 推送与 HMAC 签名（离线单测已过），默认启动 `udx-mail-notify` 并加 UI 启动按钮；待真机联网验证推送、去重与 ACL | `packages/udx-cellular/files/usr/sbin/udx-mail-notify`、`sms.js`、`luci-app-udx.json` | 开启推送后来电/新短信按通道送达且不重复；关闭时零 `ubus` 轮询 |
| T-24 | P1 | 待验证 | 语音 / AGDSP | `0d44fa5` 落地后真机验证语音链路。SY108 `nr_agdsp`（两台实机 SHA-256 均为 `040dc673…`）横幅为 `ORCA_AUDCP_CPE_Y20211007_` / `AUDCP.ORCA.CPE`，与 H59 系列的 `Y2021` 属同一 AGDSP 固件分支，需对照 H59 的 4 类 AGDSP BUG 逐项排查（注意 H59 偏移不可直接套用，`CH0_h59`/`h59_decimate_2x` 是分析者命名而非固件符号）：① `VOICE_MIX_UL` 上下行混音串音/历史缓冲别名（我们 `voice_set_play_mode` 会下发 `SND_KCTL_TYPE_VOICE_MIX_UL`，`play_mode=1`）；② 抽取降采样重复：`voice_media_init` 设 `capture_type=0` → `startup_para.voice_record_type = capture_type + 1 = 1`，需实测确认是否等同于截图所述 `type=1` 触发两次 `decimate_2x`（花栗鼠音），对比 `capture_type` 0/1/2 与 8k/16k 抓取；③ 20ms 帧边界单样本跳变：AGDSP 8kHz 20ms=160 样本（`ADC_WATERMARK=160`），而我们 DMA fragment=640B、`period_bytes_min=1280`（8kHz 下 640 样本=80ms period），且播放端为 20ms(640B@16k) 前端帧对 40ms(1280B) HW period，另 `voice_scene_start` 与 `VBC_DAI_ID_VOICE_CAPTURE` 存在双 capture 通路；④ `CH4_h42` 共用状态指针是否触发（确认 `u640` 条件） | `packages/udx-cellular/src/native/voice_media.c`、`007-sound-soc-sprd-add-udx710-minimal-voice.patch`、`/usr/libexec/udx-voice-fw` | 开机后 `/vendor/firmware/{agdsp,audio_structure,dsp_vbc,cvs}` 可读且 `status` 为 `running=1 ready=1`；WSS 通话注入 440Hz/语音实测无花栗鼠音、无周期 20ms 爆音、无上下行混音串音/自回声；异常时 `dsp_hard_reset` 可恢复 |
| T-25 | P3 | 待办 | 启动链（实验） | 现代 U-Boot 2026.10 在 UDX710 上已有可启动证据（`serial@24100000` 即本板 `serial0`/`stdout-path`，`chipram_env magic=0x43454e56 mode=0x104`=`BOOTLOADER_MODE_LOAD`，`sprd-nand` `98:aa:90:15:76` 256MiB 识别正常），但其环境为 `ENV_IS_NOWHERE`、尚无 `misc`/RTC 试启动状态机、DHTB Capsule/UBI 读取、`androidboot.serialno` 与 AGDSP/modem 加载移交。评估以独立实验分支移植 U-Boot 2026.10 proper：复用 `sy108-uboot-spl` 的原厂 chipram SPL/SML 签名封装（不替换量产 2015.07 `CONFIG_SY108_NATIVE_BOOT` 链），对齐 `openwrt-v1` 启动状态协议与内存布局（`0x82000000`/`0x80200000`/`0x85400000`/`0x85500000`），先过 QEMU/Unicorn 离线仿真，再经备用 `ubootbak` 可回滚路径上机 | `sy108-uboot-spl` `docs/platform.md`、`common/loader/sy108/`、串口启动日志 | 明确环境存储策略、试启动/看门狗回退、Capsule 校验与 SML 封装均可复现；不降低现有原生启动链可靠性 |
| T-26 | P2 | 待验证 | 内存 / Swap | `zram-swap` 已进 Main 默认包，需真机验证 device 与 host 两套内核下 `zsmalloc.ko`/`zram.ko`/`lzo` 模块都能自动加载并挂载 swap（host 内核 `--kernel-only` 只出 Image/DTB、复用 device 构建的 `.ko`，需确认无符号/vermagic 差异）；同时验证 sysupgrade 与 APK 安装峰值下有收益且无异常卡顿 | `configs/openwrt-main.config`、`package/system/zram-swap/files/zram.init` | device 内核与切换至 host 内核后 `cat /proc/swaps` 均有约 99 MiB `/dev/zram0`，`cat /sys/block/zram0/comp_algorithm` 含已选算法（lzo），重启后自动生效；Recovery 未启用（未装该包）符合预期 |

## 登记规则

- 新增问题统一追加到上表，分配 ID、优先级与验收方式；修复后移入「近期已完成」并注明提交号。
- 涉及内核/驱动/配置的改动必须在 GitHub Actions 上通过 `main` 与 `recovery` 双剖面构建；能上机的项目需补真机回归结论。
