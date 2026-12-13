"""Store a device record in the user's local, non-synchronizing macOS Keychain.

The caller holds the device lock. The standalone Python CLI has no entitlement
to an app keychain access group. Use the local file-based keychain (Apple TN3137)
and pass its exact reference on every lookup, rather than a global search list.
"""
import ctypes as C
from functools import lru_cache
import re
import sys

_ACCOUNT = b'creator-device-v1'
_NOT_FOUND = -25300
_DUPLICATE = -25299
_MAX = 32768
_P, _N = C.c_void_p, C.c_uint32
_PP, _PN = C.POINTER(_P), C.POINTER(_N)
_FAILURE = '无法使用 macOS 钥匙串，请解锁并允许当前 Python 访问，再重试或使用官网工作室'


def _bind(library, name, result, *args):
    fn = getattr(library, name)
    fn.restype = result
    fn.argtypes = args
    return fn


@lru_cache(maxsize=1)
def _api():
    if sys.platform != 'darwin':
        raise RuntimeError(_FAILURE)
    try:
        sec = C.CDLL('/System/Library/Frameworks/Security.framework/Security')
        cf = C.CDLL('/System/Library/Frameworks/CoreFoundation.framework/CoreFoundation')
        _bind(cf, 'CFRelease', None, _P)
        _bind(sec, 'SecKeychainCopyDefault', C.c_int32, _PP)
        _bind(sec, 'SecKeychainGetStatus', C.c_int32, _P, _PN)
        match = (_P, _N, C.c_char_p, _N, C.c_char_p)
        _bind(sec, 'SecKeychainAddGenericPassword', C.c_int32, *match, _N, _P, _PP)
        _bind(sec, 'SecKeychainFindGenericPassword', C.c_int32, *match, _PN, _PP, _PP)
        _bind(sec, 'SecKeychainItemModifyAttributesAndData', C.c_int32, _P, _P, _N, _P)
        _bind(sec, 'SecKeychainItemFreeContent', C.c_int32, _P, _P)
        _bind(sec, 'SecKeychainItemDelete', C.c_int32, _P)
        return sec, cf
    except (OSError, AttributeError):
        raise RuntimeError(_FAILURE) from None


def _check(status):
    if status == _DUPLICATE:
        raise RuntimeError('已有本机授权，未覆盖')
    if status != 0:
        raise RuntimeError(_FAILURE)


def _default_chain(sec, target):
    _check(sec.SecKeychainCopyDefault(target))


def _operation(service, action, data=None):
    if not isinstance(service, str) or not re.fullmatch(
            r'ai\.ourart\.cospark\.creator(?:\.test\.[0-9a-f]{32})?', service):
        raise RuntimeError('无效的设备授权服务')
    sec, cf = _api()
    chain, item, password = _P(), _P(), _P()
    try:
        _default_chain(sec, C.byref(chain))
        if not chain.value:
            raise RuntimeError(_FAILURE)
        flags = _N()
        _check(sec.SecKeychainGetStatus(chain, C.byref(flags)))
        if not flags.value & 1:  # kSecUnlockStateStatus
            raise RuntimeError('macOS 钥匙串已锁定，请解锁后重试')
        name = service.encode('ascii')
        match = (chain, len(name), name, len(_ACCOUNT), _ACCOUNT)
        if action == 'create':
            _check(sec.SecKeychainAddGenericPassword(*match, len(data), data, None))
            return
        length = _N()
        status = sec.SecKeychainFindGenericPassword(
            *match, C.byref(length), C.byref(password), C.byref(item))
        if status == _NOT_FOUND and action == 'read':
            return None
        _check(status)
        if not item.value or not password.value or not 0 < length.value <= _MAX:
            raise RuntimeError('钥匙串设备授权格式无效')
        if action == 'read':
            return C.string_at(password, length.value)
        if action == 'replace':
            _check(sec.SecKeychainItemModifyAttributesAndData(item, None, len(data), data))
        elif action == 'remove':
            _check(sec.SecKeychainItemDelete(item))
        else:
            raise RuntimeError('无效的钥匙串操作')
    finally:
        if password.value:
            sec.SecKeychainItemFreeContent(None, password)
        if item.value:
            cf.CFRelease(item)
        if chain.value:
            cf.CFRelease(chain)


def read(service: str):
    return _operation(service, 'read')


def write(service: str, data: bytes, *, replace: bool) -> None:
    if not isinstance(data, bytes) or not 0 < len(data) <= _MAX or type(replace) is not bool:
        raise RuntimeError('无效的设备授权记录')
    _operation(service, 'replace' if replace else 'create', data)


def remove(service: str) -> None:
    _operation(service, 'remove')
