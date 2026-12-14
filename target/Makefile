# FaultLine target-side build (QNX 8.0, qcc).
#
# Normally driven by `node scripts/build-target.mjs`, which locates the QNX SDP,
# exports the toolchain environment and creates $(OUT) before calling make.
# Recipes are plain compiler invocations on purpose: the make shipped with the
# Windows-hosted SDP has no POSIX shell behind it, so no mkdir/rm/sh here.
#
# Direct use (toolchain environment already sourced, output directory exists):
#   make -C target OUT=build/x86_64

ARCH        ?= x86_64
QCC_VARIANT ?= gcc_ntox86_64
OUT         ?= build/$(ARCH)

CC      := qcc -V$(QCC_VARIANT)
# _QNX_SOURCE: strict -std=c11 hides the QNX extensions (pulses, resmgr, procfs).
CFLAGS  := -std=c11 -D_QNX_SOURCE -O2 -g -Wall -Wextra -Werror -Icommon
LDFLAGS :=

COMMON_HDRS := common/fl_common.h common/fl_status.h
STATUS_SRC  := common/fl_status.c
FAULTD_SRC  := faultd/main.c faultd/faults.c faultd/out.c faultd/probes.c faultd/procs.c
FAULTD_HDRS := faultd/faults.h faultd/out.h faultd/probes.h faultd/procs.h

PROGRAMS := hello sensor_drv actuator_drv controller supervisor flstat fljitter faultd

BINS := $(addprefix $(OUT)/,$(PROGRAMS))

.PHONY: all
all: $(BINS)

$(OUT)/hello: hello/hello.c
	$(CC) $(CFLAGS) -o $@ hello/hello.c $(LDFLAGS)

$(OUT)/sensor_drv: demo/sensor_drv.c $(COMMON_HDRS)
	$(CC) $(CFLAGS) -o $@ demo/sensor_drv.c $(LDFLAGS)

$(OUT)/actuator_drv: demo/actuator_drv.c $(COMMON_HDRS)
	$(CC) $(CFLAGS) -o $@ demo/actuator_drv.c $(LDFLAGS)

$(OUT)/controller: demo/controller.c $(STATUS_SRC) $(COMMON_HDRS)
	$(CC) $(CFLAGS) -o $@ demo/controller.c $(STATUS_SRC) $(LDFLAGS)

$(OUT)/supervisor: demo/supervisor.c $(STATUS_SRC) $(COMMON_HDRS)
	$(CC) $(CFLAGS) -o $@ demo/supervisor.c $(STATUS_SRC) $(LDFLAGS)

$(OUT)/flstat: tools/flstat.c $(STATUS_SRC) $(COMMON_HDRS)
	$(CC) $(CFLAGS) -o $@ tools/flstat.c $(STATUS_SRC) $(LDFLAGS)

$(OUT)/fljitter: tools/fljitter.c common/fl_common.h
	$(CC) $(CFLAGS) -o $@ tools/fljitter.c $(LDFLAGS)

# The socket API lives in libsocket on QNX.
$(OUT)/faultd: $(FAULTD_SRC) $(FAULTD_HDRS) $(STATUS_SRC) $(COMMON_HDRS)
	$(CC) $(CFLAGS) -Ifaultd -o $@ $(FAULTD_SRC) $(STATUS_SRC) $(LDFLAGS) -lsocket
