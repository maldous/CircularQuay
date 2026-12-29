#include "quota.h"
#include <unistd.h>

int main(int argc, char **argv)
{
    (void)argv;
    if (argc != 1)
        return 1;
    // Bound a disconnected or unresponsive caller. The parent also owns
    // cancellation, wait and termination for its single child.
    alarm(5);
    return serve_once(4);
}
