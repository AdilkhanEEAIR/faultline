/*
 * faults.c - fault implementations (see faults.h).
 *
 *   FAULT kill <name>                      SIGKILL the component's process
 *   FAULT hang <name> <ms>                 SIGSTOP, then SIGCONT after <ms>
 *   FAULT cpu-starve <prio> <ms>           busy threads at <prio> on every CPU
 *   FAULT slow-reply <name> <ms> <count>   demo driver test hook: delay replies
 *
 * Every fault is bounded: a hang always ends with SIGCONT, CPU starvation is
 * capped at FL_STARVE_MAX_MS and stays below the supervisor's priority, and
 * the slow-reply hook limits both delay and count in the driver itself.
 */
#include "faults.h"

#include <devctl.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <sys/neutrino.h>
#include <sys/syspage.h>

#include "fl_common.h"
#include "out.h"
#include "probes.h"
#include "procs.h"

#define MAX_CPUS 32

static unsigned next_fault_id = 1;
/* One timed fault (hang) at a time keeps cause and effect attributable. */
static atomic_bool hang_active;

static int parse_uint(const char *text, unsigned long max, unsigned long *out)
{
    char *end;

    errno = 0;
    unsigned long value = strtoul(text, &end, 10);
    if (end == text || *end != '\0' || errno != 0 || value > max) {
        return -1;
    }
    *out = value;
    return 0;
}

/* Resolves a fault target and refuses the ones that must never be hit.
 * Lock held. Returns the pid or 0 after having replied with an error. */
static pid_t resolve_target_locked(const char *name, char *process, size_t len)
{
    pid_t pid = probes_resolve_locked(name, process, len);

    if (pid <= 0) {
        out_error("FAULT", "target process is not running");
        return 0;
    }
    /* Never take down the kernel/process manager or the agent itself. */
    if (pid == 1 || pid == getpid()) {
        out_error("FAULT", "refusing to fault this process");
        return 0;
    }
    return pid;
}

static void emit_fault(unsigned id, const char *kind, const char *target, const char *process,
                       pid_t pid, uint64_t t_ns, const char *extra)
{
    struct sbuf sb;

    sb_init(&sb);
    sb_printf(&sb, "{\"type\":\"fault\",\"id\":%u,\"kind\":\"%s\",\"target\":", id, kind);
    sb_json_str(&sb, target);
    sb_printf(&sb, ",\"process\":");
    sb_json_str(&sb, process);
    sb_printf(&sb, ",\"pid\":%d%s,\"t\":%llu}", (int)pid, extra, (unsigned long long)t_ns);
    out_sb(&sb);
}

static void emit_fault_end(unsigned id, uint64_t t_ns)
{
    out_line("{\"type\":\"fault_end\",\"id\":%u,\"t\":%llu}", id, (unsigned long long)t_ns);
}

/* ------------------------------------------------------------------ kill */

static void fault_kill(const char *name)
{
    char process[FL_PROC_NAME_LEN];

    probes_lock();
    pid_t pid = resolve_target_locked(name, process, sizeof(process));
    if (pid == 0) {
        probes_unlock();
        return;
    }

    const unsigned id = next_fault_id++;
    const uint64_t t_ns = fl_now_ns();
    if (kill(pid, SIGKILL) == -1) {
        int err = errno;
        probes_unlock();
        out_error("FAULT", strerror(err));
        return;
    }
    probes_arm_recovery_locked(name, id, t_ns, pid);
    emit_fault(id, "kill", name, process, pid, t_ns, "");
    probes_unlock();
}

/* ------------------------------------------------------------------ hang */

struct hang_job {
    char name[64];
    pid_t pid;
    unsigned id;
    unsigned long ms;
};

static void *hang_release(void *arg)
{
    struct hang_job *job = arg;
    struct timespec ts = { .tv_sec = (time_t)(job->ms / 1000u),
                           .tv_nsec = (long)(job->ms % 1000u) * 1000000L };

    (void)clock_nanosleep(CLOCK_MONOTONIC, 0, &ts, NULL);

    /* Whatever happened meanwhile, the process must not stay stopped. */
    (void)kill(job->pid, SIGCONT);
    const uint64_t t_ns = fl_now_ns();
    emit_fault_end(job->id, t_ns);
    probes_release(job->name, t_ns);

    atomic_store(&hang_active, false);
    free(job);
    return NULL;
}

