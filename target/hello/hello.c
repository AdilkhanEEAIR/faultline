/*
 * hello - toolchain smoke test.
 *
 * Proves that the host cross-toolchain (qcc) produces a binary that runs on the
 * QNX 8.0 target. It prints the kernel identity reported by the target and the
 * QNX Neutrino version the binary was compiled against, so the output cannot be
 * mistaken for a host build.
 */
#include <stdio.h>
#include <stdlib.h>
#include <time.h>
#include <sys/neutrino.h>
#include <sys/utsname.h>

int main(void)
{
    struct utsname u;
    struct timespec ts;

    if (uname(&u) != 0) {
        perror("uname");
        return EXIT_FAILURE;
    }
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) {
        perror("clock_gettime");
        return EXIT_FAILURE;
    }

    printf("FaultLine toolchain check: hello from %s %s (%s)\n",
           u.sysname, u.release, u.machine);
    printf("compiled against _NTO_VERSION=%d, monotonic clock=%lld.%09ld s\n",
           _NTO_VERSION, (long long)ts.tv_sec, (long)ts.tv_nsec);
    return EXIT_SUCCESS;
}
