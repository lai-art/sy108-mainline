# USB 自动主从：双内核方案（照 device-v8 的做法并到主线）

> 2026-12-10。依据：用户上传的 `sysupgrade-sy108-device-v8.bin` 解包分析 + 192.168.9.1 实机检查。

## 1. device-v8 是怎么实现 HOST 的（结论）

不是运行期切角色，而是**两个固定角色的内核 + 换内核重启**。

| 证据 | 值 |
|---|---|
| 包内结构 | `sysupgrade-sy108/{CONTROL,kernel,root}`；CONTROL 为 `BOARD=sy108` |
| 当前内核 | 7,098,880 B，DTB `usb@29100000` → `dr_mode = "peripheral"`，版本 r33051 |
| 随包 host 内核 | `rootfs:/etc/sy108-kernels/host.kernel` 8,301,056 B，DTB → `dr_mode = "host"`，版本 r33311 |
| 两个内核算什么 | 解压后 host 内核含 `mt7921`、`WIFI_MT7961`、`r8152`、`ax88179`；device 内核都不含 |
| 换内核接口 | `/usr/libexec/sy108-usbmode set host\|device`：把 `*.kernel` 用 `ubiupdatevol` 写进 UBI `boot` 卷 → 回读确认 `DHTB` → 写 `/etc/sy108-usb-mode` → 重启 |
| 开机探测 | `/etc/init.d/sy108-usb-auto`（START=99，一次性）调 `/usr/libexec/sy108-usb-auto` |
| device 分支 | 等 UDC 变成 `configured` 最多 44 s；没等到 → 切 host |
| host 分支 | 等 12 s 看 `/sys/bus/usb/devices/1-1/idProduct`；空 → 切回 device |
| 预算 | 最多切 6 次；稳定后计数清零 |
| host 侧网络 | `network.usbmgmt`（br-usb）+ `50-udx-usb-lan` 热插拔把 r8152/ax88179/cdc_ncm 网卡加进网桥 |

也就是说，用户描述的「没检测到网卡就设备模式、检测到网卡才 host」在 v8 里是**按开机探测 + 一次重启**实现的，不是热切换。

## 2. 主线里已经落了什么

| 文件 | 作用 |
|---|---|
| `target/linux/sprd/udx710/config-7.3-host` | host 内核配置：只把 `DWC3_DUAL_ROLE` 换成 `DWC3_HOST`，其余与 device 一致（含 r8152/ax88179） |
| `target/linux/sprd/udx710/patches-7.3-host/900-usb-host.patch` | 只给 host 内核：`dr_mode="host"`、去掉 `sprd,pamu3-offload` |
| `tools/build/firmware.py` | 新 profile `host --kernel-only`：只编内核，产出 DHTB 的 `kernel.bin`；`main` 构建时把它放进 rootfs 的 `files/etc/sy108-kernels/host.kernel` |
| `packages/udx-usbmode` | `sy108-usbmode`（换内核）、`sy108-usb-auto`（开机探测）、init、UCI、网卡热插拔、sysupgrade 保留清单 |
| `packages/udx-usb/files/etc/init.d/udx-usb` | host 内核没有 UDC，gadget 服务直接跳过，不再报错 |
| `.github/workflows/build-firmware.yml` | main 任务里先编 host 内核，再编主镜像 |

运行流程：

1. 刷入后第一次启动：写 `/etc/sy108-usb-mode=device`，本轮不探测（避免刚刷完就重启）。
2. 之后每次开机按模式探测：device 等 44 s 看有没有主机枚举 NCM；host 等 12 s 看 1-1 口有没有设备。
3. 需要换模式时，`/usr/libexec/sy108-usbmode set host|device` 把对应内核写进 boot 卷并重启。

## 3. 安全阀（比 v8 多出来的）

- **device 内核就地取证**：`device.kernel` 不打进镜像，第一次需要切 host 时从正在运行的 boot 卷里 dump，保证和当前 flash 布局一致。
- **空口预算**：host 模式下连续 `max_empty_host`（默认 2）次没看到设备，就把 `auto` 置 0 并停手，避免空口反复重启。
- **切换预算**：device→host 最多 4 次；预算用完自动停用 auto。
- **回读校验**：写完 boot 卷立刻回读 `DHTB` 头，不合格就把另一个内核写回去。

## 4. 还没解决的前提

实机检查（192.168.9.1，r33311）发现 **MCU 串口当前读版本/ADC 都超时**，`/sys/bus/serial/devices/serial0-0/event` 恒为 `none`。即：

