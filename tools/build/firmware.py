#!/usr/bin/env python3
# SPDX-License-Identifier: GPL-2.0-only
"""Build one OpenWrt profile and collect its firmware and source metadata."""
from pathlib import Path
import argparse
import json
import os
import shutil
import subprocess
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'lib'))
from workspace import PROJECT, OUT, OPENWRT, run

p = argparse.ArgumentParser(description=__doc__)
p.add_argument('profile', choices=('main', 'recovery', 'host'))
p.add_argument('--jobs', type=int, default=6)
p.add_argument('--configure-only', action='store_true')
# The HOST kernel is a second, static-role kernel for the same rootfs. It only
# needs Image + DTB, so `host --kernel-only` stops after target/linux/compile
# instead of packaging another rootfs nobody flashes.
p.add_argument('--kernel-only', action='store_true')
a = p.parse_args()
if a.kernel_only and a.profile != 'host':
    raise SystemExit('--kernel-only is only meaningful for the host profile')
tree = OPENWRT
if not (tree / '.git').exists():
    raise SystemExit(f'{tree} 里还没有 OpenWrt 源码，先跑 python3 tools/bootstrap.py')
# A reused build tree may still contain the retired SY108 LuCI patch.
# Verify the upstream views before packaging the independent extension.
# 检查只做“能查就查”：git 在树刚拉下来、feeds 尚未安装、或目录属于别的 uid
# （容器里以 root 建过 .git，宿主机以 runner 用户读 → dubious ownership）时都会以
# 128 退出。以前这里是 check=True，run 48510442540 的 "Build HOST kernel" 就是
# 0 秒被它打断。现在只有真出现“本地改动”（exit 1）才报错，其余情况告警放行。
luci = tree / 'feeds/luci'
if luci.is_dir():
    rc = subprocess.run([
        'git', '-C', str(luci), 'diff', '--exit-code', 'HEAD', '--',
        'modules/luci-mod-system/htdocs/luci-static/resources/view/system/flash.js',
        'modules/luci-mod-system/htdocs/luci-static/resources/view/system/reboot.js',
    ]).returncode
    if rc == 1:
        raise SystemExit(f'{luci} 里还有未清理的 SY108 LuCI 改动，先 git -C {luci} checkout -- . 再构建')
    if rc != 0:
        print(f'firmware: 跳过 LuCI 视图检查（git 返回 {rc}）', file=sys.stderr)
host_patches = PROJECT / 'integration/openwrt/target/linux/sprd/udx710/patches-7.3-host'
# OpenWrt 的补丁目录是 target/linux/sprd/patches-7.3（config 才在 udx710/ 下）。
# 这里以前写成 target/linux/sprd/udx710/patches-7.3：copytree 不会建它，早期
# copyfile 会抛 FileNotFoundError，加了 mkdir 之后变成“静默拷进没人读的目录”，
# run #201 的 dt-role 检查才暴露：DTB 里 dr_mode 还是 peripheral。
PATCH_DIR = 'target/linux/sprd/patches-7.3'
# copytree(dirs_exist_ok) overwrites but never deletes. A HOST build in this
# same tree leaves 900-usb-host.patch behind, and the next main build would
# silently compile a host kernel with the widget role. Drop them first.
for stale in host_patches.glob('*.patch'):
    (tree / PATCH_DIR / stale.name).unlink(missing_ok=True)
