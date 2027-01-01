SCAN_DEPS := ../source.mk
SY108_RECIPE_DIR := $(dir $(realpath $(lastword $(MAKEFILE_LIST))))
include $(TOPDIR)/rules.mk

PKG_NAME:=udx-usbmode
PKG_VERSION:=1.0
PKG_RELEASE:=2
PKG_LICENSE:=GPL-2.0-only
PKGARCH:=all

SY108_SOURCE_PATHS := packages/udx-usbmode
include $(SY108_RECIPE_DIR)../source.mk
include $(INCLUDE_DIR)/package.mk

Build/Prepare = $(call SY108/Prepare,$(PKG_BUILD_DIR))

define Package/udx-usbmode
  SECTION:=net
  CATEGORY:=Network
  TITLE:=SY108 dual-kernel USB role switch
  DEPENDS:=+procd +uci +ubus +busybox +ubi-utils
endef

define Package/udx-usbmode/description
  The SY108 USB role is baked into each kernel's device tree (dr_mode), so the
  port cannot be flipped at run time. This package keeps two kernels
  (/etc/sy108-kernels/{device,host}.kernel) and switches by writing the chosen
  one into the UBI boot volume and rebooting. Manual switching is the default:
  `/usr/libexec/sy108-usbmode switch host|device` launches a detached background
  worker so LuCI/SSH calls return immediately, and `status` reports the active
  background switch. Boot-time auto probing is opt-in via `sy108-usbmode auto on`;
  it keeps device mode when a host enumerates the NCM gadget and switches to host
  when nothing does, with a bounded trial budget so an unattended board cannot
  reboot forever.
endef

define Package/udx-usbmode/conffiles
/etc/config/sy108_usbmode
endef

define Build/Compile
endef

define Package/udx-usbmode/install
	$(INSTALL_DIR) $(1)
	$(CP) $(PKG_BUILD_DIR)/packages/udx-usbmode/files/. $(1)/
	chmod 0755 $(1)/etc/init.d/sy108-usb-auto \
		$(1)/usr/libexec/sy108-usbmode $(1)/usr/libexec/sy108-usb-auto \
		$(1)/etc/hotplug.d/net/50-udx-usb-lan
endef

$(eval $(call BuildPackage,udx-usbmode))
