#ifndef CANOPUS_WORKSPACE_LOCK_H
#define CANOPUS_WORKSPACE_LOCK_H
#include <stdint.h>
int64_t canopus_workspace_lock(const uint8_t *path, int64_t length, int64_t shared);
void canopus_workspace_unlock(int64_t handle);
#endif
