/*
 * supervisor - starts the demo components and restarts any that die.
 *
 * Death detection uses the QNX process manager: the supervisor registers a
 * pulse for PROCMGR_EVENT_PROCESS_DEATH and blocks in MsgReceivePulse(). There
 * is no polling; the kernel wakes the supervisor when a process terminates,
 * and waitpid() then identifies and reaps its own children.
 *
 * The supervisor runs above every component it restarts (FL_PRIO_SUPERVISOR),
 * so a misbehaving component cannot starve its own recovery.
 *
 * Usage: supervisor [-d <directory with the component binaries>]
 *                   [-P <control period in ms>]   passed to the controller as -p
 * Restart counters and latencies are published through shared memory.
 */
#include <errno.h>
#include <libgen.h>
#include <limits.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <spawn.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>
#include <sys/neutrino.h>
#include <sys/procmgr.h>
#include <sys/siginfo.h>
#include <sys/wait.h>

#include "fl_common.h"
#include "fl_status.h"

#define PULSE_DEATH (_PULSE_CODE_MINAVAIL + 1)

/* A child that dies sooner than this after its start is restarted only after
 * the same delay, so a crash loop cannot monopolise the CPU at our priority. */
#define CRASH_LOOP_NS UINT64_C(200000000)

extern char **environ;

struct child {
    const char *name;
    int prio;
    pid_t pid;
    uint64_t started_ns;
};

/* Start order: drivers first, then their client. */
static struct child children[] = {
    { "sensor_drv",   FL_PRIO_DRIVER,     -1, 0 },
    { "actuator_drv", FL_PRIO_DRIVER,     -1, 0 },
    { "controller",   FL_PRIO_CONTROLLER, -1, 0 },
};
#define NCHILDREN (sizeof(children) / sizeof(children[0]))

static char bin_dir[PATH_MAX];
/* Control period handed to the controller, or empty for its default. */
static char period_arg[16];
static struct fl_sup_status *shared;
static volatile sig_atomic_t stop_requested;

static void on_stop_signal(int signo)
{
    (void)signo;
    stop_requested = 1;
}

static double ms_since_boot(uint64_t ns)
{
    return (double)ns / 1e6;
}

static int spawn_child(struct child *c)
{
    char path[PATH_MAX + 64];
    posix_spawnattr_t attr;
    struct sched_param sp = { .sched_priority = c->prio };
    char *argv[4] = { (char *)c->name, NULL, NULL, NULL };
    pid_t pid;

    snprintf(path, sizeof(path), "%s/%s", bin_dir, c->name);
    if (period_arg[0] != '\0' && strcmp(c->name, "controller") == 0) {
        argv[1] = "-p";
        argv[2] = period_arg;
    }

    /* Children must not inherit the supervisor's priority. */
    int rc = posix_spawnattr_init(&attr);
    if (rc == 0) {
        rc = posix_spawnattr_setflags(&attr, POSIX_SPAWN_SETSCHEDULER | POSIX_SPAWN_SETSCHEDPARAM);
        if (rc == 0) {
            rc = posix_spawnattr_setschedpolicy(&attr, SCHED_RR);
        }
        if (rc == 0) {
            rc = posix_spawnattr_setschedparam(&attr, &sp);
        }
        if (rc == 0) {
            rc = posix_spawn(&pid, path, NULL, &attr, argv, environ);
        }
        (void)posix_spawnattr_destroy(&attr);
    }
    if (rc != 0) {
        fprintf(stderr, "supervisor: cannot start %s: %s\n", path, strerror(rc));
        c->pid = -1;
        return -1;
    }
    c->pid = pid;
    c->started_ns = fl_now_ns();
    return 0;
}

static void publish_child(size_t i, uint64_t death_ns, uint64_t restart_ns, int exit_status,
                          int count_restart)
{
    struct fl_sup_child *out = &shared->children[i];

    fl_status_write_begin(&shared->seq);
    out->pid = (int32_t)children[i].pid;
    out->started_ns = children[i].started_ns;
    if (count_restart) {
        out->restarts++;
        out->last_death_ns = death_ns;
        out->last_restart_ns = restart_ns;
        out->last_exit_status = exit_status;
    }
    fl_status_write_end(&shared->seq);
}

static void init_status(void)
{
    shared = fl_status_map_rw(FL_SUP_SHM, sizeof(*shared));
    if (shared == NULL) {
        perror("supervisor: status shared memory");
        exit(EXIT_FAILURE);
    }
    fl_status_writer_init(&shared->seq);

    fl_status_write_begin(&shared->seq);
    shared->magic = FL_STATUS_MAGIC;
    shared->version = FL_STATUS_VERSION;
    shared->pid = (int32_t)getpid();
    shared->nchildren = (uint32_t)NCHILDREN;
    memset(shared->children, 0, sizeof(shared->children));
    for (size_t i = 0; i < NCHILDREN; i++) {
        strncpy(shared->children[i].name, children[i].name, FL_SUP_NAME_LEN - 1);
        shared->children[i].pid = -1;
    }
    fl_status_write_end(&shared->seq);
}

static void describe_exit(int status, char *buf, size_t len)
{
    if (WIFSIGNALED(status)) {
        snprintf(buf, len, "killed by signal %d", WTERMSIG(status));
    } else if (WIFEXITED(status)) {
        snprintf(buf, len, "exited with status %d", WEXITSTATUS(status));
    } else {
        snprintf(buf, len, "ended (raw status 0x%x)", (unsigned)status);
    }
}

/* Reaps every dead child and starts its replacement. `dead_pid` is the pid the
 * process manager reported, or 0 if unknown. */
