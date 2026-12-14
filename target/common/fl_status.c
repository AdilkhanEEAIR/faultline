/*
 * fl_status.c - shared memory status blocks (see fl_status.h).
 */
#include "fl_status.h"

#include <errno.h>
#include <fcntl.h>
#include <string.h>
#include <unistd.h>
#include <sys/mman.h>
#include <sys/stat.h>

/* A reader gives up after this many torn snapshots; a writer update takes
 * well under a microsecond, so hitting the limit means the writer died
 * mid-update. */
#define SNAPSHOT_RETRIES 1000

void *fl_status_map_rw(const char *name, size_t size)
{
    int fd = shm_open(name, O_RDWR | O_CREAT, 0644);
    if (fd == -1) {
        return NULL;
    }
    if (ftruncate(fd, (off_t)size) == -1) {
        int saved = errno;
        (void)close(fd);
        errno = saved;
        return NULL;
    }
    void *p = mmap(NULL, size, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    int saved = errno;
    (void)close(fd);
    errno = saved;
    return p == MAP_FAILED ? NULL : p;
}

const void *fl_status_map_ro(const char *name, size_t size)
{
    int fd = shm_open(name, O_RDONLY, 0);
    if (fd == -1) {
        return NULL;
    }
    struct stat st;
    if (fstat(fd, &st) == -1 || (size_t)st.st_size < size) {
        (void)close(fd);
        errno = EINVAL;
        return NULL;
    }
    void *p = mmap(NULL, size, PROT_READ, MAP_SHARED, fd, 0);
    int saved = errno;
    (void)close(fd);
    errno = saved;
    return p == MAP_FAILED ? NULL : p;
}

static int snapshot(const void *shared, const _Atomic uint32_t *seq, void *out, size_t size)
{
    for (int i = 0; i < SNAPSHOT_RETRIES; i++) {
        uint32_t before = atomic_load_explicit(seq, memory_order_acquire);
        if ((before & 1u) != 0) {
            continue;
        }
        memcpy(out, shared, size);
        uint32_t after = atomic_load_explicit(seq, memory_order_acquire);
        if (before == after) {
            return 0;
        }
    }
    return -1;
}

int fl_ctrl_snapshot(const struct fl_ctrl_status *shared, struct fl_ctrl_status *out)
{
    if (snapshot(shared, &shared->seq, out, sizeof(*out)) != 0) {
        return -1;
    }
    return (out->magic == FL_STATUS_MAGIC && out->version == FL_STATUS_VERSION) ? 0 : -1;
}

int fl_sup_snapshot(const struct fl_sup_status *shared, struct fl_sup_status *out)
{
    if (snapshot(shared, &shared->seq, out, sizeof(*out)) != 0) {
        return -1;
    }
    return (out->magic == FL_STATUS_MAGIC && out->version == FL_STATUS_VERSION) ? 0 : -1;
}
