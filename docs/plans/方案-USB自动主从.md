# SY108 USB 口自动主从（插电脑=Device / 插网卡=Host）方案

> 2026-12-09。本文只写能拿出证据的部分；没有证据的地方单列成「待测」，不写成结论。

## 0. 先说结论

1. **软件骨架已经齐了**：`udx-otg`（运行期写 DWC3 role switch、拆/建管理 gadget、失败回滚）和 MCU 未知帧转发（`92-sy108-otg` 记日志）都在仓库里，默认关闭只观测。
2. **还差三件没被证实的事**：VBUS 检测到底可不可用、MCU 在 host 角色下能不能给 5V、MCU 会不会在「插网卡」时上报事件。这三件不落地，自动判定就只能靠猜。
3. **11 月那次「dr_mode=otg 就回退 Recovery」的根因已经定位**，不是 OTG 不可用，而是 PAMU3 与 OTG 在驱动里互斥（见 1.3）。

## 1. 已证实的事实

| # | 事实 | 证据 |
|---|---|---|
| 1.1 | DWC3 支持运行期主从切换，且允许用户态写 `role` | 内核 `drivers/usb/dwc3/drd.c`：`dwc3_setup_role_switch()` 里 `allow_userspace_control = true` |
| 1.2 | 但 `dwc3_set_mode()` 只在 `dr_mode == "otg"` 时生效，`peripheral`/`host` 是静态的 | `core.c:295-296`：`if (dwc->dr_mode != USB_DR_MODE_OTG) return;` |
| 1.3 | **带 `sprd,pamu3-offload` 的节点一旦不是 peripheral，控制器 probe 直接失败** | `core.c:2477`：`if (dwc->pamu3_capable && dwc->dr_mode != USB_DR_MODE_PERIPHERAL) { ret = -EOPNOTSUPP; goto ... }` |
| 1.4 | 11-11 的 `003-sy108-usb-host-role-switch.patch` 只改了 `dr_mode`，没动 `sprd,pamu3-offload` | `git show 4d9f5b6^:integration/.../003-...patch`（补丁只加 `dr_mode="otg"; usb-role-switch; role-switch-default-mode="peripheral"`） |
| 1.5 | 由 1.3+1.4 推出回退 Recovery 的链路：控制器 probe 失败 → 没有 `/sys/class/udc/29100000.usb` → 管理 gadget 建不起来 → `boot_management_ready()` 判失败（`packages/udx-upgrade/src/boot-state.c:389-401`）→ 试启动看门狗按设计回 Recovery | 同上 + `4d9f5b6` 提交说明 |
| 1.6 | HOST-only 已经被验证可行，做法是**去掉 `sprd,pamu3-offload` + `dr_mode="host"`** | `wifi-host` 分支 `900-usb-host.patch`，产物 `out/firmware/SY108-HOST-*` |
| 1.7 | AP 侧没有 5V VBUS 源 | 设备实测：`/sys/class/regulator` 33 个，只有 `vddusb33`（3.3V），无 vbus/otg 稳压器 |
| 1.8 | CC 线没接到 SC2730，PMIC 侧的 Type-C 判断不可用 | `docs/verified-changes.md`：`0x3e0 DBG1=0x100`、无 partner、IRQ 恒 0 |
| 1.9 | MCU 协议现在只有 4 条已知帧：ADC / 版本 / 关机 / USB 重连（`0x0a`，1 字节） | `004-sy108-mcu-raw-frames.patch` + `docs/usb-mcu.md`；设备上 `mcu-events.log` 为空 |
| 1.10 | 未知帧会被转发到用户态：`MCU_SEQ/MCU_MINOR/MCU_DATA`，落在 `/run/udx-usb/mcu-events.log` | `92-sy108-otg` + `004` 补丁 |
| 1.11 | `udx-usb-gadget start` 不等 UDC，UDC 不在就直接报错退出 | `gadget.sh:248`：`[ -d "$UDX_UDC_CLASS/$UDX_UDC" ] || { g_error '... is absent'; return 1; }` |
| 1.12 | role switch 路径下 gadget 初始化在 workqueue 里，前面还有 100ms 核软复位 | `core.c:230`（`msleep(100)`）+ `core.c:291-303`（`queue_work`） |
| 1.13 | 试启动窗口 `30–600s`，判据要「UDC 绑定 + applied 文件」 | `components/system/runtime.c:274-291`、`boot-state.c:389` |

