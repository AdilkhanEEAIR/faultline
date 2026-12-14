/*
 * sensor_drv - demo sensor driver: a QNX resource manager at /dev/faultline/sensor.
 *
 * Every read() returns the next synthetic sample as one text line:
 *
 *     seq=<n> value=<v> t_ns=<monotonic ns>
 *
 * The sequence number restarts from zero when the driver restarts, which lets
 * clients see that they are talking to a new driver instance.
 *
 * The driver is deliberately single-threaded: a stalled handler stalls every
 * client, which is exactly the failure mode FaultLine's `hang` and `slow-reply`
 * faults are meant to expose.
 */
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
/* <sys/iofunc.h> must come first: it selects iofunc_ocb_t as the OCB type
 * that <sys/resmgr.h> would otherwise leave as void. */
#include <sys/iofunc.h>
#include <sys/dispatch.h>
#include <sys/resmgr.h>
#include <sys/stat.h>

#include "fl_common.h"

static resmgr_connect_funcs_t connect_funcs;
static resmgr_io_funcs_t io_funcs;
static iofunc_attr_t attr;

/* Driver state; touched only by the single dispatch thread. */
static uint64_t next_seq;
static struct fl_slow_reply slow; /* test hook state, see fl_common.h */

/* Triangle wave in [-500, 500] with a 200-sample period. */
static int32_t synth_value(uint64_t seq)
{
    int32_t phase = (int32_t)(seq % 200u);
    int32_t ramp = phase < 100 ? phase : 200 - phase;
    return ramp * 10 - 500;
}

static void sleep_ms(uint32_t ms)
{
    struct timespec ts = { .tv_sec = ms / 1000u, .tv_nsec = (long)(ms % 1000u) * 1000000L };

    /* An interrupted sleep only shortens an artificial delay. */
    (void)clock_nanosleep(CLOCK_MONOTONIC, 0, &ts, NULL);
}

static int io_read(resmgr_context_t *ctp, io_read_t *msg, RESMGR_OCB_T *ocb)
{
    /* The reply is sent after the handler returns, so the buffer must outlive it. */
    static char line[96];

    int status = iofunc_read_verify(ctp, msg, ocb, NULL);
    if (status != EOK) {
        return status;
    }
    if ((msg->i.xtype & _IO_XTYPE_MASK) != _IO_XTYPE_NONE) {
        return ENOSYS;
    }

    if (slow.count > 0) {
        slow.count--;
        sleep_ms(slow.delay_ms);
    }

    uint64_t seq = next_seq++;
    int len = snprintf(line, sizeof(line), "seq=%llu value=%d t_ns=%llu\n",
                       (unsigned long long)seq, (int)synth_value(seq),
                       (unsigned long long)fl_now_ns());
    if (len < 0) {
        return EIO;
    }

    size_t want = (size_t)_IO_READ_GET_NBYTES(msg);
    size_t nbytes = (size_t)len < want ? (size_t)len : want;

    _IO_SET_READ_NBYTES(ctp, nbytes);
    ocb->attr->flags |= IOFUNC_ATTR_ATIME;
    return _RESMGR_PTR(ctp, line, nbytes);
}

static int io_devctl(resmgr_context_t *ctp, io_devctl_t *msg, RESMGR_OCB_T *ocb)
{
    int status = iofunc_devctl_default(ctp, msg, ocb);
    if (status != _RESMGR_DEFAULT) {
        return status;
    }
    if (msg->i.dcmd != FL_DCMD_SENSOR_SLOW_REPLY) {
        return ENOTTY;
    }
    /* The hook changes driver behaviour: require a descriptor open for writing. */
    if ((ocb->ioflag & _IO_FLAG_WR) == 0) {
        return EPERM;
    }
    if (msg->i.nbytes < sizeof(struct fl_slow_reply) ||
        (size_t)ctp->info.msglen < sizeof(msg->i) + sizeof(struct fl_slow_reply)) {
        return EINVAL;
    }

    struct fl_slow_reply req;
    memcpy(&req, _DEVCTL_DATA(msg->i), sizeof(req));
    if (req.delay_ms > FL_SLOW_REPLY_MAX_DELAY_MS || req.count > FL_SLOW_REPLY_MAX_COUNT) {
        return EINVAL;
    }
    slow = req;

    memset(&msg->o, 0, sizeof(msg->o));
    return _RESMGR_PTR(ctp, &msg->o, sizeof(msg->o));
}

int main(void)
{
    dispatch_t *dpp = dispatch_create();
    if (dpp == NULL) {
        perror("sensor_drv: dispatch_create");
        return EXIT_FAILURE;
    }

    resmgr_attr_t rattr;
    memset(&rattr, 0, sizeof(rattr));
    rattr.nparts_max = 1;
    rattr.msg_max_size = 2048;

    iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &connect_funcs, _RESMGR_IO_NFUNCS, &io_funcs);
    io_funcs.read = io_read;
    io_funcs.devctl = io_devctl;

    /* World-readable, writable (and therefore hook-controllable) by root only. */
    iofunc_attr_init(&attr, S_IFCHR | 0644, NULL, NULL);

    if (resmgr_attach(dpp, &rattr, FL_SENSOR_PATH, _FTYPE_ANY, 0,
                      &connect_funcs, &io_funcs, &attr) == -1) {
        perror("sensor_drv: resmgr_attach");
        return EXIT_FAILURE;
    }

    dispatch_context_t *ctp = dispatch_context_alloc(dpp);
    if (ctp == NULL) {
        perror("sensor_drv: dispatch_context_alloc");
        return EXIT_FAILURE;
    }

    for (;;) {
        ctp = dispatch_block(ctp);
        if (ctp == NULL) {
            perror("sensor_drv: dispatch_block");
            return EXIT_FAILURE;
        }
        (void)dispatch_handler(ctp);
    }
}
