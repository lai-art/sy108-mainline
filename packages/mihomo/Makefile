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
	$(INSTALL_DIR) $(1)/etc/init.d $(1)/etc/mihomo $(1)/usr/libexec
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/packages/mihomo/files/etc/init.d/mihomo $(1)/etc/init.d/
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/packages/mihomo/files/usr/libexec/mihomo-fetch $(1)/usr/libexec/
	$(INSTALL_CONF) $(PKG_BUILD_DIR)/packages/mihomo/files/etc/mihomo/config.yaml $(1)/etc/mihomo/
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
