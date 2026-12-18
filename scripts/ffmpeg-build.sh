#!/usr/bin/env bash
# Offline rebuild: bash ffmpeg-build.sh SOURCE_DIRECTORY EMPTY_BUILD_DIRECTORY
# Autochart invokes this with a minimal environment: configure logs are public.
set -euo pipefail
sources="$(cd "$1" && pwd)"
mkdir -p "$2"
work="$(cd "$2" && pwd)"
if [[ -n "$(ls -A "$work")" ]]; then
  echo 'Choose an empty FFmpeg build directory.' >&2
  exit 1
fi
prefix="$work/install"
jobs="${AUTOCHART_BUILD_JOBS:-4}"
export LC_ALL=C
export PKG_CONFIG_LIBDIR="$prefix/lib/pkgconfig"
export PKG_CONFIG_PATH=""
export CFLAGS="-O2"
export LDFLAGS=""
platform_flags=()
case "$(uname -s)" in
  MINGW*|MSYS*|UCRT*) export CC=gcc; export CXX=g++; export LDFLAGS="-static-libgcc -static"; platform_flags=(--target-os=mingw32 --arch=x86_64 --disable-pthreads --enable-w32threads); vpx_target=x86_64-win64-gcc ;;
  Darwin) export CC=clang; export CXX=clang++; export MACOSX_DEPLOYMENT_TARGET=12.0; vpx_target=arm64-darwin20-gcc ;;
  Linux) export CC=cc; export CXX=c++; vpx_target=x86_64-linux-gcc ;;
  *) echo 'Unsupported build host' >&2; exit 1 ;;
esac
# libvpx reads its assembly includes with perl. On Windows it has to be MSYS2's
# own: another perl on PATH (Git for Windows, Strawberry) mangles the arguments.
case "$(uname -s)" in
  MINGW*|MSYS*|UCRT*) [[ "$(command -v perl)" == /usr/bin/perl ]] || { echo 'Install MSYS2 perl (pacman -S perl)' >&2; exit 1; } ;;
esac
cd "$work"
tar -xf "$sources/libogg-1.3.6.tar.xz"
tar -xf "$sources/libvorbis-1.3.7.tar.xz"
tar -xf "$sources/ffmpeg-9.0.1.tar.xz"
tar -xf "$sources/libvpx-1.16.0.tar.gz"
tar -xf "$sources/dav1d-1.5.4.tar.xz"
tar -xf "$sources/SVT-AV1-v4.3.0.tar.gz"
tar -xf "$sources/x264-b35605ace3ddf7c1a5d67a2eb553f034aef41d55.tar.bz2"
meson setup "$work/dav1d-build" "$work/dav1d-1.5.4" \
  --prefix="$prefix" --libdir=lib --buildtype=release --default-library=static \
  --wrap-mode=nodownload -Db_staticpic=true -Denable_tools=false \
  -Denable_tests=false -Denable_examples=false -Denable_docs=false
meson compile -C "$work/dav1d-build" -j "$jobs"
meson install -C "$work/dav1d-build"
# SVT-AV1 is an encoder-only static library. Its x64 assembly is selected at
# runtime; NATIVE stays off so the binary runs on any CPU of the target arch.
# Apple Silicon uses the NEON implementation with the 12.0 deployment target.
svt_cmake=(
  -S "$work/SVT-AV1-v4.3.0" -B "$work/svtav1-build" -G Ninja
  -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$prefix"
  -DCMAKE_INSTALL_LIBDIR=lib -DBUILD_SHARED_LIBS=OFF -DBUILD_APPS=OFF
  -DBUILD_TESTING=OFF -DNATIVE=OFF -DCMAKE_POSITION_INDEPENDENT_CODE=ON
  -DSVT_AV1_LTO=OFF
)
if [[ "$(uname -s)" == Darwin ]]; then
  svt_cmake+=(-DCMAKE_OSX_DEPLOYMENT_TARGET=12.0 -DCMAKE_OSX_ARCHITECTURES=arm64)
fi
cmake "${svt_cmake[@]}"
cmake --build "$work/svtav1-build" --parallel "$jobs"
cmake --install "$work/svtav1-build"
# x264 is a static 8-bit library (no CLI); its assembly is selected at runtime
# on x64 and ARM, so the binary stays portable across CPUs of the target arch.
cd "$work/x264-b35605ace3ddf7c1a5d67a2eb553f034aef41d55"
# x264 probes its assembler at configure time for the ARM NEON/dotprod/i8mm
# extensions and x64 AVX-512 code; keep runtime CPU dispatch and no -march=native.
./configure --prefix="$prefix" --enable-static --disable-shared --disable-cli --enable-pic --bit-depth=8
make -j"$jobs"
make install
cd "$work/libogg-1.3.6"
./configure --prefix="$prefix" --disable-shared --enable-static --with-pic
make -j"$jobs"
make install
cd "$work/libvorbis-1.3.7"
# libvorbis's legacy Darwin flags include a PowerPC linker option removed from
# current Apple linkers. Keep the upstream archive intact and record this source
# adjustment in the shipped, reproducible build recipe.
if [[ "$(uname -s)" == Darwin ]]; then
  sed 's/ -force_cpusubtype_ALL//g' configure > configure.autochart
  mv configure.autochart configure
  chmod +x configure
