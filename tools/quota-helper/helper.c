#define _GNU_SOURCE
#include "quota.h"
#include <endian.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <unistd.h>

// A second ancillary header must not fit. Enforce this at compile time
// for each target ABI using a constant array bound.
typedef char control_buffer_holds_one_header[
    CMSG_SPACE(sizeof(int)) < CMSG_ALIGN(CMSG_LEN(sizeof(int))) + sizeof(struct cmsghdr) ? 1 : -1];

static int receive_directory(int channel)
{
    unsigned char packet[4];
    const unsigned char request[] = {1, 1, 0, 0};
    struct iovec item = {packet, sizeof(packet)};
    union {
        struct cmsghdr alignment;
        unsigned char bytes[CMSG_SPACE(sizeof(int))];
    } control;
    struct msghdr message = {
        .msg_iov = &item, .msg_iovlen = 1,
        .msg_control = control.bytes, .msg_controllen = sizeof(control.bytes)
    };
    ssize_t length = recvmsg(channel, &message, MSG_CMSG_CLOEXEC);
    // A rejected message terminates the one-shot process, closing every
    // descriptor the kernel delivered, including any truncated rights array.
    if (length != sizeof(packet) || (message.msg_flags & (MSG_TRUNC | MSG_CTRUNC)) ||
        memcmp(packet, request, sizeof(packet)) != 0 ||
        message.msg_controllen < CMSG_LEN(sizeof(int)))
        return -1;
    // Decode the buffer supplied to recvmsg. A complete single descriptor
    // fills the only control slot, and any truncated control is refused above.
    struct cmsghdr header;
    memcpy(&header, control.bytes, sizeof(header));
    if (header.cmsg_level != SOL_SOCKET || header.cmsg_type != SCM_RIGHTS ||
        header.cmsg_len != CMSG_LEN(sizeof(int)))
        return -1;
    int dir;
    memcpy(&dir, control.bytes + CMSG_LEN(0), sizeof(dir));
    struct stat info;
    if (fstat(dir, &info) != 0 || !S_ISDIR(info.st_mode))
        return -1;
    return dir;
}

static int socket_option(int fd, int option, int expected)
{
    int actual;
    socklen_t size = sizeof(actual);
    return getsockopt(fd, SOL_SOCKET, option, &actual, &size) == 0 &&
           size == sizeof(actual) && actual == expected;
}

static int reply(int fd, enum quota_result result, const struct counters *counts)
{
    unsigned char response[36] = {1, result, 0, 0};
    if (result == OK) {
        response[2] = 1;
        uint64_t payload[] = {
            htobe64(counts->hard_bytes), htobe64(counts->used_bytes),
            htobe64(counts->hard_inodes), htobe64(counts->used_inodes)
        };
        memcpy(response + 4, payload, sizeof(payload));
    }
    return send(fd, response, sizeof(response), MSG_NOSIGNAL) == sizeof(response) ? 0 : 1;
}

int serve_once(int fd)
{
    struct ucred peer;
    socklen_t length = sizeof(peer);
    if (!socket_option(fd, SO_DOMAIN, AF_UNIX) ||
        !socket_option(fd, SO_TYPE, SOCK_SEQPACKET) ||
        getsockopt(fd, SOL_SOCKET, SO_PEERCRED, &peer, &length) != 0 ||
        length != sizeof(peer))
        return 1;
    int dir = receive_directory(fd);
    if (dir < 0)
        return 1;
    struct counters counts = {0};
    enum quota_result result = check_identity(peer.pid, peer.uid, peer.gid);
    if (result == OK)
        result = read_quota(dir, peer.uid, &counts);
    close(dir);
    return reply(fd, result, &counts);
}
