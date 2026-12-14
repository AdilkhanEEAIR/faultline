/*
 * faultd - the FaultLine target agent.
 *
 * A small TCP server (one client at a time) that injects faults into the
 * system it runs on and reports what happens, with timestamps taken on the
 * target. Commands are plain text lines; replies and events are single-line
 * JSON objects. Protocol revision: FL_PROTOCOL_VERSION.
 *
 *   HELLO                                   agent and target identification
 *   PING                                    current target time
 *   WATCH <name> <process> path <path>      watch a resource manager
 *   WATCH <name> <process> process          watch a plain process
 *   UNWATCH                                 forget all watched components
 *   LIST                                    processes and thread states
 *   STATS                                   control-loop and supervisor counters
 *   BLOCKED <name>                          watched components blocked on <name>
 *   FAULT kill <name>                       SIGKILL a component or process
 *   FAULT hang <name> <ms>                  SIGSTOP, SIGCONT after <ms>
 *   FAULT cpu-starve <prio> <ms>            bounded busy threads on every CPU
 *   FAULT slow-reply <name> <ms> <count>    demo driver hook: delayed replies
 *   QUIT                                    close the connection
 *
 * Usage: faultd [-p port] [-v]   (must run as root: it signals and inspects
 *                                 other users' processes; -v logs every
 *                                 process-manager pulse)
 */
#include <errno.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
#include <arpa/inet.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <sys/socket.h>
#include <sys/time.h>
#include <sys/utsname.h>

#include "fl_common.h"
#include "faults.h"
#include "fl_status.h"
#include "out.h"
#include "probes.h"
#include "procs.h"

#define LINE_MAX_LEN 512
#define MAX_ARGS     8
#define MAX_THREADS  64

static void cmd_hello(void)
{
    struct utsname u;
    struct sbuf sb;

    if (uname(&u) != 0) {
        out_error("HELLO", strerror(errno));
        return;
    }
    sb_init(&sb);
    sb_printf(&sb, "{\"type\":\"hello\",\"agent\":\"faultd\",\"version\":\"%s\",\"protocol\":%d,",
              FL_AGENT_VERSION, FL_PROTOCOL_VERSION);
    sb_printf(&sb, "\"os\":");
    sb_json_str(&sb, u.sysname);
    sb_printf(&sb, ",\"qnx\":");
    sb_json_str(&sb, u.release);
    sb_printf(&sb, ",\"machine\":");
    sb_json_str(&sb, u.machine);
    sb_printf(&sb, ",\"host\":");
    sb_json_str(&sb, u.nodename);
    sb_printf(&sb, ",\"t\":%llu}", (unsigned long long)fl_now_ns());
    out_sb(&sb);
}

static void cmd_watch(int argc, char **argv)
{
    const char *err = "usage: WATCH <name> <process> path <path> | WATCH <name> <process> process";

    if (argc == 5 && strcmp(argv[3], "path") == 0) {
        err = probes_watch(argv[1], argv[2], PROBE_PATH, argv[4]);
    } else if (argc == 4 && strcmp(argv[3], "process") == 0) {
        err = probes_watch(argv[1], argv[2], PROBE_PROCESS, NULL);
    }
    if (err != NULL) {
        out_error("WATCH", err);
        return;
    }
    struct sbuf sb;
    sb_init(&sb);
    sb_printf(&sb, "{\"type\":\"ok\",\"cmd\":\"WATCH\",\"target\":");
    sb_json_str(&sb, argv[1]);
    sb_printf(&sb, "}");
    out_sb(&sb);
}

struct list_ctx {
    struct sbuf *sb;
    int first;
};

static int list_cb(pid_t pid, const char *name, void *arg)
{
    struct list_ctx *ctx = arg;
    struct fl_thread threads[MAX_THREADS];
    struct sbuf *sb = ctx->sb;

    int n = procs_threads(pid, threads, MAX_THREADS);
    if (n < 0) {
        return 0; /* the process ended while we were looking */
    }
    sb_printf(sb, "%s{\"pid\":%d,\"name\":", ctx->first ? "" : ",", (int)pid);
    sb_json_str(sb, name);
    sb_printf(sb, ",\"threads\":[");
    for (int i = 0; i < n; i++) {
        const struct fl_thread *t = &threads[i];

        sb_printf(sb, "%s{\"tid\":%d,\"prio\":%u,\"state\":\"%s\"", i == 0 ? "" : ",", t->tid,
                  (unsigned)t->priority, procs_state_name(t->state));
        if (t->blocked_pid != 0) {
            sb_printf(sb, ",\"on_pid\":%d", (int)t->blocked_pid);
        }
        if (t->blocked_chid != -1) {
            sb_printf(sb, ",\"chid\":%d", t->blocked_chid);
        }
        sb_printf(sb, "}");
    }
    sb_printf(sb, "]}");
    ctx->first = 0;
    return 0;
}

