/*
 * Minimal exec-suid, for the fixture dojo only.
 *
 * Linux hands a script's interpreter the whole shebang remainder as one
 * argument, so argv is:
 *
 *   argv[0] = "/usr/bin/exec-suid"
 *   argv[1] = "-- /usr/bin/python3 -I"     (the rest of the shebang line)
 *   argv[2] = "/challenge/server"          (the script itself)
 *   argv[3..] = the script's own arguments
 *
 * We split argv[1], require the script to be owned by root and carry the setuid
 * bit, then become root and exec the interpreter against it.
 */
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc < 3) {
        fprintf(stderr, "exec-suid: expected a shebang invocation\n");
        return 1;
    }

    struct stat script;
    if (stat(argv[2], &script) != 0) {
        perror("exec-suid: stat");
        return 1;
    }
    if (script.st_uid != 0 || !(script.st_mode & S_ISUID)) {
        fprintf(stderr, "exec-suid: %s is not a root-owned setuid script\n", argv[2]);
        return 1;
    }

    /* Worst case every character of argv[1] is its own word, plus the script,
       plus its arguments, plus the NULL terminator. */
    char **args = calloc(strlen(argv[1]) + (size_t)argc + 2, sizeof(*args));
    if (!args) {
        perror("exec-suid: calloc");
        return 1;
    }

    int count = 0;
    char *rest = argv[1];
    for (char *word = strtok_r(rest, " \t", &rest); word;
         word = strtok_r(NULL, " \t", &rest)) {
        if (count == 0 && strcmp(word, "--") == 0) {
            continue;
        }
        args[count++] = word;
    }
    if (count == 0) {
        fprintf(stderr, "exec-suid: no interpreter in the shebang line\n");
        return 1;
    }

    for (int i = 2; i < argc; i++) {
        args[count++] = argv[i];
    }
    args[count] = NULL;

    if (setresuid(0, 0, 0) != 0 || setresgid(0, 0, 0) != 0) {
        perror("exec-suid: setresuid");
        return 1;
    }

    execv(args[0], args);
    perror("exec-suid: execv");
    return 1;
}
