#!/bin/bash
# 构建本地语音识别引擎。
#   voice/build.sh mac    电脑上的验证程序
#   voice/build.sh arm    Windows 10 Mobile（ARM32）
# 源码和中间文件解压到 $VOICE_WORK（默认在系统临时目录）：移动硬盘是 exFAT，
# 不支持符号链接，小文件也很占空间。
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
dl="$here/downloads"
work="${VOICE_WORK:-${TMPDIR:-/tmp}/dsh-voice}"
target="${1:?用法: voice/build.sh mac|arm}"
mkdir -p "$work/src" "$here/build"

unpack() { # 名称 压缩包
  [ -f "$work/src/$1/.ok" ] && return
  local tmp="$work/src/$1.tmp"
  mkdir -p "$tmp"
  case "$2" in
    *.zip) unzip -qo "$2" -d "$tmp" ;;
    *) tar xf "$2" -C "$tmp" ;;
  esac
  mv "$tmp"/* "$work/src/$1"
  rmdir "$tmp"
  touch "$work/src/$1/.ok"
}
unpack sherpa "$dl/engine/sherpa-ncnn-2.1.15.tar.gz" &
unpack ncnn "$dl/engine/ncnn-c4193aadbbb56582aa87b1850dd3d98fb8fd936d.zip" &
unpack fbank "$dl/engine/kaldi-native-fbank-1.21.5.tar.gz" &
unpack kissfft "$dl/engine/kissfft-febd4caeed32e33ad8b2e0bb5ea77542c40f18ec.zip" &
[ "$target" = arm ] && { unpack mingw "$dl/toolchain/llvm-mingw-20261215-ucrt-macos-universal.tar.xz" & }
wait
# 手机应用不能加载系统 DLL；CPU 特性按骁龙 808 写定
if [ ! -f "$work/src/ncnn/.patched" ]; then
  patch -s -d "$work/src/ncnn" -p1 < "$here/engine/ncnn-uwp.patch"
  touch "$work/src/ncnn/.patched"
fi
# 词表：修正引擎读英文词的错误，并去掉每帧的重复计算
if [ ! -f "$work/src/sherpa/.patched" ]; then
  patch -s -d "$work/src/sherpa" -p1 < "$here/engine/sherpa-hotwords.patch"
  touch "$work/src/sherpa/.patched"
fi

args=(-DSHERPA="$work/src/sherpa" -DNCNN="$work/src/ncnn" -DFBANK="$work/src/fbank" -DKISSFFT="$work/src/kissfft")
if [ "$target" = arm ]; then
  bin="$work/src/mingw/bin"
  args+=(-DCMAKE_SYSTEM_NAME=Windows -DCMAKE_SYSTEM_PROCESSOR=armv7
    -DCMAKE_C_COMPILER="$bin/armv7-w64-mingw32uwp-clang" -DCMAKE_CXX_COMPILER="$bin/armv7-w64-mingw32uwp-clang++"
    -DCMAKE_RC_COMPILER="$bin/armv7-w64-mingw32uwp-windres"
    -DNCNN_SIMPLEOMP=ON) # 多线程用 ncnn 自带的实现，不依赖 libomp.dll
fi
cmake -S "$here/engine" -B "$work/$target" -Wno-dev "${args[@]}" > "$work/$target-configure.log" 2>&1 || { tail -30 "$work/$target-configure.log"; exit 1; }
# 留两个核给系统，避免电脑卡顿
cmake --build "$work/$target" -j "$(($(sysctl -n hw.ncpu) - 2))" > "$work/$target-build.log" 2>&1 || { grep -E "error|Error" "$work/$target-build.log" | head -30; exit 1; }
if [ "$target" = arm ]; then # DSH Mobile 打包时从这里取（scripts/build.mjs）
  mkdir -p "$here/build/arm"
  cp "$work/arm/Voice.dll" "$here/build/arm/"
  python3 "$here/engine/metadata.py" "$here/build/arm/Voice.winmd"
fi
echo "完成: $work/$target"
