// The production identity boundary reads only fabricated streams and IDs here.
#define _GNU_SOURCE
#include "../quota.h"
#include <assert.h>
#include <errno.h>
#include <stdarg.h>
#include <stdio.h>
#include <string.h>
#include <unistd.h>

enum { SELF = 101, PARENT = 102, USER = 201, GROUP = 301 };
enum record_case {
    VALID, MISSING_SELF, FAILED_READ, EOF_WITH_ERROR, INCOMPLETE_PARENT, CHANGED_PARENT,
    MALFORMED_SELF, FORMAT_FAILED, FORMAT_TRUNCATED
};
static enum record_case scenario;
static unsigned parent_reads;
static unsigned status_opens;
static const char *malformed_status;

#define VALID_UID "Uid:\t201 201 201 201\n"
#define VALID_GID "Gid:\t301 301 301 301\n"
#define REMAINING_CAPS \
    "CapPrm:\t0000000000000000\n" \
    "CapEff:\t0000000000000000\n" \
    "CapAmb:\t0000000000000000\n"
#define VALID_CAPS "CapInh:\t0000000000000000\n" REMAINING_CAPS

static const char valid_status[] = "Name:\tsynthetic\n" VALID_UID VALID_GID VALID_CAPS;
static const char incomplete_status[] = "Uid:\t201 201 201 201\n";

pid_t __wrap_getpid(void) { return SELF; }
uid_t __wrap_getuid(void) { return USER; }
gid_t __wrap_getgid(void) { return GROUP; }

pid_t __wrap_getppid(void)
{
    parent_reads++;
    return scenario == CHANGED_PARENT && parent_reads > 1 ? PARENT + 1 : PARENT;
}

static ssize_t failed_status_read(void *cookie, char *bytes, size_t size)
{
    (void)cookie;
    (void)bytes;
    (void)size;
    errno = EIO;
    return -1;
}

int __real_ferror(FILE *file);

int __wrap_ferror(FILE *file)
{
    return scenario == EOF_WITH_ERROR || __real_ferror(file);
}

#ifdef QUOTA_TEST_WRAP_FORMAT
// The -O0 coverage object retains both checks on the formatter result.
int __wrap_snprintf(char *text, size_t size, const char *format, ...)
{
    assert(size == 64 && strcmp(format, "/proc/%d/status") == 0);
    if (scenario == FORMAT_FAILED)
        return -1;
    if (scenario == FORMAT_TRUNCATED)
        return (int)size;
    va_list arguments;
    va_start(arguments, format);
    int result = vsnprintf(text, size, format, arguments);
    va_end(arguments);
    return result;
}
#endif

FILE *__wrap_fopen(const char *path, const char *mode)
{
    assert(strcmp(mode, "re") == 0);
    status_opens++;
    if (strcmp(path, "/proc/101/status") == 0) {
        if (scenario == MISSING_SELF) {
            errno = ENOENT;
            return NULL;
        }
        if (scenario == FAILED_READ) {
            cookie_io_functions_t reader = { .read = failed_status_read };
            return fopencookie(NULL, "r", reader);
        }
        if (scenario == MALFORMED_SELF)
            return fmemopen((void *)malformed_status, strlen(malformed_status), "r");
    } else {
        assert(strcmp(path, "/proc/102/status") == 0);
        if (scenario == INCOMPLETE_PARENT)
            return fmemopen((void *)incomplete_status, sizeof(incomplete_status) - 1, "r");
    }
    return fmemopen((void *)valid_status, sizeof(valid_status) - 1, "r");
}

static void test_peer_refusals(void)
{
    const struct { pid_t pid; uid_t uid; gid_t gid; } cases[] = {
        {0, USER, GROUP}, {SELF, USER, GROUP}, {PARENT, 0, GROUP}, {PARENT, USER, 0},
        {PARENT, USER + 1, GROUP}, {PARENT, USER, GROUP + 1}
    };
    for (size_t i = 0; i < sizeof(cases) / sizeof(cases[0]); i++) {
        assert(check_identity(cases[i].pid, cases[i].uid, cases[i].gid) == PRIVILEGED);
        assert(status_opens == 0);
    }
}

static void test_malformed_records(void)
{
    const char *cases[] = {
        "Uid:\t201 201 201\n" VALID_GID VALID_CAPS,
        "Uid:\t202 201 201 201\n" VALID_GID VALID_CAPS,
        "Uid:\t201 202 201 201\n" VALID_GID VALID_CAPS,
        "Uid:\t201 201 202 201\n" VALID_GID VALID_CAPS,
        "Uid:\t201 201 201 202\n" VALID_GID VALID_CAPS,
        VALID_UID "Gid:\t301 302 301 301\n" VALID_CAPS,
        VALID_UID VALID_GID "CapInh:\t0000000000000001\n" REMAINING_CAPS
    };
    scenario = MALFORMED_SELF;
    for (size_t i = 0; i < sizeof(cases) / sizeof(cases[0]); i++) {
        malformed_status = cases[i];
        status_opens = parent_reads = 0;
        assert(check_identity(PARENT, USER, GROUP) == PRIVILEGED);
        assert(status_opens == 1 && parent_reads == 1);
    }
}

int main(void)
{
    test_peer_refusals();
    const struct { enum record_case input; enum quota_result output; unsigned opens, parents; } cases[] = {
        {VALID, OK, 2, 2},
        {MISSING_SELF, PRIVILEGED, 1, 1},
        {FAILED_READ, PRIVILEGED, 1, 1},
        {EOF_WITH_ERROR, PRIVILEGED, 1, 1},
        {INCOMPLETE_PARENT, PRIVILEGED, 2, 1},
        {CHANGED_PARENT, PRIVILEGED, 2, 2},
#ifdef QUOTA_TEST_WRAP_FORMAT
        {FORMAT_FAILED, PRIVILEGED, 0, 1},
        {FORMAT_TRUNCATED, PRIVILEGED, 0, 1},
#endif
    };
    for (size_t i = 0; i < sizeof(cases) / sizeof(cases[0]); i++) {
        scenario = cases[i].input;
        status_opens = parent_reads = 0;
        assert(check_identity(PARENT, USER, GROUP) == cases[i].output);
        assert(status_opens == cases[i].opens && parent_reads == cases[i].parents);
    }
    test_malformed_records();
    return 0;
}
