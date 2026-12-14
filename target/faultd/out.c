/*
 * out.c - protocol line output (see out.h).
 *
 * Replies come from the command thread and events from the monitor thread, so
 * every line is assembled first and written under one mutex: lines never
 * interleave on the wire.
 */
#include "out.h"

#include <errno.h>
#include <pthread.h>
#include <stdarg.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static pthread_mutex_t out_lock = PTHREAD_MUTEX_INITIALIZER;
static int client_fd = -1;

void sb_init(struct sbuf *sb)
{
    memset(sb, 0, sizeof(*sb));
}

void sb_free(struct sbuf *sb)
{
    free(sb->data);
    sb_init(sb);
}

static int sb_reserve(struct sbuf *sb, size_t extra)
{
    if (sb->failed) {
        return -1;
    }
    if (sb->len + extra + 1 <= sb->cap) {
        return 0;
    }
    size_t cap = sb->cap == 0 ? 256 : sb->cap;
    while (cap < sb->len + extra + 1) {
        cap *= 2;
    }
    char *p = realloc(sb->data, cap);
    if (p == NULL) {
        sb->failed = 1;
        return -1;
    }
    sb->data = p;
    sb->cap = cap;
    return 0;
}

void sb_printf(struct sbuf *sb, const char *fmt, ...)
{
    va_list ap;

    va_start(ap, fmt);
    int need = vsnprintf(NULL, 0, fmt, ap);
    va_end(ap);
    if (need < 0 || sb_reserve(sb, (size_t)need) != 0) {
        sb->failed = 1;
        return;
    }
    va_start(ap, fmt);
    vsnprintf(sb->data + sb->len, (size_t)need + 1, fmt, ap);
    va_end(ap);
    sb->len += (size_t)need;
}

void sb_json_str(struct sbuf *sb, const char *s)
{
    sb_printf(sb, "\"");
    for (; *s != '\0'; s++) {
        unsigned char c = (unsigned char)*s;
        if (c == '"' || c == '\\') {
            sb_printf(sb, "\\%c", c);
        } else if (c < 0x20) {
            sb_printf(sb, "\\u%04x", c);
        } else {
            sb_printf(sb, "%c", c);
        }
    }
    sb_printf(sb, "\"");
}

void out_set_client(int fd)
{
    pthread_mutex_lock(&out_lock);
    client_fd = fd;
    pthread_mutex_unlock(&out_lock);
}

static void write_all_locked(const char *data, size_t len)
{
    while (len > 0 && client_fd != -1) {
        ssize_t n = write(client_fd, data, len);
        if (n == -1) {
            if (errno == EINTR) {
                continue;
            }
            /* The command thread notices the dead connection on its next
             * read and cleans up; stop sending until then. */
            client_fd = -1;
            return;
        }
        data += n;
        len -= (size_t)n;
    }
}

void out_sb(struct sbuf *sb)
{
    sb_printf(sb, "\n");
    if (!sb->failed) {
        pthread_mutex_lock(&out_lock);
        write_all_locked(sb->data, sb->len);
        pthread_mutex_unlock(&out_lock);
    }
    sb_free(sb);
}

void out_line(const char *fmt, ...)
{
    char buf[1024];
    va_list ap;

    va_start(ap, fmt);
    int n = vsnprintf(buf, sizeof(buf) - 1, fmt, ap);
    va_end(ap);
    if (n < 0 || (size_t)n >= sizeof(buf) - 1) {
        return;
    }
    buf[n++] = '\n';
    pthread_mutex_lock(&out_lock);
    write_all_locked(buf, (size_t)n);
    pthread_mutex_unlock(&out_lock);
}

void out_error(const char *cmd, const char *message)
{
    struct sbuf sb;

    sb_init(&sb);
    sb_printf(&sb, "{\"type\":\"error\",\"cmd\":");
    sb_json_str(&sb, cmd);
    sb_printf(&sb, ",\"message\":");
    sb_json_str(&sb, message);
    sb_printf(&sb, "}");
    out_sb(&sb);
}
