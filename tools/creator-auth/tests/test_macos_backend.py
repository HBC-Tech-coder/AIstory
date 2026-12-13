"""Native macOS checks use a newly created, disposable Keychain and synthetic data."""
from contextlib import contextmanager
import ctypes as C
import os
from pathlib import Path
import secrets
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch
import uuid

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import creator_macos as vault


def _functions():
    sec, cf = vault._api()
    status, raw, n = C.c_int32, C.c_void_p, C.c_uint32
    ref, string = C.POINTER(raw), C.c_char_p
    vault._bind(sec, 'SecKeychainCreate', status, string, n, raw, C.c_ubyte, raw, ref)
    vault._bind(sec, 'SecKeychainOpen', status, string, ref)
    vault._bind(sec, 'SecKeychainDelete', status, raw)
    vault._bind(sec, 'SecKeychainLock', status, raw)
    vault._bind(sec, 'SecKeychainUnlock', status, raw, n, raw, C.c_ubyte)
    vault._bind(cf, 'CFRetain', raw, raw)
    return sec, cf


@contextmanager
def isolated_keychain(path=None):
    """Parent creates a temporary keychain, a child may join it by the yielded path.

    No user default, search-list preference or user keychain item is edited. Only
    this fixture swaps vault._default_chain, while real Security.framework handles
    all keychain item operations. Keep the parent scope alive until children exit.
    """
    sec, cf = _functions()
    created = path is None
    if created:
        directory = tempfile.TemporaryDirectory(prefix='ourart-keychain-test-')
        path = str(Path(directory.name).resolve() / 'fixture.keychain-db')
        password = secrets.token_hex(32).encode('ascii')
    else:
        p = Path(path).resolve(strict=True)
        if (p.name != 'fixture.keychain-db' or p.parent.parent != Path(tempfile.gettempdir()).resolve()
                or not p.parent.name.startswith('ourart-keychain-test-') or p != Path(path)):
            raise RuntimeError('Expected a test keychain')
    chain = C.c_void_p()
    did_create = False
    try:
        if created:
            vault._check(sec.SecKeychainCreate(os.fsencode(path), len(password), password,
                                              0, None, C.byref(chain)))
            did_create = True
            vault._check(sec.SecKeychainUnlock(chain, len(password), password, 1))
        else:
            vault._check(sec.SecKeychainOpen(os.fsencode(path), C.byref(chain)))

        def copy_test_ref(_sec, target):
            # Preserve SecKeychainCopyDefault's ownership contract.
            C.cast(target, C.POINTER(C.c_void_p))[0] = cf.CFRetain(chain)

        with patch.object(vault, '_default_chain', copy_test_ref):
            yield path
    finally:
        try:
            if did_create:
                vault._check(sec.SecKeychainUnlock(chain, len(password), password, 1))
                vault._check(sec.SecKeychainDelete(chain))
        finally:
            if chain.value:
                cf.CFRelease(chain)
            if created:
                directory.cleanup()


def synthetic():
    return 'ai.ourart.cospark.creator.test.' + uuid.uuid4().hex


class Validation(unittest.TestCase):
    def test_bad_input_never_calls_os(self):
        with patch.object(vault, '_api', side_effect=AssertionError('unexpected native call')):
            for bad in ('', 'unknown', synthetic() + '\0', 'ai.ourart.cospark.creator.test.', None):
                with self.assertRaises(RuntimeError):
                    vault.read(bad)
            for bad in (b'', b'x' * 32769, 'test', None):
                with self.assertRaises(RuntimeError):
                    vault.write(synthetic(), bad, replace=False)

    def test_missing_framework_or_denial_is_not_missing_password(self):
        if sys.platform != 'darwin':
            with self.assertRaises(RuntimeError):
                vault.read(synthetic())
        for status in (-25299, -25300, -25293, -25308, -128):
            with self.assertRaises(RuntimeError):
                vault._check(status)


@unittest.skipUnless(sys.platform == 'darwin', 'requires native Security.framework')
class Native(unittest.TestCase):
    def test_keychain_lifecycle(self):
        with isolated_keychain() as path:
            name, other = synthetic(), synthetic()
            self.assertIsNone(vault.read(name))
            with self.assertRaises(RuntimeError):
                vault.write(name, b'update-before-add', replace=True)
            vault.write(name, b'initial\0fixture', replace=False)
            vault.write(other, b'isolated', replace=False)
            with self.assertRaises(RuntimeError):
                vault.write(name, b'duplicate', replace=False)
            child = subprocess.run([sys.executable, '-B', str(Path(__file__).resolve()),
                                    '--child', path, name], timeout=30, check=False)
            self.assertEqual(child.returncode, 0)
            self.assertTrue(vault.read(name) == b'rotated\0fixture')
            vault.remove(name)
            self.assertIsNone(vault.read(name))
            self.assertTrue(vault.read(other) == b'isolated')
            vault.remove(other)

    def test_locked_keychain_fails_closed(self):
        with isolated_keychain():
            name = synthetic()
            vault.write(name, b'fixture', replace=False)
            sec, cf = vault._api()
            handle = C.c_void_p()
            vault._default_chain(sec, C.byref(handle))
            try:
                vault._check(sec.SecKeychainLock(handle))
                with self.assertRaises(RuntimeError):
                    vault.read(name)
                with self.assertRaises(RuntimeError):
                    vault.write(name, b'changed', replace=True)
                with self.assertRaises(RuntimeError):
                    vault.remove(name)
            finally:
                cf.CFRelease(handle)


if __name__ == '__main__':
    if len(sys.argv) == 4 and sys.argv[1] == '--child':
        with isolated_keychain(sys.argv[2]):
            if vault.read(sys.argv[3]) != b'initial\0fixture':
                raise RuntimeError('Cross-process read failed')
            vault.write(sys.argv[3], b'rotated\0fixture', replace=True)
    else:
        unittest.main()