static void fault_hang(const char *name, const char *ms_text)
{
    unsigned long ms;
    char process[FL_PROC_NAME_LEN];
    char extra[96];

    if (parse_uint(ms_text, FL_HANG_MAX_MS, &ms) != 0 || ms == 0) {
        out_error("FAULT", "hang duration must be 1..5000 ms");
        return;
    }
    if (atomic_exchange(&hang_active, true)) {
        out_error("FAULT", "another hang is still active");
        return;
    }
    struct hang_job *job = calloc(1, sizeof(*job));
    if (job == NULL) {
        atomic_store(&hang_active, false);
        out_error("FAULT", "out of memory");
        return;
    }

    probes_lock();
    pid_t pid = resolve_target_locked(name, process, sizeof(process));
    if (pid == 0) {
        probes_unlock();
        atomic_store(&hang_active, false);
        free(job);
        return;
    }

    job->id = next_fault_id++;
    job->pid = pid;
    job->ms = ms;
    snprintf(job->name, sizeof(job->name), "%s", name);

    const uint64_t t_ns = fl_now_ns();
    if (kill(pid, SIGSTOP) == -1) {
        int err = errno;
        probes_unlock();
        atomic_store(&hang_active, false);
        free(job);
        out_error("FAULT", strerror(err));
        return;
    }
    probes_arm_recovery_locked(name, job->id, t_ns, pid);
    snprintf(extra, sizeof(extra), ",\"duration_ms\":%lu", ms);
    emit_fault(job->id, "hang", name, process, pid, t_ns, extra);
    probes_hold_locked(name, t_ns);
    probes_unlock();

    pthread_t thread;
    pthread_attr_t attr;
    pthread_attr_init(&attr);
    pthread_attr_setdetachstate(&attr, PTHREAD_CREATE_DETACHED);
    int rc = pthread_create(&thread, &attr, hang_release, job);
    pthread_attr_destroy(&attr);
    if (rc != 0) {
        /* Could not schedule the release: undo the fault right away. */
        (void)kill(pid, SIGCONT);
        const uint64_t now = fl_now_ns();
        emit_fault_end(job->id, now);
        probes_release(name, now);
        atomic_store(&hang_active, false);
        free(job);
    }
}

/* ------------------------------------------------------------ cpu-starve */

struct hog {
    unsigned cpu;
    uint64_t until_cycles;
};

/*
 * Busy loop pinned to one CPU. The end condition is the CPU's free-running
 * cycle counter, not a timer: a hog that starves the clock tick must not be
 * able to postpone its own end (observed on a virtualized target).
 */
static void *hog_main(void *arg)
{
    const struct hog *hog = arg;

    (void)ThreadCtl(_NTO_TCTL_RUNMASK, (void *)(uintptr_t)(1u << hog->cpu));
    while (ClockCycles() < hog->until_cycles) {
    }
    return NULL;
}

