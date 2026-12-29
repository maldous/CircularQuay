// Local fault injection only. No fixture mode is linked into the helper.
#define _GNU_SOURCE
#include "../quota.h"
#include <assert.h>
#include <signal.h>
#include <stdio.h>
#include <unistd.h>

static int fail_alarm;
static int refuse_signal(int number, const struct sigaction *action, struct sigaction *previous)
{
    assert(number == SIGALRM && action->sa_handler == SIG_DFL && !previous);
    return fail_alarm ? -1 : 0;
}

static int refused_range(unsigned first, unsigned last, int flags)
{
    assert(first == 3 && last == 3 && flags == 0);
    return -1;
}

int serve_once(int fd)
{
    (void)fd;
    assert(0 && "must refuse before receiving a packet");
    return 1;
}

#define sigaction(...) refuse_signal(__VA_ARGS__)
#define close_range(...) refused_range(__VA_ARGS__)
#define main start_helper
#include "../main.c"
#undef main
#undef close_range
#undef sigaction

// Exercise failure to construct a status filename without reading procfs.
static int unavailable_path(char *text, size_t size, const char *format, int pid)
{
    (void)text;
    (void)size;
    (void)format;
    (void)pid;
    return -1;
}

#undef snprintf
#define snprintf(...) unavailable_path(__VA_ARGS__)
#include "../identity.c"
#undef snprintf

int main(void)
{
    fail_alarm = 1;
    assert(start_helper(1, NULL) == 1);
    fail_alarm = 0;
    assert(start_helper(1, NULL) == 1);
    alarm(0);
    assert(check_identity(getppid(), getuid(), getgid()) == PRIVILEGED);
    return 0;
}
