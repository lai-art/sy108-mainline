#!/bin/sh
# 快速语法门禁：本地和 CI 共用的 -Werror 编译检查。
#
# 为什么要有它：
#   packages/udx-cellular/build-native.sh 和 udx-cpnv 的 Build/Compile 都带
#   -Werror。少一个 #include、多一个没用到的参数，都会让整机构建跑完 40~60 分钟
#   才失败，而远端日志经常取不回来（CI #195/#196 就卡在这里，最后是本地复现才
#   定位到 sms_history.c 缺 <pthread.h>）。用宿主编译器只做 -fsyntax-only，
#   两分钟就能给出同样的结论，放在 build 之前当门禁。
#
# 用法：
#   tools/check/native-syntax.sh                 # 临时拉取 OpenWrt 头文件（需要网络）
#   tools/check/native-syntax.sh --headers DIR   # 复用已有头文件目录
#   CC=gcc-13 tools/check/native-syntax.sh       # 换编译器
#
# 头文件目录需要包含 libubox/*.h、libubus.h、ubusmsg.h、uci.h、uci_config.h，
# 以及 json-c / openssl / alsa / lz4 的系统头文件。
#
# 注意：只做语法与告警检查，不链接，不能替代真实构建。
set -eu

ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
HEADERS=''
while [ $# -gt 0 ]; do
	case $1 in
	--headers)
		HEADERS=${2:?--headers 后面要跟目录}
		shift 2
		;;
	-h | --help)
		sed -n '2,22p' "$0"
		exit 0
		;;
	*)
		echo "native-syntax: 未知参数 $1" >&2
		exit 2
		;;
	esac
done

TMP=''
cleanup() {
	[ -n "$TMP" ] && rm -rf "$TMP"
}
trap cleanup EXIT INT TERM

if [ -z "$HEADERS" ]; then
	TMP=$(mktemp -d)
	HEADERS=$TMP/inc
	mkdir -p "$HEADERS/libubox"
	for repo in libubox ubus uci; do
		git clone --quiet --depth 1 "https://github.com/openwrt/$repo.git" "$TMP/$repo"
	done
	# 头文件位置随上游仓库长得不一样（根目录 / include/ 子目录都出现过），
	# 一律**整目录收**.h，少拷一个 ubus_common.h 就会让 libubus.h 直接报错。
	for src in "$TMP"/libubox/*.h "$TMP"/libubox/include/*.h; do
		[ -e "$src" ] && cp "$src" "$HEADERS/libubox"/
	done
	for src in "$TMP"/ubus/*.h "$TMP"/ubus/include/*.h; do
		[ -e "$src" ] && cp "$src" "$HEADERS"/
	done
	for src in "$TMP"/uci/*.h "$TMP"/uci/include/*.h; do
		[ -e "$src" ] && cp "$src" "$HEADERS"/
	done
	# uci_config.h 是 uci 构建期生成的，缺了给个空桩（语法检查够用）
	[ -e "$HEADERS/uci_config.h" ] || : >"$HEADERS/uci_config.h"
	for need in libubus.h ubus_common.h ubusmsg.h uci.h libubox/blobmsg.h; do
		[ -e "$HEADERS/$need" ] || {
			echo "native-syntax: 头文件不全，缺 $need" >&2
			exit 1
		}
	done
fi

CC=${CC:-gcc}
CFLAGS=${CFLAGS:--Os -Wall -Wextra -Werror}
# 关掉 glibc fortify：目标系统是 musl，没有 __builtin___snprintf_chk /
# __builtin___write_chk 那一套。留着会报出 musl 构建永远不会出现的假阳性
# （voice.c 的 format-truncation、service.c 的 write unused-result 都属于这类）。
# 不加 -D_GNU_SOURCE：cellular 的 common.h / voice_media.c 自己 #define 了它，
# 命令行再给一次会触发 redefined，-Werror 下直接失败。cpnv 需要时单独传。
BASE="-std=c11 -U_FORTIFY_SOURCE -D_FORTIFY_SOURCE=0 $CFLAGS"

echo "native-syntax: CC=$CC"
$CC --version | head -1
echo "native-syntax: headers=$HEADERS"
echo "native-syntax: flags=$BASE"

failed=0
checked=0

check_file() {
	src=$1
	inc=$2
	extra=${3:-}
	checked=$((checked + 1))
	# shellcheck disable=SC2086  # BASE / extra 需要按空格拆成多个参数
	if ! out=$($CC -fsyntax-only -I"$inc" -I"$HEADERS" $BASE $extra "$src" 2>&1); then
		printf '\nFAIL %s\n%s\n' "${src#"$ROOT"/}" "$out"
		failed=$((failed + 1))
	fi
}

# udx-cellular：build-native.sh 默认 CFLAGS 自带 -Werror，短信/语音重构后是
# 最容易踩坑的一块，逐个源文件过。
cellular=$ROOT/packages/udx-cellular/src/native
if [ -d "$cellular" ]; then
	for f in "$cellular"/*.c; do
		check_file "$f" "$cellular"
	done
fi

# udx-cpnv：Makefile 的 Build/Compile 自带 -Werror。
cpnv_src=$ROOT/components/cpnv/src
cpnv_inc=$ROOT/components/cpnv/include
if [ -d "$cpnv_src" ]; then
	for f in "$cpnv_src"/*.c; do
		check_file "$f" "$cpnv_inc" -D_GNU_SOURCE
	done
fi

if [ "$checked" -eq 0 ]; then
	echo "native-syntax: 没找到任何源文件，检查仓库布局是否变化" >&2
	exit 1
fi

if [ "$failed" -ne 0 ]; then
	echo "native-syntax: $failed/$checked 个文件失败（真实构建同样会在 -Werror 处中断）" >&2
	exit 1
fi

echo "native-syntax: $checked 个文件全部通过"
