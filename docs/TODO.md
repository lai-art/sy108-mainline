# 待处理问题台账

本文件统一登记 SY108 固件当前基线之后仍需处理、验证或持续跟踪的问题。基线见 `manifests/openwrt.json`（OpenWrt v25.12.7）与 `manifests/kernel.json`（Linux v7.4 / `lai-art/linux-udx710@faf64d9a`）。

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

## 待处理清单

| ID | 优先级 | 状态 | 模块 | 问题 / 目标 | 定位与依据 | 验收方式 |
|---|---|---|---|---|---|---|
| T-01 | P0 | 待确认 | 构建 | Linux 7.4 与平台驱动编译验证；当前 GitHub Actions 运行 `53104839119` 仍在编译 | `https://github.com/lai-art/sy108-mainline/actions/runs/53104839119` | `build-main` 与 `build-recovery` 均成功并产出 `sysupgrade.bin` / `boot.bin` |
| T-02 | P0 | 待确认 | 内核配置 | `config-7.4`、`config-7.4-host`、`config-recovery` 从 7.3 沿用，需核对 7.4 新增/删除 Kconfig 符号 | `integration/openwrt/target/linux/sprd/udx710/config-7.4*` | 构建无 `__unmet direct dependencies` / 未知符号告警；关键功能项在 `.config` 中保留 |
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

## 登记规则

- 新增问题统一追加到上表，分配 ID、优先级与验收方式；修复后移入「近期已完成」并注明提交号。
- 涉及内核/驱动/配置的改动必须在 GitHub Actions 上通过 `main` 与 `recovery` 双剖面构建；能上机的项目需补真机回归结论。
