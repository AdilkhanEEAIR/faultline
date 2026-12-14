/*
 * probes.c - health probes and recovery measurement (see probes.h).
 *
 * The monitor thread does not find out about failures by polling alone. It
 * asks the QNX process manager for pulses on
 *
 *   PROCMGR_EVENT_PROCESS_DEATH   a process terminated (pulse value: its pid)
 *   PROCMGR_EVENT_PROCESS_CREATE  a process was created
 *   PROCMGR_EVENT_PATHSPACE       the pathname space changed, e.g. a restarted
 *                                 resource manager attached its path again
 *
 * and re-evaluates the probes the moment one arrives, so the timestamps of
 * "down" and "healthy again" are taken right at the event instead of at the
 * next polling tick.
 *
 * Polling remains only as a safety net, and three rules keep it out of the
 * way of the events (measured on the target: with a 5 ms poll of every
 * component, 17 of 20 failures and 6 of 20 recoveries were noticed by the poll
 * first, because probing healthy components kept the monitor busy):
 *   - the poll runs every 100 ms, not every few milliseconds;
 *   - while any component is down or has a fault pending, the poll looks only
 *     at those components, so an event never waits behind probes of healthy
 *     ones;
 *   - event pulses carry a higher priority than the polling pulse, pulses are
 *     received in priority order, and the polling timer is one-shot, re-armed
 *     after each poll, so polls can never queue up.
 * The one case that needs a short re-check period is a newly created process
 * whose executable name is not readable yet.
 *
 * All timestamps are CLOCK_MONOTONIC nanoseconds read on the target, so a
 * recovery time never includes network or host latency.
 */
#include "probes.h"

#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <sys/neutrino.h>
#include <sys/procmgr.h>
#include <sys/siginfo.h>
#include <sys/stat.h>

#include "fl_common.h"
#include "out.h"
#include "procs.h"

#define MAX_PROBES  16
#define NAME_LEN    32
#define PATH_LEN    128

#define PULSE_DEATH     (_PULSE_CODE_MINAVAIL + 1)
#define PULSE_CREATE    (_PULSE_CODE_MINAVAIL + 2)
#define PULSE_PATHSPACE (_PULSE_CODE_MINAVAIL + 3)
#define PULSE_POLL      (_PULSE_CODE_MINAVAIL + 4)

/* Events outrank polls in the pulse queue (see the header comment). */
#define PRIO_EVENT (FL_PRIO_AGENT + 1)
#define PRIO_POLL  FL_PRIO_AGENT

/* Pause between two safety-net polls. */
#define POLL_IDLE_NS UINT64_C(100000000)
/* Re-check period while a created process cannot be identified by name yet. */
#define POLL_FAST_NS UINT64_C(5000000)
/* While a process probe is down, a full /proc scan runs at most this often;
 * in between only recently created processes are checked. */
#define SCAN_NS UINT64_C(250000000)
/* How long a newly created pid stays a candidate for a watched process. */
#define CANDIDATE_NS UINT64_C(1000000000)
#define MAX_CANDIDATES 16
/* A path probe that gets no answer within this time reports "unhealthy". */
#define PROBE_TIMEOUT_NS UINT64_C(20000000)

struct probe {
    char name[NAME_LEN];
    char process[FL_PROC_NAME_LEN];
    enum probe_kind kind;
    char path[PATH_LEN];
    int fd;        /* path probes: descriptor kept open on the device, or -1 */
    pid_t pid;     /* process currently backing the component, 0 if unknown */
    int healthy;   /* -1 not evaluated yet, 0, 1 */

    /* Fault awaiting recovery (fault_id == 0: none). */
    unsigned fault_id;
    uint64_t fault_ns;
    uint64_t last_scan_ns; /* process probes: time of the last full /proc scan */
    pid_t fault_pid;
    uint64_t death_ns; /* when procnto reported the death of fault_pid, or 0 */
    uint64_t release_ns; /* when a hang was released, or 0 */
    int held;            /* stopped on purpose by a hang fault */
    int seen_unhealthy;
};

static pthread_mutex_t lock = PTHREAD_MUTEX_INITIALIZER;
static struct probe probes[MAX_PROBES];
static size_t nprobes;
static int chid = -1;
static int verbose;
static timer_t poll_timer;

