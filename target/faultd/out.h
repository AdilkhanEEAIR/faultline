/*
 * out.h - thread-safe output of protocol lines to the connected client.
 */
#ifndef FAULTD_OUT_H
#define FAULTD_OUT_H

#include <stddef.h>

/* Growable string used to assemble one protocol line. */
struct sbuf {
    char *data;
    size_t len;
    size_t cap;
    int failed; /* set when an allocation failed; the line is then dropped */
};

void sb_init(struct sbuf *sb);
void sb_free(struct sbuf *sb);
void sb_printf(struct sbuf *sb, const char *fmt, ...) __attribute__((format(printf, 2, 3)));
/* Appends `s` as a JSON string literal, including the quotes. */
void sb_json_str(struct sbuf *sb, const char *s);

/* Selects the client socket (-1: no client; lines are then discarded). */
void out_set_client(int fd);

/* Sends one line (a newline is appended). Safe to call from any thread. */
void out_sb(struct sbuf *sb);
void out_line(const char *fmt, ...) __attribute__((format(printf, 1, 2)));

/* Sends {"type":"error","cmd":...,"message":...}. */
void out_error(const char *cmd, const char *message);

#endif /* FAULTD_OUT_H */
