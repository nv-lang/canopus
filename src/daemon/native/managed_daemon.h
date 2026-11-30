#ifndef CANOPUS_MANAGED_DAEMON_H
#define CANOPUS_MANAGED_DAEMON_H
#include <stdint.h>
int64_t canopus_daemon_process_birth(int64_t pid);
int64_t canopus_daemon_service_status(const uint8_t *id, int64_t length);
int64_t canopus_daemon_spawn(const uint8_t *id, int64_t length, const uint8_t *log, int64_t log_length);
#endif