/* Pids reported by PROCMGR_EVENT_PROCESS_CREATE that have not been matched to
 * a watched process yet. Touched only with the lock held. */
static struct {
    pid_t pid;
    uint64_t since_ns;
} candidates[MAX_CANDIDATES];

void probes_lock(void)
{
    pthread_mutex_lock(&lock);
}

void probes_unlock(void)
{
    pthread_mutex_unlock(&lock);
}

static struct probe *find_probe(const char *name)
{
    for (size_t i = 0; i < nprobes; i++) {
        if (strcmp(probes[i].name, name) == 0) {
            return &probes[i];
        }
    }
    return NULL;
}

static void close_fd(struct probe *p)
{
    if (p->fd != -1) {
        (void)close(p->fd);
        p->fd = -1;
    }
}

/* A resource manager is healthy when it answers a message. fstat() is used as
 * that message: the default iofunc handler answers it without touching the
 * driver's data, so probing has no side effect on the system under test. */
static int eval_path(struct probe *p)
{
    for (int attempt = 0; attempt < 2; attempt++) {
        if (p->fd == -1) {
            p->fd = open(p->path, O_RDONLY | O_CLOEXEC);
            if (p->fd == -1) {
                return 0;
            }
            /* Which process serves this path now? */
            struct _server_info info;
            if (ConnectServerInfo(0, p->fd, &info) == p->fd) {
                p->pid = info.pid;
            }
        }

        /* Bound the probe: a stopped server never receives the message. */
        uint64_t timeout = PROBE_TIMEOUT_NS;
        (void)TimerTimeout(CLOCK_MONOTONIC, _NTO_TIMEOUT_SEND | _NTO_TIMEOUT_REPLY, NULL,
                           &timeout, NULL);
        struct stat st;
        if (fstat(p->fd, &st) == 0) {
            return 1;
        }
        if (errno == ETIMEDOUT) {
            return 0; /* alive but not answering; keep the descriptor */
        }
        /* The server behind the descriptor is gone; try once with a fresh open
         * in case its replacement is already there. */
        close_fd(p);
        p->pid = 0;
    }
    return 0;
}

static void add_candidate(pid_t pid, uint64_t t_ns)
{
    size_t slot = 0;

    for (size_t i = 0; i < MAX_CANDIDATES; i++) {
        if (candidates[i].pid == 0) {
            slot = i;
            break;
        }
        if (candidates[i].since_ns < candidates[slot].since_ns) {
            slot = i; /* table full: overwrite the oldest entry */
        }
    }
    candidates[slot].pid = pid;
    candidates[slot].since_ns = t_ns;
}

/* Looks for `process` among the recently created pids. Returns its pid or 0. */
static pid_t match_candidate(const char *process, uint64_t now_ns)
{
    for (size_t i = 0; i < MAX_CANDIDATES; i++) {
        char name[FL_PROC_NAME_LEN];

        if (candidates[i].pid == 0) {
            continue;
        }
        if (procs_name(candidates[i].pid, name, sizeof(name)) != 0) {
            /* Gone already, or too young to have a name; drop it when stale. */
            if (now_ns - candidates[i].since_ns > CANDIDATE_NS) {
                candidates[i].pid = 0;
            }
            continue;
        }
        if (strcmp(name, process) == 0) {
            pid_t pid = candidates[i].pid;
            candidates[i].pid = 0;
            return pid;
        }
        if (now_ns - candidates[i].since_ns > CANDIDATE_NS) {
            candidates[i].pid = 0;
        }
    }
    return 0;
}

static int eval_process(struct probe *p)
{
    /* Healthy case: one kernel call, no message passing. The death pulse
     * clears p->pid, so a dead process is not mistaken for a live one. */
    const uint64_t now_ns = fl_now_ns();

    if (p->pid > 0) {
        if (kill(p->pid, 0) == 0) {
            return 1;
        }
        /* Just went down. Its replacement will be announced by a create
         * pulse; hold the expensive full scan back as a fallback. */
        p->pid = 0;
        p->last_scan_ns = now_ns;
    }

    pid_t pid = match_candidate(p->process, now_ns);
    if (pid == 0 && now_ns - p->last_scan_ns >= SCAN_NS) {
        /* Reading every /proc entry is expensive; do it rarely. */
        p->last_scan_ns = now_ns;
        pid = procs_find(p->process);
    }
    p->pid = pid > 0 ? pid : 0;
    return pid > 0;
}

