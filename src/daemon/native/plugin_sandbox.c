#ifndef _GNU_SOURCE
#define _GNU_SOURCE
#endif
#include "plugin_sandbox.h"

#if defined(__linux__)
#include <errno.h>
#include <fcntl.h>
#include <linux/audit.h>
#include <linux/filter.h>
#include <linux/landlock.h>
#include <linux/openat2.h>
#include <linux/seccomp.h>
#include <stddef.h>
#include <stdlib.h>
#include <string.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/wait.h>
#include <unistd.h>

#if defined(__x86_64__)
#define PLUGIN_ARCH AUDIT_ARCH_X86_64
#elif defined(__aarch64__)
#define PLUGIN_ARCH AUDIT_ARCH_AARCH64
#endif

#if defined(PLUGIN_ARCH) && defined(SYS_landlock_create_ruleset) && defined(SYS_close_range)

static int filesystem_abi(void) {
    return syscall(SYS_landlock_create_ruleset, NULL, 0, LANDLOCK_CREATE_RULESET_VERSION);
}

int64_t canopus_plugin_sandbox_available(void) {
    return filesystem_abi() >= 3;
}

static int grant_path(int rules, int path, uint64_t access) {
    struct landlock_path_beneath_attr grant = { .allowed_access = access, .parent_fd = path };
    return syscall(SYS_landlock_add_rule, rules, LANDLOCK_RULE_PATH_BENEATH, &grant, 0);
}

static int grant_optional(int rules, const char *path, uint64_t access) {
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd < 0) return errno == ENOENT ? 0 : -1;
    int result = grant_path(rules, fd, access);
    close(fd);
    return result;
}

static int open_literal(const char *path, uint64_t flags) {
#if defined(SYS_openat2)
    struct open_how how = { .flags = flags, .resolve = RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS };
    return syscall(SYS_openat2, AT_FDCWD, path, &how, sizeof(how));
#else
    (void)path;
    (void)flags;
    return -1;
#endif
}

static int file_policy(int executable, const char *workspace) {
    struct landlock_ruleset_attr rights = {
        .handled_access_fs = LANDLOCK_ACCESS_FS_EXECUTE | LANDLOCK_ACCESS_FS_WRITE_FILE |
            LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR |
            LANDLOCK_ACCESS_FS_REMOVE_DIR | LANDLOCK_ACCESS_FS_REMOVE_FILE |
            LANDLOCK_ACCESS_FS_MAKE_CHAR | LANDLOCK_ACCESS_FS_MAKE_DIR |
            LANDLOCK_ACCESS_FS_MAKE_REG | LANDLOCK_ACCESS_FS_MAKE_SOCK |
            LANDLOCK_ACCESS_FS_MAKE_FIFO | LANDLOCK_ACCESS_FS_MAKE_BLOCK |
            LANDLOCK_ACCESS_FS_MAKE_SYM | LANDLOCK_ACCESS_FS_REFER |
            LANDLOCK_ACCESS_FS_TRUNCATE
    };
    if (filesystem_abi() < 3) return -1;
    int rules = syscall(SYS_landlock_create_ruleset, &rights, sizeof(rights), 0);
    if (rules < 0) return -1;
    const uint64_t binary = LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_EXECUTE;
    const uint64_t files = LANDLOCK_ACCESS_FS_READ_FILE | LANDLOCK_ACCESS_FS_READ_DIR;
    int ready = grant_path(rules, executable, binary) == 0 &&
          grant_optional(rules, "/etc/ld.so.cache", LANDLOCK_ACCESS_FS_READ_FILE) == 0 &&
          grant_optional(rules, "/usr/lib", binary | LANDLOCK_ACCESS_FS_READ_DIR) == 0 &&
          grant_optional(rules, "/lib", binary | LANDLOCK_ACCESS_FS_READ_DIR) == 0 &&
          grant_optional(rules, "/lib64", binary | LANDLOCK_ACCESS_FS_READ_DIR) == 0;
    if (ready && workspace[0]) {
        int worktree = open_literal(workspace, O_RDONLY | O_CLOEXEC | O_DIRECTORY);
        ready = worktree >= 0 && fchdir(worktree) == 0 && grant_path(rules, worktree, files) == 0;
        if (worktree >= 0) close(worktree);
    } else if (ready) {
        ready = chdir("/") == 0;
    }
    int result = ready ? syscall(SYS_landlock_restrict_self, rules, 0) : -1;
    close(rules);
    return result;
}

#define ALLOW_SYSCALL(sys) \
    BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (sys), 0, 1), \
    BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW)

static int process_policy(void) {
    const struct sock_filter body[] = {
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch)),
        BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, PLUGIN_ARCH, 1, 0),
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_KILL_PROCESS),
        BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr)),
#ifdef SYS_execveat
        ALLOW_SYSCALL(SYS_execveat),
#endif
#ifdef SYS_execve
        ALLOW_SYSCALL(SYS_execve),
#endif
#ifdef SYS_read
        ALLOW_SYSCALL(SYS_read),
#endif
#ifdef SYS_write
        ALLOW_SYSCALL(SYS_write),
