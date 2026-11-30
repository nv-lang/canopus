#ifndef CANOPUS_PLUGIN_SANDBOX_H
#define CANOPUS_PLUGIN_SANDBOX_H

#include <stdint.h>

int64_t canopus_plugin_sandbox_available(void);
int64_t canopus_plugin_sandbox_exec(const uint8_t *program, int64_t program_len,
                                  const uint8_t *workspace, int64_t workspace_len,
                                  int64_t describe);

int64_t canopus_plugin_read_stdout(const uint8_t *workspace, int64_t workspace_len,
                                   const uint8_t *path, int64_t path_len);

#endif
