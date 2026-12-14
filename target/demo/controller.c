/*
 * controller - the "safety-critical" periodic control loop of the demo system.
 *
 * Usage: controller [-p <period in ms>]     (default 10 ms, i.e. 100 Hz)
 *
 * Every period a QNX timer delivers a pulse; the loop reads one sample from the
 * sensor driver, computes a command and writes it to the actuator driver.
 *
 * A period counts as a DEADLINE MISS when no cycle completed inside it: the
 * loop was still blocked from an earlier period, the cycle finished after the
 * period ended, or sensor/actuator I/O failed (for example because a driver
 * was just killed and has not been restarted yet).
 *
 * The loop is built to survive its drivers:
 *   - descriptors are reopened on the next cycle after an I/O error;
 *   - every read()/write() is bounded with a kernel timeout (TimerTimeout), so
 *     a driver that stops receiving costs one missed period per period instead
 *     of blocking the loop for good;
 *   - without a fresh sample the loop commands the safe value 0.
 *
 * Counters are published through shared memory (see fl_status.h).
 */
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <sys/neutrino.h>
#include <sys/siginfo.h>

#include "fl_common.h"
#include "fl_status.h"

#define PULSE_TICK   (_PULSE_CODE_MINAVAIL + 1)
#define SAFE_COMMAND 0

/* Length of one control period; set once in main(). */
static uint64_t period_ns = FL_PERIOD_NS;

struct devices {
    int sensor_fd;
    int actuator_fd;
};

struct cycle_result {
    int err;            /* 0, or errno of the first failed step */
    uint64_t sensor_seq;
    int32_t sensor_value;
    int32_t command;
};

/* Limits how long the next kernel call may stay SEND- or REPLY-blocked. */
static void bound_next_call(void)
{
    uint64_t timeout_ns = period_ns;

    (void)TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY,
                       NULL, &timeout_ns, NULL);
}

/* Forgets a descriptor after an error so that the next cycle reopens it.
 * A timed-out descriptor is kept: its server is alive but not receiving, and
 * close() would block on that same server. */
static void drop_unless_timeout(int *fd, int err)
{
    if (err != ETIMEDOUT) {
        (void)close(*fd);
        *fd = -1;
    }
}

static int read_sensor(struct devices *dev, struct cycle_result *res)
{
    char buf[96];

    if (dev->sensor_fd == -1) {
        dev->sensor_fd = open(FL_SENSOR_PATH, O_RDONLY | O_CLOEXEC);
        if (dev->sensor_fd == -1) {
            return errno;
        }
    }

    bound_next_call();
    ssize_t n = read(dev->sensor_fd, buf, sizeof(buf) - 1);
    if (n <= 0) {
        int err = n == 0 ? EIO : errno;
        drop_unless_timeout(&dev->sensor_fd, err);
        return err;
    }
    buf[n] = '\0';

    unsigned long long seq;
    int value;
    if (sscanf(buf, "seq=%llu value=%d", &seq, &value) != 2) {
        return EPROTO;
    }
    res->sensor_seq = seq;
    res->sensor_value = value;
    return 0;
}

static int write_actuator(struct devices *dev, int32_t command)
{
    char buf[16];

    if (dev->actuator_fd == -1) {
        dev->actuator_fd = open(FL_ACTUATOR_PATH, O_WRONLY | O_CLOEXEC);
        if (dev->actuator_fd == -1) {
            return errno;
        }
    }

    int len = snprintf(buf, sizeof(buf), "%d\n", (int)command);
    bound_next_call();
    ssize_t n = write(dev->actuator_fd, buf, (size_t)len);
    if (n != len) {
        int err = n == -1 ? errno : EIO;
        drop_unless_timeout(&dev->actuator_fd, err);
        return err;
    }
    return 0;
}

static void run_cycle(struct devices *dev, struct cycle_result *res)
{
    int sensor_err = read_sensor(dev, res);

    /* Proportional command; the safe value when there is no fresh sample. */
    res->command = sensor_err == 0 ? -res->sensor_value / 2 : SAFE_COMMAND;

    int actuator_err = write_actuator(dev, res->command);
    res->err = sensor_err != 0 ? sensor_err : actuator_err;
}

static void publish(struct fl_ctrl_status *shared, const struct fl_ctrl_status *local)
{
    fl_status_write_begin(&shared->seq);
    shared->magic = FL_STATUS_MAGIC;
    shared->version = FL_STATUS_VERSION;
    shared->generation = local->generation;
    shared->pid = local->pid;
    shared->last_errno = local->last_errno;
    shared->start_ns = local->start_ns;
    shared->period_ns = local->period_ns;
    shared->cycles = local->cycles;
    shared->missed = local->missed;
    shared->io_errors = local->io_errors;
    shared->last_latency_ns = local->last_latency_ns;
    shared->max_latency_ns = local->max_latency_ns;
    shared->last_cycle_ns = local->last_cycle_ns;
    shared->last_miss_ns = local->last_miss_ns;
    shared->sensor_seq = local->sensor_seq;
    shared->sensor_value = local->sensor_value;
    shared->command = local->command;
    fl_status_write_end(&shared->seq);
}

