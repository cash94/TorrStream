#!/usr/bin/env bash
# Сборка статических libav* для сервера: ./build.sh <цель> <папка с исходниками FFmpeg 7.1>
# Цели: windows-x64 (Visual Studio Build Tools), linux-x64, linux-arm64, linux-armv7 (zig cc),
# macos-x64, macos-arm64 (Xcode), android-arm64, android-armv7, android-x64 (NDK=<папка NDK>, Android 7+).
# Собираются только части под LGPL: разбор файлов, HLS/fMP4, звук в AAC, субтитры в WebVTT.
# Сети внутри нет: файл читает сам сервер (src/av.rs).
set -e
T=$1; cd "$2"
LIST="--disable-everything --disable-autodetect --disable-programs --disable-doc --disable-network --disable-debug
 --disable-avdevice --disable-avfilter --disable-swscale --disable-postproc --disable-x86asm --enable-pic
 --enable-demuxer=matroska,mov,mpegts,mpegps,avi,flv,asf,ogg,rm,h264,hevc,av1,ivf,m4v,mpegvideo,vc1,aac,ac3,eac3,dts,dtshd,truehd,mlp,flac,mp3,wav,ass,srt,webvtt
 --enable-parser=h264,hevc,av1,vp8,vp9,mpeg4video,mpegvideo,vc1,aac,aac_latm,ac3,dca,mlp,flac,mpegaudio,opus,vorbis,dvdsub,dvbsub,cook
 --enable-decoder=h264,hevc,vp8,vp9,mpeg4,msmpeg4v1,msmpeg4v2,msmpeg4v3,mpeg1video,mpeg2video,vc1,wmv1,wmv2,wmv3
 --enable-decoder=aac,aac_latm,ac3,eac3,dca,truehd,mlp,flac,alac,mp1float,mp2float,mp3float,opus,vorbis,wmav1,wmav2,wmapro,wmalossless,cook,adpcm_ms,adpcm_ima_wav
 --enable-decoder=pcm_s16le,pcm_s16be,pcm_s24le,pcm_s24be,pcm_s32le,pcm_f32le,pcm_f64le,pcm_u8,pcm_bluray,pcm_dvd,pcm_alaw,pcm_mulaw
 --enable-decoder=subrip,srt,ass,ssa,movtext,webvtt,text
 --enable-encoder=aac,webvtt --enable-muxer=hls,mov,mp4,mpegts,webvtt
 --enable-bsf=aac_adtstoasc,h264_mp4toannexb,hevc_mp4toannexb,extract_extradata,dovi_rpu,vp9_superframe,vp9_superframe_split,av1_frame_merge,eac3_core,dca_core,pcm_rechunk,null
 --enable-protocol=file"
if [ "$T" = windows-x64 ]; then
  ./configure --prefix="$PWD/out" --toolchain=msvc --target-os=win64 --arch=x86_64 --extra-cflags="-MT -O2" $LIST
  # список зависимостей cl через awk ломается на обратных косых; для разовой сборки он не нужен
  # (поэтому после смены настроек собираем с нуля)
  [ ! -f libavutil/libavutil.a ] || [ libavutil/libavutil.a -nt config.h ] || find . -name '*.o' -delete
  sed -i -E 's/^(CCDEP|CXXDEP|ASDEP|HOSTCCDEP)=.*/\1=/' ffbuild/config.mak
elif [[ $T = macos-* ]]; then
  A=${T#macos-}; [ $A = x64 ] && A=x86_64
  ./configure --prefix="$PWD/out" --enable-cross-compile --target-os=darwin --arch=$A --cc="clang -arch $A" \
    --extra-cflags="-mmacosx-version-min=11.0" --extra-ldflags="-mmacosx-version-min=11.0" $LIST
elif [[ $T = android-* ]]; then
  B=$(echo "$NDK"/toolchains/llvm/prebuilt/*/bin)
  case $T in
    android-arm64) A=aarch64 C=aarch64-linux-android24-clang ;;
    android-x64) A=x86_64 C=x86_64-linux-android24-clang ;; # только для эмулятора
    android-armv7) A=arm C=armv7a-linux-androideabi24-clang X="--cpu=armv7-a --enable-neon" ;; *) echo "неизвестная цель $T"; exit 1 ;;
  esac
  ./configure --prefix="$PWD/out" --enable-cross-compile --target-os=android --arch=$A --cc="$B/$C" --host-cc="${HOST_CC:-cc}" \
    --ar="$B/llvm-ar" --ranlib="$B/llvm-ranlib" --nm="$B/llvm-nm" --strip="$B/llvm-strip" $X $LIST
else
  case $T in
    linux-x64) Z=x86_64-linux-musl A=x86_64 ;; linux-arm64) Z=aarch64-linux-musl A=aarch64 ;;
    linux-armv7) Z=arm-linux-musleabihf A=arm X=--disable-asm ;; *) echo "неизвестная цель $T"; exit 1 ;;
  esac
  ./configure --prefix="$PWD/out" --enable-cross-compile --target-os=linux --arch=$A --cc="zig cc -target $Z" --ld="zig cc -target $Z" \
    --ar="zig ar" --ranlib="zig ranlib" --nm=true --strip=true --host-cc="${HOST_CC:-zig cc}" $X $LIST
fi
# список объектных файлов длиннее, чем make на Windows умеет передать в строке
[ "$T" != windows-x64 ] && [[ $T != linux-* ]] || sed -i 's|^\t$(AR) $(ARFLAGS) $(AR_O) $^|\t$(file >$@.rsp,$^)$(AR) $(ARFLAGS) $(AR_O) @$@.rsp|' ffbuild/library.mak
"${MAKE:-make}" -j"${JOBS:-6}" libavutil/libavutil.a libswresample/libswresample.a libavcodec/libavcodec.a libavformat/libavformat.a
