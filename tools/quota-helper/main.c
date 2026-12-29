#define _POSIX_C_SOURCE 200809L
#include "quota.h"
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
    return serve_once(4);
}
