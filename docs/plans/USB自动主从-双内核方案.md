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
