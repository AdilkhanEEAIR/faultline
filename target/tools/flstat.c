/*
 * flstat - prints the status blocks of the demo system (controller counters
 * and supervisor restart statistics) from shared memory.
 *
 * Read-only and lock-free: it can be run at any time without disturbing the
 * control loop. Exit status 0 if the controller block was readable.
 */
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <errno.h>

#include "fl_common.h"
#include "fl_status.h"

static int print_controller(void)
{
    const struct fl_ctrl_status *shared = fl_status_map_ro(FL_CTRL_SHM, sizeof(*shared));
    struct fl_ctrl_status st;

    if (shared == NULL) {
        printf("controller: no status (%s)\n", strerror(errno));
        return -1;
    }
    if (fl_ctrl_snapshot(shared, &st) != 0) {
        printf("controller: status block not valid\n");
        return -1;
    }

    const uint64_t now = fl_now_ns();
    printf("controller: pid=%d generation=%u uptime_ms=%llu\n", (int)st.pid,
           (unsigned)st.generation, (unsigned long long)((now - st.start_ns) / 1000000u));
    printf("  cycles=%llu missed=%llu io_errors=%llu last_errno=%d\n",
           (unsigned long long)st.cycles, (unsigned long long)st.missed,
           (unsigned long long)st.io_errors, (int)st.last_errno);
    printf("  latency_us last=%llu max=%llu  last_cycle_age_ms=%llu\n",
           (unsigned long long)(st.last_latency_ns / 1000u),
           (unsigned long long)(st.max_latency_ns / 1000u),
           (unsigned long long)((now - st.last_cycle_ns) / 1000000u));
    printf("  sensor_seq=%llu sensor_value=%d command=%d\n",
           (unsigned long long)st.sensor_seq, (int)st.sensor_value, (int)st.command);
    return 0;
}

static void print_supervisor(void)
{
    const struct fl_sup_status *shared = fl_status_map_ro(FL_SUP_SHM, sizeof(*shared));
    struct fl_sup_status st;

    if (shared == NULL) {
        printf("supervisor: no status (%s)\n", strerror(errno));
        return;
    }
    if (fl_sup_snapshot(shared, &st) != 0) {
        printf("supervisor: status block not valid\n");
        return;
    }

    printf("supervisor: pid=%d\n", (int)st.pid);
    for (uint32_t i = 0; i < st.nchildren && i < FL_SUP_MAX_CHILDREN; i++) {
        const struct fl_sup_child *c = &st.children[i];
        printf("  %-13s pid=%-8d restarts=%-3u last_restart_us=%llu\n", c->name, (int)c->pid,
               (unsigned)c->restarts, (unsigned long long)(c->last_restart_ns / 1000u));
    }
}

int main(void)
{
    int rc = print_controller();

    print_supervisor();
    return rc == 0 ? EXIT_SUCCESS : EXIT_FAILURE;
}