#endif
#ifdef SYS_pread64
        ALLOW_SYSCALL(SYS_pread64),
#endif
#ifdef SYS_readv
        ALLOW_SYSCALL(SYS_readv),
#endif
#ifdef SYS_writev
        ALLOW_SYSCALL(SYS_writev),
#endif
#ifdef SYS_close
        ALLOW_SYSCALL(SYS_close),
#endif
#ifdef SYS_fcntl
        ALLOW_SYSCALL(SYS_fcntl),
#endif
#ifdef SYS_lseek
        ALLOW_SYSCALL(SYS_lseek),
#endif
#ifdef SYS_fstat
        ALLOW_SYSCALL(SYS_fstat),
#endif
#ifdef SYS_newfstatat
        ALLOW_SYSCALL(SYS_newfstatat),
#endif
#ifdef SYS_statx
        ALLOW_SYSCALL(SYS_statx),
#endif
#ifdef SYS_openat
        ALLOW_SYSCALL(SYS_openat),
#endif
#ifdef SYS_readlinkat
        ALLOW_SYSCALL(SYS_readlinkat),
#endif
#ifdef SYS_getdents64
        ALLOW_SYSCALL(SYS_getdents64),
#endif
#ifdef SYS_faccessat
        ALLOW_SYSCALL(SYS_faccessat),
#endif
#ifdef SYS_faccessat2
        ALLOW_SYSCALL(SYS_faccessat2),
#endif
#ifdef SYS_mmap
        ALLOW_SYSCALL(SYS_mmap),
#endif
#ifdef SYS_mprotect
        ALLOW_SYSCALL(SYS_mprotect),
#endif
#ifdef SYS_munmap
        ALLOW_SYSCALL(SYS_munmap),
#endif
#ifdef SYS_mremap
        ALLOW_SYSCALL(SYS_mremap),
#endif
#ifdef SYS_madvise
        ALLOW_SYSCALL(SYS_madvise),
#endif
#ifdef SYS_brk
        ALLOW_SYSCALL(SYS_brk),
#endif
#ifdef SYS_arch_prctl
        ALLOW_SYSCALL(SYS_arch_prctl),
#endif
#ifdef SYS_set_tid_address
        ALLOW_SYSCALL(SYS_set_tid_address),
#endif
#ifdef SYS_set_robust_list
        ALLOW_SYSCALL(SYS_set_robust_list),
#endif
#ifdef SYS_rseq
        ALLOW_SYSCALL(SYS_rseq),
#endif
#ifdef SYS_rt_sigaction
        ALLOW_SYSCALL(SYS_rt_sigaction),
#endif
#ifdef SYS_rt_sigprocmask
        ALLOW_SYSCALL(SYS_rt_sigprocmask),
#endif
#ifdef SYS_rt_sigreturn
        ALLOW_SYSCALL(SYS_rt_sigreturn),
#endif
#ifdef SYS_sigaltstack
        ALLOW_SYSCALL(SYS_sigaltstack),
#endif
#ifdef SYS_clock_gettime
        ALLOW_SYSCALL(SYS_clock_gettime),
#endif
#ifdef SYS_clock_nanosleep
        ALLOW_SYSCALL(SYS_clock_nanosleep),
#endif
#ifdef SYS_nanosleep
        ALLOW_SYSCALL(SYS_nanosleep),
#endif
#ifdef SYS_getrandom
        ALLOW_SYSCALL(SYS_getrandom),
#endif
#ifdef SYS_getcwd
        ALLOW_SYSCALL(SYS_getcwd),
#endif
#ifdef SYS_getpid
        ALLOW_SYSCALL(SYS_getpid),
#endif
#ifdef SYS_gettid
        ALLOW_SYSCALL(SYS_gettid),
#endif
#ifdef SYS_getuid
        ALLOW_SYSCALL(SYS_getuid),
#endif
#ifdef SYS_geteuid
        ALLOW_SYSCALL(SYS_geteuid),
#endif
#ifdef SYS_getgid
        ALLOW_SYSCALL(SYS_getgid),
#endif
#ifdef SYS_getegid
        ALLOW_SYSCALL(SYS_getegid),
#endif
#ifdef SYS_exit
        ALLOW_SYSCALL(SYS_exit),
#endif
#ifdef SYS_exit_group
        ALLOW_SYSCALL(SYS_exit_group),
#endif
        BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ERRNO | ENOSYS),
    };
    const struct sock_fprog filter = {
        .len = (unsigned short)(sizeof(body) / sizeof(body[0])),
        .filter = (struct sock_filter *)body,
    };
    return prctl(PR_SET_SECCOMP, SECCOMP_MODE_FILTER, &filter, 0, 0);
}

static char *absolute_path(const uint8_t *raw, int64_t length) {
    if (length <= 0 || length >= 32768 || raw[0] != '/' || memchr(raw, '\0', (size_t)length)) return NULL;
    return strndup((const char *)raw, (size_t)length);
}

