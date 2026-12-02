SCAN_DEPS := ../source.mk
SY108_RECIPE_DIR := $(dir $(realpath $(lastword $(MAKEFILE_LIST))))
include $(TOPDIR)/rules.mk
PKG_NAME:=luci-app-udx-home
PKG_VERSION:=1.0.0
PKG_RELEASE:=1
PKG_LICENSE:=Apache-2.0
SY108_SOURCE_PATHS := packages/luci-app-udx-home
include $(SY108_RECIPE_DIR)../source.mk
include $(INCLUDE_DIR)/package.mk

Build/Prepare = $(call SY108/Prepare,$(PKG_BUILD_DIR))

# Empty on purpose — do NOT delete this block.
#
# include/package.mk ships a default Build/Compile that runs
#   $(MAKE) -C $(PKG_BUILD_DIR)/
# This package is pure resources (ucode template/controller + css/js/png);
# SY108/Prepare lays the sources out under $(PKG_BUILD_DIR)/packages/<name>/
# and leaves no Makefile at the root of $(PKG_BUILD_DIR), so the default
# implementation would die with "No targets specified and no makefile found".
# This is exactly how run #71 failed for luci-theme-mwrt. See
# 经验与踩坑记录.md 坑 23.
define Build/Compile
endef

define Package/luci-app-udx-home
  SECTION:=luci
  CATEGORY:=LuCI
  TITLE:=SY108 mwrt-style home overview page
  DEPENDS:=+luci-base +rpcd-mod-ucode +ucode-mod-fs +ucode-mod-uci +jsonfilter +curl
endef

# 探针脚本必须可执行。$(CP) 带 -p 会保留源文件模式，但本仓库在 Windows 上
# core.filemode=false，进索引时是 100644 —— 构建树里就没有 x 位，装到设备上
# 直接 execve 失败，症状是整窗"检测失败"而没有任何报错。这里显式补一次，
# 不依赖 git 记的模式；控制器那边同时用 /bin/sh 调它，两道保险。
define Package/luci-app-udx-home/install
	$(CP) $(PKG_BUILD_DIR)/packages/luci-app-udx-home/root/. $(1)/
	chmod 0755 $(1)/usr/libexec/udx-egress-probe
	chmod 0755 $(1)/usr/libexec/udx-netusage
	chmod 0755 $(1)/etc/init.d/udx-netusage
	chmod 0755 $(1)/etc/uci-defaults/96-udx-netusage-init
endef

$(eval $(call BuildPackage,luci-app-udx-home))