设备侧现状（2026-12-09 实测）：`dr_mode=peripheral`、无 `/sys/class/usb_role`、`udx-otg status` 报 `role=unavailable`、`extcon0`(sc2730-typec) 与 `extcon1`(extcon_usb0) 状态全 0、`typec/port0` 存在但无 partner。

**2026-12-10 补充（固件逆向，详见《MCU固件逆向-USB角色》）**：现在的口是内口+外口合并后的完整口，由 MCU 做 Type-C/PD 主控。V08 固件里已确认：A 口有 SNK/SRC/NoDetect 三态、支持双向 PR_SWAP、VBUS 经 Q1/Q2/Q7 可对外供电、PA10/PB0 两路 VBUS ADC 采样、设备类型里有「OTG device」一档、PA4 负责在「手机支路」与「modem 支路」之间切换。也就是说 **MCU 侧的 source/供电能力是存在的**，剩下的是它愿不愿意、以及在什么条件下把 A 口交给 modem 并开 5V。

## 2. 三个未知，必须先测

| 问题 | 怎么测 | 判定 | 不成立会怎样 |
|---|---|---|---|
| Q1 VBUS 能不能被 AP 读到 | 插到电脑上，看 `/sys/class/extcon/extcon1/state` 是否从 0 变 1；同时看 `extcon0` | 变 1 即可用 | 读不到就只能等 MCU 事件，且「插了但没供电」这种情况无法区分 |
| Q2 MCU 在 host 场景下给不给 5V、A 口会不会切到 modem | 固件已证有 VBUS 通路（Q1/Q2/Q7），但 PA4 指向谁要实测：插 U 盘/网卡到 A 口，看 AP 是否枚举到设备 + 量 A 口 VBUS | 枚举到 + 有 5V | 若 PA4 在 SRC 态指向手机，AP 永远看不到设备，必须改 MCU 固件，软件无解 |
| Q3 MCU 的插入事件语义，以及 0x0B/0x0D 两条命令 | 依次：插电脑 → 拔；插网卡 → 拔；空口上电。每步抓 `/sys/kernel/debug/sy108-mcu/frames` 与 `/run/udx-usb/mcu-events.log`；另发 `0x0B 00/01`、`0x0D 00/01` 四组对照 | 三种插拔的 minor/payload 可区分；两条命令至少一条能让 A 口进 source | 退化成「VBUS 有=Device；有事件且 VBUS 无=Host」，插电脑关机时会误判 |

Q3 的采集命令（设备侧，只读）：

```sh
cat /sys/kernel/debug/sy108-mcu/frames | tail -40
tail -20 /run/udx-usb/mcu-events.log
for d in /sys/class/extcon/*; do echo "$d"; cat $d/state; done
cat /sys/class/udc/29100000.usb/state /sys/class/udc/29100000.usb/current_speed
```

## 3. 实施路线

### 阶段 0：观测（0 行代码，风险 0）
按 Q1/Q3 采三轮数据，产出一张「插什么 → MCU 发什么 → VBUS 什么状态」的对照表。没有这张表，后面的判定规则都是拍脑袋。

### 阶段 1：让 OTG 能启动（两条路，先 A 后 B）

- **A（验证车）**：打一个测试镜像 —— main DTS 覆盖为 `dr_mode="otg"; usb-role-switch; role-switch-default-mode="peripheral"`，同时**去掉 `sprd,pamu3-offload`**（绕开 `core.c:2477`），recovery DTS 保持 `peripheral`。目的是先确认「role switch 能写、host 下 xHCI 能起、网卡能枚举」。
  - 代价：NCM 掉回软件路径（就是 Recovery 那条路），SS 吞吐会明显下降，绝不能进主线。
- **B（生产目标）**：改 `core.c` 的探测条件，允许 `pamu3_capable + otg`；gadget 角色时 attach offload，切 host 前先 detach（`dwc3_pamu3_attach/detach`，`core.c:2590/2632`，SIPA 侧已有 generation 计数，支持重挂）。这条能保住管理口性能，但要动内核，必须单独验证。
- 两条路共同点：`dr_mode` **只在 `udx710-sy108.dts` 里覆盖**，别改共享的 `udx710-sy108.dtsi`——11-11 那次 main/recovery 两套 DTB 一起变 otg，是把自己退路也堵了。
- 试启动窗口临时调到 600s：`/etc/udx-trial-seconds` 写 `600`；并在 init 早期落一份 `/root/usb-boot.log`（`dmesg | grep -i dwc3`、`ls /sys/class/udc`、`ls /sys/class/usb_role`），失败才有证据看。