- 想靠 MCU 上报「插了网卡」这条路现在不通；
- 因此 auto 默认用 `trigger=timeout`（v8 同款），靠「没有主机枚举」推断对面不是电脑；
- UCI 里留了 `option trigger 'event'`，等 MCU 通道修好、确认 0x0A/0x0B 语义后可以直接切过去，不用改代码。

## 5. 验证顺序（刷机后）

1. `sy108-usbmode status` → `device_ready=yes`、`boot=/dev/ubi0_8`。
2. 插电脑 → 应保持 device（UDC configured）。
3. 不插任何东西开机 → 会尝试 host，12 s 后回 device；第二次空转后 `auto=0`。
4. 插 USB 网卡（8153B/AX88179）开机 → device 等 44 s → 切 host → 重启后 `ls /sys/bus/usb/devices` 应出现设备，`br-usb` 里多出 `eth0`，192.168.9.1 从网卡侧可达。
5. 手动回退：`sy108-usbmode set device`。

## 6. Wi-Fi 并入（2026-12-10）

无线栈只进 **host 内核**（`config-7.3-host`），device 内核保持原样：这和 v8 一致（v8 的 device 内核里也搜不到 mt7921），也让管理口内核少背 1 MB 多。

| 项 | 内容 |
|---|---|
| 驱动 | `CONFIG_MT7921U=y`，连带 `MT7921_COMMON / MT792x_LIB / MT792x_USB / MT76_CONNAC_LIB / MT76_USB / MT76_CORE / PAGE_POOL` 全部显式写死（以前被缓存树静默丢过符号） |
| 802.11 | `CONFIG_WIRELESS / CFG80211 / CFG80211_WEXT / MAC80211`，`CFG80211_CERTIFICATION_ONUS=y` 且关掉 `REQUIRE_SIGNED_REGDB`（cert 里没有 regdb 公钥，开了就必然丢库） |
| 固件内嵌 | `CONFIG_EXTRA_FIRMWARE` 带 `mediatek/WIFI_RAM_CODE_MT7961_1.bin`、`mediatek/WIFI_MT7961_patch_mcu_1_2_hdr.bin`、`regulatory.db`，`EXTRA_FIRMWARE_DIR=/project/integration/openwrt/firmware`（容器固定挂载点） |
| 用户态 | `wifi-scripts`、`wpad-mbedtls`、`iw`、`DRIVER_11AC/AX_SUPPORT`；regdb 与 mt7921 firmware 的 rootfs 包故意不选，避免第二份过期副本 |
| 首启配置 | `board.d/03-sy108-wifi` 写 `wlan.defaults`（network=usbmgmt、SSID SY108、2.4G ch6 / 5G ch149）；`070-wifi-default-network.patch` 让 mac80211.uc 认这些默认值，并把 AP 挂到 `usbmgmt` 而不是空的 `lan` |
| 频段切换 | `udx-wifi-band 2g|5g|--rollback`，单射频只能一个频段 |
| 桥接 | 网卡与 AP 都在 `br-usb`（192.168.9.1/24），由 `50-udx-usb-lan` 热插拔入桥 |

## 7. 自动流程（比 v8 少一次死等）

1. 首启：写 `mode=device`，本轮不探测。
2. 之后每次开机：
   - 等 `udx-boot-state report` 不再是 `trial/pending`（最多 20 s）。正在 OTA 试运行时不碰内核，避免把好镜像判成坏镜像回滚。
   - device：最多 44 s 等主机枚举 NCM；枚举到就留在 device。
   - host：最多 60 s 盯根口有没有设备（vid:pid 任一出现即算）；有就留在 host，Wi-Fi 的话顺手 `wifi config && wifi up`。
   - host 60 s 什么都没有 → **当次启动内立即切回 device**，并把 `auto` 置 0（`max_empty_host=1`）。v8 是"下次开机再切"，要空转两次才停。
3. 手动面：`sy108-usbmode status | set host|device | auto on|off | probe`。`auto on` 会清计数，重新允许一次试探。

限制还是硬件那条：device 模式下端口是 peripheral，不供 VBUS，插进去的网卡根本不上电，**软件无法在 device 模式下"看见"网卡**。真正的"插网卡才 host"要等 MCU 串口修好，用 MCU 的 CC/VBUS 事件做触发（`trigger=event` 已留好）。

## 8. 构建流程改动

