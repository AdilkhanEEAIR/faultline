/*
 * procs.h - process and thread inspection through the QNX process filesystem.
 */
#ifndef FAULTD_PROCS_H
#define FAULTD_PROCS_H

#include <stdint.h>
#include <sys/types.h>

#define FL_PROC_NAME_LEN 64

struct fl_thread {
    int tid;
    uint8_t priority;
    uint8_t state;       /* STATE_* from <sys/states.h> */
    pid_t blocked_pid;   /* server pid when SEND/REPLY-blocked, else 0 */
    int blocked_chid;    /* channel when SEND/REPLY/RECEIVE-blocked, else -1 */
};

/* Writes the basename of the executable of `pid` into `name`. 0 or -1. */
int procs_name(pid_t pid, char *name, size_t len);

/* Returns the pid of the first process whose executable basename is `name`,
 * 0 if there is none, -1 on error. */
pid_t procs_find(const char *name);

/* Calls `cb` for every process. Stops early when `cb` returns non-zero. */
typedef int (*procs_cb)(pid_t pid, const char *name, void *arg);
int procs_foreach(procs_cb cb, void *arg);

/* Fills `out` with up to `max` threads of `pid`; returns the count or -1. */
int procs_threads(pid_t pid, struct fl_thread *out, int max);

const char *procs_state_name(uint8_t state);

#endif /* FAULTD_PROCS_H */
