#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include "auth_pty.h"
#include <stdlib.h>
#include <string.h>

// Read: positive bytes, zero if no data yet, -1 at EOF, -2 on error.
// Write: accepted bytes (possibly zero), negative on error.
// Poll: -2 while running, -1 on abnormal exit, otherwise the exit status.
#ifdef _WIN32

#include <windows.h>
#include <wchar.h>

typedef HRESULT (WINAPI *CreatePty)(COORD, HANDLE, HANDLE, DWORD, HANDLE *);
typedef HRESULT (WINAPI *ResizePty)(HANDLE, COORD);
typedef void (WINAPI *ClosePty)(HANDLE);

typedef struct {
    CreatePty create;
    ResizePty resize;
    ClosePty close;
} ConsoleApi;

typedef struct {
    ConsoleApi api;
    HANDLE console, process, job, input, output, closing;
    OVERLAPPED write_request;
    DWORD write_length;
    uint8_t write_buffer[4096];
} Pty;

static ConsoleApi console_api(void) {
    HMODULE kernel = GetModuleHandleW(L"kernel32.dll");
    ConsoleApi api = {
        (CreatePty)GetProcAddress(kernel, "CreatePseudoConsole"),
        (ResizePty)GetProcAddress(kernel, "ResizePseudoConsole"),
        (ClosePty)GetProcAddress(kernel, "ClosePseudoConsole")
    };
    return api;
}

int64_t canopus_pty_supported(void) {
    ConsoleApi api = console_api();
    return api.create && api.resize && api.close;
}

static wchar_t *wide(const uint8_t *text, int length) {
    int count = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)text, length, NULL, 0);
    if (!count) return NULL;
    wchar_t *result = malloc((size_t)count * sizeof(*result));
    if (result && !MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, (const char *)text, length, result, count)) {
        free(result);
        return NULL;
    }
    return result;
}

// CreateProcessW takes one string. Escape arguments according to the Windows
// CRT rules, including empty arguments and backslashes before closing quotes.
static wchar_t *command_line(const uint8_t *argv, int64_t argc) {
    wchar_t *line = calloc(32767, sizeof(*line));
    if (!line) return NULL;
    wchar_t *out = line;
    wchar_t *end = line + 32766;
    for (int64_t i = 0; i < argc; ++i) {
        size_t length = strlen((const char *)argv);
        wchar_t *word = wide(argv, -1);
        argv += length + 1;
        if (!word || (size_t)(end - out) < 2 * wcslen(word) + 3) {
            free(word);
            free(line);
            return NULL;
        }
        if (i) *out++ = L' ';
        *out++ = L'"';
        const wchar_t *p = word;
        while (*p) {
            size_t slashes = 0;
            while (*p == L'\\') {
                ++slashes;
                ++p;
            }
            if (*p == L'"' || !*p) slashes *= 2;
            while (slashes--) *out++ = L'\\';
            if (*p == L'"') *out++ = L'\\';
            if (*p) *out++ = *p++;
        }
        *out++ = L'"';
        free(word);
    }
    return line;
}

static int env_sort(const void *a, const void *b) {
    const wchar_t *left = *(wchar_t *const *)a;
    const wchar_t *right = *(wchar_t *const *)b;
    return CompareStringOrdinal(left, (int)(wcschr(left, L'=') - left),
                                right, (int)(wcschr(right, L'=') - right), TRUE) - CSTR_EQUAL;
}

static wchar_t *environment(const uint8_t *env, int64_t count) {
    const uint8_t *after = env;
    for (int64_t i = 0; i < count; ++i) after += strlen((const char *)after) + 1;
    wchar_t *flat = wide(env, (int)(after - env + 1));
    wchar_t **entries = calloc((size_t)count, sizeof(*entries));
    wchar_t *block = NULL;
    if (flat && entries) {
        wchar_t *p = flat;
        for (int64_t i = 0; i < count; ++i) {
            entries[i] = p;
            p += wcslen(p) + 1;
        }
        block = calloc((size_t)(p - flat + 1), sizeof(*block));
        if (block) {
            qsort(entries, (size_t)count, sizeof(*entries), env_sort);
            wchar_t *out = block;
            for (int64_t i = 0; i < count; ++i) {
                size_t length = wcslen(entries[i]) + 1;
                memcpy(out, entries[i], length * sizeof(*out));
                out += length;
            }
        }
    }
    free(entries);
    free(flat);
    return block;
}

