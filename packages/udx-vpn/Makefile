# SPDX-License-Identifier: GPL-2.0-only
# SY108 VPN 组件包：EasyTier/ZeroTier 预编译二进制 + 配置 + rpcd 插件
# EasyTier/ZeroTier 二进制为外部预编译产物（aarch64 musl），仅安装不编译；
# rpcd 插件 rpcd-vpn（ubus 对象 udx.vpn）由 src/rpcd-vpn.c 本包编译，
# 安装到 /usr/libexec/rpcd/udx.vpn（rpcd exec 插件的 ubus 对象名 = 插件
# 文件名，必须带点与 acl.d / 前端 rpc.declare 的 "udx.vpn" 一致）。
# 安装统一走 INSTALL_BIN/INSTALL_CONF（install -m 强制权限），
# 不依赖 tar 解包权限，规避 Windows 打包丢执行位问题。
SCAN_DEPS := ../source.mk
SY108_RECIPE_DIR := $(dir $(realpath $(lastword $(MAKEFILE_LIST))))
include $(TOPDIR)/rules.mk
PKG_NAME:=udx-vpn
PKG_VERSION:=1.0
PKG_RELEASE:=1
PKG_LICENSE:=GPL-2.0-only
PKG_BUILD_DEPENDS:=luci-base/host
SY108_SOURCE_PATHS := packages/udx-vpn
include $(SY108_RECIPE_DIR)../source.mk
include $(INCLUDE_DIR)/package.mk

Build/Prepare = $(call SY108/Prepare,$(PKG_BUILD_DIR))

# 不依赖 +kmod-tun：本树 target/linux/sprd/udx710/config-7.3 里 TUN 是 =y
# （已编进内核，built_config 中 kernel.config:CONFIG_TUN=y），镜像里没有也
# 不该有 kmod-tun 包。写成 +kmod-tun 只会在镜像里多一个空 ipk。
# /dev/net/tun 由 devtmpfs 按 misc 设备自动生成（CONFIG_DEVTMPFS_MOUNT=y）。
# libpthread 显式声明：rpcd-vpn.c 用 pthread_mutex 给 vpn 密钥加进程内锁。
# +firewall4：后端用 uci 建 firewall zone 再 reload，没有 fw4 时静默失败。
# +luci-app-udx 是单向依赖：两个页面 require 'udx'（那台机器上的 udx.js 带
# udx.message），但 luci-app-udx 绝不反向依赖本包 —— 否则 udx-vpn 编译失败
# 会连带整个 LuCI 装不上，且形成循环依赖。
define Package/udx-vpn
  SECTION:=net
  CATEGORY:=Network
  TITLE:=SY108 VPN (EasyTier/ZeroTier)
  DEPENDS:=+libubus +libubox +libjson-c +libopenssl +libpthread +rpcd \
	+firewall4 +luci-app-udx
endef

define Package/udx-vpn/description
 Prebuilt EasyTier/ZeroTier binaries, config and rpcd plugin (udx.vpn) for SY108.
endef

define Package/udx-vpn/conffiles
/etc/vpn/easytier/config.yaml
/etc/vpn/zerotier/network
/etc/config/udx-vpn
endef

define Build/Compile
	$(TARGET_CC) $(TARGET_CPPFLAGS) $(TARGET_CFLAGS) -std=c11 \
	 $(PKG_BUILD_DIR)/packages/udx-vpn/src/rpcd-vpn.c \
	 $(TARGET_LDFLAGS) -ljson-c -lcrypto -o $(PKG_BUILD_DIR)/rpcd-vpn
	# EasyTier/ZeroTier LuCI 视图的 _() 文案需要编译成 lmo，否则中文界面显示英文
	po2lmo $(PKG_BUILD_DIR)/packages/udx-vpn/po/zh_Hans/udx-vpn.po \
	 $(PKG_BUILD_DIR)/udx-vpn.zh-cn.lmo
endef

define Package/udx-vpn/install
	$(INSTALL_DIR) $(1)/usr/bin
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/packages/udx-vpn/files/easytier-core $(1)/usr/bin/
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/packages/udx-vpn/files/easytier-cli $(1)/usr/bin/
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/packages/udx-vpn/files/zerotier-one $(1)/usr/bin/
	$(LN) zerotier-one $(1)/usr/bin/zerotier-cli
	$(LN) zerotier-one $(1)/usr/bin/zerotier-idtool
	$(INSTALL_DIR) $(1)/etc/vpn/easytier
	$(INSTALL_CONF) $(PKG_BUILD_DIR)/packages/udx-vpn/files/config.yaml $(1)/etc/vpn/easytier/config.yaml
	$(INSTALL_DIR) $(1)/etc/vpn/zerotier
	touch $(1)/etc/vpn/zerotier/network
	$(INSTALL_DIR) $(1)/etc/init.d
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/packages/udx-vpn/files/etc/init.d/udx-easytier $(1)/etc/init.d/
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/packages/udx-vpn/files/etc/init.d/udx-zerotier $(1)/etc/init.d/
	$(INSTALL_DIR) $(1)/etc/config
	$(INSTALL_CONF) $(PKG_BUILD_DIR)/packages/udx-vpn/files/etc/config/udx-vpn $(1)/etc/config/udx-vpn
	$(INSTALL_DIR) $(1)/usr/libexec/rpcd
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/rpcd-vpn $(1)/usr/libexec/rpcd/udx.vpn
	# 前端两个页面 + 菜单 + ACL 跟着本包走：菜单项挂 admin/udx/* 下（与首页
	# 同一父级），但 acl 组用本包自己的 "udx-vpn"，不动 luci-app-udx 的文件。
	$(INSTALL_DIR) $(1)/www/luci-static/resources/view/vpn
	$(INSTALL_DATA) $(PKG_BUILD_DIR)/packages/udx-vpn/root/www/luci-static/resources/view/vpn/easytier.js $(1)/www/luci-static/resources/view/vpn/
	$(INSTALL_DATA) $(PKG_BUILD_DIR)/packages/udx-vpn/root/www/luci-static/resources/view/vpn/zerotier.js $(1)/www/luci-static/resources/view/vpn/
	$(INSTALL_DIR) $(1)/usr/share/luci/menu.d
	$(INSTALL_DATA) $(PKG_BUILD_DIR)/packages/udx-vpn/root/usr/share/luci/menu.d/udx-vpn.json $(1)/usr/share/luci/menu.d/
	$(INSTALL_DIR) $(1)/usr/share/rpcd/acl.d
	$(INSTALL_DATA) $(PKG_BUILD_DIR)/packages/udx-vpn/root/usr/share/rpcd/acl.d/udx-vpn.json $(1)/usr/share/rpcd/acl.d/
	# 中文翻译目录：LuCI 加载 /usr/lib/lua/luci/i18n/*.zh-cn.lmo
	$(INSTALL_DIR) $(1)/usr/lib/lua/luci/i18n
	$(INSTALL_DATA) $(PKG_BUILD_DIR)/udx-vpn.zh-cn.lmo $(1)/usr/lib/lua/luci/i18n/
	# keep.d：/etc/vpn/zerotier/（identity.secret + networks.d）必须跨刷机保留，
	# 否则每次 sysupgrade 都换一个新 node id、虚拟 IP 跟着变。
	$(INSTALL_DIR) $(1)/lib/upgrade/keep.d
	$(INSTALL_DATA) $(PKG_BUILD_DIR)/packages/udx-vpn/files/lib/upgrade/keep.d/udx-vpn $(1)/lib/upgrade/keep.d/
endef

$(eval $(call BuildPackage,udx-vpn))
