"""Exercise the installed-CLI authorization path in clean processes with no HTTP.

macOS uses a disposable Keychain. On Linux run inside a private dbus-run-session
with an unlocked, disposable default collection and CREATOR_TEST_SECRET_SERVICE=1.
"""
import base64
from contextlib import nullcontext
import hashlib
import multiprocessing
import os
from pathlib import Path
import sys
import tempfile
import time
from types import SimpleNamespace
import unittest
from unittest.mock import patch
import uuid

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE.parent / 'scripts'), str(HERE)]
PREFIX = 'ai.ourart.cospark.creator.test.'
MAC = sys.platform == 'darwin'
LINUX = (sys.platform.startswith('linux')
         and os.environ.get('CREATOR_TEST_SECRET_SERVICE') == '1'
         and bool(os.environ.get('DBUS_SESSION_BUS_ADDRESS')))


def keychain(path=None):
    if MAC:
        from test_macos_backend import isolated_keychain
        return isolated_keychain(path)
    if not LINUX or path is not None:
        raise RuntimeError('Expected an isolated Secret Service test session')
    return nullcontext()


def check(ok):
    if not ok:
        raise AssertionError('Unexpected device operation')


def digest(text):
    return base64.urlsafe_b64encode(hashlib.sha256(text.encode('ascii')).digest()).rstrip(b'=').decode()


def exercise(service, action):
    import creator_auth as auth
    import creator_posix as vault
    check(auth.creator_posix is vault and vault.SERVICE == service)
    started = 1800000000
    delayed = action not in ('login', 'temporary')
    persistent = action not in ('temporary', 'expired')
    now = started + (3700 if delayed else 0)
    identity = dict(ownerId=hashlib.sha256(service.encode()).hexdigest(),
                    deviceId=str(uuid.UUID(hex=service[len(PREFIX):])),
                    scopes=['story:read'], persistent=persistent, expiresAt=(now+900)*1000)
    calls = []
    approvals = []
    challenge = None

    def issue(at):
        record = dict(identity, accessToken=digest(service+'A'+str(at)))
        if persistent:
            record['refreshToken'] = digest(service+'R'+str(at))
        return record

    def approve(uri, code):
        check(uri == auth.VERIFY and code == 'TEST-2222' and not approvals)
        approvals.append(True)

    def exchange(method, route, *, body=None, token=None, **unused):
        nonlocal challenge
        calls.append(route)
        check(method == ('GET' if route == '/device/me' else 'POST'))
        if route == '/device/start':
            check(not delayed and body.get('rememberCapable', False) is persistent)
            check(body['scopes'] == identity['scopes'])
            challenge = body['challenge']
            return 200, dict(deviceCode=digest(service), userCode='TEST-2222',
                             verificationUri=auth.VERIFY, expiresIn=600, interval=3)
        if route == '/device/token':
            check(approvals and body['deviceCode'] == digest(service))
            check(digest(body['verifier']) == challenge)
            return 200, issue(started)
        if route == '/device/refresh':
            check(action == 'parallel' and body['deviceId'] == identity['deviceId'])
            check(body['refreshToken'] == issue(started)['refreshToken'])
            check(auth._secret(body['rotationId']))
            # Widen the race window while creator_posix owns the actual advisory lock.
            time.sleep(0.35)
            return 200, issue(now)
        check(token == issue(now)['accessToken'])
        if route == '/device/me':
            return 200, identity
        check(route == '/device/revoke' and action == 'revoke')
        return 200, dict(revoked=True, deviceId=identity['deviceId'])

    clock = SimpleNamespace(time=lambda: now, monotonic=time.monotonic, sleep=lambda _: None)
    with patch.object(auth, 'time', clock), patch.object(auth, '_exchange', exchange), \
            patch.object(auth.http.client, 'HTTPSConnection', side_effect=AssertionError('no HTTP')):
        if action in ('login', 'temporary', 'reuse'):
            result = auth.login('Fixture', identity['scopes'], False, approve, temporary=not persistent)
            check(result == identity and len(approvals) == int(not delayed))
        elif action in ('parallel', 'reload'):
            check(auth.me() == identity)
        elif action == 'revoke':
            check(auth.revoke()['status'] == 'revoked_or_inactive')
            check(vault.read() is None)
        elif action in ('empty', 'expired'):
            try:
                auth.me()
            except RuntimeError:
                check(not calls)
            else:
                raise AssertionError('Unexpected access')
            if action == 'expired':
                check(auth.revoke()['status'] == 'local_expired')
            check(vault.read() is None)
        else:
            raise AssertionError('Unknown test action')
    return calls