static wchar_t *executable(const uint8_t *program, const wchar_t *env, const wchar_t *cwd) {
    wchar_t *name = wide(program, -1);
    if (!name) return NULL;
    wchar_t *resolved = calloc(32768, sizeof(*resolved));
    const wchar_t *path = NULL;
    for (const wchar_t *p = env; *p; p += wcslen(p) + 1) {
        if (_wcsnicmp(p, L"PATH=", 5) == 0) path = p + 5;
    }
    wchar_t *relative = NULL;
    int explicit_path = wcschr(name, L'\\') || wcschr(name, L'/') || wcschr(name, L':');
    if (explicit_path && cwd && name[0] != L'\\' && name[0] != L'/' && !wcschr(name, L':')) {
        size_t length = wcslen(cwd) + wcslen(name) + 2;
        relative = malloc(length * sizeof(*relative));
        if (!relative) {
            free(name);
            free(resolved);
            return NULL;
        }
        wcscpy(relative, cwd);
        wcscat(relative, L"\\");
        wcscat(relative, name);
    }
    DWORD found = resolved ? SearchPathW(explicit_path ? NULL : path,
                                        relative ? relative : name, L".exe", 32768, resolved, NULL) : 0;
    free(relative);
    free(name);
    // CreateProcessW must never invoke a batch file (even if one was found on PATH).
    const wchar_t *extension = found && found < 32768 ? wcsrchr(resolved, L'.') : NULL;
    if (!extension || _wcsicmp(extension, L".exe") != 0) {
        free(resolved);
        return NULL;
    }
    return resolved;
}

// ConPTY needs a synchronous server end. Our end uses overlapped writes so a
// client that stops reading cannot prevent resize, cancellation, or output.
static HANDLE input_pipe(HANDLE *writer) {
    static LONG counter;
    wchar_t name[100];
    swprintf(name, 100, L"\\\\.\\pipe\\canopus-pty-%lu-%ld", (unsigned long)GetCurrentProcessId(),
             (long)InterlockedIncrement(&counter));
    HANDLE reader = CreateNamedPipeW(name, PIPE_ACCESS_INBOUND | FILE_FLAG_FIRST_PIPE_INSTANCE,
                                     PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_REJECT_REMOTE_CLIENTS,
                                     1, 4096, 4096, 0, NULL);
    if (reader == INVALID_HANDLE_VALUE) return NULL;
    *writer = CreateFileW(name, GENERIC_WRITE, 0, NULL, OPEN_EXISTING, FILE_FLAG_OVERLAPPED, NULL);
    if (*writer == INVALID_HANDLE_VALUE) {
        *writer = NULL;
        CloseHandle(reader);
        return NULL;
    }
    if (!ConnectNamedPipe(reader, NULL) && GetLastError() != ERROR_PIPE_CONNECTED) {
        CloseHandle(reader);
        return NULL;
    }
    return reader;
}

static DWORD WINAPI close_console(LPVOID state) {
    Pty *pty = state;
    pty->api.close(pty->console);
    return 0;
}

static void end_job(Pty *pty) {
    if (pty->job) {
        CloseHandle(pty->job); // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        pty->job = NULL;
    }
}

void canopus_pty_close(int64_t handle) {
    Pty *pty = (Pty *)(intptr_t)handle;
    end_job(pty);
    // Closing output first also unblocks ClosePseudoConsole on pre-24H2 Windows.
    if (pty->output) CloseHandle(pty->output);
    if (pty->closing) {
        WaitForSingleObject(pty->closing, INFINITE);
        CloseHandle(pty->closing);
    } else if (pty->console) {
        pty->api.close(pty->console);
    }
    if (pty->input) {
        if (pty->write_length) {
            DWORD written;
            CancelIoEx(pty->input, &pty->write_request);
            GetOverlappedResult(pty->input, &pty->write_request, &written, TRUE);
        }
        CloseHandle(pty->input);
    }
    if (pty->write_request.hEvent) CloseHandle(pty->write_request.hEvent);
    if (pty->process) {
        WaitForSingleObject(pty->process, INFINITE);
        CloseHandle(pty->process);
    }
    free(pty);
}

