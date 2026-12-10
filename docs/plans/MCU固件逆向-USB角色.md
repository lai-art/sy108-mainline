# MCU（CS32G020）固件逆向：USB / Type-C 工作原理

> 2026-12-10。对象：`sy108_mcu_S1908.hex`（141,892 B，加载范围 `0x00000000–0x0030000F`）。
> 方法：Intel HEX 解析 → 向量表确认为 Cortex-M（SP `0x200011E0`、复位 `0x000000D5`，Thumb）→ Capstone 反汇编 + 字符串/常量交叉引用。
> 版本串 `SY108_MCU_V08` @ `0xC313`。
> 本文严格区分「确认」（有地址/代码证据）与「推论」「未确认」。

## 1. 已确认：这颗 MCU 在 USB 上管什么

| # | 能力 | 证据（固件内字符串/代码地址） |
|---|---|---|
| 1.1 | 外部口 A 有完整三态：接主机（SNK）/ 接设备（SRC）/ 未接（NoDetect） | `F_TypeCA_Attached_SNK_Deal start` @`0x2F53`、`F_TypeCA_Attached_SRC_Deal start` @`0x30B3`、`F_TypeCA_NoDetect_Deal start.` @`0x3163` |
| 1.2 | 支持 PD 功率角色互换（PR_SWAP）双向 | `TypeC A current role is Source and PR_SWAP is received.` @`0x32AF`；`...role is Sink and PR_SWAP is received.` @`0x337F`；`TypeC A PR_SWAP done. current role is Sink.` @`0x33B8` |
| 1.3 | 能对外供 5V：VBUS 经 Q1/Q2/Q7 三个 MOS，PA11/PB11/PB10 控制 | `OPEN_VBUS step2: set PA11 high level, open Q1.` @`0x6AAF`、`OPEN_VBUS step3: set PB11 low level, open Q2.` @`0x6AE4`、`MOS_SET step2: open Q7 .` @`0x6A19`、`typeC A temperature excursion, set PB10 high level, close Q7` @`0x6EC3` |
| 1.4 | 两路 VBUS 都做 ADC 采样 | `typeC A VBUS(PA10) voltage: %d mv` @`0x536B`、`typeC B VBUS(PB0) voltage: %d mv` @`0x53CF` |
| 1.5 | 设备类型识别里明确有「OTG 设备」一档，并按 VBUS ADC 轮询判定 | `typeC A device type: OTG device` @`0x51B8`；`typeC A did not detect OTG device. vbus adc value is [%d], and it is already [%d]ms` @`0xC204` |
| 1.6 | 外部口 A 可在「手机支路」和「modem 支路」之间切：PA4 选择 | `Pset PA4 high level, the phone port connects to typeC A.` @`0x34D7`；`Pset PA4 Low level, the modem port connects to typeC A.` @`0x36D7` |
| 1.7 | 面向手机的 B 口可当 UFP（Rd），也可当 DFP（Rp）并广播 5V source cap | `set TypeCB role mode is TypeC_UFP Rd` @`0x607B`；`Open Q1 Q2 Q7, set TypeCB is TypeC_DFP Rp, set PA5 NP` @`0x70A7`；`TypeC B broadcast 5V source cap` @`0x7077` |
| 1.8 | CC 线类型、emark、模拟耳机、PD/非 PD 充电器都做识别 | `typeC A cable CC type: {Undetected/No CC/Single 56K/Double 56K/Double Ra/5.1k Drop down}` @`0x5248–0x5344`；`[emark] The charger does not support VCONN...` @`0xC2A8` |

## 2. 已确认：UART 协议面（AP ↔ MCU）

帧格式与 AP 侧驱动一致：`AA 60 lenL lenH minor payloadLen payload checksum`；应答把请求 minor 高低半字节互换。固件里能找到关机帧模板 `AA 60 07 00 04 00 15` @`0xBB8C`。

命令分派在 `0x4A80–0x4BA8`，逐条比较 `frame[4]`（minor）：

| minor | 长度 | 行为 | 应答 |
|---|---|---|---|
| `0x01` | 4 | ADC 采样 | `0x10` |
| `0x04` | 0 | 关机请求 | `0x40` |
| `0x06` | 0 | 读版本 | `0x60` |
| `0x09` | — | 进 bootloader（`go to bootloader...` @`0x4CD4`） | — |
| `0x0A` | 1 | MCU→AP 事件（AP 侧已知为「USB 重连」） | AP 回 `0xA0` |
| **`0x0B`** | 1 | 把参数写进 `0x20000267` 标志 | `0xB0` |
| **`0x0C`** | 0 | 回 `0xC0` 后调用 `0x78B0` | `0xC0` |
| **`0x0D`** | 1 | 参数写 `0x20000268`、清 `0x20000269` | `0xD0` |

