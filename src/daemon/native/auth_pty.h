#ifndef CANOPUS_AUTH_PTY_H
#define CANOPUS_AUTH_PTY_H
#include <stdint.h>

int64_t canopus_pty_supported(void);
int64_t canopus_pty_open(const uint8_t *argv, int64_t argc, const uint8_t *env,
                         int64_t envc, const uint8_t *cwd);
int64_t canopus_pty_read(int64_t handle, uint8_t *buffer, int64_t length);
int64_t canopus_pty_write(int64_t handle, const uint8_t *buffer, int64_t length);
int64_t canopus_pty_resize(int64_t handle, int64_t cols, int64_t rows);
int64_t canopus_pty_poll(int64_t handle);
void canopus_pty_close(int64_t handle);
#endif