int64_t canopus_pty_open(const uint8_t *argv, int64_t argc, const uint8_t *env,
                         int64_t envc, const uint8_t *cwd) {
    Pty *pty = calloc(1, sizeof(*pty));
    if (!pty) return 0;
    pty->api = console_api();
    wchar_t *line = command_line(argv, argc);
    wchar_t *block = environment(env, envc);
    wchar_t *dir = *cwd ? wide(cwd, -1) : NULL;
    wchar_t *app = block ? executable(argv, block, dir) : NULL;
    HANDLE input = NULL, output = NULL;
    LPPROC_THREAD_ATTRIBUTE_LIST attributes = NULL;
    int attributes_ready = 0;
    int started = 0;
    if (!line || !block || !app || (*cwd && !dir) || !pty->api.create || !pty->api.resize || !pty->api.close) goto done;

    input = input_pipe(&pty->input);
    if (!input || !CreatePipe(&pty->output, &output, NULL, 65536)) goto done;
    HRESULT created = pty->api.create((COORD){100, 24}, input, output, 0, &pty->console);
    CloseHandle(input);
    CloseHandle(output);
    input = output = NULL;
    if (FAILED(created)) goto done;
    pty->write_request.hEvent = CreateEventW(NULL, TRUE, FALSE, NULL);
    pty->job = CreateJobObjectW(NULL, NULL);
    JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits = {0};
    limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
    if (!pty->write_request.hEvent || !pty->job ||
        !SetInformationJobObject(pty->job, JobObjectExtendedLimitInformation, &limits, sizeof(limits))) goto done;

    SIZE_T size = 0;
    InitializeProcThreadAttributeList(NULL, 1, 0, &size);
    attributes = malloc(size);
    if (!attributes || !InitializeProcThreadAttributeList(attributes, 1, 0, &size)) goto done;
    attributes_ready = 1;
    // PROC_THREAD_ATTRIBUTE_PSEUDOCONSOLE (SDKs predating ConPTY omit the name).
    if (!UpdateProcThreadAttribute(attributes, 0, 0x00020016, pty->console, sizeof(pty->console), NULL, NULL)) goto done;
    STARTUPINFOEXW startup = {0};
    startup.StartupInfo.cb = sizeof(startup);
    startup.lpAttributeList = attributes;
    PROCESS_INFORMATION process = {0};
    DWORD flags = EXTENDED_STARTUPINFO_PRESENT | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED;
    if (!CreateProcessW(app, line, NULL, NULL, FALSE, flags, block, dir, &startup.StartupInfo, &process)) goto done;

    pty->process = process.hProcess;
    if (AssignProcessToJobObject(pty->job, pty->process) && ResumeThread(process.hThread) != (DWORD)-1) {
        started = 1;
    } else {
        TerminateProcess(pty->process, 1);
    }
    CloseHandle(process.hThread);

done:
    if (attributes_ready) DeleteProcThreadAttributeList(attributes);
    free(attributes);
    if (input) CloseHandle(input);
    if (output) CloseHandle(output);
    free(app);
    free(dir);
    free(block);
    free(line);
    if (started) return (int64_t)(intptr_t)pty;
    canopus_pty_close((int64_t)(intptr_t)pty);
    return 0;
}

int64_t canopus_pty_read(int64_t handle, uint8_t *buffer, int64_t length) {
    Pty *pty = (Pty *)(intptr_t)handle;
    DWORD available, count;
    if (!PeekNamedPipe(pty->output, NULL, 0, NULL, &available, NULL)) {
        return GetLastError() == ERROR_BROKEN_PIPE ? -1 : -2;
    }
    if (!available) return 0;
    if (available > (DWORD)length) available = (DWORD)length;
    if (!ReadFile(pty->output, buffer, available, &count, NULL)) {
        return GetLastError() == ERROR_BROKEN_PIPE ? -1 : -2;
    }
    return count;
}

int64_t canopus_pty_write(int64_t handle, const uint8_t *buffer, int64_t length) {
    Pty *pty = (Pty *)(intptr_t)handle;
    DWORD count;
    if (pty->write_length) {
        if (!GetOverlappedResult(pty->input, &pty->write_request, &count, FALSE)) {
            return GetLastError() == ERROR_IO_INCOMPLETE ? 0 : -1;
        }
        if (count != pty->write_length) return -1;
        pty->write_length = 0;
    }
    if (length > (int64_t)sizeof(pty->write_buffer)) length = (int64_t)sizeof(pty->write_buffer);
    memcpy(pty->write_buffer, buffer, (size_t)length);
    if (WriteFile(pty->input, pty->write_buffer, (DWORD)length, &count, &pty->write_request)) return count;
    if (GetLastError() != ERROR_IO_PENDING) return -1;
    pty->write_length = (DWORD)length;
    return length;
}

int64_t canopus_pty_resize(int64_t handle, int64_t cols, int64_t rows) {
    Pty *pty = (Pty *)(intptr_t)handle;
    return SUCCEEDED(pty->api.resize(pty->console, (COORD){(SHORT)cols, (SHORT)rows}));
}