### 阶段 2：修 gadget 启动竞态（小改，必做）
`udx-usb-gadget start` 在建 gadget 前加「等 UDC 最多 5s」（`g_preflight` 之前循环 `[ -d $UDX_UDC_CLASS/$UDX_UDC ]`，每 200ms 一次）。理由见 1.11+1.12：role switch 把 gadget 初始化推迟到 workqueue + 100ms 软复位，procd 先跑就会撞空。

### 阶段 3：自动判定状态机（用户态，`udx-otg` + 热插拔脚本）

判定顺序（带来源标签，便于排障）：

1. 上电 → **device**（管理口优先，和现在完全一致）。
2. 收到插入事件后等 800ms 再采样 VBUS：
   - 有 VBUS → 保持/回 device（对面是主机）。
   - 无 VBUS → 判 host，写 `reason=mcu-insert-no-vbus`。
3. host 期间每 2s 采样 VBUS，一旦出现 → 立即 `udx-otg exit`（对面变成主机了，比如电脑开机）。
4. 收到拔出事件 → `udx-otg exit`，重建管理 gadget（已有逻辑）。
5. 连续 3 次切换失败 → 锁死 device，写 `/run/udx-usb/otg-error`，并 `logger` 记录。

MCU 侧控制通道（2026-12-10 逆向新增）：V08 固件有 `0x0B`、`0x0D` 两条带 0/1 布尔参数的命令，AP 侧驱动从未用过。等动态验证确认哪条能把 A 口切到 source（见《MCU固件逆向-USB角色》4.2），就把「进 host」做成两步：先发命令让 MCU 供 5V 并保持 Rp，再把 DWC3 切 host；退出时反过来。

安全闸：进入 host 前检查是否还有别的管理面（`br-lan` 有 link 或 `ubus call network.wireless status` 有 up 的 radio）。**一个都没有就拒绝自动切 host**，只留手动按钮——因为主镜像仓库里没有 Wi-Fi 配置（`/etc/config/wireless`、hostapd 包都不在），host 一开 USB 管理口就消失。

### 阶段 4：状态上报与界面
`packages/udx-device/src/device.c` 的 `usb_status()` 增 `role` / `peer`（前端已经按缺字段降级）。host 时 `peer` 从 `/sys/bus/usb/devices/*/idVendor:idProduct` + `product` 取，看板那格直接显示 `Host · USB 3.0 · <网卡型号>`。

### 阶段 5：验收清单

| 场景 | 期望 | 检查 |
|---|---|---|
| 空口上电 | device，管理口正常 | `udx-otg status` = device，`/sys/class/udc/.../state` 有值 |
| 插电脑 | 保持 device，不断链 | 电脑侧网卡不掉，`mcu-events.log` 有记录 |
| 插 USB 网卡 | 切 host，网卡枚举 | `/sys/bus/usb/devices` 出现设备；`ip link` 出现 eth1 |
| host 下拔网卡 | 回 device，管理口恢复 | UDC 重新绑定，`applied` 在 |
| host 下电脑再插上 | 2s 内回 device | VBUS 一出现就切回 |
| 反复插拔 10 次 | 不锁死、不漏事件 | `otg-error` 不存在，日志连续 |

## 4. 风险与回退

- **失联**：host 期间 USB 管理口必然消失；没有 LAN/Wi-Fi 就只能现场断电重来。自动模式必须带阶段 3 的安全闸。
- **试启动回退 Recovery**：这是设计内的保护，不是变砖；但每次试错都要重刷，成本高，所以阶段 1 先放 `usb-boot.log`。
- **PAMU3/SIPA 顺序**：切 host 前若 SIPA 没 detach，xHCI 起来可能撞内存/中断。B 路线必须验证「host→device→host」循环 10 次不崩。
- **VBUS 倒灌**：host 时我们供 5V，若对面同时供 5V，硬件上要看有没有防倒灌；这是板级问题，软件无法兜。
- **回退开关**：`uci set udx-usb.main.otg_auto=0` 立即回到「只观测」；固件回退到 `v2026.12.09-2`。

## 5. 还需要你确认的两件事

1. ~~这个口是内口还是外口~~ **已确认：内口+外口合并成一个完整口，由 MCU 统一管 CC/供电/routing。**
2. MCU 固件能不能改？逆向结果（《MCU固件逆向-USB角色》）显示 V08 里 source/DFP/VBUS 通路都在，但 PA4 在 source 态指向手机还是 modem 还没定死；如果实测指向手机且固件不能改，自动 host 就只能放弃。
3. host 期间管理面走 LAN 口可以接受吗？还是自动切换只做「有 LAN link 才允许」？
