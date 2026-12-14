/*
 * actuator_drv - demo actuator driver: a QNX resource manager at
 * /dev/faultline/actuator.
 *
 * write() accepts one decimal command value ("42\n"); the driver keeps the last
 * value and the number of accepted writes. read() returns them as one text line
 * per open:
 *
 *     writes=<n> last=<v> t_ns=<monotonic ns of the last write>
 *
 * State lives in the process, so a restarted driver starts from zero: clients
 * can tell that the actuator lost its history.
 */
#include <errno.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
/* <sys/iofunc.h> must come first: it selects iofunc_ocb_t as the OCB type
 * that <sys/resmgr.h> would otherwise leave as void. */
#include <sys/iofunc.h>
#include <sys/dispatch.h>
#include <sys/resmgr.h>
#include <sys/stat.h>

#include "fl_common.h"

#define MAX_COMMAND_LEN 31

static resmgr_connect_funcs_t connect_funcs;
static resmgr_io_funcs_t io_funcs;
static iofunc_attr_t attr;

/* Driver state; touched only by the single dispatch thread. */
static uint64_t write_count;
static int32_t last_value;
static uint64_t last_write_ns;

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

    /* One status line per open, then end-of-file, so `cat` terminates. */
    if (ocb->offset != 0) {
        _IO_SET_READ_NBYTES(ctp, 0);
        return _RESMGR_NPARTS(0);
    }

    int len = snprintf(line, sizeof(line), "writes=%llu last=%d t_ns=%llu\n",
                       (unsigned long long)write_count, (int)last_value,
                       (unsigned long long)last_write_ns);
    if (len < 0) {
        return EIO;
    }

    size_t want = (size_t)_IO_READ_GET_NBYTES(msg);
    size_t nbytes = (size_t)len < want ? (size_t)len : want;

    ocb->offset += (off_t)nbytes;
    _IO_SET_READ_NBYTES(ctp, nbytes);
    ocb->attr->flags |= IOFUNC_ATTR_ATIME;
    return _RESMGR_PTR(ctp, line, nbytes);
}

static int io_write(resmgr_context_t *ctp, io_write_t *msg, RESMGR_OCB_T *ocb)
{
    int status = iofunc_write_verify(ctp, msg, ocb, NULL);
    if (status != EOK) {
        return status;
    }
    if ((msg->i.xtype & _IO_XTYPE_MASK) != _IO_XTYPE_NONE) {
        return ENOSYS;
    }

    size_t nbytes = (size_t)_IO_WRITE_GET_NBYTES(msg);
    if (nbytes > MAX_COMMAND_LEN) {
        return EINVAL;
    }
    if (nbytes > 0) {
        char buf[MAX_COMMAND_LEN + 1];

        /* The payload follows the write header in the client's message. */
        if (resmgr_msgread(ctp, buf, nbytes, sizeof(msg->i)) == -1) {
            return errno;
        }
        buf[nbytes] = '\0';

        char *end;
        errno = 0;
        long value = strtol(buf, &end, 10);
        if (end == buf || errno != 0 || value < INT32_MIN || value > INT32_MAX) {
            return EINVAL;
        }

        last_value = (int32_t)value;
        last_write_ns = fl_now_ns();
        write_count++;
        ocb->attr->flags |= IOFUNC_ATTR_MTIME | IOFUNC_ATTR_CTIME;
    }

    _IO_SET_WRITE_NBYTES(ctp, nbytes);
    return _RESMGR_NPARTS(0);
}

int main(void)
{
    dispatch_t *dpp = dispatch_create();
    if (dpp == NULL) {
        perror("actuator_drv: dispatch_create");
        return EXIT_FAILURE;
    }

    resmgr_attr_t rattr;
    memset(&rattr, 0, sizeof(rattr));
    rattr.nparts_max = 1;
    rattr.msg_max_size = 2048;

    iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &connect_funcs, _RESMGR_IO_NFUNCS, &io_funcs);
    io_funcs.read = io_read;
    io_funcs.write = io_write;

    iofunc_attr_init(&attr, S_IFCHR | 0644, NULL, NULL);

    if (resmgr_attach(dpp, &rattr, FL_ACTUATOR_PATH, _FTYPE_ANY, 0,
                      &connect_funcs, &io_funcs, &attr) == -1) {
        perror("actuator_drv: resmgr_attach");
        return EXIT_FAILURE;
    }

    dispatch_context_t *ctp = dispatch_context_alloc(dpp);
    if (ctp == NULL) {
        perror("actuator_drv: dispatch_context_alloc");
        return EXIT_FAILURE;
    }

    for (;;) {
        ctp = dispatch_block(ctp);
        if (ctp == NULL) {
            perror("actuator_drv: dispatch_block");
            return EXIT_FAILURE;
        }
        (void)dispatch_handler(ctp);
    }
}
