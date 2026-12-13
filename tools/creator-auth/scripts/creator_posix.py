"""Native per-user Creator device storage. The only file here is an empty lock."""
from contextlib import contextmanager
import os
import stat
import sys
import time

SERVICE = 'ai.ourart.cospark.creator'
_LOCK_ERROR = '无法安全锁定本机授权，请检查用户主目录权限。也可以使用官网工作室。'


def _backend():
    if sys.platform == 'darwin':
        import creator_macos as backend
    elif sys.platform.startswith('linux'):
        import creator_linux as backend
    else:
        raise RuntimeError('当前系统缺少支持的凭据存储，请使用官网工作室')
    return backend


def read():
    data = _backend().read(SERVICE)
    if data is not None and (not isinstance(data, bytes) or not 0 < len(data) <= 32768):
        raise RuntimeError('本机设备记录不完整，请检查系统钥匙串')
    return data


def write(data, *, replace):
    if not isinstance(data, bytes) or not 0 < len(data) <= 32768:
        raise RuntimeError('无法保存本机设备记录')
    _backend().write(SERVICE, data, replace=replace)


def remove():
    _backend().remove(SERVICE)


def _check(fd, kind, uid, mask):
    info = os.fstat(fd)
    if (not kind(info.st_mode) or info.st_uid != uid or (info.st_mode & mask)
            or (kind is stat.S_ISREG and (info.st_nlink != 1 or info.st_size != 0))):
        raise RuntimeError(_LOCK_ERROR)


def _open_lock():
    import pwd
    uid = os.getuid()
    if uid != os.geteuid() or os.getegid() != os.getgid():
        raise RuntimeError(_LOCK_ERROR)
    # Use the OS account home. Never let projects select a separate lock via HOME or cwd.
    home = pwd.getpwuid(uid).pw_dir
    if not os.path.isabs(home):
        raise RuntimeError(_LOCK_ERROR)
    directory = os.O_DIRECTORY | os.O_NOFOLLOW | os.O_RDONLY
    parent = os.open(home, directory)
    try:
        _check(parent, stat.S_ISDIR, uid, 0o022)
        name = '.ourart-creator'
        try:
            os.mkdir(name, 0o700, dir_fd=parent)
        except FileExistsError:
            pass
        folder = os.open(name, directory, dir_fd=parent)
        try:
            _check(folder, stat.S_ISDIR, uid, 0o077)
            return os.open('device.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK,
                           0o600, dir_fd=folder)
        finally:
            os.close(folder)
    finally:
        os.close(parent)


@contextmanager
def device_lock():
    """Serialize process-local clients sharing the native credential across projects."""
    import fcntl
    fd = None
    try:
        try:
            fd = _open_lock()
            _check(fd, stat.S_ISREG, os.getuid(), 0o077)
            until = time.monotonic() + 45
            while True:
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                    break
                except BlockingIOError:
                    if time.monotonic() >= until:
                        raise RuntimeError('本设备正在授权或续期，请稍后再试')
                    time.sleep(0.08)
        except (OSError, KeyError, AttributeError):
            raise RuntimeError(_LOCK_ERROR) from None
        yield
    finally:
        if fd is not None:
            os.close(fd)
