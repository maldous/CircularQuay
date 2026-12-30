// Read-only Linux user quotas on a caller-supplied directory descriptor.
#define _GNU_SOURCE
#include "quota.h"
#include <linux/dqblk_xfs.h>
#include <linux/quota.h>
#include <sys/syscall.h>
#include <unistd.h>

enum quota_result read_quota(int dir, uid_t uid, struct counters *out)
{
    struct fs_quota_statv state = { .qs_version = FS_QSTATV_VERSION1 };
    const unsigned required = FS_QUOTA_UDQ_ACCT | FS_QUOTA_UDQ_ENFD;
    if (syscall(SYS_quotactl_fd, dir, QCMD(Q_XGETQSTATV, USRQUOTA), 0, &state) != 0 ||
        state.qs_version != FS_QSTATV_VERSION1)
        return UNSUPPORTED;
    if ((state.qs_flags & required) != required)
        return UNENFORCED;

    fs_disk_quota_t disk = {
        .d_version = FS_DQUOT_VERSION, .d_flags = FS_USER_QUOTA, .d_id = uid
    };
    if (syscall(SYS_quotactl_fd, dir, QCMD(Q_XGETQUOTA, USRQUOTA), uid, &disk) != 0 ||
        disk.d_version != FS_DQUOT_VERSION || disk.d_flags != FS_USER_QUOTA ||
        disk.d_id != uid)
        return UNSUPPORTED;

    // Linux reports 512-byte basic blocks, independent of the filesystem block size.
    const uint64_t block = 512;
    if (disk.d_blk_hardlimit > UINT64_MAX / block || disk.d_bcount > UINT64_MAX / block)
        return UNSUPPORTED;
    *out = (struct counters){
        disk.d_blk_hardlimit * block, disk.d_bcount * block,
        disk.d_ino_hardlimit, disk.d_icount
    };
    return OK;
}
