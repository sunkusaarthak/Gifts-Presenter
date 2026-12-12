#include <stdio.h>
#include <stdlib.h>

#ifdef __APPLE__
#include <CoreGraphics/CoreGraphics.h>

static const char *mirror_status(void) {
    uint32_t count = 0;
    if (CGGetOnlineDisplayList(0, NULL, &count) != kCGErrorSuccess || count == 0) return "unknown";
    CGDirectDisplayID *displays = calloc(count, sizeof(*displays));
    if (!displays) return "unknown";
    const char *status = "unknown";
    if (CGGetOnlineDisplayList(count, displays, &count) == kCGErrorSuccess && count > 0) {
        status = "independent";
        for (uint32_t i = 0; i < count; ++i) {
            if (CGDisplayIsInMirrorSet(displays[i]) || CGDisplayIsInHWMirrorSet(displays[i])) {
                status = "mirrored";
                break;
            }
        }
    }
    free(displays);
    return status;
}
#elif defined(_WIN32)
#include <windows.h>

static const char *mirror_status(void) {
    for (int attempt = 0; attempt < 3; ++attempt) {
        UINT32 path_count, mode_count;
        if (GetDisplayConfigBufferSizes(QDC_ONLY_ACTIVE_PATHS, &path_count, &mode_count) != ERROR_SUCCESS ||
            !path_count || !mode_count) return "unknown";
        DISPLAYCONFIG_PATH_INFO *paths = calloc(path_count, sizeof(*paths));
        DISPLAYCONFIG_MODE_INFO *modes = calloc(mode_count, sizeof(*modes));
        LONG result = ERROR_OUTOFMEMORY;
        if (paths && modes) {
            result = QueryDisplayConfig(QDC_ONLY_ACTIVE_PATHS, &path_count, paths, &mode_count, modes, NULL);
        }
        free(modes);
        const char *status = "unknown";
        if (result == ERROR_SUCCESS && path_count > 0) {
            status = "independent";
            for (UINT32 i = 0; i < path_count; ++i) {
                for (UINT32 j = 0; j < i; ++j) {
                    const DISPLAYCONFIG_PATH_SOURCE_INFO a = paths[i].sourceInfo, b = paths[j].sourceInfo;
                    if (a.id == b.id && a.adapterId.LowPart == b.adapterId.LowPart &&
                        a.adapterId.HighPart == b.adapterId.HighPart) status = "mirrored";
                }
            }
        }
        free(paths);
        if (result != ERROR_INSUFFICIENT_BUFFER) return status;
    }
    return "unknown";
}
#endif

int main(void) {
    puts(mirror_status());
    return 0;
}
