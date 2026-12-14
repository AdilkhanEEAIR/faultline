/*
 * mydrv - the smallest useful QNX resource manager, used by the FaultLine
 * codelab (docs/codelab.md). It registers /dev/mydrv; every open can read one
 * line of text from it.
 *
 * Build:  node scripts/qcc.mjs -Vgcc_ntox86_64 -Wall -Wextra -o target/build/codelab/mydrv examples/codelab/mydrv.c
 */
#include <errno.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
/* <sys/iofunc.h> first: it selects iofunc_ocb_t as the OCB type. */
#include <sys/iofunc.h>
#include <sys/dispatch.h>
#include <sys/resmgr.h>
#include <sys/stat.h>

static resmgr_connect_funcs_t connect_funcs;
static resmgr_io_funcs_t io_funcs;
static iofunc_attr_t attr;
static unsigned long reads;

static int io_read(resmgr_context_t *ctp, io_read_t *msg, RESMGR_OCB_T *ocb)
{
    static char line[80]; /* must outlive the handler: the reply is sent after it returns */

    int status = iofunc_read_verify(ctp, msg, ocb, NULL);
    if (status != EOK) {
        return status;
    }
    if ((msg->i.xtype & _IO_XTYPE_MASK) != _IO_XTYPE_NONE) {
        return ENOSYS;
    }
    /* One line per open, then end-of-file, so that `cat` terminates. */
    if (ocb->offset != 0) {
        _IO_SET_READ_NBYTES(ctp, 0);
        return _RESMGR_NPARTS(0);
    }

    int len = snprintf(line, sizeof(line), "hello from mydrv (pid %d), read #%lu\n", (int)getpid(), ++reads);
    size_t want = (size_t)_IO_READ_GET_NBYTES(msg);
    size_t nbytes = (size_t)len < want ? (size_t)len : want;

    ocb->offset += (off_t)nbytes;
    _IO_SET_READ_NBYTES(ctp, nbytes);
    return _RESMGR_PTR(ctp, line, nbytes);
}

int main(void)
{
    dispatch_t *dpp = dispatch_create();
    if (dpp == NULL) {
        perror("mydrv: dispatch_create");
        return EXIT_FAILURE;
    }

    resmgr_attr_t rattr;
    memset(&rattr, 0, sizeof(rattr));
    rattr.nparts_max = 1;
    rattr.msg_max_size = 2048;

    iofunc_func_init(_RESMGR_CONNECT_NFUNCS, &connect_funcs, _RESMGR_IO_NFUNCS, &io_funcs);
    io_funcs.read = io_read;
    iofunc_attr_init(&attr, S_IFCHR | 0444, NULL, NULL);

    if (resmgr_attach(dpp, &rattr, "/dev/mydrv", _FTYPE_ANY, 0, &connect_funcs, &io_funcs, &attr) == -1) {
        perror("mydrv: resmgr_attach");
        return EXIT_FAILURE;
    }

    dispatch_context_t *ctp = dispatch_context_alloc(dpp);
    if (ctp == NULL) {
        perror("mydrv: dispatch_context_alloc");
        return EXIT_FAILURE;
    }
    for (;;) {
        ctp = dispatch_block(ctp);
        if (ctp == NULL) {
            perror("mydrv: dispatch_block");
            return EXIT_FAILURE;
        }
        (void)dispatch_handler(ctp);
    }
}