static void fault_cpu_starve(const char *prio_text, const char *ms_text)
{
    unsigned long prio;
    unsigned long ms;
    char extra[128];

    /* Never above the supervisor: recovery must stay possible. */
    if (parse_uint(prio_text, FL_PRIO_SUPERVISOR - 1, &prio) != 0 || prio == 0) {
        out_error("FAULT", "cpu-starve priority must be 1..39 (below the supervisor)");
        return;
    }
    if (parse_uint(ms_text, FL_STARVE_MAX_MS, &ms) != 0 || ms == 0) {
        out_error("FAULT", "cpu-starve duration must be 1..200 ms");
        return;
    }

    unsigned ncpu = _syspage_ptr->num_cpu;
    if (ncpu > MAX_CPUS) {
        ncpu = MAX_CPUS;
    }
    const uint64_t cps = SYSPAGE_ENTRY(qtime)->cycles_per_sec;

    pthread_attr_t attr;
    struct sched_param sp = { .sched_priority = (int)prio };
    pthread_attr_init(&attr);
    pthread_attr_setinheritsched(&attr, PTHREAD_EXPLICIT_SCHED);
    pthread_attr_setschedpolicy(&attr, SCHED_FIFO);
    pthread_attr_setschedparam(&attr, &sp);

    const unsigned id = next_fault_id++;
    const uint64_t t_ns = fl_now_ns();
    snprintf(extra, sizeof(extra), ",\"priority\":%lu,\"duration_ms\":%lu,\"cpus\":%u", prio, ms, ncpu);
    emit_fault(id, "cpu-starve", "cpu", "faultd", getpid(), t_ns, extra);

    struct hog hogs[MAX_CPUS];
    pthread_t threads[MAX_CPUS];
    unsigned started = 0;
    const uint64_t until = ClockCycles() + cps / 1000u * ms;
    for (unsigned cpu = 0; cpu < ncpu; cpu++) {
        hogs[cpu].cpu = cpu;
        hogs[cpu].until_cycles = until;
        if (pthread_create(&threads[started], &attr, hog_main, &hogs[cpu]) == 0) {
            started++;
        }
    }
    pthread_attr_destroy(&attr);
    for (unsigned i = 0; i < started; i++) {
        (void)pthread_join(threads[i], NULL);
    }
    emit_fault_end(id, fl_now_ns());
    if (started == 0) {
        out_error("FAULT", "could not start any hog thread");
    }
}

/* ------------------------------------------------------------ slow-reply */

static void fault_slow_reply(const char *name, const char *ms_text, const char *count_text)
{
    unsigned long ms;
    unsigned long count;
    char path[160];
    char process[FL_PROC_NAME_LEN];
    char extra[128];

    if (parse_uint(ms_text, FL_SLOW_REPLY_MAX_DELAY_MS, &ms) != 0 ||
        parse_uint(count_text, FL_SLOW_REPLY_MAX_COUNT, &count) != 0 || ms == 0 || count == 0) {
        out_error("FAULT", "slow-reply needs a delay of 1..1000 ms and a count of 1..1000");
        return;
    }

    probes_lock();
    pid_t pid = probes_resolve_locked(name, process, sizeof(process));
    int have_path = probes_path_locked(name, path, sizeof(path));
    probes_unlock();
    if (!have_path) {
        out_error("FAULT", "slow-reply needs a watched component with a path probe");
        return;
    }

    /* The hook only accepts descriptors that are open for writing. */
    int fd = open(path, O_RDWR | O_CLOEXEC);
    if (fd == -1) {
        out_error("FAULT", strerror(errno));
        return;
    }
    struct fl_slow_reply req = { .delay_ms = (uint32_t)ms, .count = (uint32_t)count };
    const unsigned id = next_fault_id++;
    const uint64_t t_ns = fl_now_ns();
    int rc = devctl(fd, FL_DCMD_SENSOR_SLOW_REPLY, &req, sizeof(req), NULL);
    (void)close(fd);
    if (rc != EOK) {
        out_error("FAULT", rc == ENOTTY || rc == ENOSYS
                               ? "this component does not implement the slow-reply test hook"
                               : strerror(rc));
        return;
    }
    snprintf(extra, sizeof(extra), ",\"delay_ms\":%lu,\"count\":%lu", ms, count);
    emit_fault(id, "slow-reply", name, process, pid > 0 ? pid : 0, t_ns, extra);
}

void faults_handle(int argc, char **argv)
{
    const char *kind = argc > 1 ? argv[1] : "";

    if (strcmp(kind, "kill") == 0 && argc == 3) {
        fault_kill(argv[2]);
    } else if (strcmp(kind, "hang") == 0 && argc == 4) {
        fault_hang(argv[2], argv[3]);
    } else if (strcmp(kind, "cpu-starve") == 0 && argc == 4) {
        fault_cpu_starve(argv[2], argv[3]);
    } else if (strcmp(kind, "slow-reply") == 0 && argc == 5) {
        fault_slow_reply(argv[2], argv[3], argv[4]);
    } else {
        out_error("FAULT", "usage: FAULT kill <name> | hang <name> <ms> | "
                           "cpu-starve <prio> <ms> | slow-reply <name> <ms> <count>");
    }
}