static void emit_probe(const struct probe *p, const char *cause, uint64_t t_ns)
{
    struct sbuf sb;

    sb_init(&sb);
    sb_printf(&sb, "{\"type\":\"probe\",\"target\":");
    sb_json_str(&sb, p->name);
    sb_printf(&sb, ",\"healthy\":%s,\"pid\":%d,\"cause\":\"%s\",\"t\":%llu}",
              p->healthy ? "true" : "false", (int)p->pid, cause, (unsigned long long)t_ns);
    out_sb(&sb);
}

static void emit_recovered(const struct probe *p, uint64_t t_ns)
{
    struct sbuf sb;

    sb_init(&sb);
    sb_printf(&sb, "{\"type\":\"recovered\",\"id\":%u,\"target\":", p->fault_id);
    sb_json_str(&sb, p->name);
    sb_printf(&sb, ",\"old_pid\":%d,\"pid\":%d,\"fault_t\":%llu", (int)p->fault_pid,
              (int)p->pid, (unsigned long long)p->fault_ns);
    if (p->death_ns != 0) {
        /* Splits the recovery into "fault -> process gone" and the rest. */
        sb_printf(&sb, ",\"death_t\":%llu", (unsigned long long)p->death_ns);
    }
    if (p->release_ns != 0) {
        /* Hang: when the process was allowed to run again. */
        sb_printf(&sb, ",\"release_t\":%llu", (unsigned long long)p->release_ns);
    }
    sb_printf(&sb, ",\"t\":%llu,\"recovery_ns\":%llu}", (unsigned long long)t_ns,
              (unsigned long long)(t_ns - p->fault_ns));
    out_sb(&sb);
}

/* Re-evaluates one probe and emits what changed. Lock held. */
static void update(struct probe *p, const char *cause)
{
    /* A component the agent itself has stopped is down by definition; probing
     * it would only block on a process that cannot answer. */
    int healthy = p->held ? 0 : (p->kind == PROBE_PATH ? eval_path(p) : eval_process(p));
    uint64_t t_ns = fl_now_ns();

    if (healthy != p->healthy) {
        p->healthy = healthy;
        emit_probe(p, cause, t_ns);
    }
    if (p->fault_id == 0) {
        return;
    }
    if (!healthy) {
        p->seen_unhealthy = 1;
        return;
    }
    /* Healthy with a fault pending: recovered once the component has been
     * seen down, or is now backed by a different process than the one hit. */
    if (p->seen_unhealthy || (p->pid != 0 && p->pid != p->fault_pid)) {
        emit_recovered(p, t_ns);
        p->fault_id = 0;
    }
}

/* Down, or hit by a fault that has not been recovered from yet. */
static int is_pending(const struct probe *p)
{
    return p->healthy != 1 || p->fault_id != 0;
}

/* The process manager reported the death of `pid`. Lock held. */
static void on_death(pid_t pid, uint64_t t_ns)
{
    for (size_t i = 0; i < nprobes; i++) {
        struct probe *p = &probes[i];

        if (pid > 0 && p->fault_id != 0 && p->fault_pid == pid) {
            p->death_ns = t_ns;
        }
        if (pid > 0 && p->pid == pid) {
            /* Report "down" at the time of the death pulse, even if the
             * replacement is already up by the time the probe is evaluated. */
            close_fd(p);
            p->pid = 0;
            p->last_scan_ns = t_ns; /* see eval_process() */
            if (p->fault_id != 0) {
                p->seen_unhealthy = 1;
            }
            if (p->healthy != 0) {
                p->healthy = 0;
                emit_probe(p, "death", t_ns);
            }
        }
        /* Deaths of unrelated processes are frequent; do not probe healthy
         * components because of them. */
        if (is_pending(p)) {
            update(p, "death");
        }
    }
}

static void update_all(const char *cause, int only_pending)
{
    for (size_t i = 0; i < nprobes; i++) {
        struct probe *p = &probes[i];

        if (!only_pending || is_pending(p)) {
            update(p, cause);
        }
    }
}

static int any_pending(void)
{
    for (size_t i = 0; i < nprobes; i++) {
        if (is_pending(&probes[i])) {
            return 1;
        }
    }
    return 0;
}