int64_t canopus_pty_poll(int64_t handle) {
    Pty *pty = (Pty *)(intptr_t)handle;
    DWORD wait = WaitForSingleObject(pty->process, 0);
    if (wait == WAIT_TIMEOUT) return -2;
    DWORD code = 0;
    if (wait != WAIT_OBJECT_0 || !GetExitCodeProcess(pty->process, &code)) return -1;
    if (!pty->closing) {
        end_job(pty);
        // Let Nova continue draining the output while conhost sends its final frame.
        pty->closing = CreateThread(NULL, 0, close_console, pty, 0, NULL);
        if (!pty->closing) return -1;
    }
    return code;
}

#else

#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <sys/ioctl.h>
#include <sys/resource.h>
#include <sys/wait.h>
#include <unistd.h>
#if defined(__APPLE__)
#include <util.h>
#elif defined(__FreeBSD__)
#include <libutil.h>
#else
#include <pty.h>
#include <sys/syscall.h>
#endif

typedef struct {
    pid_t pid;
    int master;
    int exited;
} Pty;

int64_t canopus_pty_supported(void) {
    return 1;
}

static char **unpack(const uint8_t *data, int64_t count) {
    char **list = calloc((size_t)count + 1, sizeof(*list));
    if (!list) return NULL;
    for (int64_t i = 0; i < count; ++i) {
        list[i] = (char *)data;
        data += strlen((const char *)data) + 1;
    }
    return list;
}

// Build candidates before fork. The child only calls async-signal-safe
// functions before execve, and resolves relative paths after chdir.
static char **executables(char *name, char **env) {
    const char *path = "/usr/bin:/bin";
    for (char **p = env; *p; ++p) if (strncmp(*p, "PATH=", 5) == 0) path = *p + 5;
    size_t count = 1;
    int search = !strchr(name, '/');
    if (search) for (const char *p = path; *p; ++p) if (*p == ':') ++count;
    char **paths = calloc(count + 1, sizeof(*paths));
    if (!paths) return NULL;
    size_t length = strlen(name);
    for (size_t i = 0; i < count; ++i) {
        const char *next = search ? strchr(path, ':') : NULL;
        size_t prefix = !search ? 0 : next ? (size_t)(next - path) : strlen(path);
        paths[i] = malloc(prefix + length + 2);
        if (!paths[i]) break;
        if (prefix) {
            memcpy(paths[i], path, prefix);
            paths[i][prefix++] = '/';
        }
        memcpy(paths[i] + prefix, name, length + 1);
        if (next) path = next + 1;
    }
    return paths;
}

static int private_fd(int fd) {
    int copy = fd <= STDERR_FILENO ? fcntl(fd, F_DUPFD_CLOEXEC, STDERR_FILENO + 1) : fd;
    if (copy != fd) close(fd);
    if (copy < 0 || fcntl(copy, F_SETFD, FD_CLOEXEC) == 0) return copy;
    close(copy);
    return -1;
}

static void exec_terminal(int slave, int report, rlim_t limit, const char *cwd,
                          char **paths, char **args, char **env) {
    sigset_t signals;
    sigemptyset(&signals);
    struct sigaction action = {0};
    action.sa_handler = SIG_DFL;
    sigemptyset(&action.sa_mask);
    const int reset[] = {SIGHUP, SIGINT, SIGQUIT, SIGPIPE, SIGTERM, SIGCHLD, SIGTSTP, SIGTTIN, SIGTTOU, SIGWINCH};
    for (size_t i = 0; i < sizeof(reset) / sizeof(*reset); ++i) sigaction(reset[i], &action, NULL);
    sigprocmask(SIG_SETMASK, &signals, NULL);
    if (setsid() >= 0 && ioctl(slave, TIOCSCTTY, 0) == 0 &&
        dup2(slave, 0) >= 0 && dup2(slave, 1) >= 0 && dup2(slave, 2) >= 0 &&
        (!*cwd || chdir(cwd) == 0)) {
        // Keep only the PTY stdio and the CLOEXEC launch-status pipe.
        if (report == 3 || dup2(report, 3) == 3) {
            report = 3;
            if (fcntl(report, F_SETFD, FD_CLOEXEC) == 0) {
#ifdef SYS_close_range
                if (syscall(SYS_close_range, 4u, ~0u, 0u) != 0)
#endif
                for (rlim_t fd = 4; fd < limit; ++fd) close((int)fd);
                for (char **p = paths; *p; ++p) {
                    execve(*p, args, env);
                    if (errno != ENOENT && errno != ENOTDIR && errno != EACCES) break;
                }
            }
        }
    }
    int error = errno;
    ssize_t sent;
    do { sent = write(report, &error, sizeof(error)); } while (sent < 0 && errno == EINTR);
    _exit(127);
}

