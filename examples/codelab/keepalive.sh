#!/bin/sh
# The simplest possible supervisor: start mydrv again whenever it exits.
# Stop it with:  kill $(cat /data/codelab/keepalive.pid); slay -f mydrv
echo $$ > /data/codelab/keepalive.pid
while :; do
    /data/codelab/mydrv
done