static void cmd_list(void)
{
    struct sbuf sb;
    struct list_ctx ctx = { .sb = &sb, .first = 1 };

    sb_init(&sb);
    sb_printf(&sb, "{\"type\":\"procs\",\"t\":%llu,\"procs\":[", (unsigned long long)fl_now_ns());
    if (procs_foreach(list_cb, &ctx) == -1) {
        sb_free(&sb);
        out_error("LIST", strerror(errno));
        return;
    }
    sb_printf(&sb, "]}");
    out_sb(&sb);
}

static void cmd_stats(void)
{
    /* Mapped on first use and kept: the objects outlive their writers. */
    static const struct fl_ctrl_status *ctrl;
    static const struct fl_sup_status *sup;
    struct fl_ctrl_status c;
    struct fl_sup_status s;
    struct sbuf sb;

    if (ctrl == NULL) {
        ctrl = fl_status_map_ro(FL_CTRL_SHM, sizeof(*ctrl));
    }
    if (ctrl == NULL || fl_ctrl_snapshot(ctrl, &c) != 0) {
        out_error("STATS", "no control-loop status block on this target");
        return;
    }

    sb_init(&sb);
    sb_printf(&sb,
              "{\"type\":\"stats\",\"t\":%llu,\"pid\":%d,\"generation\":%u,\"period_us\":%llu,"
              "\"start_t\":%llu,"
              "\"cycles\":%llu,\"missed\":%llu,\"io_errors\":%llu,\"last_errno\":%d,"
              "\"last_latency_us\":%llu,\"max_latency_us\":%llu,\"last_cycle_t\":%llu,"
              "\"last_miss_t\":%llu",
              (unsigned long long)fl_now_ns(), (int)c.pid, (unsigned)c.generation,
              (unsigned long long)(c.period_ns / 1000u), (unsigned long long)c.start_ns,
              (unsigned long long)c.cycles,
              (unsigned long long)c.missed, (unsigned long long)c.io_errors, (int)c.last_errno,
              (unsigned long long)(c.last_latency_ns / 1000u),
              (unsigned long long)(c.max_latency_ns / 1000u),
              (unsigned long long)c.last_cycle_ns, (unsigned long long)c.last_miss_ns);

    if (sup == NULL) {
        sup = fl_status_map_ro(FL_SUP_SHM, sizeof(*sup));
    }
    if (sup != NULL && fl_sup_snapshot(sup, &s) == 0) {
        sb_printf(&sb, ",\"supervisor\":{\"pid\":%d,\"children\":[", (int)s.pid);
        for (uint32_t i = 0; i < s.nchildren && i < FL_SUP_MAX_CHILDREN; i++) {
            const struct fl_sup_child *ch = &s.children[i];

            sb_printf(&sb, "%s{\"name\":", i == 0 ? "" : ",");
            sb_json_str(&sb, ch->name);
            sb_printf(&sb, ",\"pid\":%d,\"restarts\":%u,\"last_restart_us\":%llu}", (int)ch->pid,
                      (unsigned)ch->restarts, (unsigned long long)(ch->last_restart_ns / 1000u));
        }
        sb_printf(&sb, "]}");
    }
    sb_printf(&sb, "}");
    out_sb(&sb);
}

/* Which watched components have a thread SEND- or REPLY-blocked on `name`?
 * This is the "who is stuck waiting for the faulted component" half of the
 * blast-radius matrix. */
static void cmd_blocked(int argc, char **argv)
{
    struct probe_info infos[16];
    struct fl_thread threads[MAX_THREADS];
    struct sbuf sb;

    if (argc != 2) {
        out_error("BLOCKED", "usage: BLOCKED <name>");
        return;
    }
    size_t n = probes_list(infos, sizeof(infos) / sizeof(infos[0]));
    pid_t on_pid = 0;
    for (size_t i = 0; i < n; i++) {
        if (strcmp(infos[i].name, argv[1]) == 0) {
            on_pid = infos[i].pid;
        }
    }

    sb_init(&sb);
    sb_printf(&sb, "{\"type\":\"blocked\",\"t\":%llu,\"on\":", (unsigned long long)fl_now_ns());
    sb_json_str(&sb, argv[1]);
    sb_printf(&sb, ",\"pid\":%d,\"by\":[", (int)on_pid);
    int first = 1;
    for (size_t i = 0; on_pid > 0 && i < n; i++) {
        if (infos[i].pid <= 0 || infos[i].pid == on_pid) {
            continue;
        }
        int count = procs_threads(infos[i].pid, threads, MAX_THREADS);
        for (int t = 0; t < count; t++) {
            if (threads[t].blocked_pid != on_pid) {
                continue;
            }
            sb_printf(&sb, "%s{\"name\":", first ? "" : ",");
            sb_json_str(&sb, infos[i].name);
            sb_printf(&sb, ",\"pid\":%d,\"tid\":%d,\"state\":\"%s\"}", (int)infos[i].pid,
                      threads[t].tid, procs_state_name(threads[t].state));
            first = 0;
        }
    }
    sb_printf(&sb, "]}");
    out_sb(&sb);
}