static void kill_groups(Pty *pty) {
    pid_t foreground = tcgetpgrp(pty->master);
    if (foreground > 0 && foreground != pty->pid) kill(-foreground, SIGKILL);
    kill(-pty->pid, SIGKILL);
}

void canopus_pty_close(int64_t handle) {
    Pty *pty = (Pty *)(intptr_t)handle;
    kill_groups(pty);
    close(pty->master);
    while (waitpid(pty->pid, NULL, 0) < 0 && errno == EINTR) {}
    free(pty);
}

int64_t canopus_pty_open(const uint8_t *argv, int64_t argc, const uint8_t *env,
                         int64_t envc, const uint8_t *cwd) {
    char **args = unpack(argv, argc);
    char **block = unpack(env, envc);
    char **paths = args && block ? executables(args[0], block) : NULL;
    Pty *pty = calloc(1, sizeof(*pty));
    int master = -1, slave = -1, report[2] = {-1, -1};
    int started = 0;
    struct winsize size = {.ws_row = 24, .ws_col = 100};
    struct rlimit nofile;
    if (!paths || !paths[0] || !pty || getrlimit(RLIMIT_NOFILE, &nofile) != 0) goto done;
    if (openpty(&master, &slave, NULL, NULL, &size) != 0) goto done;
    master = private_fd(master);
    slave = private_fd(slave);
#ifdef __linux__
    if (pipe2(report, O_CLOEXEC) != 0) goto done;
#else
    if (pipe(report) != 0) goto done;
#endif
    report[0] = private_fd(report[0]);
    report[1] = private_fd(report[1]);
    if (master < 0 || slave < 0 || report[0] < 0 || report[1] < 0 ||
        fcntl(master, F_SETFL, O_NONBLOCK) != 0) goto done;

    pid_t pid = fork();
    if (pid == 0) exec_terminal(slave, report[1], nofile.rlim_cur, (const char *)cwd, paths, args, block);
    if (pid < 0) goto done;
    close(report[1]);
    report[1] = -1;
    close(slave);
    slave = -1;
    int error;
    ssize_t count;
    do { count = read(report[0], &error, sizeof(error)); } while (count < 0 && errno == EINTR);
    if (count == 0) {
        pty->pid = pid;
        pty->master = master;
        started = 1;
    } else {
        kill(pid, SIGKILL);
        while (waitpid(pid, NULL, 0) < 0 && errno == EINTR) {}
    }

done:
    if (report[0] >= 0) close(report[0]);
    if (report[1] >= 0) close(report[1]);
    if (slave >= 0) close(slave);
    if (paths) for (char **p = paths; *p; ++p) free(*p);
    free(paths);
    free(args);
    free(block);
    if (started) return (int64_t)(intptr_t)pty;
    if (master >= 0) close(master);
    free(pty);
    return 0;
}

int64_t canopus_pty_read(int64_t handle, uint8_t *buffer, int64_t length) {
    Pty *pty = (Pty *)(intptr_t)handle;
    ssize_t count = read(pty->master, buffer, (size_t)length);
    if (count > 0) return count;
    if (!count || errno == EIO) return -1;
    return errno == EINTR || errno == EAGAIN ? 0 : -2;
}

int64_t canopus_pty_write(int64_t handle, const uint8_t *buffer, int64_t length) {
    Pty *pty = (Pty *)(intptr_t)handle;
    ssize_t count = write(pty->master, buffer, (size_t)length);
    if (count >= 0) return count;
    return errno == EINTR || errno == EAGAIN ? 0 : -1;
}

int64_t canopus_pty_resize(int64_t handle, int64_t cols, int64_t rows) {
    Pty *pty = (Pty *)(intptr_t)handle;
    struct winsize size = {.ws_row = (unsigned short)rows, .ws_col = (unsigned short)cols};
    return ioctl(pty->master, TIOCSWINSZ, &size) == 0;
}

int64_t canopus_pty_poll(int64_t handle) {
    Pty *pty = (Pty *)(intptr_t)handle;
    siginfo_t info = {0};
    // Keep the leader unreaped until close so its ID cannot be reused before kill.
    if (waitid(P_PID, (id_t)pty->pid, &info, WEXITED | WNOHANG | WNOWAIT) < 0) {
        return errno == EINTR ? -2 : -1;
    }
    if (!info.si_pid) return -2;
    if (!pty->exited) {
        kill_groups(pty);
        pty->exited = 1;
    }
    return info.si_code == CLD_EXITED ? info.si_status : -1;
}
#endif
