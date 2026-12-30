#ifndef CQ_QUOTA_H
#define CQ_QUOTA_H

#include <stdint.h>
#include <sys/types.h>

enum quota_result { OK = 0, UNSUPPORTED = 1, UNENFORCED = 2, PRIVILEGED = 3 };
struct counters {
    uint64_t hard_bytes, used_bytes, hard_inodes, used_inodes;
};

enum quota_result read_quota(int dir, uid_t uid, struct counters *out);
enum quota_result check_identity(pid_t peer, uid_t uid, gid_t gid);
int serve_once(int socket_fd);

#endif
