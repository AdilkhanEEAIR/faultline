/*
 * fl_common.h - definitions shared by the FaultLine demo system and agent.
 */
#ifndef FL_COMMON_H
#define FL_COMMON_H

#include <devctl.h>
#include <stdint.h>
#include <time.h>

/* Pathname-space entries of the demo resource managers. */
#define FL_SENSOR_PATH   "/dev/faultline/sensor"
#define FL_ACTUATOR_PATH "/dev/faultline/actuator"

/* Scheduling priorities of the demo system (QNX: higher number wins).
 * The supervisor outranks everything it restarts, so recovery is never
 * starved by the components it is recovering. */
#define FL_PRIO_DRIVER     20
#define FL_PRIO_CONTROLLER 30
/* The agent observes above the system under test, so load in that system does
 * not delay its timestamps, but below the supervisor, so observing a recovery
 * never delays the recovery itself. */
#define FL_PRIO_AGENT      35
#define FL_PRIO_SUPERVISOR 40

/* TCP port and protocol revision of the faultd agent. */
#define FL_AGENT_PORT       7070
#define FL_AGENT_VERSION    "0.1.0"
#define FL_PROTOCOL_VERSION 1

/* Default control loop period: 10 ms (100 Hz), a rate for real hardware. The
 * controller takes another period with -p; a target with coarse timers (a
 * virtual machine) needs a longer one, see `faultline doctor`. */
#define FL_PERIOD_NS UINT64_C(10000000)
#define FL_PERIOD_MIN_MS 1
#define FL_PERIOD_MAX_MS 999

/*
 * TEST HOOK of the demo sensor driver (not a QNX facility).
 * devctl(fd, FL_DCMD_SENSOR_SLOW_REPLY, &req, sizeof req, NULL) makes the driver
 * delay its next `count` read replies by `delay_ms` each. FaultLine uses it to
 * emulate a driver that is alive but slow. The descriptor must be open for
 * writing, and the device node is writable by root only.
 */
struct fl_slow_reply {
    uint32_t delay_ms;
    uint32_t count;
};
#define FL_SLOW_REPLY_MAX_DELAY_MS 1000u
#define FL_SLOW_REPLY_MAX_COUNT    1000u
#define FL_DCMD_SENSOR_SLOW_REPLY  __DIOT(_DCMD_MISC, 0x40, struct fl_slow_reply)

/* Monotonic target time in nanoseconds; every FaultLine timestamp uses it. */
static inline uint64_t fl_now_ns(void)
{
    struct timespec ts;

    /* CLOCK_MONOTONIC with a valid pointer cannot fail. */
    (void)clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * UINT64_C(1000000000) + (uint64_t)ts.tv_nsec;
}

#endif /* FL_COMMON_H */
