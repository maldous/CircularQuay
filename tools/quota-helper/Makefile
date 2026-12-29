CC ?= cc
OUT ?= build
CFLAGS ?= -O2 -D_FORTIFY_SOURCE=2 -fstack-protector-strong
WARN := -std=c17 -Wall -Wextra -Wpedantic -Werror
SOURCES := main.c helper.c identity.c quota.c
BIN := $(OUT)/cq-quota-helper

.PHONY: all test test-fixtures test-synthetic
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
	$(CC) $(CPPFLAGS) $(CFLAGS) $(WARN) tests/refusal.c "$(OUT)/fixture-main.o" $(LDFLAGS) \
		-Wl,--wrap=sigemptyset,--wrap=sigaction,--wrap=sigaddset,--wrap=sigprocmask \
		-Wl,--wrap=alarm,--wrap=close_range -o "$@"

$(OUT)/test-identity-runtime: tests/identity_runtime.c identity.c quota.h | $(OUT)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(WARN) tests/identity_runtime.c identity.c $(LDFLAGS) \
		-Wl,--wrap=fopen,--wrap=ferror,--wrap=getpid,--wrap=getppid,--wrap=getuid,--wrap=getgid -o "$@"

$(OUT)/test-transport: tests/transport.c helper.c quota.h | $(OUT)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(WARN) tests/transport.c helper.c $(LDFLAGS) \
		-Wl,--wrap=getsockopt,--wrap=recvmsg,--wrap=fstat,--wrap=close,--wrap=send -o "$@"

test-fixtures: $(OUT)/test-identity $(OUT)/test-refusal $(OUT)/test-identity-runtime $(OUT)/test-transport
	"$(OUT)/test-refusal"
	"$(OUT)/test-identity"
	"$(OUT)/test-identity-runtime"
	"$(OUT)/test-transport"

test: $(BIN) $(OUT)/test-reply test-fixtures
	python3 -I -B tests/protocol.py "$(OUT)"

test-synthetic: $(OUT)/test-reply test-fixtures
	python3 -I -B tests/protocol.py "$(OUT)" \
		NativeProtocol.test_native_message_and_counter_order \
		NativeProtocol.test_malformed_records NativeProtocol.test_rights_and_ancillary \
		NativeProtocol.test_refuse_unexpected_transport_and_arguments \
		NativeProtocol.test_response_errors_do_not_contain_counters