`0x0B` / `0x0C` / `0x0D` 是 AP 侧驱动文档里没有的三条命令，参数都是 0/1 布尔；`0x0B` 的标志在 `0x4B0E` 被读出来只用于选一条调试串，`0x0D` 的标志在 `0x3238` 被读出来控制一个 GPIO（pin 7）动作。**它们的业务语义还没定死，需要动态验证（见第 4 节）。**

## 3. 推论（明确标注：不是结论）

1. MCU 是外部口唯一的 Type-C/PD 主控：CC 上拉/下拉、Rp/Rd、VBUS 开关、PD 报文、PR_SWAP 都在它这边。AP 侧 SC2730 的 typec 块虽然编进了内核，但 CC 根本没接过来（此前实测 DBG1=0x100、无 partner），这解释了为什么只能从 MCU 拿状态。
2. AP（UDX710）在这套结构里被当成「modem 支路」上的一个 USB 设备端点，能不能看到外部口，取决于 PA4 这个 mux。
3. 因此「插网卡进 HOST」成立的前提是两条同时满足：**A 口在 Source 态时 PA4 指向 modem**，且 **MCU 愿意在该状态下开 Q1/Q2 供 5V**。第 1.3、1.5、1.7 条说明硬件通路和固件流程都存在，但第 1 条前提还没证实。

## 4. 未确认（必须实测，不能靠读代码猜）

| # | 问题 | 为什么读代码定不了 | 怎么测 |
|---|---|---|---|
| 4.1 | A 口 Source 态时 PA4 指向 phone 还是 modem | 相关函数里 GPIO 是通过 HAL 写寄存器（`0x40e0(pin,val)` 一类），pin 号与 PA4 的映射要拿 CS32G020 的 GPIO 表才能对上 | 设备在手时：插一个 U 盘/网卡到 A 口，看 AP 侧 `/sys/bus/usb/devices` 是否出现设备；同时看 VBUS(PA10) ADC |
| 4.2 | `0x0B` / `0x0D` 到底控制什么 | 标志位只有「读出来选调试串 / 动一个 GPIO」的用法，业务名没进字符串 | AP 侧依次发 `0x0B 00/01`、`0x0D 00/01`，每次量 VBUS、看 UDC 状态、看 PC 是否掉枚举；四组对照就能定位 |
| 4.3 | `0x0A` 事件那 1 字节 payload 的含义 | AP 驱动只判 `minor==0x0a && len==1`，字节被丢弃 | 抓 `mcu-events.log` 里 `data=`，与「插电脑/插网卡/拔出」逐次对照 |

## 5. 下一步（设备一回来就能执行）

1. **静态继续**：按函数边界回溯 `F_TypeCA_Attached_SRC_Deal` 的 GPIO 调用，确认 PA4 的写入点（方法已跑通，缺 CS32G020 的 GPIO 端口映射表，可从芯海用户手册补）。
2. **动态优先**：写一个只发帧、不改系统的探针脚本，跑 4.2 的四组对照；同时抓 4.3 的 payload。这一步能把「MCU 能不能被命令切 host」从推测变成事实。
3. 只有 4.1/4.2 都有肯定答案，才值得动内核（`dr_mode=otg` + PAMU3 的处理，见《方案-USB自动主从》阶段 1）。

## 6. 探针帧（可直接用，等设备回来执行）

校验和模型已用固件自带的关机帧模板 `AA 60 07 00 04 00 15`（@`0xBB8C`）对过，算法是「前 N 字节累加取低 8 位」，完全吻合。

| 目的 | 字节（hex） |
|---|---|
| `0x0B` 参数 0 | `AA 60 08 00 0B 01 00 1E` |
| `0x0B` 参数 1 | `AA 60 08 00 0B 01 01 1F` |
| `0x0C` 无参 | `AA 60 07 00 0C 00 1D` |
| `0x0D` 参数 0 | `AA 60 08 00 0D 01 00 20` |
| `0x0D` 参数 1 | `AA 60 08 00 0D 01 01 21` |
| 应答 `0xA0`（AP 侧对 0x0A 事件的 ACK） | `AA 60 08 00 A0 01 00 B3` |

**前提（重要，会挡住动态验证）**：现在的 AP 侧驱动只做了读——`004-sy108-mcu-raw-frames.patch` 给的是 `0444` 的 `debugfs/sy108-mcu/frames` 日志节点，`docs/usb-mcu.md` 也写明「MCU GPIO、休眠、Nearby、主动断电、Modem 供电及 MCU 固件升级没有正式用户接口」。也就是说**用户态现在发不出上面任何一帧**，要测 `0x0B`/`0x0D` 必须先给驱动加一个只写节点（把收到的字节按 serdev 发出去即可，不解析、不回显），约 30 行。

这一步比改 DWC3 小得多，且不改任何现有行为，建议作为「阶段 0.5」：加 write 节点 → 跑四组对照 → 有结论再动 USB 角色。