- `firmware.py host --kernel-only` 先查三个固件 blob 是否在仓库里，缺了立即报错（否则报错会埋在内核 Kbuild 深处）。
- `firmware.py main` 若没编 host 内核，会删掉缓存里的旧 `host.kernel`（避免把上一版内核塞进新镜像），并打印下一步命令。
- CI：main 任务先编 host 内核再编主镜像；新增"Verify HOST kernel"硬门禁（DHTB 头、≤108 LEB、DTB `dr_mode=host`、内核配置里 `MT7921U/MAC80211/CFG80211/R8152/AX88179` 齐全、staging 与产物逐字节一致）。
- CI：缓存失效口径把 `patches-7.3-host/*.patch` 也算进去，避免 host 补丁改了却复用旧内核树。
- CI：`wifi-host` 分支不再单独构建（能力已并入 main），产物前缀统一 `sy108`。

### 8.1 CI #195 / #196 的构建失败（根因 + 门禁）

- 现象：`build-main` 在 "Build main firmware" 挂了 50m37s，`build-recovery` 却是绿的。recovery 不装 `udx-cellular`，所以问题只可能在这个包。
- 根因：`build-native.sh` 的默认 `CFLAGS` 是 `-Os -Wall -Wextra -Werror`，而短信重构（`b93d425`）引入的 `sms_history.c` 有两处硬伤：
  - 用了 `PTHREAD_MUTEX_INITIALIZER` / `pthread_mutex_lock` / `pthread_mutex_unlock`，却没有 `#include <pthread.h>` → 声明缺失，`-Werror` 直接中断；
  - `sms_page(struct controller *c, ...)` 的 `c` 没用到 → `-Werror=unused-parameter`。
- 定位方式：远端日志取不到（`/actions/runs/*/logs` 403、jobs API 限流），改为**本地复现**——在 Linux 上拉 libubox / ubus / uci 真实头文件，用同一套 `-Os -Wall -Wextra -Werror` 逐文件编译，报出的正是这三条 error，与 CI 断点对得上。
- 修法：补 `#include <pthread.h>`，`sms_page` 首行加 `(void)c;`。
- 新增门禁：`tools/check/native-syntax.sh` + CI job `native-syntax`（`build` 需 `needs: [meta, lint]`）。两分钟出结论，失败就不浪费 4 小时的整机构建。脚本要点：
  - 自动克隆 `openwrt/{libubox,ubus,uci}` 取头文件（也支持 `--headers DIR` 复用），`uci_config.h` 给空桩；头文件按目录整收（根目录和 `include/` 都收），并检查 `libubus.h/ubus_common.h/ubusmsg.h/uci.h/libubox/blobmsg.h` 齐全——第一版只拷了 `libubus.h`+`ubusmsg.h`，`libubus.h` 里的 `#include "ubus_common.h"` 直接把门禁打成红（run 48509433387，lint 36 秒失败、构建被正确 skip），补齐全后 54/54 通过；
  - 关掉 glibc fortify（`-U_FORTIFY_SOURCE`）：目标系统是 musl，没有 `__builtin___snprintf_chk`，`voice.c` 的 `format-truncation`、`service.c` 的 `write unused-result` 都是 glibc 专有假阳性，#193 绿也印证 musl 不触发；
  - 不全局加 `-D_GNU_SOURCE`（cellular 自己 `#define`，重复定义会 `redefined` 报错），只对 `udx-cpnv` 单独传；
  - 覆盖两个带 `-Werror` 的包：`udx-cellular`（27 个源文件）、`udx-cpnv`（27 个），合计 54 个。
- 实测：未修复的 `sms_history.c` 跑一次 → 1/54 失败，报错原文与 CI 一致；修复后 54/54 通过。

### 8.2 HOST 内核步骤 0 秒失败（run 48510442540）

- 现象：`native-syntax` 16 秒通过，`build-main` 却在 “Build HOST kernel (dual-kernel staging)” 步骤同秒失败，main 构建被 skip。
- 根因：`firmware.py` 模块级有一句 `git -C out/openwrt-build/feeds/luci diff` 且 `check=True`，用来防止复用的构建树里残留旧的 SY108 LuCI 补丁。这次缓存键加了 `patches-7.3-host/*.patch` 导致缓存未命中，`out/` 是空的，`git` 以 128 退出，脚本瞬间抛 `CalledProcessError`。
- 修法（三处，都不降低原有保护）：
  - 树根没有 `.git` 时直接报“先跑 `tools/bootstrap.py`”，取代原来的隐式崩溃；
  - LuCI 视图检查只在 `feeds/luci` 存在时执行，且只有 `git diff` 返回 1（真有本地改动）才拦，128（无此目录 / dubious ownership）只告警；
  - 拷 host 补丁前 `mkdir -p` 目标 `patches-7.3`，兼容树刚建、目录未生成的时序。