shutil.copytree(
    PROJECT / 'integration/openwrt/target/linux/sprd',
    tree / 'target/linux/sprd',
    dirs_exist_ok=True,
)
if a.profile == 'host':
    # Same source tree, two static roles: the variant kernel config plus the
    # DTS override. Both live beside the device files so a diff makes the
    # difference obvious.
    host_config = (PROJECT / 'integration/openwrt/target/linux/sprd/udx710/config-7.3-host').read_text()
    # The kernel build itself runs inside the container, where this checkout is
    # always mounted at /project (tools/lib/workspace.py pins that mount), so
    # CONFIG_EXTRA_FIRMWARE_DIR stays that literal path. Check the blobs here
    # instead: a missing file otherwise surfaces as a Kbuild "No rule to make
    # target .../firmware/mediatek/..." deep in the kernel log.
    firmware_dir = PROJECT / 'integration/openwrt/firmware'
    missing = [
        name for name in (
            'mediatek/WIFI_RAM_CODE_MT7961_1.bin',
            'mediatek/WIFI_MT7961_patch_mcu_1_2_hdr.bin',
            'regulatory.db',
        )
        if not (firmware_dir / name).is_file()
    ]
    if missing:
        raise SystemExit(f'missing embedded firmware under {firmware_dir}: ' + ', '.join(missing))
    if 'CONFIG_EXTRA_FIRMWARE_DIR="/project/integration/openwrt/firmware"' not in host_config:
        raise SystemExit('config-7.3-host lost CONFIG_EXTRA_FIRMWARE_DIR=/project/...; '
                         'the container mount would no longer resolve the blobs')
    (tree / 'target/linux/sprd/udx710/config-7.3').write_text(host_config)
    patch_dir = tree / PATCH_DIR
    patch_dir.mkdir(parents=True, exist_ok=True)
    for patch in host_patches.glob('*.patch'):
        # 补丁在 Windows 上编辑很容易带 CRLF，`git apply --check` 直接报
        # "patch does not apply"（900-usb-host.patch 第一版就是这样）。
        # 拷进构建树时统一成 LF，别让编辑器换行符决定内核角色。
        (patch_dir / patch.name).write_bytes(patch.read_bytes().replace(b'\r\n', b'\n'))
lock = json.loads((PROJECT / 'manifests/kernel.json').read_text())
archive_path = Path(
    subprocess.check_output([sys.executable, str(PROJECT / 'tools/build/kernel-source.py')], text=True).strip()
)
revision = subprocess.check_output(['git', '-C', str(PROJECT), 'rev-parse', 'HEAD'], text=True).strip()
# 版本戳优先级：CI 显式传入的 SY108_BUILD_ID（tag 构建 = tag 名）> git describe。
# 这里以前无条件用 describe，把 workflow 传进来的 tag 名覆盖掉了：v2026.12.09
# 的 tag 构建落盘成 sy108-v2026.12.02-3-41-g9d71bc6，首页显示 v2026.12.02-3
# (2026-12-02)，OTA 按日期比较就永远认为线上更新（12-09）比本地新。
# describe 必须带 --tags：仓库的发布 tag 是轻量 tag，不带 --tags 会被忽略，
# 退回上一个附注 tag + 提交数（同样的假旧版本）。
env_build_id = os.environ.get('SY108_BUILD_ID', '').strip()
if env_build_id and env_build_id.lower() != 'auto':
    build_id = env_build_id
else:
    build_id = subprocess.check_output(
        ['git', '-C', str(PROJECT), 'describe', '--tags', '--always', '--dirty'],
        text=True).strip()
common = [
    f'LINUX_SOURCE={archive_path.name}',
    'LINUX_SITE=file:///downloads',
    'BUILD_KEY=',
    f'SY108_BUILD_ID={build_id}',
]
config_profile = 'main' if a.profile == 'host' else a.profile
shutil.copyfile(PROJECT / f'configs/openwrt-{config_profile}.config', tree / '.config')
run(['make', 'defconfig', *common])
if a.configure_only:
    raise SystemExit(0)