/* Is a process probe waiting for a created process to get its name? */
static int awaiting_candidate(void)
{
    int waiting = 0;

    for (size_t i = 0; i < nprobes; i++) {
        if (probes[i].kind == PROBE_PROCESS && probes[i].healthy != 1 && !probes[i].held) {
            waiting = 1;
        }
    }
    if (!waiting) {
        return 0;
    }
    for (size_t i = 0; i < MAX_CANDIDATES; i++) {
        if (candidates[i].pid != 0) {
            return 1;
        }
    }
    return 0;
}

static void arm_poll(uint64_t ns)
{
    struct itimerspec its = {
        .it_value = { .tv_sec = 0, .tv_nsec = (long)ns },
        .it_interval = { .tv_sec = 0, .tv_nsec = 0 },
    };

    if (timer_settime(poll_timer, 0, &its, NULL) == -1) {
        perror("faultd: timer_settime");
    }
}

static void *monitor(void *arg)
{
    (void)arg;
    arm_poll(POLL_IDLE_NS);
    for (;;) {
        struct _pulse pulse;

        if (MsgReceivePulse(chid, &pulse, sizeof(pulse), NULL) == -1) {
            if (errno == EINTR) {
                continue;
            }
            perror("faultd: MsgReceivePulse");
            return NULL;
        }
        const uint64_t t_ns = fl_now_ns();

        if (verbose && pulse.code != PULSE_POLL) {
            printf("faultd: [%llu] pulse %s value=%d\n", (unsigned long long)t_ns,
                   pulse.code == PULSE_DEATH ? "death"
                   : pulse.code == PULSE_CREATE ? "create" : "pathspace",
                   pulse.value.sival_int);
        }

        pthread_mutex_lock(&lock);
        switch (pulse.code) {
        case PULSE_DEATH:
            on_death((pid_t)pulse.value.sival_int, t_ns);
            break;
        case PULSE_CREATE:
            if (pulse.value.sival_int > 0) {
                add_candidate((pid_t)pulse.value.sival_int, t_ns);
            }
            update_all("create", 1);
            break;
        case PULSE_PATHSPACE:
            update_all("pathspace", 1);
            break;
        case PULSE_POLL:
            /* During a fault look only at the components in trouble. */
            update_all("poll", any_pending());
            arm_poll(awaiting_candidate() ? POLL_FAST_NS : POLL_IDLE_NS);
            break;
        default:
            break;
        }
        pthread_mutex_unlock(&lock);

        if (verbose) {
            const uint64_t took_ns = fl_now_ns() - t_ns;
            if (took_ns > UINT64_C(2000000)) {
                printf("faultd: [%llu] slow pulse handling: code=%d took %llu us\n",
                       (unsigned long long)t_ns, (int)pulse.code,
                       (unsigned long long)(took_ns / 1000u));
            }
        }
    }
}

static int subscribe(int coid, unsigned procmgr_event, int code, int updateable)
{
    struct sigevent ev;

    SIGEV_PULSE_INIT(&ev, coid, PRIO_EVENT, code, 0);
    if (updateable) {
        /* Lets procnto store the pid of the process in the pulse value. */
        SIGEV_MAKE_UPDATEABLE(&ev);
    }
    /* QNX 8 delivers only events the client registered for that server. */
    if (MsgRegisterEvent(&ev, SYSMGR_COID) == -1) {
        perror("faultd: MsgRegisterEvent");
        return -1;
    }
    if (procmgr_event_notify_add(procmgr_event, &ev) == -1) {
        perror("faultd: procmgr_event_notify_add");
        return -1;
    }
    return 0;
}

int probes_start(int verbose_log)
{
    verbose = verbose_log;
    chid = ChannelCreate(_NTO_CHF_PRIVATE);
    if (chid == -1) {
        perror("faultd: ChannelCreate");
        return -1;
    }
    int coid = ConnectAttach(0, 0, chid, _NTO_SIDE_CHANNEL, 0);
    if (coid == -1) {
        perror("faultd: ConnectAttach");
        return -1;
    }

    if (subscribe(coid, PROCMGR_EVENT_PROCESS_DEATH, PULSE_DEATH, 1) != 0 ||
        subscribe(coid, PROCMGR_EVENT_PROCESS_CREATE, PULSE_CREATE, 1) != 0 ||
        subscribe(coid, PROCMGR_EVENT_PATHSPACE, PULSE_PATHSPACE, 0) != 0) {
        return -1;
    }

    struct sigevent ev;
    SIGEV_PULSE_INIT(&ev, coid, PRIO_POLL, PULSE_POLL, 0);
    if (timer_create(CLOCK_MONOTONIC, &ev, &poll_timer) == -1) {
        perror("faultd: timer_create");
        return -1;
    }

    pthread_t thread;
    int rc = pthread_create(&thread, NULL, monitor, NULL);
    if (rc != 0) {
        fprintf(stderr, "faultd: pthread_create: %s\n", strerror(rc));
        return -1;
    }
    return 0;
}

