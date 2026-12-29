CC ?= cc
OUT ?= build
CFLAGS ?= -O2 -D_FORTIFY_SOURCE=2 -fstack-protector-strong
WARN := -std=c17 -Wall -Wextra -Wpedantic -Werror
SOURCES := main.c helper.c identity.c quota.c
BIN := $(OUT)/cq-quota-helper

.PHONY: all test
all: $(BIN)

$(OUT):
	mkdir -p "$@"

$(BIN): $(SOURCES) quota.h | $(OUT)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(WARN) -fPIE $(SOURCES) $(LDFLAGS) -pie -Wl,-z,relro,-z,now -o "$@"

$(OUT)/test-reply: $(SOURCES) quota.h tests/kernel.c | $(OUT)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(WARN) $(SOURCES) tests/kernel.c $(LDFLAGS) -Wl,--wrap=syscall -o "$@"

$(OUT)/test-identity: tests/identity.c identity.c quota.h | $(OUT)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(WARN) tests/identity.c $(LDFLAGS) -o "$@"

$(OUT)/test-refusal: tests/refusal.c identity.c main.c quota.h | $(OUT)
	$(CC) $(CPPFLAGS) $(CFLAGS) $(WARN) tests/refusal.c $(LDFLAGS) -o "$@"

test: $(BIN) $(OUT)/test-reply $(OUT)/test-identity $(OUT)/test-refusal
	"$(OUT)/test-refusal"
	"$(OUT)/test-identity"
	python3 -I -B tests/protocol.py "$(OUT)"
