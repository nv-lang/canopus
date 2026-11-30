#ifndef _WIN32
#define _POSIX_C_SOURCE 200809L
#endif
#include "workspace_lock.h"
#include <errno.h>
#include <limits.h>
#include <stdlib.h>
#include <string.h>

enum { LOCK_BUSY = -1, LOCK_ERROR = -2 };

#ifdef _WIN32
#include <windows.h>

int64_t canopus_workspace_lock(const uint8_t *path, int64_t length, int64_t shared) {
    if (length <= 0 || length >= INT_MAX || memchr(path, '\0', (size_t) length))
        return LOCK_ERROR;
    int size = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *) path, (int) length, NULL, 0);
    if (size <= 0)
        return LOCK_ERROR;
    WCHAR *name = calloc((size_t) size + 1, sizeof(*name));
    if (!name)
        return LOCK_ERROR;
    if (MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *) path, (int) length, name, size) != size) {
        free(name);
        return LOCK_ERROR;
    }

    HANDLE file = CreateFileW(name, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                              NULL, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_OPEN_REPARSE_POINT, NULL);
    free(name);
    if (file == INVALID_HANDLE_VALUE)
        return LOCK_ERROR;
    BY_HANDLE_FILE_INFORMATION info;
    if (!GetFileInformationByHandle(file, &info) || (info.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) {
        CloseHandle(file);
        return LOCK_ERROR;
    }
    OVERLAPPED offset = {0};
    if (!LockFileEx(file, (shared ? 0 : LOCKFILE_EXCLUSIVE_LOCK) | LOCKFILE_FAIL_IMMEDIATELY, 0, 1, 0, &offset)) {
        DWORD code = GetLastError();
        CloseHandle(file);
        return code == ERROR_LOCK_VIOLATION || code == ERROR_IO_PENDING ? LOCK_BUSY : LOCK_ERROR;
    }
    return (int64_t) (intptr_t) file;
}

void canopus_workspace_unlock(int64_t handle) {
    HANDLE file = (HANDLE) (intptr_t) handle;
    OVERLAPPED offset = {0};
    UnlockFileEx(file, 0, 1, 0, &offset);
    CloseHandle(file);
}

#else
#include <fcntl.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <unistd.h>

int64_t canopus_workspace_lock(const uint8_t *path, int64_t length, int64_t shared) {
    if (length <= 0 || length >= INT_MAX || memchr(path, '\0', (size_t) length))
        return LOCK_ERROR;
    char *name = malloc((size_t) length + 1);
    if (!name)
        return LOCK_ERROR;
    memcpy(name, path, (size_t) length);
    name[length] = '\0';

    int fd = open(name, O_RDWR | O_CREAT | O_NOFOLLOW | O_CLOEXEC | O_NONBLOCK, 0666);
    free(name);
    if (fd < 0)
        return LOCK_ERROR;
    struct stat info;
    if (fstat(fd, &info) != 0 || !S_ISREG(info.st_mode)) {
        close(fd);
        return LOCK_ERROR;
    }
    int result;
    do {
        result = flock(fd, (shared ? LOCK_SH : LOCK_EX) | LOCK_NB);
    } while (result != 0 && errno == EINTR);
    if (result != 0) {
        int code = errno;
        close(fd);
        return code == EWOULDBLOCK || code == EAGAIN ? LOCK_BUSY : LOCK_ERROR;
    }
    return fd;
}

void canopus_workspace_unlock(int64_t handle) {
    close((int) handle);
}
#endif
