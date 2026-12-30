CC ?= cc
OUT ?= build
CFLAGS ?= -O2 -D_FORTIFY_SOURCE=2 -fstack-protector-strong
WARN := -std=c17 -Wall -Wextra -Wpedantic -Werror
SOURCES := main.c helper.c identity.c quota.c
BIN := $(OUT)/cq-quota-helper

STARTUP_WRAP := -Wl,--wrap=sigemptyset,--wrap=sigaction,--wrap=sigaddset,--wrap=sigprocmask \
	-Wl,--wrap=alarm,--wrap=close_range
IDENTITY_WRAP := -Wl,--wrap=fopen,--wrap=ferror,--wrap=getpid,--wrap=getppid,--wrap=getuid,--wrap=getgid
TRANSPORT_WRAP := -Wl,--wrap=getsockopt,--wrap=recvmsg,--wrap=fstat,--wrap=close,--wrap=send
SYNTHETIC_CASES := NativeProtocol.test_native_message_and_counter_order \
	NativeProtocol.test_malformed_records NativeProtocol.test_rights_and_ancillary \
	NativeProtocol.test_refuse_unexpected_transport_and_arguments \
	NativeProtocol.test_response_errors_do_not_contain_counters \
	NativeProtocol.test_refuse_missing_fixture_selector

COVERAGE_FLAGS := -O0 -g --coverage -fstack-protector-strong
COVERAGE_OBJECTS := $(patsubst %.c,$(OUT)/%-coverage.o,$(SOURCES))
COVERAGE_DATA := $(COVERAGE_OBJECTS:.o=.gcda)
COVERAGE_BIN := $(OUT)/coverage-bin

define coverage_external_output
checkout=$$(cd ../.. && pwd -P); \
out=$$(realpath -m -- "$(OUT)"); \
if test "$$out" != "$(OUT)" || ! test -d "$$(dirname -- "$$out")"; then \
	echo "Coverage requires a canonical absolute output path with an existing parent" >&2; exit 1; \
fi; \
case "$$out/" in "$$checkout/"*) echo "Coverage output must be outside the checkout" >&2; exit 1;; esac; \
if test "$$(id -u)" -eq 0; then echo "Coverage requires an unprivileged user" >&2; exit 1; fi;
endef

.PHONY: all test test-fixtures test-synthetic coverage-notes coverage-ready test-coverage
all: $(BIN)

$(OUT):
	mkdir -p "$@"

$(BIN): $(SOURCES) quota.h | $(OUT)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(WARN) -fPIE $(SOURCES) $(LDFLAGS) -pie -Wl,-z,relro,-z,now -o "$@"

$(OUT)/test-reply: $(SOURCES) quota.h tests/kernel.c | $(OUT)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(WARN) $(SOURCES) tests/kernel.c $(LDFLAGS) -Wl,--wrap=syscall -o "$@"

$(OUT)/test-identity: tests/identity.c identity.c quota.h | $(OUT)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(WARN) tests/identity.c $(LDFLAGS) -o "$@"

$(OUT)/fixture-main.o: main.c quota.h | $(OUT)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(WARN) -fPIE -Dmain=start_helper -c main.c -o "$@"

$(OUT)/test-refusal: tests/refusal.c identity.c quota.h $(OUT)/fixture-main.o | $(OUT)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(WARN) tests/refusal.c "$(OUT)/fixture-main.o" $(LDFLAGS) $(STARTUP_WRAP) -o "$@"

$(OUT)/test-identity-runtime: tests/identity_runtime.c identity.c quota.h | $(OUT)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(WARN) tests/identity_runtime.c identity.c $(LDFLAGS) $(IDENTITY_WRAP) -o "$@"

$(OUT)/test-transport: tests/transport.c helper.c quota.h | $(OUT)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(WARN) tests/transport.c helper.c $(LDFLAGS) $(TRANSPORT_WRAP) -o "$@"

test-fixtures: $(OUT)/test-identity $(OUT)/test-refusal $(OUT)/test-identity-runtime $(OUT)/test-transport
	"$(OUT)/test-refusal"
	"$(OUT)/test-identity"
	"$(OUT)/test-identity-runtime"
	"$(OUT)/test-transport"

