// Exercise transport refusals without opening a socket or querying the kernel.
#define _GNU_SOURCE
#include "../quota.h"
#include <assert.h>
#include <errno.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>

enum { CHANNEL = 4, DIRECTORY = 99, PEER = 101, USER = 201, GROUP = 301 };
enum transport_case {
    NO_OPTION, SHORT_OPTION, WRONG_DOMAIN, NO_PEER, SHORT_PEER,
    SHORT_CONTROL, WRONG_LEVEL, WRONG_TYPE, NO_DIRECTORY_INFO, REFUSED_IDENTITY, FAILED_REPLY
};
static enum transport_case scenario;
static unsigned received, inspected, identity_checks, queried, closed, replied;

int __wrap_getsockopt(int fd, int level, int option, void *value, socklen_t *size)
{
    assert(fd == CHANNEL && level == SOL_SOCKET);
    if (option == SO_PEERCRED) {
        assert(*size == sizeof(struct ucred));
        if (scenario == NO_PEER) {
            errno = ENOTCONN;
            return -1;
        }
        *(struct ucred *)value = (struct ucred){ .pid = PEER, .uid = USER, .gid = GROUP };
        if (scenario == SHORT_PEER)
            (*size)--;
        return 0;
    }
    assert((option == SO_DOMAIN || option == SO_TYPE) && *size == sizeof(int));
    if (option == SO_DOMAIN && scenario == NO_OPTION) {
        errno = EBADF;
        return -1;
    }
    if (option == SO_DOMAIN && scenario == SHORT_OPTION)
        (*size)--;
    *(int *)value = option == SO_TYPE ? SOCK_SEQPACKET :
                    scenario == WRONG_DOMAIN ? AF_INET : AF_UNIX;
    return 0;
}

ssize_t __wrap_recvmsg(int fd, struct msghdr *msg, int flags)
{
    const unsigned char request[] = {1, 1, 0, 0};
    assert(fd == CHANNEL && flags == MSG_CMSG_CLOEXEC);
    assert(msg->msg_iovlen == 1 && msg->msg_iov[0].iov_len == sizeof(request));
    assert(msg->msg_controllen == CMSG_SPACE(sizeof(int)));
    received++;
    memcpy(msg->msg_iov[0].iov_base, request, sizeof(request));
    msg->msg_flags = 0;
    memset(msg->msg_control, 0, msg->msg_controllen);
    struct cmsghdr *header = CMSG_FIRSTHDR(msg);
    assert(header);
    header->cmsg_level = scenario == WRONG_LEVEL ? 0 : SOL_SOCKET;
    header->cmsg_type = scenario == WRONG_TYPE ? SCM_CREDENTIALS : SCM_RIGHTS;
    header->cmsg_len = CMSG_LEN(sizeof(int));
    if (scenario == SHORT_CONTROL) {
        msg->msg_controllen = CMSG_LEN(0);
        return (ssize_t)sizeof(request);
    }
    const int directory = DIRECTORY;
    memcpy(CMSG_DATA(header), &directory, sizeof(directory));
    return (ssize_t)sizeof(request);
}

int __wrap_fstat(int fd, struct stat *info)
{
    assert(fd == DIRECTORY);
    inspected++;
    if (scenario == NO_DIRECTORY_INFO) {
        errno = EBADF;
        return -1;
    }
    *info = (struct stat){ .st_mode = S_IFDIR };
    return 0;
}

enum quota_result check_identity(pid_t peer, uid_t uid, gid_t gid)
{
    assert(peer == PEER && uid == USER && gid == GROUP);
    identity_checks++;
    return scenario == REFUSED_IDENTITY ? PRIVILEGED : OK;
}

enum quota_result read_quota(int dir, uid_t uid, struct counters *out)
{
    assert(dir == DIRECTORY && uid == USER && out);
    queried++;
    return UNSUPPORTED;
}

int __wrap_close(int fd)
{
    assert(fd == DIRECTORY);
    closed++;
    return 0;
}

ssize_t __wrap_send(int fd, const void *bytes, size_t size, int flags)
{
    const unsigned char expected[36] = {1, scenario == REFUSED_IDENTITY ? 3 : 1};
    assert(fd == CHANNEL && flags == MSG_NOSIGNAL);
    assert(closed == 1 && size == sizeof(expected) && memcmp(bytes, expected, size) == 0);
    replied++;
    if (scenario == FAILED_REPLY) {
        errno = EPIPE;
        return -1;
    }
    return (ssize_t)size;
}

int main(void)
{
    const struct {
        enum transport_case input;
        int exit_code;
        unsigned reads, stats, checks, queries, responses;
    } cases[] = {
        {NO_OPTION, 1, 0, 0, 0, 0, 0},
        {SHORT_OPTION, 1, 0, 0, 0, 0, 0},
        {WRONG_DOMAIN, 1, 0, 0, 0, 0, 0},
        {NO_PEER, 1, 0, 0, 0, 0, 0},
        {SHORT_PEER, 1, 0, 0, 0, 0, 0},
        {SHORT_CONTROL, 1, 1, 0, 0, 0, 0},
        {WRONG_LEVEL, 1, 1, 0, 0, 0, 0},
        {WRONG_TYPE, 1, 1, 0, 0, 0, 0},
        {NO_DIRECTORY_INFO, 1, 1, 1, 0, 0, 0},
        {REFUSED_IDENTITY, 0, 1, 1, 1, 0, 1},
        {FAILED_REPLY, 1, 1, 1, 1, 1, 1},
    };
    for (size_t i = 0; i < sizeof(cases) / sizeof(cases[0]); i++) {
        scenario = cases[i].input;
        received = inspected = identity_checks = queried = closed = replied = 0;
        assert(serve_once(CHANNEL) == cases[i].exit_code);
        assert(received == cases[i].reads && inspected == cases[i].stats);
        assert(identity_checks == cases[i].checks && queried == cases[i].queries);
        assert(closed == cases[i].responses && replied == cases[i].responses);
    }
    return 0;
}
