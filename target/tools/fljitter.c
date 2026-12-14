/*
 * fljitter - measures how precisely this target delivers periodic timer pulses.
 *
 * It arms the same kind of timer the demo controller uses (CLOCK_MONOTONIC,
 * pulse delivery, absolute first expiry) and records how late each pulse is
 * received relative to its ideal time. The result tells whether deadline
 * misses seen on a target come from the system under test or from the
 * platform's timer itself (typical for virtual machines).
 *
 * Two numbers matter most:
 *   - "periods without a pulse": counted exactly like the demo controller
 *     counts deadline misses (absolute period grid, stale pulses ignored), so
 *     it is the miss rate a loop with zero work would have at this period;
 *   - "drift": how far the last pulse is behind its ideal time. A platform
 *     that re-bases a late periodic timer loses that time for good.
 *
 * Usage: fljitter [-p period_us] [-n samples] [-P priority]
 */
#include <errno.h>
#include <pthread.h>
#include <sched.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <sys/neutrino.h>
#include <sys/siginfo.h>

#include "fl_common.h"

#define PULSE_TICK (_PULSE_CODE_MINAVAIL + 1)

static int cmp_u64(const void *a, const void *b)
{
    uint64_t x = *(const uint64_t *)a;
    uint64_t y = *(const uint64_t *)b;
    return x < y ? -1 : (x > y ? 1 : 0);
}

int main(int argc, char **argv)
{
    uint64_t period_ns = FL_PERIOD_NS;
    size_t samples = 500;
    int prio = FL_PRIO_CONTROLLER;
    int opt;

    while ((opt = getopt(argc, argv, "p:n:P:")) != -1) {
        switch (opt) {
        case 'p':
            period_ns = strtoull(optarg, NULL, 10) * 1000u;
            break;
        case 'n':
            samples = (size_t)strtoull(optarg, NULL, 10);
            break;
        case 'P':
            prio = atoi(optarg);
            break;
        default:
            fprintf(stderr, "usage: fljitter [-p period_us] [-n samples] [-P priority]\n");
            return EXIT_FAILURE;
        }
    }
    if (period_ns < 100000u || period_ns >= UINT64_C(1000000000) || samples == 0 ||
        samples > 1000000u) {
        fprintf(stderr, "fljitter: period must be 100..999999 us, samples 1..1000000\n");
        return EXIT_FAILURE;
    }

    uint64_t *late = calloc(samples, sizeof(*late));
    if (late == NULL) {
        perror("fljitter: calloc");
        return EXIT_FAILURE;
    }

    struct sched_param sp = { .sched_priority = prio };
    int rc = pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp);
    if (rc != 0) {
        fprintf(stderr, "fljitter: pthread_setschedparam: %s\n", strerror(rc));
        return EXIT_FAILURE;
    }

    int chid = ChannelCreate(_NTO_CHF_PRIVATE);
    int coid = chid == -1 ? -1 : ConnectAttach(0, 0, chid, _NTO_SIDE_CHANNEL, 0);
    if (coid == -1) {
        perror("fljitter: channel setup");
        return EXIT_FAILURE;
    }

    struct sigevent ev;
    SIGEV_PULSE_INIT(&ev, coid, prio, PULSE_TICK, 0);

    timer_t timer;
    if (timer_create(CLOCK_MONOTONIC, &ev, &timer) == -1) {
        perror("fljitter: timer_create");
        return EXIT_FAILURE;
    }

    const uint64_t t0 = fl_now_ns();
    const uint64_t first = t0 + period_ns;
    struct itimerspec its = {
        .it_value = { .tv_sec = (time_t)(first / UINT64_C(1000000000)),
                      .tv_nsec = (long)(first % UINT64_C(1000000000)) },
        .it_interval = { .tv_sec = 0, .tv_nsec = (long)period_ns },
    };
    if (timer_settime(timer, TIMER_ABSTIME, &its, NULL) == -1) {
        perror("fljitter: timer_settime");
        return EXIT_FAILURE;
    }

    size_t over_period = 0;
    uint64_t next_period = 1; /* first period not yet accounted for */
    uint64_t skipped = 0;     /* periods in which no pulse arrived */
    uint64_t last_late = 0;
    for (size_t i = 0; i < samples; i++) {
        struct _pulse pulse;

        if (MsgReceivePulse(chid, &pulse, sizeof(pulse), NULL) == -1) {
            if (errno == EINTR) {
                i--;
                continue;
            }
            perror("fljitter: MsgReceivePulse");
            return EXIT_FAILURE;
        }
        /* Pulse i is due at t0 + (i + 1) * period. */
        const uint64_t due = t0 + (uint64_t)(i + 1) * period_ns;
        const uint64_t now = fl_now_ns();
        late[i] = now > due ? now - due : 0;
        if (late[i] >= period_ns) {
            over_period++;
        }
        last_late = late[i];

        /* The same accounting as the controller: a pulse serves the period it
         * arrives in; one that arrives in an already served period is stale. */
        const uint64_t k = (now - t0) / period_ns;
        if (k >= next_period) {
            skipped += k - next_period;
            next_period = k + 1;
        }
    }
    const uint64_t elapsed = fl_now_ns() - t0;

    uint64_t sum = 0;
    for (size_t i = 0; i < samples; i++) {
        sum += late[i];
    }
    qsort(late, samples, sizeof(*late), cmp_u64);

    uint64_t clock_period_ns = 0;
    struct _clockperiod cp;
    if (ClockPeriod(CLOCK_MONOTONIC, NULL, &cp, 0) == 0) {
        clock_period_ns = cp.nsec;
    }

    printf("fljitter: period_us=%llu samples=%zu prio=%d clock_period_us=%llu elapsed_ms=%llu\n",
           (unsigned long long)(period_ns / 1000u), samples, prio,
           (unsigned long long)(clock_period_ns / 1000u),
           (unsigned long long)(elapsed / 1000000u));
    printf("  pulse lateness_us: min=%llu p50=%llu p90=%llu p99=%llu max=%llu avg=%llu\n",
           (unsigned long long)(late[0] / 1000u),
           (unsigned long long)(late[samples / 2] / 1000u),
           (unsigned long long)(late[samples * 9 / 10] / 1000u),
           (unsigned long long)(late[samples * 99 / 100] / 1000u),
           (unsigned long long)(late[samples - 1] / 1000u),
           (unsigned long long)(sum / samples / 1000u));
    printf("  pulses later than one period: %zu of %zu\n", over_period, samples);
    const uint64_t periods = next_period - 1;
    printf("  periods without a pulse: %llu of %llu (%.2f %%), drift %llu us\n",
           (unsigned long long)skipped, (unsigned long long)periods,
           periods == 0 ? 0.0 : 100.0 * (double)skipped / (double)periods,
           (unsigned long long)(last_late / 1000u));

    free(late);
    return EXIT_SUCCESS;
}
