# 本地语音识别引擎的精简构建：只含流式 Zipformer 识别，不含语音合成、SenseVoice 和 VAD。
# 由 voice/build.sh 调用，源码路径由 -DSHERPA= -DNCNN= -DFBANK= -DKISSFFT= 传入。
cmake_minimum_required(VERSION 3.13)
project(dsh_voice CXX C)

set(CMAKE_CXX_STANDARD 14)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
if(NOT CMAKE_BUILD_TYPE)
  set(CMAKE_BUILD_TYPE Release)
endif()
set(BUILD_SHARED_LIBS OFF CACHE BOOL "" FORCE)

# ncnn：沿用 sherpa-ncnn 的配置，但保留全部算子，换模型时不会因缺算子崩溃
foreach(o PIXEL PIXEL_ROTATE PIXEL_AFFINE PIXEL_DRAWING BUILD_BENCHMARK C_API INSTALL_SDK
          BUILD_TOOLS BUILD_EXAMPLES BUILD_TESTS VULKAN SHARED_LIB DISABLE_EXCEPTION)
  set(NCNN_${o} OFF CACHE BOOL "" FORCE)
endforeach()
add_subdirectory(${NCNN} ncnn EXCLUDE_FROM_ALL)

set(kissfft_SOURCE_DIR ${KISSFFT})
file(GLOB fbank_srcs ${FBANK}/kaldi-native-fbank/csrc/*.cc)
list(FILTER fbank_srcs EXCLUDE REGEX "/test-|-test\\.cc$")

set(core_srcs)
foreach(n context-graph conv-emformer-model decoder endpoint features file-utils greedy-search-decoder
          hypothesis lstm-model math meta-data model modified-beam-search-decoder parse-options poolingmodulenoproj
          recognizer resample simpleupsample stack stream symbol-table tensorasstrided text-utils
          wave-reader zipformer-model)
  list(APPEND core_srcs ${SHERPA}/sherpa-ncnn/csrc/${n}.cc)
endforeach()

add_library(voice-core STATIC ${core_srcs} ${fbank_srcs}
  ${KISSFFT}/kiss_fft.c ${KISSFFT}/kiss_fftr.c)
target_include_directories(voice-core PUBLIC ${SHERPA} ${FBANK} ${KISSFFT})
target_link_libraries(voice-core PUBLIC ncnn)
if(WIN32)
  # Windows 没有 setlinebuf，它只影响日志输出
  target_sources(voice-core PRIVATE uwp.c)
  target_compile_definitions(voice-core PUBLIC NOMINMAX)
  target_compile_options(voice-core PUBLIC "-Dsetlinebuf(f)=((void)0)")
  # 运行库静态链接；系统函数走手机应用可用的 API 集，不直接依赖 kernel32.dll
  target_link_options(voice-core PUBLIC -static)
  target_link_libraries(voice-core PUBLIC windowsapp)
endif()

# 电脑上的验证程序：整段识别，打印文字与实时率
add_executable(voice-test ${SHERPA}/sherpa-ncnn/csrc/sherpa-ncnn.cc)
target_link_libraries(voice-test voice-core)
if(NOT WIN32)
  add_executable(listen-test listen-test.cc) # 连续录音的断句
  target_link_libraries(listen-test voice-core)
  add_executable(words-test words-test.cc) # 词表的效果
  target_link_libraries(words-test voice-core)
endif()

if(WIN32)
  # 手机应用加载的 WinRT 组件
  add_library(Voice SHARED component.cpp component.def)
  set_target_properties(Voice PROPERTIES PREFIX "")
  target_link_libraries(Voice voice-core uuid)
  target_link_options(Voice PRIVATE -Wl,--appcontainer -s)
endif()
