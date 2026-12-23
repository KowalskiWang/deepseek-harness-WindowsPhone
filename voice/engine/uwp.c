/* libc++ 会引用 kernel32 的 GetActiveProcessorCount，手机应用的 API 集里没有它。
 * 这里用 GetSystemInfo 提供同名导入，成品就不再依赖 kernel32.dll。 */
#include <windows.h>

static DWORD WINAPI processor_count(WORD group) {
  SYSTEM_INFO info;
  (void)group;
  GetSystemInfo(&info);
  return info.dwNumberOfProcessors;
}
DWORD(WINAPI *__imp_GetActiveProcessorCount)(WORD) = processor_count;

/* ncnn 只在指定“省电模式”时才绑定核心，这里用不到；少一个手机上可能没有的 API 集。 */
static DWORD_PTR WINAPI no_affinity(HANDLE thread, DWORD_PTR mask) {
  (void)thread;
  (void)mask;
  SetLastError(ERROR_NOT_SUPPORTED);
  return 0;
}
DWORD_PTR(WINAPI *__imp_SetThreadAffinityMask)(HANDLE, DWORD_PTR) = no_affinity;
