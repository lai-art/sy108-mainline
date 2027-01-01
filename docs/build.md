# 构建维护

外部源码版本与校验信息集中在 `manifests/kernel.json`、`manifests/openwrt.json` 及 `integration/openwrt/feeds.conf`。当前基线为 Linux **v7.4** 与 OpenWrt **v25.12.7**。

> **2027-01-01 内核基线升级**：Linux `v7.3`（定制仓库 `14658d97`）→ **`v7.4`**（`bff023e2`，定制仓库 `lai-art/linux-udx710` 新提交 `faf64d9a`）。
> 以 v7.3 快照为基线三方合并 v7.4，保留并重基了 SY108 平台驱动、DT、SIP C/SIPA、PAMU3/DWC3 gadget 与 USB host 双内核适配；
> 冲突集中在 `drivers/dma/sprd-dma.c`、`drivers/nvmem/sprd-efuse.c`、`drivers/staging/Kconfig`、`drivers/thermal/sprd_thermal.c`、
> `drivers/usb/dwc3/{dwc3-of-simple,gadget}.c`、`drivers/usb/gadget/function/{f_ncm,u_ether}.c`，均已按 v7.4 新 API 解决。
> 平台补丁目录同步改为 `patches-7.4/`、`udx710/patches-7.4-host/`，配置改为 `config-7.4` / `config-7.4-host`；`005-sprd-dma` 补丁按 v7.4 的 `clk_bulk` 改动重基，新增 `003-sy108-usb-fixed-role.patch` 将主/恢复系统 DTB 固定为 peripheral（host 内核由 `900-usb-host.patch` 固定为 host），其余补丁均已在新树上验证可应用。
> OpenWrt 的 `010-kernel-7.4-build.patch` 同时覆盖 7.3/7.4 的 `cmd_syscalls`、CRC32 模块命名差异。

> **2027-01-01 基线升级**：OpenWrt `v25.12.6`（`64900e75`）→ `v25.12.7`（`9b2171e9`）。
> 25.12.7 是安全更新（uhttpd `/ubus` 未认证堆损坏可 root 执行、dropbear/OpenSSL/Mbed TLS/busybox/procd 等修复），官方强烈建议升级。
> `integration/openwrt/patches/020-kernel-7.4-userspace.patch` 移除了 strace Makefile 的
> `--enable-bundled=yes` hunk：25.12.7 已把 strace 升级到 6.18 并默认启用 bundled 头文件，
> 保留该 hunk 会重复且上下文不再匹配；其余 6 个板级补丁的目标文件在 25.12.7 与 25.12.6
> 完全一致（`040-sysupgrade` 也已对新版 `sysupgrade` 通过 `git apply --check`），全部 7 个补丁保持兼容。
> 同日补齐 OpenWrt 包管理器：Main/Recovery 配置启用 `CONFIG_USE_APK=y`、`CONFIG_SIGNED_PACKAGES=y`、
> `CONFIG_PER_FEED_REPO=y`、`apk-mbedtls`、`luci-app-package-manager` 与中文翻译；
> `target.mk` 设置 `ARCH_PACKAGES:=aarch64_generic`，新增 `080-sy108-apk-feeds.patch`
> 去掉不存在的 `targets/sprd/udx710/packages` 与本地 `sy108` feed 行，使 APK 软件源使用官方
> 25.12.7 `aarch64_generic` feed；板级补丁总数变为 9 个。
> 当时内核仍 pin Linux v7.3 / `14658d97`，LuCI 与 feeds 引用未改动；同日随后升级到 v7.4（见上）。
> `sy108-build:25.12.6` 只是本地编译容器镜像的标签，不是 OpenWrt 源码版本，本次不随源码 pin 改动。
>
> **2026-11-14 基线升级**：OpenWrt `v25.12.5`（`f0a60eee`）→ `v25.12.6`（`64900e75`，发布于 2026-10-18）。
> 25.12.6 是安全更新（uhttpd 未认证远程漏洞、Mbed TLS 3.6.7、hostapd/wpa_supplicant 等），官方强烈建议升级。
> 升级前用与 CI 同款的 `git apply --check`，在 25.12.6 源码上干跑 `integration/openwrt/series`
> 的全部 7 个板级补丁，**7/7 通过**；升级前后这 7 个补丁的目标文件 blob 完全一致。
> 缓存 key 包含 `manifests/*.json`，改 pin 会自动触发全量重编。
> 内核仍 pin Linux v7.3 / `14658d97`，LuCI 仍 pin `128a7812`，两者均未改动。
> `sy108-build:25.12.6` 只是本地编译容器镜像的标签，不是 OpenWrt 源码版本。
>
> 同时把产物命名规则同步到主线：主线 `sy108-<profile>-<构建时间>`、
> HOST 版 `SY108-HOST-<profile>-<构建时间>`（北京时间 `YYYYMMDD-HHMM`）。
> `tools/check/dt-role.py` 一并同步，在 main 上按树推导出的期望 USB 角色仍是
> `peripheral`，与本分支产物一致。

## 构建树初始化

