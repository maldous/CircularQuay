// Test binary only. Observe the exact kernel ABI and supply synthetic replies.
#define _GNU_SOURCE
#include <assert.h>
#include <linux/dqblk_xfs.h>
#include <linux/quota.h>
#include <stdarg.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <unistd.h>

static int fixture(const char *name)
{
    const char *selected = getenv("CQ_TEST_RESULT");
    if (!selected || !selected[0])
        _Exit(EXIT_FAILURE);
    return strcmp(selected, name) == 0;
}

long __wrap_syscall(long number, ...)
{
    static int initial_dir = -1;
    assert(number == SYS_quotactl_fd);
    va_list args;
    va_start(args, number);
    int dir = va_arg(args, int);
    int cmd = va_arg(args, int);
    struct stat info;
    assert(fstat(dir, &info) == 0 && S_ISDIR(info.st_mode));
    if (initial_dir < 0) {
        initial_dir = dir;
        assert(cmd == QCMD(Q_XGETQSTATV, USRQUOTA));
        assert(va_arg(args, int) == 0);
        struct fs_quota_statv *state = va_arg(args, struct fs_quota_statv *);
        va_end(args);
        assert(state->qs_version == FS_QSTATV_VERSION1);
        if (fixture("wrong-version"))
            state->qs_version = 0;
        state->qs_flags = FS_QUOTA_UDQ_ACCT | FS_QUOTA_UDQ_ENFD;
        if (fixture("not-enforced"))
            state->qs_flags = FS_QUOTA_UDQ_ACCT;
        if (fixture("not-accounted"))
            state->qs_flags = FS_QUOTA_UDQ_ENFD;
        return fixture("no-stat") ? -1 : 0;
    }
    assert(initial_dir == dir);
    assert(cmd == QCMD(Q_XGETQUOTA, USRQUOTA));
    assert(va_arg(args, uid_t) == getuid());
    fs_disk_quota_t *quota = va_arg(args, fs_disk_quota_t *);
    va_end(args);
    assert(quota->d_id == getuid() && quota->d_flags == FS_USER_QUOTA);
    assert(quota->d_version == FS_DQUOT_VERSION);
    quota->d_blk_hardlimit = fixture("overflow-hard") ? UINT64_MAX : 123456789;
    quota->d_bcount = fixture("overflow-used") ? UINT64_MAX : 9876;
    quota->d_ino_hardlimit = UINT64_MAX;
    quota->d_icount = 42;
    if (fixture("wrong-user"))
        quota->d_id++;
    if (fixture("wrong-type"))
        quota->d_flags = FS_GROUP_QUOTA;
    if (fixture("wrong-disk-version"))
        quota->d_version = 0;
    return fixture("no-quota") ? -1 : 0;
}
