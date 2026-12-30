// Local fault injection only. No fixture mode is linked into the helper.
#define _GNU_SOURCE
#include "../quota.h"
#include <assert.h>
#include <limits.h>
#include <signal.h>
#include <stdio.h>
#include <unistd.h>

// Linker wrappers model the operations of the separately compiled entrypoint.
enum startup_step {
    EMPTY_ACTION = 1, INSTALL_ACTION, EMPTY_TIMEOUT, ADD_TIMEOUT, UNBLOCK,
    ALARM, CLOSE_IMAGE, CLOSE_UNRELATED, SERVE
};
static unsigned steps;
static enum startup_step fail_step;

int start_helper(int argc, char **argv);

static int observe_step(enum startup_step expected)
{
    assert(++steps == (unsigned)expected);
    return expected == fail_step ? -1 : 0;
}

int __wrap_sigemptyset(sigset_t *set)
{
    assert(set);
    return observe_step(steps == 0 ? EMPTY_ACTION : EMPTY_TIMEOUT);
}

int __wrap_sigaction(int number, const struct sigaction *action, struct sigaction *previous)
{
    assert(number == SIGALRM && action->sa_handler == SIG_DFL && !previous);
    return observe_step(INSTALL_ACTION);
}

int __wrap_sigaddset(sigset_t *set, int number)
{
    assert(set && number == SIGALRM);
    return observe_step(ADD_TIMEOUT);
}

int __wrap_sigprocmask(int how, const sigset_t *set, sigset_t *previous)
{
    assert(how == SIG_UNBLOCK && set && !previous);
    return observe_step(UNBLOCK);
}

unsigned __wrap_alarm(unsigned seconds)
{
    assert(seconds == 5 && observe_step(ALARM) == 0);
    return 0;
}

int __wrap_close_range(unsigned first, unsigned last, int flags)
{
    assert(flags == 0);
    if (steps == ALARM) {
        assert(first == 3 && last == 3);
        return observe_step(CLOSE_IMAGE);
    }
    assert(first == 5 && last == UINT_MAX);
    return observe_step(CLOSE_UNRELATED);
}

int serve_once(int fd)
{
    assert(fd == 4 && observe_step(SERVE) == 0);
    return 42;
}

// The optimized native formatter has a bounded result for the fixed path.
// Inject its two defensive failure cases before the formatter is compiled.
static volatile int path_result;
static int unavailable_path(char *text, size_t size, const char *format, int pid)
{
    (void)format;
    (void)pid;
    assert(size);
    text[0] = '\0';
    return path_result;
}

static FILE *unexpected_status_open(const char *path, const char *mode)
{
    (void)path;
    (void)mode;
    assert(0 && "invalid status path must be refused before opening a file");
    return NULL;
}

#undef snprintf
#define snprintf(...) unavailable_path(__VA_ARGS__)
#define fopen(...) unexpected_status_open(__VA_ARGS__)
#include "../identity.c"
#undef fopen
#undef snprintf

int main(void)
{
    assert(start_helper(2, NULL) == 1 && steps == 0);
    const enum startup_step refusals[] = {
        EMPTY_ACTION, INSTALL_ACTION, EMPTY_TIMEOUT, ADD_TIMEOUT, UNBLOCK,
        CLOSE_IMAGE, CLOSE_UNRELATED
    };
    for (size_t i = 0; i < sizeof(refusals) / sizeof(refusals[0]); i++) {
        steps = 0;
        fail_step = refusals[i];
        assert(start_helper(1, NULL) == 1 && steps == (unsigned)fail_step);
    }
    steps = 0;
    fail_step = 0;
    assert(start_helper(1, NULL) == 42 && steps == SERVE);

    path_result = -1;
    assert(!unprivileged(101, 201, 301));
    path_result = 64;
    assert(!unprivileged(101, 201, 301));
    return 0;
}
