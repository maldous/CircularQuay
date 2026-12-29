#define _GNU_SOURCE
#include "quota.h"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

// The socketpair must be created by our direct parent. Check real, effective,
// saved and filesystem IDs on both sides, including capabilities after exec.
static int matching_ids(const char *text, unsigned expected)
{
    unsigned real, effective, saved, fs;
    char extra;
    return sscanf(text, "%u%u%u%u %c", &real, &effective, &saved, &fs, &extra) == 4 &&
           real == expected && effective == expected && saved == expected && fs == expected;
}

static unsigned status_field(const char *line, uid_t uid, gid_t gid)
{
    if (strncmp(line, "Uid:", 4) == 0)
        return matching_ids(line + 4, uid) ? 1u : 0u;
    if (strncmp(line, "Gid:", 4) == 0)
        return matching_ids(line + 4, gid) ? 2u : 0u;
    const char *const fields[] = {"CapInh:", "CapPrm:", "CapEff:", "CapAmb:"};
    for (unsigned i = 0; i < 4; i++) {
        if (strncmp(line, fields[i], 7) == 0) {
            const char *value = line + 7 + strspn(line + 7, " \t");
            if (strcmp(value, "0000000000000000\n") == 0)
                return 4u << i;
        }
    }
    return 0;
}

static int unprivileged(pid_t pid, uid_t uid, gid_t gid)
{
    char path[64];
    int n = snprintf(path, sizeof(path), "/proc/%d/status", pid);
    if (n < 0 || (size_t)n >= sizeof(path))
        return 0;
    FILE *file = fopen(path, "re");
    if (!file)
        return 0;
    char *line = NULL;
    size_t capacity = 0;
    unsigned found = 0;
    while (getline(&line, &capacity, file) >= 0)
        found |= status_field(line, uid, gid);
    free(line);
    int complete = feof(file) && !ferror(file);
    fclose(file);
    return complete && found == 63;
}

enum quota_result check_identity(pid_t peer, uid_t uid, gid_t gid)
{
    if (peer <= 0 || peer != getppid() || uid == 0 || gid == 0 ||
        uid != getuid() || gid != getgid())
        return PRIVILEGED;
    if (!unprivileged(getpid(), uid, gid) || !unprivileged(peer, uid, gid) ||
        peer != getppid())
        return PRIVILEGED;
    return OK;
}