- 验证：云主机上造三种场景——树不存在 → 明确提示；`feeds/luci` 有改动 → 明确报错；干净树 → 跳过检查继续走到内核源码归档步骤。

### 8.3 默认拥塞控制改 BBR（2026-12-10 复测）

- 同一位置对比（n41，RSRP -101.3，SINR 13.9）：cubic 单流 17.7 Mbps，4 路并发合计 18.2 Mbps；BBR 单流 59 / 35 Mbps。满速时排队时延 283~731 ms 是 cubic 塌窗的原因。
- `91-udx-perf.conf` 增加 `net.ipv4.tcp_congestion_control = bbr`（`fq` 原本就是默认 qdisc）；回滚一条 `sysctl -w ...=cubic`，不用重刷。
- 12-09 在 4 Mbps 弱覆盖下 BBR 略差的结论保留在文件注释里，避免以后又被反复推翻。


### 8.4 HOST 内核真正编起来后连续两个错（run #200 / #201）

- #200：`Build HOST kernel` 12 分钟后挂在 `scripts/Kconfig.include:40: C compiler 'aarch64-openwrt-linux-musl-gcc' not found`。`--kernel-only` 直接进 `target/linux/compile`，跳过了 `make world` 里的 `toolchain/install`；缓存命中时 toolchain 跟着整棵树恢复，缓存未命中（`tools/**` 一改就换 key）就必然缺。修法：显式补一条 `make toolchain/install`。
- #201：内核真的编了 35 分钟，最后被自己的 dt-role 门禁拦下：`dr_mode is 'peripheral', expected 'host'`。根因是 `firmware.py` 把 `patches-7.3-host/*.patch` 拷到 `target/linux/sprd/udx710/patches-7.3`，而 OpenWrt 读的是 `target/linux/sprd/patches-7.3`（config 才在 `udx710/` 下）。之前 `copyfile` 会因为目录不存在直接抛错，加了 `mkdir` 之后变成“静默拷进没人读的目录”，只有 DTB 门禁能抓到。
- 同一处还有第二个坑：`900-usb-host.patch` 在 Windows 上编辑带 CRLF，`git apply --check` 报 `patch does not apply`。修法：仓库文件转 LF，拷贝时统一 `\r\n` → `\n`。
- 顺带补 main 侧的自检：`firmware.py main` 会先编译 host 内核再编 device 内核，同一个 kernel 目录可能还留着 host 的 `.config`/补丁状态。现在 main 开始前如果发现 `CONFIG_USB_DWC3_HOST=y` 的 kernel 树就直接删掉重建，编完再跑一次 `dt-role --expect peripheral`，防止把 host 内核打进 device 镜像而 CI 全绿。
- 验证：把内核源码里钉死 commit 的 `udx710-sy108.dts` 拉下来，`git apply --check -p1` 原补丁失败、转 LF 后通过；设备树里没有其它 0xx 补丁改这个文件。

### 8.5 run #203：门禁脚本在容器里找不到（2026-12-10）

- 现象：`build-recovery` 成功，`build-main` 走到 `Build main firmware` 末尾，镜像已经打完（46 MiB sysupgrade、manifest、checksum 都出了），最后一步门禁挂：
  `/usr/bin/python3: can't open file '/home/runner/work/sy108-mainline/sy108-mainline/tools/check/dt-role.py': [Errno 2] No such file or directory`，退出码 2。
- 根因：`firmware.py:232` 用 `run(...)` 调 dt-role，而 `run()` 是**进容器**执行（`workspace.container()` 把仓库挂到 `/project`、`out` 挂到 `/output`）。传的是宿主机绝对路径 `str(PROJECT / 'tools/check/dt-role.py')` 和 `str(output / 'board.dtb')`，容器里这两个路径都不存在。
- 同文件里另外两处 dt-role 调用走的是 `subprocess.run`（宿主机执行），所以路径写法不同是对的；只有这条进容器的写错。
- 修法：改成容器内路径 `/project/tools/check/dt-role.py` 与 `/output/images/<profile>/board.dtb`。
- 附带确认：#203 的 `mtd-utils → ubi-utils` 修复生效，包安装阶段没有再报缺包；HOST 内核 8,395,264 B 正常暂存。