/* Returns 1 when the client asked to close the connection. */
static int handle_line(char *line)
{
    char *argv[MAX_ARGS];
    int argc = 0;
    char *save = NULL;

    for (char *tok = strtok_r(line, " \t\r", &save); tok != NULL && argc < MAX_ARGS;
         tok = strtok_r(NULL, " \t\r", &save)) {
        argv[argc++] = tok;
    }
    if (argc == 0) {
        return 0;
    }

    const char *cmd = argv[0];
    if (strcmp(cmd, "HELLO") == 0) {
        cmd_hello();
    } else if (strcmp(cmd, "PING") == 0) {
        out_line("{\"type\":\"pong\",\"t\":%llu}", (unsigned long long)fl_now_ns());
    } else if (strcmp(cmd, "WATCH") == 0) {
        cmd_watch(argc, argv);
    } else if (strcmp(cmd, "UNWATCH") == 0) {
        probes_clear();
        out_line("{\"type\":\"ok\",\"cmd\":\"UNWATCH\"}");
    } else if (strcmp(cmd, "LIST") == 0) {
        cmd_list();
    } else if (strcmp(cmd, "STATS") == 0) {
        cmd_stats();
    } else if (strcmp(cmd, "BLOCKED") == 0) {
        cmd_blocked(argc, argv);
    } else if (strcmp(cmd, "FAULT") == 0) {
        faults_handle(argc, argv);
    } else if (strcmp(cmd, "QUIT") == 0) {
        return 1;
    } else {
        out_error(cmd, "unknown command");
    }
    return 0;
}

static void serve(int client)
{
    char buf[LINE_MAX_LEN];
    size_t len = 0;
    int quit = 0;

    /* Events must go out immediately, and a stuck client must not be able to
     * block the monitor thread for long. */
    int one = 1;
    struct timeval send_timeout = { .tv_sec = 2, .tv_usec = 0 };
    (void)setsockopt(client, IPPROTO_TCP, TCP_NODELAY, &one, sizeof(one));
    (void)setsockopt(client, SOL_SOCKET, SO_SNDTIMEO, &send_timeout, sizeof(send_timeout));

    out_set_client(client);
    while (!quit) {
        ssize_t n = read(client, buf + len, sizeof(buf) - 1 - len);
        if (n == -1 && errno == EINTR) {
            continue;
        }
        if (n <= 0) {
            break;
        }
        len += (size_t)n;
        buf[len] = '\0';

        char *start = buf;
        char *nl;
        while (!quit && (nl = strchr(start, '\n')) != NULL) {
            *nl = '\0';
            quit = handle_line(start);
            start = nl + 1;
        }
        len = strlen(start);
        memmove(buf, start, len);
        if (len == sizeof(buf) - 1) {
            out_error("", "line too long");
            len = 0;
        }
    }
    out_set_client(-1);
    /* Watches belong to the session: the next client starts clean. */
    probes_clear();
    (void)close(client);
}

int main(int argc, char **argv)
{
    int port = FL_AGENT_PORT;
    int verbose = 0;
    int opt;

    setvbuf(stdout, NULL, _IOLBF, 0);
    while ((opt = getopt(argc, argv, "p:v")) != -1) {
        if (opt == 'v') {
            verbose = 1;
        } else if (opt != 'p' || (port = atoi(optarg)) <= 0 || port > 65535) {
            fprintf(stderr, "usage: faultd [-p port] [-v]\n");
            return EXIT_FAILURE;
        }
    }
    if (geteuid() != 0) {
        fprintf(stderr, "faultd: must run as root\n");
        return EXIT_FAILURE;
    }

    /* A vanished client must surface as a write error, not kill the agent. */
    (void)signal(SIGPIPE, SIG_IGN);

    /* Set before any thread is created so that the monitor inherits it. */
    struct sched_param sp = { .sched_priority = FL_PRIO_AGENT };
    int rc = pthread_setschedparam(pthread_self(), SCHED_RR, &sp);
    if (rc != 0) {
        fprintf(stderr, "faultd: pthread_setschedparam: %s\n", strerror(rc));
        return EXIT_FAILURE;
    }

    if (probes_start(verbose) != 0) {
        return EXIT_FAILURE;
    }

    int listener = socket(AF_INET, SOCK_STREAM, 0);
    if (listener == -1) {
        perror("faultd: socket");
        return EXIT_FAILURE;
    }
    int one = 1;
    (void)setsockopt(listener, SOL_SOCKET, SO_REUSEADDR, &one, sizeof(one));

    struct sockaddr_in addr;
    memset(&addr, 0, sizeof(addr));
    addr.sin_family = AF_INET;
    addr.sin_addr.s_addr = htonl(INADDR_ANY);
    addr.sin_port = htons((uint16_t)port);
    if (bind(listener, (struct sockaddr *)&addr, sizeof(addr)) == -1 || listen(listener, 1) == -1) {
        perror("faultd: bind/listen");
        return EXIT_FAILURE;
    }
    printf("faultd %s: listening on port %d, protocol %d, prio %d\n", FL_AGENT_VERSION, port,
           FL_PROTOCOL_VERSION, FL_PRIO_AGENT);

    for (;;) {
        int client = accept(listener, NULL, NULL);
        if (client == -1) {
            if (errno == EINTR) {
                continue;
            }
            perror("faultd: accept");
            return EXIT_FAILURE;
        }
        serve(client);
    }
}