fi
./configure --prefix="$prefix" --disable-shared --enable-static --with-pic --disable-oggtest
make -j"$jobs"
make install
cd "$work/libvpx-1.16.0"
# Match the supported native release targets. Runtime dispatch keeps x64 builds
# portable across CPUs; never use -march=native for distributed binaries.
# Apple Silicon uses its ARM/NEON implementation, without an x86 assembler.
# libvpx's unversioned arm64-darwin target selects iOS; darwin20 selects macOS.
# It also asks xcrun for the newest macOS SDK, ignoring SDKROOT; when a build
# picks an SDK, a wrapper answers with that one.
vpx_path="$PATH"
if [[ "$(uname -s)" == Darwin && -n "${SDKROOT:-}" ]]; then
  mkdir -p "$work/sdk-xcrun"
  printf '%s\n' '#!/bin/sh' \
    '[ "$1" = --sdk ] && [ "$2" = macosx ] && { shift 2; exec /usr/bin/xcrun --sdk "$SDKROOT" "$@"; }' \
    'exec /usr/bin/xcrun "$@"' > "$work/sdk-xcrun/xcrun"
  chmod +x "$work/sdk-xcrun/xcrun"
  vpx_path="$work/sdk-xcrun:$PATH"
fi
# On x64, use the NASM the build requires: libvpx prefers any yasm on PATH, and
# some hosts carry one whose dependency output breaks the build.
vpx_as=()
[[ "$vpx_target" == x86_64-* ]] && vpx_as=(--as=nasm)
PATH="$vpx_path" ./configure --prefix="$prefix" --target="$vpx_target" ${vpx_as[@]+"${vpx_as[@]}"} --enable-runtime-cpu-detect --disable-shared \
  --enable-static --enable-pic --disable-examples --disable-tools \
  --disable-docs --disable-unit-tests --disable-vp9 --disable-vp8-decoder
make -j"$jobs"
make install
cd "$work/ffmpeg-9.0.1"
# GPL is enabled only for x264 (H.264 export); nonfree and version-3-only
# components stay off.
./configure --prefix="$prefix" --disable-autodetect --enable-gpl --disable-nonfree \
  --disable-version3 --disable-shared --enable-static \
  --disable-doc --disable-debug --disable-network --disable-avdevice \
  --disable-ffplay --disable-ffprobe --disable-everything --enable-ffmpeg \
  --enable-libvorbis --enable-libvpx --enable-libdav1d --enable-libsvtav1 --enable-libx264 --pkg-config-flags=--static \
  --enable-protocol=file,pipe \
  --enable-demuxer=aac,aiff,flac,matroska,mov,mp3,ogg,wav,h264,image2,webp_pipe,gif \
  --enable-decoder='aac,aac_fixed,ac3,eac3,alac,flac,mp1,mp1float,mp2,mp2float,mp3,mp3float,opus,vorbis,pcm_*,adpcm_*,h264,hevc,vp8,vp9,libdav1d,theora,mpeg4,mpeg2video,mjpeg,webp,gif' \
  --enable-parser=aac,aac_latm,ac3,flac,mpegaudio,opus,vorbis,h264,hevc,vp8,vp9,av1,mpeg4video,mpegvideo,mjpeg \
  --enable-encoder=libvorbis,flac,pcm_f32le,pcm_s16le,libvpx_vp8,mjpeg,aac,libsvtav1,libx264 \
  --enable-muxer=ogg,flac,pcm_f32le,wav,webm,image2,mp4,null \
  --enable-filter=abuffer,abuffersink,aformat,anull,anullsrc,aresample,asetpts,atrim,concat,buffer,buffersink,null,scale,format,transpose,hflip,vflip,setsar \
  --extra-ldflags="$LDFLAGS" ${platform_flags[@]+"${platform_flags[@]}"}
# Configure can succeed after silently disabling a requested external encoder.
# Video previews and game exports require this codec on every supported target.
if ! grep -q '^#define CONFIG_LIBVPX_VP8_ENCODER 1$' config_components.h; then
  echo 'Required libvpx VP8 encoder was disabled; inspect ffbuild/config.log.' >&2
  exit 1
fi
# Video export muxes WebCodecs H.264 with AAC in an MP4 container. The AAC
# encoder is FFmpeg's built-in implementation; MP4 keeps the file playable inline.
if ! grep -q '^#define CONFIG_AAC_ENCODER 1$' config_components.h || ! grep -q '^#define CONFIG_MP4_MUXER 1$' config_components.h; then
  echo 'Required AAC encoder or MP4 muxer was disabled; inspect ffbuild/config.log.' >&2
  exit 1
fi
# The Discord video preset encodes AV1 with SVT-AV1.
if ! grep -q '^#define CONFIG_LIBSVTAV1_ENCODER 1$' config_components.h; then
  echo 'Required SVT-AV1 encoder was disabled; inspect ffbuild/config.log.' >&2
  exit 1
fi
# H.264 video exports encode with x264.
if ! grep -q '^#define CONFIG_LIBX264_ENCODER 1$' config_components.h; then
  echo 'Required x264 encoder was disabled; inspect ffbuild/config.log.' >&2
  exit 1
fi
make -j"$jobs"
make install
