#ifndef _WIN32
#define _GNU_SOURCE
#endif
#include "managed_daemon.h"
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static int valid_id(const uint8_t *id, int64_t length) {
    if (length <= 0 || length > 64)
        return 0;
    for (int64_t i = 0; i < length; ++i)
        if (!((id[i] >= 'a' && id[i] <= 'z') || (id[i] >= '0' && id[i] <= '9') || id[i] == '-' || id[i] == '_'))
            return 0;
    return 1;
}

#ifdef _WIN32
#include <windows.h>
#include <winsvc.h>
#include <wchar.h>
#ifdef _MSC_VER
#pragma comment(lib, "Advapi32.lib")
#endif

int64_t canopus_daemon_process_birth(int64_t pid) {
    if (pid <= 0 || pid > UINT32_MAX)
        return 0;
    HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | SYNCHRONIZE, FALSE, (DWORD) pid);
    if (!process)
        return GetLastError() == ERROR_ACCESS_DENIED ? -1 : 0;
    FILETIME created, exited, kernel, user;
    int live = WaitForSingleObject(process, 0) == WAIT_TIMEOUT &&
        GetProcessTimes(process, &created, &exited, &kernel, &user);
    CloseHandle(process);
    return live ? (int64_t) ((uint64_t) created.dwHighDateTime << 32 | created.dwLowDateTime) : 0;
}

int64_t canopus_daemon_service_status(const uint8_t *id, int64_t length) {
    if (!valid_id(id, length))
        return -ERROR_INVALID_PARAMETER;
    WCHAR name[80] = L"CanopusDaemon_";
    size_t prefix = wcslen(name);
    for (int64_t i = 0; i < length; ++i)
        name[prefix + i] = (WCHAR) id[i];

    SC_HANDLE manager = OpenSCManagerW(NULL, NULL, SC_MANAGER_CONNECT);
    if (!manager)
        return -(int64_t) GetLastError();
    SC_HANDLE service = OpenServiceW(manager, name, SERVICE_QUERY_STATUS);
    int64_t result;
    if (!service) {
        DWORD code = GetLastError();
        result = code == ERROR_SERVICE_DOES_NOT_EXIST ? 0 : -(int64_t) code;
    } else {
        SERVICE_STATUS status;
        result = QueryServiceStatus(service, &status) ? (int64_t) status.dwCurrentState : -(int64_t) GetLastError();
        CloseServiceHandle(service);
    }
    CloseServiceHandle(manager);
    return result;
}

int64_t canopus_daemon_spawn(const uint8_t *id, int64_t length, const uint8_t *log, int64_t log_length) {
    if (!valid_id(id, length) || log_length <= 0 || log_length >= 32768)
        return -ERROR_INVALID_PARAMETER;
    // Nova calls this shim from a fiber; put the Windows path buffers on the heap.
    enum { PATH_CAPACITY = 32768, COMMAND_CAPACITY = PATH_CAPACITY + 112 };
    WCHAR *buffers = malloc((2 * PATH_CAPACITY + COMMAND_CAPACITY) * sizeof(WCHAR));
    if (!buffers)
        return -ERROR_OUTOFMEMORY;
    WCHAR *executable = buffers;
    WCHAR *log_path = buffers + PATH_CAPACITY;
    WCHAR *command = log_path + PATH_CAPACITY;
    DWORD count = GetModuleFileNameW(NULL, executable, PATH_CAPACITY);
    if (count == 0 || count >= PATH_CAPACITY) {
        int64_t error = -(int64_t) GetLastError();
        free(buffers);
        return error;
    }
    int wide = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *) log,
                                   (int) log_length, log_path, PATH_CAPACITY - 1);
    if (wide <= 0) {
        int64_t error = -(int64_t) GetLastError();
        free(buffers);
        return error;
    }
    log_path[wide] = 0;
    int written = swprintf(command, COMMAND_CAPACITY, L"\"%ls\" __managed-daemon ", executable);
    if (written < 0) {
        free(buffers);
        return -ERROR_INVALID_PARAMETER;
    }
    for (int64_t i = 0; i < length; ++i)
        command[written + i] = (WCHAR) id[i];
    command[written + length] = 0;

    SECURITY_ATTRIBUTES security = {sizeof(security), NULL, TRUE};
    HANDLE input = CreateFileW(L"NUL", GENERIC_READ, FILE_SHARE_READ | FILE_SHARE_WRITE,
                               &security, OPEN_EXISTING, 0, NULL);
    if (input == INVALID_HANDLE_VALUE) {
        int64_t error = -(int64_t) GetLastError();
        free(buffers);
        return error;
    }
    HANDLE output = CreateFileW(log_path, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE,
                                &security, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    int64_t result = -(int64_t) GetLastError();
    if (output != INVALID_HANDLE_VALUE) {
        STARTUPINFOEXW startup = {0};
        startup.StartupInfo.cb = sizeof(startup);
        startup.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        startup.StartupInfo.hStdInput = input;
        startup.StartupInfo.hStdOutput = output;
        startup.StartupInfo.hStdError = output;
        SIZE_T size = 0;
        InitializeProcThreadAttributeList(NULL, 1, 0, &size);
        startup.lpAttributeList = malloc(size);
        result = -ERROR_OUTOFMEMORY;
        if (startup.lpAttributeList) {
            if (InitializeProcThreadAttributeList(startup.lpAttributeList, 1, 0, &size)) {
                HANDLE handles[] = {input, output};
                BOOL in_job = FALSE;
                if (UpdateProcThreadAttribute(startup.lpAttributeList, 0, PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                              handles, sizeof(handles), NULL, NULL) &&
                    IsProcessInJob(GetCurrentProcess(), NULL, &in_job)) {
                    PROCESS_INFORMATION process;
                    DWORD flags = DETACHED_PROCESS | EXTENDED_STARTUPINFO_PRESENT;
                    if (in_job)
                        flags |= CREATE_BREAKAWAY_FROM_JOB;
                    if (CreateProcessW(executable, command, NULL, NULL, TRUE, flags, NULL, NULL,
                                       &startup.StartupInfo, &process)) {
                        result = process.dwProcessId;
                        CloseHandle(process.hThread);
                        CloseHandle(process.hProcess);
                    } else {
                        result = -(int64_t) GetLastError();
                    }
                } else {
                    result = -(int64_t) GetLastError();
                }
                DeleteProcThreadAttributeList(startup.lpAttributeList);
            } else {
                result = -(int64_t) GetLastError();
            }
            free(startup.lpAttributeList);
        }
        CloseHandle(output);
    }
    CloseHandle(input);
    free(buffers);
    return result;
}