test: $(BIN) $(OUT)/test-reply test-fixtures
	python3 -I -B tests/protocol.py "$(OUT)"

test-synthetic: $(OUT)/test-reply test-fixtures
	python3 -I -B tests/protocol.py "$(OUT)" $(SYNTHETIC_CASES)

# GCC's coverage runtime combines counters from fixtures linked against the
# same production objects. Fixture translation units are not instrumented.
coverage-notes:
	@set -e; $(coverage_external_output) mkdir -m 0700 -- "$$out"
	set -e; for source in $(SOURCES); do \
		rename=; if test "$$source" = main.c; then rename=-Dmain=start_helper; fi; \
		$(CC) $(COVERAGE_FLAGS) $(WARN) -fPIE $$rename -c "$$source" -o "$(OUT)/$${source%.c}-coverage.o"; \
	done

coverage-ready:
	@set -e; $(coverage_external_output) \
	if ! test -d "$$out" || test "$$(stat -c '%u:%a' -- "$$out")" != "$$(id -u):700"; then \
		echo "Coverage output must be private and owned by the current user" >&2; exit 1; \
	fi; \
	if test "$$(find "$$out" -mindepth 1 -maxdepth 1 -printf . | wc -c)" -ne 8; then \
		echo "Coverage output must contain only the four fresh object and notes pairs" >&2; exit 1; \
	fi; \
	for source in $(SOURCES); do for extension in o gcno; do \
		input="$$out/$${source%.c}-coverage.$$extension"; \
		if ! test -f "$$input" || ! test -s "$$input" || test -L "$$input" || \
		   test "$$(stat -c '%h' -- "$$input")" -ne 1; then \
			echo "Coverage inputs must be nonempty, unaliased objects and notes" >&2; exit 1; \
		fi; \
	done; done

$(COVERAGE_BIN): | coverage-ready
	mkdir "$@"

# The four production objects already carry counters. Link their runtime
# without generating a second coverage inventory for the fixture sources.
$(COVERAGE_BIN)/test-refusal: tests/refusal.c identity.c quota.h $(OUT)/main-coverage.o | $(COVERAGE_BIN)
	$(CC) $(WARN) tests/refusal.c "$(OUT)/main-coverage.o" -lgcov $(STARTUP_WRAP) -o "$@"

$(COVERAGE_BIN)/test-identity-runtime: tests/identity_runtime.c quota.h $(OUT)/identity-coverage.o | $(COVERAGE_BIN)
	$(CC) $(WARN) -DQUOTA_TEST_WRAP_FORMAT tests/identity_runtime.c "$(OUT)/identity-coverage.o" \
		-lgcov $(IDENTITY_WRAP) -Wl,--wrap=snprintf -o "$@"

$(COVERAGE_BIN)/test-transport: tests/transport.c quota.h $(OUT)/helper-coverage.o | $(COVERAGE_BIN)
	$(CC) $(WARN) tests/transport.c "$(OUT)/helper-coverage.o" -lgcov $(TRANSPORT_WRAP) -o "$@"

$(COVERAGE_BIN)/test-reply: tests/coverage_main.c tests/kernel.c quota.h $(COVERAGE_OBJECTS) | $(COVERAGE_BIN)
	$(CC) $(WARN) tests/coverage_main.c tests/kernel.c $(COVERAGE_OBJECTS) -lgcov -Wl,--wrap=syscall -o "$@"

test-coverage: $(COVERAGE_BIN)/test-refusal $(COVERAGE_BIN)/test-identity-runtime \
	$(COVERAGE_BIN)/test-transport $(COVERAGE_BIN)/test-reply
	"$(COVERAGE_BIN)/test-refusal"
	"$(COVERAGE_BIN)/test-identity-runtime"
	"$(COVERAGE_BIN)/test-transport"
	python3 -I -B tests/protocol.py "$(COVERAGE_BIN)" $(SYNTHETIC_CASES)
	@for data in $(COVERAGE_DATA); do \
		if ! test -s "$$data"; then echo "Missing coverage data: $$data" >&2; exit 1; fi; \
	done
