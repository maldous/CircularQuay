#define _GNU_SOURCE
#include "quota.h"
#include <limits.h>
#include <signal.h>
#include <unistd.h>

static int arm_watchdog(void)
{
    // exec preserves ignored dispositions and the launching thread's mask.
    struct sigaction action = { .sa_handler = SIG_DFL };
    sigset_t timeout;
    if (sigemptyset(&action.sa_mask) || sigaction(SIGALRM, &action, NULL) ||
        sigemptyset(&timeout) || sigaddset(&timeout, SIGALRM) ||
        sigprocmask(SIG_UNBLOCK, &timeout, NULL))
        return -1;
    alarm(5);
    return 0;
}

int main(int argc, char **argv)
{
    (void)argv;
    if (argc != 1 || arm_watchdog() != 0)
        return 1;
    // Keep only standard streams and the private protocol channel.
    // The executable handle is no longer needed once the image is running.
    if (close_range(3, 3, 0) != 0 || close_range(5, UINT_MAX, 0) != 0)
        return 1;
    return serve_once(4);
}
