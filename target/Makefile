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

PROGRAMS := hello

BINS := $(addprefix $(OUT)/,$(PROGRAMS))

.PHONY: all
all: $(BINS)

$(OUT)/hello: hello/hello.c
	$(CC) $(CFLAGS) -o $@ $^ $(LDFLAGS)