int64_t canopus_plugin_sandbox_exec(const uint8_t *program, int64_t program_len,
                                  const uint8_t *workspace, int64_t workspace_len,
                                  int64_t describe) {
    char *file = absolute_path(program, program_len);
    char *tree = workspace_len == 0 ? strdup("") : absolute_path(workspace, workspace_len);
    if (file == NULL || tree == NULL) { free(file); free(tree); return 126; }
    int executable = open_literal(file, O_RDONLY | O_CLOEXEC);
    struct stat status;
    if (executable < 3 || fstat(executable, &status) != 0 || !S_ISREG(status.st_mode)) {
        if (executable >= 0) close(executable);
        free(tree);
        free(file);
        return 126;
    }
    // This helper still has runtime threads. Only the single-threaded fork child
    // closes inherited descriptors, then immediately restricts itself and execs.
    pid_t worker = fork();
    if (worker == 0) {
        const struct rlimit core = { 0, 0 };
        const struct rlimit memory = { 512 * 1024 * 1024, 512 * 1024 * 1024 };
        if ((executable != 3 && syscall(SYS_close_range, 3u, (unsigned)executable - 1, 0) != 0) ||
            syscall(SYS_close_range, (unsigned)executable + 1, ~0u, 0) != 0 ||
            setrlimit(RLIMIT_CORE, &core) != 0 || setrlimit(RLIMIT_AS, &memory) != 0 ||
            prctl(PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0 ||
            file_policy(executable, tree) != 0 || process_policy() != 0) _exit(125);
        char *const arguments[] = { file, describe ? "describe" : "invoke", "--json", NULL };
        char *const environment[] = { "LANG=C.UTF-8", NULL };
        fexecve(executable, arguments, environment);
        _exit(126);
    }
    close(executable);
    free(tree);
    free(file);
    if (worker < 0) return 125;
    int exit_status;
    pid_t reaped;
    do { reaped = waitpid(worker, &exit_status, 0); } while (reaped < 0 && errno == EINTR);
    if (reaped < 0) return 126;
    return WIFEXITED(exit_status) ? WEXITSTATUS(exit_status) : 128 + WTERMSIG(exit_status);
}

int64_t canopus_plugin_read_stdout(const uint8_t *workspace, int64_t workspace_len,
                                   const uint8_t *path, int64_t path_len) {
#if defined(SYS_openat2)
    if (path_len <= 0 || path_len >= 4096 || path[0] == '/' || memchr(path, '\0', (size_t)path_len)) return 1;
    char *tree = absolute_path(workspace, workspace_len);
    char *file = strndup((const char *)path, (size_t)path_len);
    if (!tree || !file) { free(tree); free(file); return 1; }
    int directory = open_literal(tree, O_RDONLY | O_CLOEXEC | O_DIRECTORY);
    // openat2 combines the containment check and open under the same kernel path walk.
    struct open_how how = {
        .flags = O_RDONLY | O_CLOEXEC | O_NONBLOCK,
        .resolve = RESOLVE_BENEATH | RESOLVE_NO_MAGICLINKS | RESOLVE_NO_XDEV,
    };
    int input = directory < 0 ? -1 : syscall(SYS_openat2, directory, file, &how, sizeof(how));
    if (directory >= 0) close(directory);
    free(tree);
    free(file);
    if (input < 0) return 1;
    struct stat status;
    const size_t limit = 256 * 1024;
    int result = 1;
    if (fstat(input, &status) == 0 && S_ISREG(status.st_mode) && status.st_nlink == 1 &&
        status.st_size >= 0 && status.st_size <= (off_t)limit) {
        char buffer[8192];
        size_t total = 0;
        for (;;) {
            ssize_t count = read(input, buffer, sizeof(buffer));
            if (count < 0 && errno == EINTR) continue;
            if (count < 0 || total + (size_t)count > limit) break;
            if (count == 0) { result = 0; break; }
            total += (size_t)count;
            ssize_t offset = 0;
            while (offset < count) {
                ssize_t sent = write(STDOUT_FILENO, buffer + offset, (size_t)(count - offset));
                if (sent < 0 && errno == EINTR) continue;
                if (sent <= 0) break;
                offset += sent;
            }
            if (offset != count) break;
        }
    }
    close(input);
    return result;
#else
    (void)workspace; (void)workspace_len; (void)path; (void)path_len;
    return 125;
#endif
}
#define CANOPUS_PLUGIN_SANDBOX_NATIVE 1
#endif
#endif

#ifndef CANOPUS_PLUGIN_SANDBOX_NATIVE
int64_t canopus_plugin_sandbox_available(void) { return 0; }

int64_t canopus_plugin_sandbox_exec(const uint8_t *program, int64_t program_len,
                                  const uint8_t *workspace, int64_t workspace_len,
                                  int64_t describe) {
    (void)program;
    (void)program_len;
    (void)workspace;
    (void)workspace_len;
    (void)describe;
    return 125;
}

int64_t canopus_plugin_read_stdout(const uint8_t *workspace, int64_t workspace_len,
                                   const uint8_t *path, int64_t path_len) {
    (void)workspace; (void)workspace_len; (void)path; (void)path_len;
    return 125;
}
#endif