static void die(const char *what)
{
    fprintf(stderr, "controller: %s: %s\n", what, strerror(errno));
    exit(EXIT_FAILURE);
}

int main(int argc, char **argv)
{
    setvbuf(stdout, NULL, _IOLBF, 0);

    int opt;
    while ((opt = getopt(argc, argv, "p:")) != -1) {
        char *end = NULL;
        long ms = opt == 'p' ? strtol(optarg, &end, 10) : 0;
        if (opt != 'p' || end == optarg || *end != '\0' || ms < FL_PERIOD_MIN_MS || ms > FL_PERIOD_MAX_MS) {
            fprintf(stderr, "usage: controller [-p <period in ms, %d..%d>]\n", FL_PERIOD_MIN_MS,
                    FL_PERIOD_MAX_MS);
            return EXIT_FAILURE;
        }
        period_ns = (uint64_t)ms * UINT64_C(1000000);
    }

    struct sched_param sp = { .sched_priority = FL_PRIO_CONTROLLER };
    int rc = pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp);
    if (rc != 0) {
        fprintf(stderr, "controller: pthread_setschedparam: %s\n", strerror(rc));
        return EXIT_FAILURE;
    }

    struct fl_ctrl_status *shared = fl_status_map_rw(FL_CTRL_SHM, sizeof(*shared));
    if (shared == NULL) {
        die("status shared memory");
    }
    fl_status_writer_init(&shared->seq);

    struct fl_ctrl_status st;
    memset(&st, 0, sizeof(st));
    st.generation = shared->magic == FL_STATUS_MAGIC ? shared->generation + 1 : 1;
    st.pid = (int32_t)getpid();
    st.period_ns = period_ns;

    /* The timer pulse arrives on a private channel through a connection to self. */
    int chid = ChannelCreate(_NTO_CHF_PRIVATE);
    if (chid == -1) {
        die("ChannelCreate");
    }
    int coid = ConnectAttach(0, 0, chid, _NTO_SIDE_CHANNEL, 0);
    if (coid == -1) {
        die("ConnectAttach");
    }

    struct sigevent ev;
    SIGEV_PULSE_INIT(&ev, coid, FL_PRIO_CONTROLLER, PULSE_TICK, 0);

    timer_t timer;
    if (timer_create(CLOCK_MONOTONIC, &ev, &timer) == -1) {
        die("timer_create");
    }

    /* Absolute first expiry: tick k fires at t0 + k * period, with no drift
     * between the timer and the deadline arithmetic below. */
    const uint64_t t0 = fl_now_ns();
    st.start_ns = t0;
    publish(shared, &st);

    const uint64_t first = t0 + period_ns;
    struct itimerspec its = {
        .it_value = { .tv_sec = (time_t)(first / UINT64_C(1000000000)),
                      .tv_nsec = (long)(first % UINT64_C(1000000000)) },
        .it_interval = { .tv_sec = 0, .tv_nsec = (long)period_ns },
    };
    if (timer_settime(timer, TIMER_ABSTIME, &its, NULL) == -1) {
        die("timer_settime");
    }

    printf("controller: started, pid=%d generation=%u period_us=%llu prio=%d\n",
           (int)st.pid, (unsigned)st.generation,
           (unsigned long long)(period_ns / 1000u), FL_PRIO_CONTROLLER);

    struct devices dev = { .sensor_fd = -1, .actuator_fd = -1 };
    uint64_t next_period = 1; /* first period not yet accounted for */

    for (;;) {
        struct _pulse pulse;

        if (MsgReceivePulse(chid, &pulse, sizeof(pulse), NULL) == -1) {
            if (errno == EINTR) {
                continue;
            }
            die("MsgReceivePulse");
        }
        if (pulse.code != PULSE_TICK) {
            continue;
        }

        const uint64_t begin = fl_now_ns();
        const uint64_t period = (begin - t0) / period_ns;
        if (period < next_period) {
            /* A pulse queued while an earlier cycle was blocked; its period
             * has already been counted as missed. */
            continue;
        }
        const uint64_t skipped = period - next_period;

        struct cycle_result res = { 0 };
        run_cycle(&dev, &res);

        const uint64_t end = fl_now_ns();
        const bool late = end > t0 + (period + 1) * period_ns;
        const uint64_t missed_now = skipped + ((res.err != 0 || late) ? 1u : 0u);

        st.cycles++;
        st.missed += missed_now;
        if (missed_now > 0) {
            st.last_miss_ns = end;
        }
        if (res.err != 0) {
            st.io_errors++;
            st.last_errno = res.err;
        } else {
            st.sensor_seq = res.sensor_seq;
            st.sensor_value = res.sensor_value;
        }
        st.command = res.command;
        st.last_latency_ns = end - (t0 + period * period_ns);
        if (st.last_latency_ns > st.max_latency_ns) {
            st.max_latency_ns = st.last_latency_ns;
        }
        st.last_cycle_ns = end;
        next_period = period + 1;

        publish(shared, &st);
    }
}
