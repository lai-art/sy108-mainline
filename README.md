# sy108-mainline

面向 Soyealink SY108 5G通信壳（紫光展锐 UDX710 SoC）的 OpenWrt 平台集成与用户态服务仓库，提供主系统、独立 RAM Recovery、原生 CP/NV 基带服务、蜂窝网络接入、AT/短信管理、APK 软件包管理及 IPv6 默认路由保底。当前基线为 OpenWrt **v25.12.7** 与 Linux **v7.4**，Main 固件内置双内核 USB 角色切换与 LuCI 软件页面。

项目由三个仓库组成：
- `sy108-mainline`：用户态服务、OpenWrt target/feed 集成与构建脚本
- `linux-udx710`：UDX710/SY108 内核驱动、设备树与配置
- `sy108-uboot-spl`：SPL 与 U-Boot 启动器源码及构建环境

OpenWrt 源码由构建脚本从官方固定提交拉取并应用板级补丁。

## 构建

依赖环境：Git、Python 3.12+、Docker（需支持运行 `linux/arm64` 容器）。可通过 `SY108_PYTHON` 指定 Python 解释器，通过 `SY108_DOCKER_CONTEXT` 指定 Docker context。

```sh
export SY108_PYTHON=/path/to/python
tools/python tools/bootstrap.py
tools/python tools/build/firmware.py main
tools/python tools/build/firmware.py recovery
```

内核源码优先自动使用同级目录 `../linux-udx710`（或通过 `SY108_LINUX` 指定路径）；若本地不存在，则由 `bootstrap.py` 自动从 `manifests/kernel.json` 中的仓库地址按锁定提交浅拉取至 `out/linux` 并生成源码归档与校验和。

默认构建输出位于 `out/`，主系统与 Recovery 共用 `out/openwrt-build` 构建树（需串行执行）。可通过环境变量调整路径与容器资源：
- `SY108_OUT`：构建输出目录
- `SY108_DOWNLOADS`：OpenWrt 源码包下载缓存目录
- `SY108_JOBS` / `SY108_MEMORY`：构建容器 CPU 核数与内存上限（默认 6 核、10 GiB）

构建产物位于 `out/images/main` 与 `out/images/recovery`：
- `out/images/main/sysupgrade.bin`：主系统 `sysupgrade` 升级镜像
- `out/images/recovery/boot.bin`：独立 Recovery Capsule 镜像（对应 `recovery` UBI 卷）


