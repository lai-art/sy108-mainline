SCAN_DEPS := ../source.mk
SY108_RECIPE_DIR := $(dir $(realpath $(lastword $(MAKEFILE_LIST))))
include $(TOPDIR)/rules.mk
PKG_NAME:=mihomo
PKG_VERSION:=1.19.34
PKG_RELEASE:=1
PKG_LICENSE:=GPL-3.0
SY108_SOURCE_PATHS := packages/mihomo
include $(SY108_RECIPE_DIR)../source.mk
include $(INCLUDE_DIR)/package.mk

Build/Prepare = $(call SY108/Prepare,$(PKG_BUILD_DIR))

# Empty on purpose — do NOT delete this block.
#
# 这是个"纯资源"包：只有 init 脚本 + config + 一个安装后才去下载二进制的 fetch 脚本，
# 没有要编译的源码。include/package.mk 默认带一个 Build/Compile 会跑
#   $(MAKE) -C $(PKG_BUILD_DIR)/
# 而 PKG_BUILD_DIR 里根本没有 Makefile，于是
#   make[4]: *** No targets specified and no makefile found.  Stop.
# 2026-12-02 的三次构建失败（3c3236a / 2609341 / f73edcd）全是这一条。
# 仓库里另外 12 个纯资源包（luci-theme-* / udx-runtime / udx-speedtest …）都写了同样的空覆盖。
define Build/Compile
endef

define Package/mihomo
  SECTION:=net
  CATEGORY:=Network
  TITLE:=Mihomo proxy core (Clash Meta) for automatic subscription based egress
  URL:=https://github.com/MetaCubeX/mihomo
  # 不在编译期打包二进制：镜像分区只有 14MB，静态二进制 55MB 放不进去。
  # 装到 overlay 由安装后脚本按需下载，用户可自行决定要不要装。
  DEPENDS:=+curl +ca-bundle
endef

define Package/mihomo/conffiles
/etc/mihomo/config.yaml
endef

define Package/mihomo/install
	$(INSTALL_DIR) $(1)/etc/init.d $(1)/etc/mihomo/rules $(1)/usr/libexec
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/packages/mihomo/files/etc/init.d/mihomo $(1)/etc/init.d/
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/packages/mihomo/files/usr/libexec/mihomo-fetch $(1)/usr/libexec/
	$(INSTALL_CONF) $(PKG_BUILD_DIR)/packages/mihomo/files/etc/mihomo/config.yaml $(1)/etc/mihomo/
	# 分流表：3328 条国内域名，约 50KB。不放 conffiles —— 它属于规则数据，
	# 每次升级都该跟着包走；用户自己的配置只在 config.yaml 里。
	$(INSTALL_DATA) $(PKG_BUILD_DIR)/packages/mihomo/files/etc/mihomo/rules/cn-domain.txt $(1)/etc/mihomo/rules/
endef

define Package/mihomo/postinst
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] && exit 0
# 二进制不在包里，首次安装后拉一次。失败只提示不报错，
# 因为离线环境装包也会走到这里。
if [ ! -x /usr/bin/mihomo ]; then
	/usr/libexec/mihomo-fetch >/dev/null 2>&1 || \
		echo "mihomo: 内核未安装，请联网后执行 /usr/libexec/mihomo-fetch"
fi
/etc/init.d/mihomo enable
exit 0
endef

$(eval $(call BuildPackage,mihomo))
