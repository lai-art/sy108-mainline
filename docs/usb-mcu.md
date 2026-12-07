# USB 与 MCU 接口

SY108 使用 UDX710 USB1（`0x29100000`）提供管理网络。内口 Type-C 具备 SS 与 HS 引脚，外口 Type-C 提供 HS 与供电；板级 MCU 管理 CC、供电及部分 HS 路由。USB0 保持禁用。

Main 的 NCM 使用 PAMU3/SIPA 硬件路径，Recovery 使用软件 NCM。`udx-usbctl` 负责 gadget 配置和串行重连；切换 NCM 处理方式通过正常重启完成。MCU 的 USB 事件复用该服务的 apply 和控制锁。

VBUS 接入由 SC2730 EIC0 的 `extcon_usb0` 提供。板级 SC2730 Type-C/PD 节点禁用，外部 CC 路由由 MCU 的既有硬件策略管理。

## MCU 连接

板载 CS32G020 经 SP UART serdev 通信，115200 8N1，串口编号 `ttyS1`。SP UART 使用 PM_SYS transport，等待其 remoteproc/SIPC 供应者就绪。GPIO70、GPIO71 分别连接 MCU reset、wakeup，驱动通过标准 GPIO descriptor 获取。

## 串口帧

| 偏移 | 长度 | 含义 |
| ---: | ---: | --- |
| 0 | 1 | `0xAA` |
| 1 | 1 | Major，普通通信为 `0x60` |
| 2..3 | 2 | 小端总长，`payload_len + 7` |
| 4 | 1 | Minor；应答/ACK 为请求 Minor 的高低半字节交换 |
| 5 | 1 | payload 长度 N |
| 6..6+N-1 | N | 线上顺序的 payload |
| 6+N | 1 | 前面所有字节累加和低 8 位 |

当前驱动接口：

| 功能 | 请求 / 应答 Minor | 行为 |
| --- | --- | --- |
| ADC | `01` / `10` | 请求 `[channel, 0, 0, 0]`，应答回显通道，值为第 2..3 字节的小端 uint16 |
| 固件版本 | `06` / `60` | 请求无 payload，应答为 64 字节版本字符串 |
| MCU 请求 AP 关机 | `04` / `40` | 保存请求，经 runtime/procd 有序关机，在 `SYS_POWER_OFF` 应答零长度 ACK |
| USB 重连事件 | `0A` / `A0` | 回复 `[0]` ACK 后发布 uevent，gadget 服务断开、等待 500 ms、重连 |

ADC3..5 通过 IIO `in_voltage3_raw`、`in_voltage4_raw`、`in_voltage5_raw` 暴露 MCU 原始采样值，单位换算由调用方处理。固件版本通过 `firmware_version` 读取。

电源事件可以早于用户态到达，驱动保留待处理请求。电源 ACK 仅在确有请求且系统进入关机阶段时发送，位于 UART device shutdown 之前；普通 restart 不发送该 ACK。USB ACK 在驱动内完成一次，用户态接收 uevent 后排队执行重连。

MCU GPIO、休眠、Nearby、主动断电、Modem 供电及 MCU 固件升级没有正式用户接口。UART transport 为内建设备，不提供独立热重载或驱动解绑操作。

## 未知帧的记录与转发

驱动把每一帧合法的 `AA 60` 帧写入一个 32 项的环形日志，读 `/sys/kernel/debug/sy108-mcu/frames` 可查看，每行形如 `seq= t= minor= len= uevent= data=`。已知事件、请求应答和无法识别的帧都在其中。

既不是已知事件、也不是待应答请求之应答的帧，视为 MCU 主动上报，驱动另用 `KOBJ_CHANGE` uevent 广播 `MCU_SEQ`（驱动内单调递增序号）、`MCU_MINOR`（两位小写十六进制）和 `MCU_DATA`（载荷十六进制）。内核不解释 minor 的含义，识别逻辑全部在用户态。

用户态入口是 `hotplug.d/serial/92-sy108-otg`：它把每次通知追加到 `/run/udx-usb/mcu-events.log`（`event=raw` 表示未知帧），只有 `udx-usb.main.otg_auto=1` 且 minor 与 `otg_insert_minor` / `otg_remove_minor` 匹配时才调用 `udx-otg enter` / `exit`。新固件默认 `otg_auto=0`，只记录不切换。

`udx-otg` 只写 DWC3 的 role switch（要求内核提供 `/sys/class/usb_role`）并重建或卸载管理 gadget，不控制 VBUS。主镜像的设备树没有 role switch（`dr_mode = "peripheral"`），所以现有主镜像上 `udx-otg` 只报「role switch 不可用」，管理 gadget 不受影响。