# Build the feed host tool before the target image rule consumes it.
run(['make', f'-j{a.jobs}', 'V=s', 'tools/install', *common])
run(['make', f'-j{a.jobs}', 'V=s', 'package/feeds/sy108/sy108-image/host/compile', *common])
if a.kernel_only:
    # Kernel only: the rootfs is identical between roles, only Image + DTB
    # differ. Entering `target/linux/compile` directly keeps the second role
    # from paying for a full image build it would never flash.
    #
    # `target/linux/compile` alone assumes staging_dir/toolchain-* already has
    # aarch64-openwrt-linux-musl-gcc; `make world` normally builds it first.
    # run #200 的 HOST 内核就是撞在这上面：
    #   scripts/Kconfig.include:40: C compiler 'aarch64-openwrt-linux-musl-gcc' not found
    # 缓存命中时 toolchain 跟着整棵树恢复，缓存未命中（tools/** 一改就变 key）
    # 就必然缺。显式补 toolchain/install，已装好时是秒过的空转。
    run(['make', f'-j{a.jobs}', 'V=s', 'toolchain/install', *common])
    run(['make', f'-j{a.jobs}', 'V=s', 'target/linux/compile', *common])
    kernel = tree / f'build_dir/target-aarch64_cortex-a55_musl/linux-sprd_udx710/linux-{lock["version"]}'
    if not kernel.is_dir():
        candidates = list((tree / 'build_dir').glob(f'target-*/linux-sprd_udx710/linux-{lock["version"]}'))
        if len(candidates) != 1:
            raise RuntimeError('Missing or ambiguous built host kernel')
        kernel = candidates[0]
    output = OUT / 'images' / 'host'
    output.mkdir(parents=True, exist_ok=True)
    shutil.copyfile(kernel / 'arch/arm64/boot/Image', output / 'Image')
    shutil.copyfile(kernel / '.config', output / 'kernel.config')
    dtb = kernel / 'arch/arm64/boot/dts/sprd/udx710-sy108.dtb'
    shutil.copyfile(dtb, output / 'board.dtb')
    capsule = tree / 'staging_dir/host/share/sy108-image/tools/image/capsule.py'
    subprocess.run([
        sys.executable, str(capsule),
        '--image', str(output / 'Image'),
        '--dtb', str(output / 'board.dtb'),
        '--target', 'openwrt',
        '--output', str(output / 'kernel.bin'),
    ], check=True)
    subprocess.run([
        sys.executable, str(PROJECT / 'tools/check/dt-role.py'),
        '--profile', 'main', '--expect', 'host', str(output / 'board.dtb'),
    ], check=True)
    metadata = {
        'profile': 'host',
        'kernel': lock,
        'component_commit': revision,
        'integration_commit': revision,
        'openwrt_commit': json.loads((PROJECT / 'manifests/openwrt.json').read_text())['upstream_commit'],
        'build_id': build_id,
    }
    (output / 'build.json').write_text(json.dumps(metadata, indent=2) + '\n')
    print(output)
    raise SystemExit(0)
bin_dir = tree / 'bin/targets/sprd/udx710'
# Image outputs are profile-specific. Keep package/toolchain caches, but do not
# let an earlier profile's firmware appear in this profile's checksums/listing.
if bin_dir.is_dir():
    for source in bin_dir.iterdir():
        if source.is_file():
            source.unlink()
if a.profile == 'main':
    # The HOST role is a second static kernel for the same rootfs. It is built
    # first (`firmware.py host --kernel-only`) and staged into the files/
    # overlay, so the one squashfs carries both kernels and the runtime switch
    # never has to fetch anything. A missing host kernel is not fatal: the
    # image still boots as device-only, it just cannot switch.
    host_kernel = OUT / 'images' / 'host' / 'kernel.bin'
    staged = tree / 'files/etc/sy108-kernels'
    if host_kernel.is_file():
        staged.mkdir(parents=True, exist_ok=True)
        shutil.copyfile(host_kernel, staged / 'host.kernel')
        print(f'staged host kernel: {host_kernel.stat().st_size} bytes')
    else:
        # Never ship the previous build's host kernel under a "device-only"
        # warning: that kernel belongs to another source revision.
        (staged / 'host.kernel').unlink(missing_ok=True)
        print('warning: no host kernel built; image will be device-only')
        print('         build it first: python3 tools/build/firmware.py host --kernel-only')
    # 同一棵树里 HOST 内核刚编过，kernel 目录还留着 host 的 .config 和补丁状态。
    # OpenWrt 的 prepare 戳未必会因此重跑，留着就会把 host 内核打进 device 镜像。
    # 直接丢掉，让 main 从头 prepare + 编译 device 角色。
    prepared = list((tree / 'build_dir').glob(f'target-*/linux-sprd_udx710/linux-{lock["version"]}'))
    for candidate in prepared:
        kconfig = candidate / '.config'
        if kconfig.is_file() and 'CONFIG_USB_DWC3_HOST=y' in kconfig.read_text():
            print(f'dropping HOST-role kernel tree {candidate.name}; main rebuilds device role')
            shutil.rmtree(candidate)
