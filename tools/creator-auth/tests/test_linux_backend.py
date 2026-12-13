"""The native tests run only when explicitly enabled under a disposable D-Bus session."""
import ctypes as C
import hashlib
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import creator_linux as backend


def fixture_name():
    return 'ai.ourart.cospark.creator.test.' + uuid.uuid4().hex


class LinuxStorageTests(unittest.TestCase):
    def setUp(self):
        self.name = fixture_name()
        self.load_api = backend._api.__wrapped__
        self.lib = Mock()
        self.lib.secret_collection_get_locked.return_value = 0
        self.lib.secret_item_get_locked.return_value = 0
        self.lib.secret_collection_search_sync.return_value = None
        self.native = patch.object(backend, '_api', return_value=self.lib)
        self.native.start()
        self.addCleanup(self.native.stop)

    def existing(self, duplicate=False):
        self.lib.secret_collection_search_sync.return_value = C.pointer(
            backend._List(7, int(duplicate), 0))

    def test_reject_bad_inputs_before_lookup(self):
        for name in ('foo', '', self.name + '\x00', self.name + '.more', None):
            with self.assertRaises(RuntimeError):
                backend.read(name)
        for data in ('bad', None, b'', b'x'*32769):
            with self.assertRaises(RuntimeError):
                backend.write(self.name, data, replace=False)
        with self.assertRaises(RuntimeError):
            backend.write(self.name, b'x', replace=1)
        self.lib.g_cancellable_new.assert_not_called()

    def test_absence_and_no_upsert(self):
        self.assertIsNone(backend.read(self.name))
        with self.assertRaises(RuntimeError):
            backend.write(self.name, b'fake', replace=True)
        self.existing()
        with self.assertRaises(RuntimeError):
            backend.write(self.name, b'fake', replace=False)
        self.lib.secret_item_create_sync.assert_not_called()
        self.lib.secret_item_set_secret_sync.assert_not_called()

    def test_no_default_or_service_fails_closed(self):
        self.lib.secret_collection_for_alias_sync.return_value = None
        with self.assertRaises(RuntimeError):
            backend.read(self.name)
        self.lib.secret_service_get_sync.return_value = None
        with self.assertRaises(RuntimeError):
            backend.remove(self.name)
        self.lib.secret_collection_search_sync.assert_not_called()

    def test_locked(self):
        self.lib.secret_collection_get_locked.return_value = 1
        with self.assertRaises(RuntimeError):
            backend.read(self.name)
        self.lib.secret_collection_get_locked.return_value = 0
        self.existing()
        self.lib.secret_item_get_locked.return_value = 1
        for op in (backend.read, backend.remove):
            with self.assertRaises(RuntimeError):
                op(self.name)
        self.lib.secret_item_load_secret_sync.assert_not_called()
        self.lib.secret_item_delete_sync.assert_not_called()

    def test_ambiguous(self):
        self.existing(duplicate=True)
        for op in (backend.read, backend.remove):
            with self.assertRaises(RuntimeError):
                op(self.name)
        self.lib.secret_item_delete_sync.assert_not_called()
        self.assertEqual(self.lib.g_list_free_full.call_count, 2)

    def test_failed_search_not_absence(self):
        def failed(*args):
            C.cast(args[-1], C.POINTER(C.c_void_p))[0] = 5
            return None
        self.lib.secret_collection_search_sync.side_effect = failed
        with self.assertRaises(RuntimeError):
            backend.write(self.name, b'fake', replace=False)
        self.lib.g_error_free.assert_called_once()
        self.lib.secret_item_create_sync.assert_not_called()

    def test_failed_native_read_write_delete(self):
        self.existing()
        self.lib.secret_item_load_secret_sync.return_value = 0
        self.lib.secret_item_set_secret_sync.return_value = 0
        self.lib.secret_item_delete_sync.return_value = 0
        with self.assertRaises(RuntimeError):
            backend.read(self.name)
        with self.assertRaises(RuntimeError):
            backend.remove(self.name)
        with self.assertRaises(RuntimeError):
            backend.write(self.name, b'fake', replace=True)
        self.lib.secret_value_unref.assert_called_once()

    def test_missing_library_has_redacted_error(self):
        with patch.object(backend.sys, 'platform','linux'), \
             patch.object(backend.C, 'CDLL', side_effect=OSError('private')):
            with self.assertRaises(RuntimeError) as e:
                self.load_api()
        self.assertNotIn('private', str(e.exception))


@unittest.skipUnless(sys.platform=='linux' and os.getenv('CREATOR_TEST_SECRET_SERVICE')=='1',
                     'Requires disposable, unlocked test keyring')
class NativeSecretService(unittest.TestCase):
    @staticmethod
    def child(*args, **kwargs):
        return subprocess.run([sys.executable, '-B', str(Path(__file__).resolve()), *args],
                              capture_output=True, timeout=35, **kwargs).returncode

    def test_cross_process(self):
        name, other = fixture_name(), fixture_name()
        first, second = b'\x00' + secrets.token_bytes(511), secrets.token_bytes(32768)
        self.assertIsNone(backend.read(name))
        self.assertIsNone(backend.read(other))
        try:
            backend.write(name, first, replace=False)
            with self.assertRaises(RuntimeError):
                backend.write(name, second, replace=False)
            with self.assertRaises(RuntimeError):
                backend.write(other, second, replace=True)
            self.assertEqual(self.child('verify', name, input=hashlib.sha256(first).digest()), 0)
            backend.write(other, first, replace=False)
            backend.write(name, second, replace=True)
            self.assertEqual(self.child('verify', name, input=hashlib.sha256(second).digest()), 0)
            backend.remove(name)
            self.assertIsNone(backend.read(name))
            self.assertTrue(backend.read(other)==first)
        finally:
            backend.remove(name)
            backend.remove(other)

    def test_unavailable_dbus(self):
        with tempfile.TemporaryDirectory() as d:
            env = dict(os.environ, DBUS_SESSION_BUS_ADDRESS='unix:path='+d+'/no-test-bus')
            self.assertEqual(self.child('offline', fixture_name(), env=env), 0)


if __name__=='__main__':
    if len(sys.argv)==3 and sys.argv[1] in ('verify','offline'):
        command, name = sys.argv[1:]
        if os.getenv('CREATOR_TEST_SECRET_SERVICE')!='1' or '.test.' not in name:
            sys.exit(2)
        try:
            value=backend.read(name)
        except RuntimeError:
            sys.exit(0 if command=='offline' else 1)
        sys.exit(0 if command=='verify' and value and
                 hashlib.sha256(value).digest()==sys.stdin.buffer.read() else 1)
    unittest.main()
