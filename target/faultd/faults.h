/*
 * faults.h - fault implementations of the agent.
 */
#ifndef FAULTD_FAULTS_H
#define FAULTD_FAULTS_H

/* Upper bounds the agent enforces regardless of what the client asks for. */
#define FL_HANG_MAX_MS   5000
#define FL_STARVE_MAX_MS 200

/* Handles "FAULT <kind> ..." (argv[0] is "FAULT"). Replies on the wire. */
void faults_handle(int argc, char **argv);

#endif /* FAULTD_FAULTS_H */