const char *probes_watch(const char *name, const char *process, enum probe_kind kind,
                         const char *path)
{
    if (strlen(name) >= NAME_LEN || strlen(process) >= FL_PROC_NAME_LEN ||
        (path != NULL && strlen(path) >= PATH_LEN)) {
        return "name, process or path too long";
    }
    if (kind == PROBE_PATH && (path == NULL || path[0] != '/')) {
        return "a path probe needs an absolute path";
    }

    const char *err = NULL;
    pthread_mutex_lock(&lock);
    struct probe *p = find_probe(name);
    if (p != NULL) {
        close_fd(p);
    } else if (nprobes < MAX_PROBES) {
        p = &probes[nprobes++];
    } else {
        err = "too many watched components";
    }
    if (p != NULL) {
        memset(p, 0, sizeof(*p));
        snprintf(p->name, sizeof(p->name), "%s", name);
        snprintf(p->process, sizeof(p->process), "%s", process);
        p->kind = kind;
        if (path != NULL) {
            snprintf(p->path, sizeof(p->path), "%s", path);
        }
        p->fd = -1;
        p->healthy = -1;
        update(p, "init");
    }
    pthread_mutex_unlock(&lock);
    return err;
}

void probes_clear(void)
{
    pthread_mutex_lock(&lock);
    for (size_t i = 0; i < nprobes; i++) {
        close_fd(&probes[i]);
    }
    nprobes = 0;
    pthread_mutex_unlock(&lock);
}

pid_t probes_resolve_locked(const char *name, char *process, size_t len)
{
    struct probe *p = find_probe(name);

    snprintf(process, len, "%s", p != NULL ? p->process : name);
    if (p != NULL && p->pid > 0) {
        char current[FL_PROC_NAME_LEN];

        /* Trust the cached pid only while it still names the same program. */
        if (procs_name(p->pid, current, sizeof(current)) == 0 &&
            strcmp(current, p->process) == 0) {
            return p->pid;
        }
    }
    return procs_find(process);
}

void probes_arm_recovery_locked(const char *name, unsigned id, uint64_t t_ns, pid_t old_pid)
{
    struct probe *p = find_probe(name);

    if (p != NULL) {
        p->fault_id = id;
        p->fault_ns = t_ns;
        p->fault_pid = old_pid;
        p->death_ns = 0;
        p->release_ns = 0;
        p->seen_unhealthy = 0;
    }
}

void probes_hold_locked(const char *name, uint64_t t_ns)
{
    struct probe *p = find_probe(name);

    if (p != NULL) {
        p->held = 1;
        p->seen_unhealthy = 1;
        if (p->healthy != 0) {
            p->healthy = 0;
            emit_probe(p, "fault", t_ns);
        }
    }
}

void probes_release(const char *name, uint64_t t_ns)
{
    pthread_mutex_lock(&lock);
    struct probe *p = find_probe(name);
    if (p != NULL) {
        p->held = 0;
        p->release_ns = t_ns;
        update(p, "release");
    }
    pthread_mutex_unlock(&lock);
}

int probes_path_locked(const char *name, char *path, size_t len)
{
    const struct probe *p = find_probe(name);

    if (p == NULL || p->kind != PROBE_PATH) {
        return 0;
    }
    snprintf(path, len, "%s", p->path);
    return 1;
}

size_t probes_list(struct probe_info *out, size_t max)
{
    pthread_mutex_lock(&lock);
    size_t n = nprobes < max ? nprobes : max;
    for (size_t i = 0; i < n; i++) {
        /* Both are NAME_LEN bytes and the source is NUL-terminated. */
        memcpy(out[i].name, probes[i].name, sizeof(out[i].name));
        out[i].pid = probes[i].pid;
    }
    pthread_mutex_unlock(&lock);
    return n;
}