`tools/bootstrap.py` 负责准备 OpenWrt 构建树：
1. 浅拉取 `manifests/openwrt.json` 锁定的 OpenWrt 官方提交；
2. 按 `integration/openwrt/series` 顺序应用板级补丁（Linux 7.4 兼容、target 内核版本支持、`procd` 状态修复及 `sysupgrade` 板级钩子）；
3. 同步 `integration/openwrt/target/` 与本地 `packages/` feed。

重复运行 `bootstrap.py` 会复用已有 `out/openwrt-build`，仅同步 target 与内核清单，保留已编译工具链与包缓存。

## 板级内核补丁

`integration/openwrt/target/linux/sprd/patches-$(KERNEL_PATCHVER)/`（当前 `patches-7.4/`，`KERNEL_PATCHVER:=7.4`）下的 `*.patch` 由 OpenWrt 内核构建自动应用：`PATCH_DIR = $(CURDIR)/patches-$(KERNEL_PATCHVER)`，`CURDIR` 即 `target/linux/sprd`，按文件名字典序全量应用。**不要在 `integration/openwrt/series` 里登记内核补丁**——该 series 只覆盖 OpenWrt 源码树本身的板级补丁，内核补丁登记在那里不会生效（也不会报错）。

当前补丁：

| 文件 | 作用 |
|---|---|
| `001-sy108-typec-detection.patch` | 移植 `sc27xx-typec.c`，仅做 Type-C 状态检测上报，不参与 DRP 角色切换 |
| `002-sy108-usb3-lpm-disable.patch` | `&usb1_dwc3` 关闭 U1/U2 进入，修复 SuperSpeed 链路滑入 U1/U2 后丢包与高延迟；同时清除无驱动解析的死属性 `snps,usb3-u1u2-disable` |
| `003-sy108-usb-fixed-role.patch` | 去掉内核 7.4 主系统 DTS 的 OTG 运行时角色属性，使 device/recovery 固定 peripheral，与双内核方案一致 |
| `004-sy108-mcu-raw-frames.patch` | MCU 原始帧事件上报扩展 |
| `005-drivers-dma-sprd-dma-agcp-defer-poll-sync.patch` | AGCP DMA 延迟探测、hrtimer 轮询与同步；已按 Linux 7.4 的 `clk_bulk` 重基 |
| `006-sound-soc-sprd-mcdt-dma-start-bit.patch` | MCDT DMA 启动位与寄存器访问修正 |
| `007-sound-soc-sprd-add-udx710-minimal-voice.patch` | 新增 UDX710 voice 最小驱动与 VBC 头文件 |
| `008-arm64-dts-sprd-enable-udx710-voice.patch` | 设备树启用 voice 节点并补绑定文档 |
| `009-drivers-mailbox-sprd-clear-agdsp-fifo-reset.patch` | mailbox AGDSP FIFO 复位清理 |
| `010-drivers-soc-sprd-sipc-wwan-expose-all-at-rings.patch` | SIPC WWAN 暴露全部 AT 通道 |
| `udx710/patches-7.4-host/900-usb-host.patch` | 仅 host 内核使用：将 `dr_mode` 固定为 `host` 并移除 PAMU3 offload |

构建树在 `out/openwrt-build` 中被缓存，新增或修改补丁**不会**自动触发内核重编。为此 CI 有两道保护，本地构建时同样应手动执行：

1. `Drop cached kernel when target patches change` —— `patches-7.4/*.patch` 的合并哈希与 `build_dir/target-*/linux-sprd_udx710/.sy108-patch-hash` 不一致时删除准备好的内核树，强制重放补丁。本地等价操作：
   ```sh
   rm -rf out/openwrt-build/build_dir/target-*/linux-sprd_udx710
   ```
2. `Verify USB3 LPM quirks in device tree` —— 构建后直接检查产物 `board.dtb`：必须含 `snps,dis-u1-entry-quirk` 与 `snps,dis-u2-entry-quirk`，且不得再有 `snps,usb3-u1u2-disable`，缺一即构建失败。本地等价检查：
   ```sh
   grep -ac snps,dis-u1-entry-quirk out/images/main/board.dtb   # 期望 2
   grep -ac snps,usb3-u1u2-disable  out/images/main/board.dtb   # 期望 0
   ```

这道校验针对的是一种很难从现象上区分的失败：补丁没进 DTB 时镜像照样能启动、照样能训练到 SuperSpeed，只是链路会持续滑回 U1/U2，看起来和线材问题一模一样。详见[已验证改动](verified-changes.md)。

新增补丁时：序号接着排（`003-`…），必须能在锁定内核提交 `faf64d9a` 上、且在前面所有补丁之后干净应用；改动只碰 `arch/arm64/boot/dts/sprd/` 与 `drivers/` 内必要文件，不要改 `manifests/kernel.json`（该文件锁定的是内核归档身份，加平台补丁不需要动它）。

## 更新内核源码锁定

本仓库内的 `components/` 与 `packages/` 直接由本地源码树参与构建；`linux-udx710` 内核源码则通过 `manifests/kernel.json` 锁定仓库地址与提交哈希。更新内核时，保持 `manifests/kernel.json` 中的 `version`、上游标签和提交、本地合并提交、归档名及 SHA-256 一致；导出目录和 OpenWrt 内核版本由 `version` 派生。`tools/build/kernel-source.py` 导出锁定提交并校验归档，同时更新构建树的 `LINUX_KERNEL_HASH`。