static void reap_and_restart(pid_t dead_pid, uint64_t detected_ns)
{
    for (size_t i = 0; i < NCHILDREN; i++) {
        struct child *c = &children[i];
        int status = 0;

        if (c->pid <= 0) {
            continue;
        }
        /* For the reported pid wait until it is reapable; just poll the rest. */
        pid_t r = waitpid(c->pid, &status, c->pid == dead_pid ? 0 : WNOHANG);
        if (r != c->pid) {
            continue;
        }

        char why[64];
        describe_exit(status, why, sizeof(why));
        const pid_t old_pid = c->pid;

        if (detected_ns - c->started_ns < CRASH_LOOP_NS) {
            struct timespec ts = { .tv_sec = 0, .tv_nsec = (long)CRASH_LOOP_NS };
            (void)clock_nanosleep(CLOCK_MONOTONIC, 0, &ts, NULL);
        }

        if (spawn_child(c) != 0) {
            publish_child(i, detected_ns, 0, status, 1);
            continue;
        }
        const uint64_t restart_ns = c->started_ns - detected_ns;
        publish_child(i, detected_ns, restart_ns, status, 1);
        printf("supervisor: [%.3f ms] %s pid %d %s; restarted as pid %d in %.3f ms\n",
               ms_since_boot(detected_ns), c->name, (int)old_pid, why, (int)c->pid,
               (double)restart_ns / 1e6);
    }
}

static void stop_children(void)
{
    /* Reverse start order: the client goes first, then its drivers. */
    for (size_t i = NCHILDREN; i-- > 0;) {
        if (children[i].pid > 0) {
            (void)kill(children[i].pid, SIGTERM);
            (void)waitpid(children[i].pid, NULL, 0);
            children[i].pid = -1;
            publish_child(i, 0, 0, 0, 0);
        }
    }
}

int main(int argc, char **argv)
{
    setvbuf(stdout, NULL, _IOLBF, 0);

    /* Default: the components live next to the supervisor binary. */
    char self[PATH_MAX];
    strncpy(self, argv[0], sizeof(self) - 1);
    self[sizeof(self) - 1] = '\0';
    strncpy(bin_dir, dirname(self), sizeof(bin_dir) - 1);

    int opt;
    while ((opt = getopt(argc, argv, "d:P:")) != -1) {
        if (opt == 'd') {
            strncpy(bin_dir, optarg, sizeof(bin_dir) - 1);
        } else if (opt == 'P' && strlen(optarg) < sizeof(period_arg)) {
            /* Validated by the controller itself. */
            strncpy(period_arg, optarg, sizeof(period_arg) - 1);
        } else {
            fprintf(stderr, "usage: supervisor [-d <bin directory>] [-P <control period in ms>]\n");
            return EXIT_FAILURE;
        }
    }

    struct sched_param sp = { .sched_priority = FL_PRIO_SUPERVISOR };
    int rc = pthread_setschedparam(pthread_self(), SCHED_FIFO, &sp);
    if (rc != 0) {
        fprintf(stderr, "supervisor: pthread_setschedparam: %s\n", strerror(rc));
        return EXIT_FAILURE;
    }

    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = on_stop_signal; /* no SA_RESTART: MsgReceivePulse must see EINTR */
    if (sigaction(SIGTERM, &sa, NULL) == -1 || sigaction(SIGINT, &sa, NULL) == -1) {
        perror("supervisor: sigaction");
        return EXIT_FAILURE;
    }

    int chid = ChannelCreate(_NTO_CHF_PRIVATE);
    if (chid == -1) {
        perror("supervisor: ChannelCreate");
        return EXIT_FAILURE;
    }
    int coid = ConnectAttach(0, 0, chid, _NTO_SIDE_CHANNEL, 0);
    if (coid == -1) {
        perror("supervisor: ConnectAttach");
        return EXIT_FAILURE;
    }

    /* Ask the process manager for a pulse on every process death. The event is
     * updateable so that procnto can put the pid of the dead process into the
     * pulse value, and it is registered because QNX 8 only lets a server
     * deliver events the client registered for it. */
    struct sigevent ev;
    SIGEV_PULSE_INIT(&ev, coid, FL_PRIO_SUPERVISOR, PULSE_DEATH, 0);
    SIGEV_MAKE_UPDATEABLE(&ev);
    if (MsgRegisterEvent(&ev, SYSMGR_COID) == -1) {
        perror("supervisor: MsgRegisterEvent");
        return EXIT_FAILURE;
    }
    if (procmgr_event_notify_add(PROCMGR_EVENT_PROCESS_DEATH, &ev) == -1) {
        perror("supervisor: procmgr_event_notify_add");
        return EXIT_FAILURE;
    }

    init_status();

    for (size_t i = 0; i < NCHILDREN; i++) {
        if (spawn_child(&children[i]) != 0) {
            stop_children();
            return EXIT_FAILURE;
        }
        publish_child(i, 0, 0, 0, 0);
        printf("supervisor: started %s pid %d prio %d\n", children[i].name,
               (int)children[i].pid, children[i].prio);
    }

    while (!stop_requested) {
        struct _pulse pulse;

        if (MsgReceivePulse(chid, &pulse, sizeof(pulse), NULL) == -1) {
            if (errno == EINTR) {
                continue;
            }
            perror("supervisor: MsgReceivePulse");
            break;
        }
        if (pulse.code == PULSE_DEATH) {
            reap_and_restart((pid_t)pulse.value.sival_int, fl_now_ns());
        }
    }

    printf("supervisor: stopping\n");
    stop_children();
    return EXIT_SUCCESS;
}