#else
#include <fcntl.h>
#include <limits.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

int64_t canopus_daemon_service_status(const uint8_t *id, int64_t length) {
    (void) id;
    (void) length;
    return 0;
}

int64_t canopus_daemon_process_birth(int64_t pid) {
    if (pid <= 0 || pid > INT_MAX)
        return 0;
    char path[64], row[8192];
    snprintf(path, sizeof(path), "/proc/%lld/stat", (long long) pid);
    FILE *file = fopen(path, "re");
    if (!file)
        return errno == EACCES || errno == EPERM ? -1 : 0;
    size_t size = fread(row, 1, sizeof(row) - 1, file);
    fclose(file);
    row[size] = 0;
    // The comm field can itself contain spaces, newlines and parentheses.
    char *field = strrchr(row, ')');
    if (!field || field[1] != ' ' || !field[2] || strchr("ZXx", field[2]))
        return 0;
    field += 2;
    for (int column = 3; column < 22; ++column) {
        field = strchr(field, ' ');
        if (!field)
            return 0;
        ++field;
    }
    char *end;
    long long birth = strtoll(field, &end, 10);
    return end != field && *end == ' ' && birth > 0 ? birth : 0;
}

int64_t canopus_daemon_spawn(const uint8_t *id, int64_t length, const uint8_t *log, int64_t log_length) {
    if (!valid_id(id, length) || log_length <= 0 || log_length >= PATH_MAX || memchr(log, 0, (size_t) log_length))
        return -EINVAL;
    char name[65] = {0}, path[PATH_MAX];
    memcpy(name, id, (size_t) length);
    memcpy(path, log, (size_t) log_length);
    path[log_length] = 0;

    // A short-lived intermediate process leaves the daemon to the session's
    // reaper. The daemon does not retain the hub's sockets or terminal.
    pid_t launcher = fork();
    if (launcher < 0)
        return -errno;
    if (launcher == 0) {
        int input = open("/dev/null", O_RDONLY);
        int output = open(path, O_WRONLY | O_CREAT | O_APPEND | O_NOFOLLOW, 0600);
        if (input < 0 || output < 0 || setsid() < 0 ||
            dup2(input, STDIN_FILENO) < 0 || dup2(output, STDOUT_FILENO) < 0 ||
            dup2(output, STDERR_FILENO) < 0 || close_range(3, UINT_MAX, 0) != 0)
            _exit(1);
        pid_t daemon = fork();
        if (daemon < 0)
            _exit(1);
        if (daemon == 0) {
            char *args[] = {"canopus", "__managed-daemon", name, NULL};
            execve("/proc/self/exe", args, environ);
            _exit(1);
        }
        _exit(0);
    }
    int status;
    pid_t waited;
    do {
        waited = waitpid(launcher, &status, 0);
    } while (waited < 0 && errno == EINTR);
    return waited == launcher && WIFEXITED(status) && WEXITSTATUS(status) == 0 ? 1 : -EIO;
}
#endif