Linux v7.4 的合并以 v7.3 快照为基线，保留全部 SY108 平台补丁并解决与 7.4 新 API 的冲突（分配辅助函数、DMA `clk_bulk`、DWC3 gadget 流处理与请求回收、USB gadget 日志宏等）。AUDCP 实验接入不在当前内核树中；MCDT 的 ROC1 适配及 Binding 单独保留。内核仓库地址已切换到 `lai-art/linux-udx710`，锁定提交为 `faf64d9a12be9f25d67e6ccf2060913e67d7be07`。

## 单树双配置构建

`firmware.py main` 与 `firmware.py recovery` 共用 `out/openwrt-build` 构建树（工具链、feeds 与下载缓存共享），需串行执行。构建完成后，产物分别输出至 `out/images/main` 与 `out/images/recovery`。每套产物的 `build.json` 记录实际构建使用的 `integration_commit` 和内核锁定提交；后续文档修订独立于已构建镜像版本。

Main Capsule 默认按 108 × 126,976 字节（13,713,408 字节）的存储预算打包，以适合已分析样本中的较小 boot 卷。`tools/image/capsule.py --storage-budget <字节数>` 可为特定目标指定预算；这不会调整设备卷容量，也不会放宽原生加载器的格式上限（Main 为 133 × 126,976 字节，Recovery 为 149 × 126,976 字节）。安装时仍按实际 boot 和根卷容量检查，SquashFS 头声明的有效大小不得超过实际镜像长度。

## 首次安装与后续升级

以下流程要求设备已经使用配套原生 U-Boot，并能进入本项目的 RAM Recovery。`sysupgrade` 不负责安装 SPL、SML、U-Boot 或 Recovery。不同设备的启动链和板级兼容性需要另行确认，不能仅凭卷容量足够判定可刷。

首次安装使用 Recovery 中的标准命令：

```sh
sysupgrade -n /tmp/sysupgrade.bin
```

此操作会替换系统并清空原厂 userdata。安装程序要求 boot、system、userdata 均为动态 UBI 卷，system 对应 `ubi0_21`，且镜像能装入实际卷容量。两个 OpenWrt 卷名均不存在时，程序以一次原子改名操作将 `system`/`userdata` 改为 `rootfs`/`rootfs_data`，然后写入系统。它复用现有空间，不按固定块数扩缩卷，也不改动 NV、基带或启动链卷。混合卷名布局和根卷 ID 不匹配会被拒绝。

原厂 userdata 不属于已安装的 OpenWrt 配置，因此首次安装使用 `-n`。Recovery 通过 OpenWrt 标准镜像校验通知告知界面不可保留配置；命令行保留配置请求也会在写入前被拒绝。

已安装 `rootfs`/`rootfs_data` 后，可在 Main 或 Recovery 中正常执行 `sysupgrade /tmp/sysupgrade.bin` 保留 OpenWrt 配置，或加 `-n` 清空配置。校验失败时应检查镜像、卷容量和启动 ABI；强制升级不能解除平台写入阶段的容量及布局检查。

## 独立启动器

`sy108-uboot-spl` 启动器在该独立仓库自身的 Linux AMD64 Docker 环境中构建并完成 QEMU/Unicorn 离线仿真校验：

```sh
make -C /path/to/sy108-uboot-spl offline LABEL=mainline \
  SPL_IMAGE=/absolute/path/to/original-spl.bin \
  SML_IMAGE=/absolute/path/to/original-sml.bin \
  MAIN_CAPSULE=/absolute/path/to/sy108-mainline/out/images/main/boot.bin \
  RECOVERY_CAPSULE=/absolute/path/to/sy108-mainline/out/images/recovery/boot.bin
```

输出产物为 `sy108-uboot-spl/build/mainline/uboot.bin` 及离线验证报告 `offline-report.json`。


## LuCI 扩展

官方 LuCI feed 不再应用板级源码补丁。`luci-app-sy108-system` 在 Main 和 Recovery 中提供独立的系统维护视图，通过 `menu.d` 注册入口并将原升级、重启菜单路由到该视图。备份及镜像校验界面基于锁定的官方 LuCI 实现，升级参数和强制升级选项保持其原有行为；产品重启、恢复配置和恢复出厂动作通过现有平台后端执行。

## 交付检查

从干净提交构建 Main、Recovery，保留配置、源码锁定和镜像 SHA-256 对应关系。Main 候选通过启动、CPNV/HALO/NV、双栈、USB 和正常停止验收后，才更新 Recovery；Recovery 写入后整卷读回，并验证 Main → Recovery → Main，最终停留 Main。

设备树验证包括仓库 Binding 与原始 chosen schema、[本地启动 ABI](devicetree.md)、解析引用后的资源比较及现有 U-Boot 离线解包。原始 schema 日志保留既有启动属性差异，不能将本地扩展校验描述为原样上游零警告。
