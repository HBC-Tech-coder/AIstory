"""User lock integration on a disposable runner, never with a production record."""
import os
from pathlib import Path
import pwd
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
import creator_posix as p


class UserLock(unittest.TestCase):
    def test_lock_real_account_private_and_empty(self):
        self.assertEqual(os.getenv('GITHUB_ACTIONS'), 'true')
        base = Path(pwd.getpwuid(os.getuid()).pw_dir) / '.ourart-creator'
        with p.device_lock():
            lock = base / 'device.lock'
            self.assertEqual(lock.stat().st_size, 0)
            self.assertEqual(lock.stat().st_mode & 0o077, 0)
            self.assertEqual(base.stat().st_mode & 0o077, 0)

    def test_refuse_redirect_or_loose_mode(self):
        with tempfile.TemporaryDirectory() as folder, patch.object(
                pwd, 'getpwuid', return_value=SimpleNamespace(pw_dir=str(Path(folder).resolve()))):
            root = Path(folder)
            target = root / 'sample'
            target.write_bytes(b'sample')
            vault = root / '.ourart-creator'
            vault.symlink_to(root)
            with self.assertRaises(RuntimeError), p.device_lock():
                self.fail('unsafe lock accepted')
            vault.unlink()
            vault.mkdir(mode=0o700)
            path = vault / 'device.lock'
            path.symlink_to(target)
            with self.assertRaises(RuntimeError), p.device_lock():
                self.fail('lock symlink accepted')
            self.assertEqual(target.read_bytes(), b'sample')
            path.unlink()
            vault.chmod(0o755)
            with self.assertRaises(RuntimeError), p.device_lock():
                self.fail('public directory accepted')


if __name__ == '__main__':
    unittest.main()
