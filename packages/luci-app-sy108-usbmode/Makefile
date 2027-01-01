SCAN_DEPS := ../source.mk
SY108_RECIPE_DIR := $(dir $(realpath $(lastword $(MAKEFILE_LIST))))
include $(TOPDIR)/rules.mk
PKG_NAME:=luci-app-sy108-usbmode
PKG_VERSION:=1.0
PKG_RELEASE:=1
PKG_LICENSE:=GPL-2.0-only Apache-2.0
PKGARCH:=all
PKG_BUILD_DEPENDS:=luci-base/host
SY108_SOURCE_PATHS := packages/luci-app-sy108-usbmode
include $(SY108_RECIPE_DIR)../source.mk
include $(INCLUDE_DIR)/package.mk

Build/Prepare = $(call SY108/Prepare,$(PKG_BUILD_DIR))

define Package/luci-app-sy108-usbmode
  SECTION:=luci
  CATEGORY:=LuCI
  SUBMENU:=3. Applications
  TITLE:=SY108 USB role switching
  DEPENDS:=+udx-usbmode +luci-base
endef

define Build/Compile
endef

define Package/luci-app-sy108-usbmode/install
	$(INSTALL_DIR) $(1)
	$(CP) $(PKG_BUILD_DIR)/packages/luci-app-sy108-usbmode/root/. $(1)/
endef

$(eval $(call BuildPackage,luci-app-sy108-usbmode))