def child(pipe, service, path, root, action):
    import creator_posix as vault
    import pwd
    try:
        check(service.startswith(PREFIX) and uuid.UUID(hex=service[len(PREFIX):]).hex == service[len(PREFIX):])
        with keychain(path), patch.object(vault, 'SERVICE', service), \
                patch.object(pwd, 'getpwuid', return_value=SimpleNamespace(pw_dir=root)):
            pipe.send('ready')
            check(pipe.poll(35) and pipe.recv() == 'begin')
            calls = exercise(service, action)
        pipe.send(calls)
    except Exception as error:
        # Do not print secrets, exception bodies or returned records in CI.
        tb = error.__traceback__
        frames = []
        while tb:
            frames.append((Path(tb.tb_frame.f_code.co_filename).name, tb.tb_lineno))
            tb = tb.tb_next
        pipe.send((type(error).__name__, frames))
    finally:
        pipe.close()


@unittest.skipUnless(MAC or LINUX, 'Requires disposable macOS Keychain or isolated Linux Secret Service')
class NativeProcesses(unittest.TestCase):
    def run_group(self, action, size=1):
        context = multiprocessing.get_context('spawn')
        pipes, children = [], []
        try:
            for _ in range(size):
                reader, writer = context.Pipe()
                pipes.append(reader)
                proc = context.Process(target=child, args=(writer, self.service, self.path, self.root, action))
                proc.start()
                children.append(proc)
                writer.close()
            for pipe in pipes:
                self.assertTrue(pipe.poll(30), 'Worker did not start')
                self.assertEqual(pipe.recv(), 'ready')
            for pipe in pipes:
                pipe.send('begin')
            results = []
            for pipe in pipes:
                self.assertTrue(pipe.poll(60), 'Worker timed out')
                result = pipe.recv()
                self.assertIsInstance(result, list, (action, result))
                results.extend(result)
            for proc in children:
                proc.join(10)
                self.assertEqual(proc.exitcode, 0)
            return results
        finally:
            for pipe in pipes:
                pipe.close()
            for proc in children:
                if proc.is_alive():
                    proc.terminate()
                    proc.join(5)

    def test_persistent_race_logout_and_temporary_expiry(self):
        import creator_posix as vault
        self.service = PREFIX + uuid.uuid4().hex
        with tempfile.TemporaryDirectory() as directory, keychain() as self.path, \
                patch.object(vault, 'SERVICE', self.service):
            self.root = str(Path(directory).resolve())
            self.assertIsNone(vault.read())
            try:
                self.assertEqual(self.run_group('login'), ['/device/start', '/device/token'])
                self.assertCountEqual(self.run_group('parallel', 2), ['/device/refresh', '/device/me', '/device/me'])
                self.assertEqual(self.run_group('reload'), ['/device/me'])
                self.assertEqual(self.run_group('reuse'), ['/device/me'])
                self.assertEqual(self.run_group('revoke'), ['/device/revoke'])
                self.assertEqual(self.run_group('empty'), [])
                self.assertEqual(self.run_group('temporary'), ['/device/start', '/device/token'])
                self.assertEqual(self.run_group('expired'), [])
                files = [f for f in Path(self.root).rglob('*') if f.is_file()]
                self.assertEqual(len(files), 1)
                self.assertEqual(files[0].name, 'device.lock')
                self.assertEqual(files[0].stat().st_size, 0)
            finally:
                if vault.read() is not None:
                    vault.remove()


if __name__ == '__main__':
    unittest.main()
