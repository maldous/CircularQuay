"""Exercise a real, isolated socketpair. No mount, quota change or service."""
import array
import contextlib
import os
from pathlib import Path
import select
import signal
import socket
import struct
import sys
import tempfile
import unittest

BUILD = Path(sys.argv.pop(1)).resolve()
REQUEST = bytes((1, 1, 0, 0))
SUCCESS = struct.pack(">BBBBQQQQ", 1, 0, 1, 0, 123456789 * 512, 9876 * 512, 2**64 - 1, 42)


def failure(code):
    return bytes((1, code)) + bytes(34)


@contextlib.contextmanager
def owned_fd(path, flags):
    fd = os.open(path, flags)
    try:
        yield fd
    finally:
        os.close(fd)


class NativeProtocol(unittest.TestCase):
    def setUp(self):
        self.assertNotEqual(os.getuid(), 0, "run as an unprivileged user")
        self.root = self.enterContext(tempfile.TemporaryDirectory())
        self.directory = self.enterContext(owned_fd(self.root, os.O_RDONLY | os.O_DIRECTORY))

    def exchange(self, fixture="success", *, packet=REQUEST, rights=None,
                 kind=socket.SOCK_SEQPACKET, extra_args=(), passcred=False,
                 omit_fixture_selector=False):
        binary = BUILD / ("cq-quota-helper" if fixture is None else "test-reply")
        client, server = socket.socketpair(socket.AF_UNIX, kind)
        with client, server:
            if passcred:
                server.setsockopt(socket.SOL_SOCKET, socket.SO_PASSCRED, 1)
            if packet is not None:
                fds = [self.directory] if rights is None else rights
                ancillary = [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", fds))] if fds else []
                self.assertEqual(client.sendmsg([packet], ancillary), len(packet))
            client.shutdown(socket.SHUT_WR)
            env = {} if fixture is None or omit_fixture_selector else {"CQ_TEST_RESULT": fixture}
            pid = os.posix_spawn(str(binary), [str(binary), *extra_args], env,
                                 file_actions=[(os.POSIX_SPAWN_DUP2, server.fileno(), 4)])
            server.close()
            client.settimeout(7)
            try:
                try:
                    response = client.recv(100)
                except ConnectionResetError:
                    response = b""
            finally:
                _, status = os.waitpid(pid, 0)
            self.assertEqual(os.waitstatus_to_exitcode(status), 0 if response else 1)
            if response:
                self.assertEqual(client.recv(1), b"")
            return response

    def test_native_message_and_counter_order(self):
        self.assertEqual(self.exchange(), SUCCESS)

    def test_malformed_records(self):
        for packet in (None, b"", REQUEST[:-1], REQUEST + b"\0",
                       REQUEST + struct.pack(">I", os.getuid()), b"\x02\x01\0\0",
                       b"\x01\x02\0\0", b"\x01\x01\x01\0", b"\x01\x01\0\x01"):
            with self.subTest(packet=packet):
                self.assertEqual(self.exchange(packet=packet), b"")

    def test_rights_and_ancillary(self):
        for count in (0, 2, 8):
            with self.subTest(count=count):
                self.assertEqual(self.exchange(rights=[self.directory] * count), b"")
        self.assertEqual(self.exchange(passcred=True), b"")
        with owned_fd(__file__, os.O_RDONLY) as ordinary_file:
            self.assertEqual(self.exchange(rights=[ordinary_file]), b"")

    def test_refuse_unexpected_transport_and_arguments(self):
        self.assertEqual(self.exchange(kind=socket.SOCK_STREAM), b"")
        self.assertEqual(self.exchange(extra_args=("unexpected",)), b"")

    def test_response_errors_do_not_contain_counters(self):
        for fixture in ("no-stat", "wrong-version", "no-quota", "wrong-type", "wrong-user",
                        "wrong-disk-version", "overflow-hard", "overflow-used"):
            with self.subTest(fixture=fixture):
                self.assertEqual(self.exchange(fixture), failure(1))
        for fixture in ("not-accounted", "not-enforced"):
            with self.subTest(fixture=fixture):
                self.assertEqual(self.exchange(fixture), failure(2))

    def test_refuse_missing_fixture_selector(self):
        self.assertEqual(self.exchange(omit_fixture_selector=True), b"")
        self.assertEqual(self.exchange(""), b"")

    def test_only_protocol_descriptor_survives_before_receive(self):
        binary = str(BUILD / "cq-quota-helper")
        client, server = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        with client, server:
            reader, writer = os.pipe()
            with os.fdopen(reader, "rb") as probe:
                try:
                    actions = [(os.POSIX_SPAWN_DUP2, server.fileno(), 4),
                               (os.POSIX_SPAWN_DUP2, writer, 3),
                               (os.POSIX_SPAWN_DUP2, writer, 101)]
                    pid = os.posix_spawn(binary, [binary], {}, file_actions=actions)
                finally:
                    os.close(writer)
                server.close()
                try:
                    # EOF requires both inherited writers to close before the request.
                    self.assertTrue(select.select([probe], [], [], 3)[0])
                    self.assertEqual(probe.read(1), b"")
                    rights = [(socket.SOL_SOCKET, socket.SCM_RIGHTS, array.array("i", [self.directory]))]
                    client.sendmsg([REQUEST], rights)
                    client.settimeout(7)
                    self.assertEqual(len(client.recv(37)), 36)
                finally:
                    client.close()
                    _, status = os.waitpid(pid, 0)
                self.assertEqual(os.waitstatus_to_exitcode(status), 0)

    def test_watchdog_resets_ignored_and_blocked_alarm(self):
        binary = str(BUILD / "cq-quota-helper")
        client, server = socket.socketpair(socket.AF_UNIX, socket.SOCK_SEQPACKET)
        with client, server:
            previous = signal.signal(signal.SIGALRM, signal.SIG_IGN)
            try:
                pid = os.posix_spawn(binary, [binary], {}, setsigmask={signal.SIGALRM},
                                     file_actions=[(os.POSIX_SPAWN_DUP2, server.fileno(), 4)])
            finally:
                signal.signal(signal.SIGALRM, previous)
            server.close()
            client.settimeout(8)
            try:
                self.assertEqual(client.recv(1), b"")
            finally:
                client.close()
                _, status = os.waitpid(pid, 0)
            self.assertEqual(os.waitstatus_to_exitcode(status), -signal.SIGALRM)

    def test_installed_kernel_readback(self):
        response = self.exchange(None)
        if response[:4] == bytes((1, 0, 1, 0)):
            self.assertEqual(len(response), 36)
            print("Native quota query reported enforcement. Counters withheld.")
        else:
            self.assertIn(response, (failure(1), failure(2)))
            print("Native query returned unsupported or unenforced. No positive quota claim.")


if __name__ == "__main__":
    unittest.main()