run(['make', f'-j{a.jobs}', 'V=s', *common])
output = OUT / 'images' / a.profile
output.mkdir(parents=True, exist_ok=True)
for previous in output.iterdir():
    if previous.is_file():
        previous.unlink()
for source in bin_dir.iterdir():
    if source.is_file():
        shutil.copy2(source, output / source.name)
kernel = tree / f'build_dir/target-aarch64_cortex-a55_musl/linux-sprd_udx710/linux-{lock["version"]}'
# OpenWrt derives the target triplet from the selected profile.
if not kernel.is_dir():
    candidates = list((tree / 'build_dir').glob(f'target-*/linux-sprd_udx710/linux-{lock["version"]}'))
    if len(candidates) != 1:
        raise RuntimeError('Missing or ambiguous built kernel')
    kernel = candidates[0]
shutil.copyfile(kernel / 'arch/arm64/boot/Image', output / 'Image')
shutil.copyfile(kernel / '.config', output / 'kernel.config')
dtb = 'udx710-sy108' + ('-recovery' if a.profile == 'recovery' else '') + '.dtb'
shutil.copyfile(kernel / 'arch/arm64/boot/dts/sprd' / dtb, output / 'board.dtb')
if a.profile == 'main':
    # 双内核共用一个构建树：HOST 内核先在这里编过，main 必须回到 device 角色。
    # 如果 prepared 内核目录被复用而没重新 prepare，产物就是 host 内核
    # （没有 DWC3 gadget、没有 NCM），而镜像照样打得出、CI 照样绿。
    # run() 进的是容器：PROJECT 挂到 /project，OUT 挂到 /output。
    # 这里必须用容器内路径 —— 传宿主机绝对路径时容器里根本没这个文件，
    # dt-role 直接 "No such file or directory"（run #203 就是这么挂的）。
    run([sys.executable, '/project/tools/check/dt-role.py',
         '--profile', 'main', '--expect', 'peripheral',
         f'/output/images/{a.profile}/board.dtb'])
    if 'CONFIG_USB_DWC3_HOST=y' in (kernel / '.config').read_text():
        raise SystemExit('main kernel came out with CONFIG_USB_DWC3_HOST=y: the prepared '
                         'kernel tree was reused from the HOST staging build')
    shutil.copyfile(bin_dir / 'openwrt-sprd-udx710-sy108-kernel.bin', output / 'boot.bin')
    roots = list(bin_dir.glob('*rootfs.squashfs'))
    if len(roots) != 1:
        raise RuntimeError('Missing or ambiguous SquashFS')
    shutil.copyfile(roots[0], output / 'rootfs.squashfs')
    upgrades = list(bin_dir.glob('*sysupgrade.bin'))
    if len(upgrades) != 1:
        raise RuntimeError('Missing or ambiguous sysupgrade image')
    shutil.copyfile(upgrades[0], output / 'sysupgrade.bin')
else:
    roots = list(bin_dir.glob('*.cpio.gz'))
    if len(roots) != 1:
        raise RuntimeError('Missing or ambiguous Recovery root archive')
    shutil.copyfile(roots[0], output / 'rootfs.cpio.gz')
    base = '/output/images/recovery'
    host = '/output/openwrt-build/staging_dir/host/share/sy108-image/tools/image/capsule.py'
    run([
        'python3', host, '--image', base + '/Image', '--dtb', base + '/board.dtb',
        '--ramdisk', base + '/rootfs.cpio.gz', '--target', 'recovery', '--output', base + '/boot.bin',
    ])
shutil.copyfile(tree / '.config', output / 'openwrt.config')
metadata = {
    'profile': a.profile,
    'kernel': lock,
    'component_commit': revision,
    'integration_commit': revision,
    'openwrt_commit': json.loads((PROJECT / 'manifests/openwrt.json').read_text())['upstream_commit'],
    'build_id': build_id,
    'local_sources': True,
    'source_dirty': '-dirty' in build_id,
}
(output / 'build.json').write_text(json.dumps(metadata, indent=2) + '\n')
print(output)
