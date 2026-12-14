/*
 * fl_status.h - status blocks published through shared memory.
 *
 * The controller and the supervisor publish their counters into small shared
 * memory objects (visible as /dev/shmem/faultline_*). Publishing is a handful
 * of stores with no kernel call, so observing the system never blocks the
 * 100 Hz loop and a dead or slow observer cannot disturb it. Readers use the
 * sequence counter to get a consistent snapshot (seqlock).
 */
#ifndef FL_STATUS_H
#define FL_STATUS_H

#include <stdatomic.h>
#include <stdint.h>
#include <sys/types.h>

#define FL_STATUS_MAGIC   UINT32_C(0x464c5354) /* "FLST" */
#define FL_STATUS_VERSION UINT32_C(1)

#define FL_CTRL_SHM "/faultline_controller"
#define FL_SUP_SHM  "/faultline_supervisor"

struct fl_ctrl_status {
    uint32_t magic;
    uint32_t version;
    _Atomic uint32_t seq;      /* odd while the writer is inside an update */
    uint32_t generation;       /* incremented every time the controller starts */
    int32_t  pid;
    int32_t  last_errno;       /* errno of the most recent failed cycle, 0 if none */
    uint64_t start_ns;         /* monotonic time of the first period */
    uint64_t period_ns;        /* length of one control period */
    uint64_t cycles;           /* cycles executed */
    uint64_t missed;           /* periods without a cycle completed in time */
    uint64_t io_errors;        /* cycles in which sensor or actuator I/O failed */
    uint64_t last_latency_ns;  /* period start -> cycle completion */
    uint64_t max_latency_ns;
    uint64_t last_cycle_ns;    /* monotonic completion time of the last cycle */
    uint64_t last_miss_ns;     /* monotonic time of the last deadline miss */
    uint64_t sensor_seq;       /* sequence number of the last sample consumed */
    int32_t  sensor_value;
    int32_t  command;          /* last value written to the actuator */
};

#define FL_SUP_MAX_CHILDREN 8
#define FL_SUP_NAME_LEN     32

struct fl_sup_child {
    char     name[FL_SUP_NAME_LEN];
    int32_t  pid;
    uint32_t restarts;
    uint64_t started_ns;          /* monotonic time of the last (re)start */
    uint64_t last_death_ns;       /* monotonic time the last death was detected */
    uint64_t last_restart_ns;     /* death detected -> replacement spawned */
    int32_t  last_exit_status;    /* raw waitpid() status of the last death */
    int32_t  reserved;
};

struct fl_sup_status {
    uint32_t magic;
    uint32_t version;
    _Atomic uint32_t seq;
    int32_t  pid;
    uint32_t nchildren;
    uint32_t reserved;
    struct fl_sup_child children[FL_SUP_MAX_CHILDREN];
};

/* Maps (creating if needed) a status object for writing. NULL on error. */
void *fl_status_map_rw(const char *name, size_t size);

/* Maps an existing status object read-only. NULL on error (errno set). */
const void *fl_status_map_ro(const char *name, size_t size);

/* Copies a consistent snapshot. Returns 0, or -1 if the block is not valid. */
int fl_ctrl_snapshot(const struct fl_ctrl_status *shared, struct fl_ctrl_status *out);
int fl_sup_snapshot(const struct fl_sup_status *shared, struct fl_sup_status *out);

/* Writer side of the seqlock. */

/* Called once by a (re)started writer: a predecessor killed in the middle of
 * an update leaves the counter odd, which would lock readers out forever. */
static inline void fl_status_writer_init(_Atomic uint32_t *seq)
{
    if ((atomic_load_explicit(seq, memory_order_acquire) & 1u) != 0) {
        atomic_fetch_add_explicit(seq, 1, memory_order_acq_rel);
    }
}

static inline void fl_status_write_begin(_Atomic uint32_t *seq)
{
    atomic_fetch_add_explicit(seq, 1, memory_order_acq_rel);
}

static inline void fl_status_write_end(_Atomic uint32_t *seq)
{
    atomic_fetch_add_explicit(seq, 1, memory_order_acq_rel);
}

#endif /* FL_STATUS_H */