U-Boot 与 SPL 在 `sy108-uboot-spl` 仓库中独立构建，详见 [构建维护](docs/build.md#独立启动器)。

## 功能概述

- **Web 管理（LuCI）**：SY108 菜单提供设备状态监控、蜂窝网络管理（运营商扫描与选网、NR/LTE 频段/频点/小区锁定、APN 模板、IMS/VoLTE）、短信收发、硬件监测、CPU 调频与 DDR 频率监测、AT 命令终端与 IMEI 管理；系统维护页面提供主系统/Recovery 启动目标切换，系统 → USB 模式页面提供 HOST/Device 手动后台切换，软件页面基于 OpenWrt 25.12 的 APK 包管理器提供已装/可安装包查看、本地 `.apk` 上传与软件源配置。
- **蜂窝数据平面**：基于原生 `netifd` 协议扩展与官方 DHCPv6 客户端管理 IPv4/IPv6 WAN 接入；`ipv6ra` 守护在蜂窝 RA 不续期时维护备用默认路由，并通过 RS 心跳与失败升级链自动恢复 IPv6 连通性。
- **USB 网络管理**：主系统与 Recovery 均在 USB1（`0x29100000`）上提供 CDC-NCM 管理网口（默认管理地址 `192.168.9.1/24`，初始登录凭据 `root` / `admin`）。主系统默认启用 PAM U3 硬件加速，Recovery 使用软件 NCM；Main 固件同时携带 device/host 两个内核，默认手动切换：在 LuCI「系统 → USB 模式」点击 HOST/Device 切换（后台执行并重启），或运行 `/usr/libexec/sy108-usbmode switch host|device`；`status` 可查看后台切换状态；需要无人值守探测时可用 `sy108-usbmode auto on` 开启。

## 现状、已知限制与待办

> 以下保留作者原始描述。已在本仓库验证并修复或补齐的条目在行末标注「✅ 已验证」，证据与回退方式见[已验证改动](docs/verified-changes.md)。

- **USB 与协议支持**：
  - 粗略优化了 USB DWC3 的 PAM U3 硬件卸载加速。
  - USB 3.0 SuperSpeed 链路偶发不稳，目前尚不确定是测试线材/转接头问题还是 PHY/链路参数仍需微调。**✅ 已验证**：根因是链路训练成功后滑入 U1/U2 低功耗态，已由 `002-sy108-usb3-lpm-disable.patch` 修复（`link_state` 全 U0、0% 丢包、~1 ms）。
  - USB 网络目前仅做了 CDC-NCM 支持；RNDIS 与 CDC-ECM 因个人无使用需求暂未适配。**✅ 已验证**：已补齐 `rndis` / `rndis-software` / `ecm` 三档 profile（RNDIS 实测可用；ECM 连通性未实测）。
  - Main 固件采用双内核固定角色方案：device 内核提供 NCM 管理口，host 内核驱动外接 USB 网卡/Wi-Fi 适配器；`udx-usbmode` 通过写 UBI boot 卷并重启完成切换，Recovery 始终保持 peripheral。
- **蜂窝与基带功能**：
  - 目前仅使用中国联通 SIM 卡完成基础测试，其余运营商尚未实测。
  - 不提供基带独立热复位；SIM 卡热插拔重识别尚未完成，现有复位控件不可用。
  - 运营商扫描/手动选网、NR/LTE 频段与频点/小区锁定、IMS/VoLTE 及 IMEI 修改等基带高级功能仅完成代码接入与基础验证，完整实网测试尚待进行。
  - 受限于测试环境信号较弱，尚未开展极限蜂窝吞吐性能测试。
  - 语音 DSP／PCM 与 `udx-cellulard` 语音/媒体桥已并入主线（`voice`/`voice_media` 与内核 `CONFIG_SND_SOC_UDX710_VOICE=y`），仍以实网通话验证为主。
- **Web 管理前端（LuCI）**：
  - 当前前端虽已切换至原生 LuCI 表单框架，但各页面的功能划分、状态联动与交互逻辑仍较为杂乱，待后续重新梳理与优化。
- **外设与多机型支持**：
  - 由于 Soyealink SY108 5G通信壳未引出 eMMC、SDIO 与 PCIe 外设，UDX710 的相关控制器驱动未做实机测试。
  - 目前仅基于手头这一台 SY108 硬件完成适配与验证，同款其他批次硬件及其他 UDX710 机型仍有待进一步测试与支持。
- **启动回退与刷机工具文档**：
  - 为方便日常内核与用户态调试，U-Boot、内核与用户态之间实现了一套基于 `misc` 分区状态与 RTC 寄存器的试启动/看门狗超时自动回退 Recovery 机制，感兴趣可自行结合源码分析，详细文档后续补全。
  - 初次安装要求配套原生 U-Boot（`sy108-uboot-spl`）和本项目 RAM Recovery。安装程序复用原厂 system/userdata 的容量并改名，不要求调整为固定块数；前置条件与命令见[首次安装与后续升级](docs/build.md#首次安装与后续升级)。启动链刷写工具与完整设备适配流程仍待整理。

## 文档索引

- [架构与接口](docs/architecture.md)
- [构建维护](docs/build.md)
- [设备树与启动 ABI](docs/devicetree.md)
- [USB 与 MCU 接口](docs/usb-mcu.md)
- [已验证改动](docs/verified-changes.md)
- [待处理问题台账](docs/TODO.md)（统一登记后续待办、性能项与待验证项）
- [原厂固件与补丁逆向分析](docs/oem-analysis.md)（USB 模式接口、Project CPE HTTP API、BROM 材料与 host_patches 结论）
- [上游 issue 稿存档：USB3 U1/U2](docs/upstream-issue-usb3-lpm.md)
- [设计与整改方案归档](docs/plans/README.md)（前端 / SIM / 测速等设计稿与决策记录，**非已实现功能**）

## 致谢

- [1orz/project-cpe](https://github.com/1orz/project-cpe) — UDX710 5G CPE 后台管理与调制解调器控制研究（AT 指令、NR/LTE 频段锁定与网络状态接口参考）
- [LeoChen-CoreMind/UDX710-TOOLS](https://github.com/LeoChen-CoreMind/UDX710-TOOLS) — 紫光展锐 UDX710 平台 Web 管理界面与设备功能控制参考
- [TheGammaSqueeze/UnisocBypass](https://github.com/TheGammaSqueeze/UnisocBypass) & [LeoChen-CoreMind/spd_flasher](https://github.com/leochen-coremind/spd_flasher) — 紫光展锐安全启动绕过、DHTB 签名结构分析与 BootROM 自动刷机恢复工具
- [sprd-linux/ud710_bsp](https://github.com/sprd-linux/ud710_bsp) — 紫光展锐 UDX710 开源 BSP 参考基线
- [OpenWrt](https://openwrt.org/)、[The Linux Kernel](https://www.kernel.org/) 与 [Das U-Boot](https://docs.u-boot.org/) 开源社区
