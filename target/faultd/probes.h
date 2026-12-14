/*
 * probes.h - health probes and recovery measurement.
 */
#ifndef FAULTD_PROBES_H
#define FAULTD_PROBES_H

#include <stddef.h>
#include <stdint.h>
#include <sys/types.h>

enum probe_kind {
    PROBE_PATH,    /* a resource manager path that must answer a message */
    PROBE_PROCESS, /* a process with the component's name must exist */
};

/* Starts the monitor thread. 0, or -1 with a message on stderr. With `verbose`
 * every process-manager pulse is logged to stdout. */
int probes_start(int verbose);

/* Adds or replaces the watched component `name`. Returns NULL on success or a
 * static error message. Emits the component's initial probe event. */
const char *probes_watch(const char *name, const char *process, enum probe_kind kind,
                         const char *path);

/* Forgets every watched component. */
void probes_clear(void);

/*
 * Fault bookkeeping. A fault is injected between probes_lock() and
 * probes_unlock(): the monitor cannot run in between, so the fault line always
 * precedes the probe events it causes.
 */
void probes_lock(void);
void probes_unlock(void);

/* Resolves a fault target, with the lock held. `name` is a watched component
 * or a plain process name. Stores the process name and returns its pid
 * (0: not running, -1: error). */
pid_t probes_resolve_locked(const char *name, char *process, size_t len);

/* Records that fault `id` hit component `name` at `t_ns`, with the lock held.
 * The monitor then reports the recovery time once the component is healthy
 * again. A no-op if `name` is not a watched component. */
void probes_arm_recovery_locked(const char *name, unsigned id, uint64_t t_ns, pid_t old_pid);

/* Marks component `name` as deliberately stopped since `t_ns` (hang fault),
 * with the lock held: it reports "unhealthy" until probes_release(). */
void probes_hold_locked(const char *name, uint64_t t_ns);

/* Ends a hold at `t_ns` and re-evaluates the component. Takes the lock. */
void probes_release(const char *name, uint64_t t_ns);

/* Copies the probe path of a watched path component, with the lock held.
 * Returns 1, or 0 if `name` is not a watched component with a path probe. */
int probes_path_locked(const char *name, char *path, size_t len);

/* Snapshot of the watched components (name and current pid). Takes the lock. */
struct probe_info {
    char name[32];
    pid_t pid;
};
size_t probes_list(struct probe_info *out, size_t max);

#endif /* FAULTD_PROBES_H */
