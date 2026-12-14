/*
 * procs.c - process and thread inspection (see procs.h).
 *
 * Process names come from /proc/<pid>/exefile; thread states come from
 * devctl(DCMD_PROC_TIDSTATUS) on /proc/<pid>/ctl, the same interface pidin
 * uses. Seeing other users' processes requires root.
 */
#include "procs.h"

#include <devctl.h>
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <sys/procfs.h>
#include <sys/states.h>

int procs_name(pid_t pid, char *name, size_t len)
{
    char path[64];
    char exe[PATH_MAX];

    snprintf(path, sizeof(path), "/proc/%d/exefile", (int)pid);
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd == -1) {
        return -1;
    }
    ssize_t n = read(fd, exe, sizeof(exe) - 1);
    (void)close(fd);
    if (n <= 0) {
        return -1;
    }
    exe[n] = '\0';
    /* The kernel may terminate the path with NUL or a newline. */
    exe[strcspn(exe, "\n")] = '\0';

    const char *base = strrchr(exe, '/');
    base = base != NULL ? base + 1 : exe;
    snprintf(name, len, "%s", base);
    return 0;
}

int procs_foreach(procs_cb cb, void *arg)
{
    DIR *dir = opendir("/proc");
    if (dir == NULL) {
        return -1;
    }
    struct dirent *de;
    int rc = 0;
    while (rc == 0 && (de = readdir(dir)) != NULL) {
        char *end;
        long pid = strtol(de->d_name, &end, 10);
        if (end == de->d_name || *end != '\0' || pid <= 0) {
            continue; /* not a process entry */
        }
        char name[FL_PROC_NAME_LEN];
        if (procs_name((pid_t)pid, name, sizeof(name)) != 0) {
            continue; /* the process ended while we were looking */
        }
        rc = cb((pid_t)pid, name, arg);
    }
    (void)closedir(dir);
    return rc;
}

struct find_ctx {
    const char *name;
    pid_t pid;
};

static int find_cb(pid_t pid, const char *name, void *arg)
{
    struct find_ctx *ctx = arg;

    if (strcmp(name, ctx->name) == 0) {
        ctx->pid = pid;
        return 1;
    }
    return 0;
}

pid_t procs_find(const char *name)
{
    struct find_ctx ctx = { .name = name, .pid = 0 };

    if (procs_foreach(find_cb, &ctx) == -1) {
        return -1;
    }
    return ctx.pid;
}

int procs_threads(pid_t pid, struct fl_thread *out, int max)
{
    char path[64];

    snprintf(path, sizeof(path), "/proc/%d/ctl", (int)pid);
    int fd = open(path, O_RDONLY | O_CLOEXEC);
    if (fd == -1) {
        return -1;
    }

    int count = 0;
    procfs_status status;
    /* DCMD_PROC_TIDSTATUS returns the thread with the given id or, if that
     * one does not exist, the next higher one; it fails past the last. */
    for (pthread_t tid = 1; count < max; tid = status.tid + 1) {
        memset(&status, 0, sizeof(status));
        status.tid = tid;
        if (devctl(fd, DCMD_PROC_TIDSTATUS, &status, sizeof(status), NULL) != EOK) {
            break;
        }
        struct fl_thread *t = &out[count++];
        t->tid = (int)status.tid;
        t->priority = status.priority;
        t->state = status.state;
        t->blocked_pid = 0;
        t->blocked_chid = -1;
        if (status.state == STATE_SEND || status.state == STATE_REPLY) {
            t->blocked_pid = status.blocked.connect.pid;
            t->blocked_chid = status.blocked.connect.chid;
        } else if (status.state == STATE_RECEIVE) {
            t->blocked_chid = status.blocked.channel.chid;
        }
    }
    (void)close(fd);
    return count;
}

const char *procs_state_name(uint8_t state)
{
    switch (state) {
    case STATE_DEAD:      return "DEAD";
    case STATE_RUNNING:   return "RUNNING";
    case STATE_READY:     return "READY";
    case STATE_STOPPED:   return "STOPPED";
    case STATE_SEND:      return "SEND";
    case STATE_RECEIVE:   return "RECEIVE";
    case STATE_REPLY:     return "REPLY";
    case STATE_NANOSLEEP: return "NANOSLEEP";
    case STATE_MUTEX:     return "MUTEX";
    default:              return "OTHER";
    }
}
