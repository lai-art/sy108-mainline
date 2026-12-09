SCAN_DEPS := ../source.mk
SY108_RECIPE_DIR := $(dir $(realpath $(lastword $(MAKEFILE_LIST))))
include $(TOPDIR)/rules.mk
PKG_NAME:=udx-notify
PKG_VERSION:=1.0
PKG_RELEASE:=1
PKG_LICENSE:=GPL-2.0-only
SY108_SOURCE_PATHS := packages/udx-notify
include $(SY108_RECIPE_DIR)../source.mk
include $(INCLUDE_DIR)/package.mk

Build/Prepare = $(call SY108/Prepare,$(PKG_BUILD_DIR))

define Package/udx-notify
  SECTION:=net
  CATEGORY:=Network
  TITLE:=UDX typed WebSocket notify daemon
  DEPENDS:=+libubox +libubus +libblobmsg-json +libjson-c +libuci +libopenssl +procd
endef

define Package/udx-notify/conffiles
/etc/config/udx-notify
endef

define Build/Compile
	$(TARGET_CC) $(TARGET_CFLAGS) $(TARGET_CPPFLAGS) -std=c11 \
		-o $(PKG_BUILD_DIR)/udx-notifyd \
		$(PKG_BUILD_DIR)/packages/udx-notify/src/notify.c \
		$(TARGET_LDFLAGS) -ljson-c -lubus -lubox -lblobmsg_json -luci -lssl -lcrypto
endef

define Package/udx-notify/install
	$(INSTALL_DIR) $(1)
	$(CP) $(PKG_BUILD_DIR)/packages/udx-notify/files/. $(1)/
	$(INSTALL_DIR) $(1)/usr/sbin
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/udx-notifyd $(1)/usr/sbin/
	chmod 0755 $(1)/etc/init.d/udx-notify $(1)/etc/uci-defaults/95-udx-notify
endef
$(eval $(call BuildPackage,udx-notify))
