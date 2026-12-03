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

# 内核二进制：GitHub Release 就是一个 gzip 单文件，不是 tar 包，套不进 OpenWrt
# 默认的 PKG_SOURCE 解包流程，所以在 Prepare 里自己下、自己校验、自己解压。
# 下到 DL_DIR 里做缓存，重复构建不再走网络；hash 对不上直接失败，不装可疑文件。
# gh-proxy 是备用源：CI 里直连 GitHub 偶尔会断。
#
# ⚠️ MetaCubeX 的 tag 和资产名都带 v 前缀：tag 是 v1.19.34，资产是
# mihomo-linux-arm64-v1.19.34.gz。PKG_VERSION 必须保持不带 v（OpenWrt 的版本
# 语义要它），所以这里单独拆一个 MIHOMO_TAG 出来拼 URL。
# 2026-12-02 起连续 6 次构建全挂在这一条：直连和 gh-proxy 都返回 404，
# 报 "mihomo: 二进制下载失败"，看上去像网络问题，其实是自己拼错了 URL。
# 同目录的 files/usr/libexec/mihomo-fetch 一直是正确的（VERSION 默认 v1.19.34），
# 两处口径必须一致，改一处就要改另一处。
MIHOMO_TAG:=v$(PKG_VERSION)
MIHOMO_ASSET:=mihomo-linux-arm64-$(MIHOMO_TAG).gz
MIHOMO_URL:=https://github.com/MetaCubeX/mihomo/releases/download/$(MIHOMO_TAG)/$(MIHOMO_ASSET)
MIHOMO_SHA256:=daaf78a6240a282cdfd75bcbf98fe321f6bd52765cc29e79f344191198f0b50f
MIHOMO_GZ:=$(DL_DIR)/$(MIHOMO_ASSET)

define Build/Prepare
	$(call SY108/Prepare,$(PKG_BUILD_DIR))
	$(INSTALL_DIR) $(DL_DIR)
	if [ ! -s $(MIHOMO_GZ) ]; then \
		echo "== 下载 $(MIHOMO_ASSET)"; \
		( curl -fL --retry 3 --connect-timeout 20 -o $(MIHOMO_GZ).part $(MIHOMO_URL) || \
		  curl -fL --retry 3 --connect-timeout 20 -o $(MIHOMO_GZ).part https://gh-proxy.com/$(MIHOMO_URL) || \
		  wget -q -O $(MIHOMO_GZ).part $(MIHOMO_URL) || \
		  wget -q -O $(MIHOMO_GZ).part https://gh-proxy.com/$(MIHOMO_URL) ) || \
			{ rm -f $(MIHOMO_GZ).part; echo "mihomo: 二进制下载失败" >&2; exit 1; }; \
		mv $(MIHOMO_GZ).part $(MIHOMO_GZ); \
	fi
	echo "$(MIHOMO_SHA256)  $(MIHOMO_GZ)" | sha256sum -c - || { rm -f $(MIHOMO_GZ); exit 1; }
	gunzip -c $(MIHOMO_GZ) > $(PKG_BUILD_DIR)/mihomo.bin
	chmod 755 $(PKG_BUILD_DIR)/mihomo.bin
endef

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
  # 二进制内置进镜像（Build/Prepare 里下载解压，install 段装到 /usr/bin）。
  # 旧做法是运行时下载 gz 到 overlay、每次启动解压 55MB 到 /tmp（tmpfs = 内存），
  # 在一台 203MB 内存的机器上白占 56MB。实测 rootfs 卷容量 48.1MB、squashfs
  # 只用了 14.6MB，装得下（旧注释写的"分区只有 14MB"是错的，那只是当前用量）。
  # curl + ca-bundle 仍然要：订阅拉取和 /usr/libexec/mihomo-fetch 热更新都靠它。
  DEPENDS:=+curl +ca-bundle
endef

define Package/mihomo/conffiles
# 只把 uci 配置当 conffile：它是唯一数据源，用户改的东西都在里面（订阅源、
# 自定义分流、DNS、端口）。config.yaml 是 mihomo-gen 的产物，每次启动重建，
# 标成 conffile 只会在升级时留下 config.yaml-opkg 垃圾。
/etc/config/mihomo
endef

define Package/mihomo/install
	$(INSTALL_DIR) $(1)/etc/init.d $(1)/etc/config $(1)/etc/mihomo/rules \
		$(1)/usr/libexec $(1)/usr/bin $(1)/etc/uci-defaults
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/packages/mihomo/files/etc/init.d/mihomo $(1)/etc/init.d/
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/packages/mihomo/files/usr/libexec/mihomo-fetch $(1)/usr/libexec/
	# 配置生成器：从 uci 生成完整 config.yaml。原先漏装了 ——
	# 设备上那份是手工传的，新刷的机器根本没有这个文件，界面上加订阅源会直接失败。
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/packages/mihomo/files/usr/libexec/mihomo-gen $(1)/usr/libexec/
	$(INSTALL_CONF) $(PKG_BUILD_DIR)/packages/mihomo/files/etc/config/mihomo $(1)/etc/config/
	# 内核本体：squashfs 里是压缩存的，运行时直接 mmap 执行，不再解压到 /tmp。
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/mihomo.bin $(1)/usr/bin/mihomo
	# 注意：**不打包 config.yaml**。
	# 它由 mihomo-gen 从 uci 生成，固件里带一份就等于预置了订阅源和节点 ——
	# 刷完机内核直接读它就通了，用户根本没添加过任何源。
	# 现在出厂就是「没有配置、没有源、没有节点」，第一次加源时才生成第一份。
	# 分流表：3328 条国内域名，约 116KB。不放 conffiles —— 它属于规则数据，
	# 每次升级都该跟着包走；用户自己的配置在 config.yaml 和 uci 里。
	$(INSTALL_DATA) $(PKG_BUILD_DIR)/packages/mihomo/files/etc/mihomo/rules/cn-domain.txt $(1)/etc/mihomo/rules/
	# 首次启动把代理/流量统计的目录加进 sysupgrade 保留列表，
	# 否则升级后订阅源、分流规则、流量统计全丢。
	$(INSTALL_BIN) $(PKG_BUILD_DIR)/packages/mihomo/files/etc/uci-defaults/95-mihomo-backup-list $(1)/etc/uci-defaults/
endef

define Package/mihomo/postinst
#!/bin/sh
[ -n "$${IPKG_INSTROOT}" ] && exit 0
# 二进制随包走，不再联网下载。只有用户手动删掉 /usr/bin/mihomo 时才提示。
[ -x /usr/bin/mihomo ] || \
	echo "mihomo: /usr/bin/mihomo 缺失，可执行 /usr/libexec/mihomo-fetch 重新获取"
# 出厂不自启：代理必须先有订阅源才有意义，刷完系统直接开机会是一个没有节点的空壳。
# 升级场景例外 —— 已经有订阅源说明用户在用它，保持自启，别让人升级完突然断网。
if uci -q show mihomo 2>/dev/null | grep -q "=source"; then
	/etc/init.d/mihomo enable
else
	/etc/init.d/mihomo disable
fi
exit 0
endef

$(eval $(call BuildPackage,mihomo))
