"""Linux device storage. A single binary secret in the unlocked default collection.

The CLI holds its per-user lock around the full read/refresh/write sequence.
No shell, files, environment variables or external commands carry the secret.
"""
from contextlib import ExitStack, contextmanager
import ctypes as C
from functools import lru_cache
import re
import sys
import threading
from typing import Optional


_ERROR = '无法访问 Linux Secret Service，请检查登录会话和默认密钥环，或使用官网工作室'
_LOCKED = '请先解锁 Linux 默认密钥环，再重试'
_MAX_BYTES = 32768
_SERVICE_OPEN_SESSION = 2
_SEARCH_ALL = 2


class _List(C.Structure):
    _fields_ = [('data', C.c_void_p), ('next', C.c_void_p), ('prev', C.c_void_p)]


@lru_cache(maxsize=1)
def _api():
    if sys.platform != 'linux':
        raise RuntimeError(_ERROR)
    pointer, integer, string = C.c_void_p, C.c_int, C.c_char_p
    sync = (pointer, C.POINTER(pointer))  # GCancellable*, GError**
    try:
        # The GLib/GObject/GIO symbols are dependencies of libsecret.
        lib = C.CDLL('libsecret-1.so.0')

        def bind(name, result, *args):
            fn = getattr(lib, name)
            fn.argtypes, fn.restype = args, result

        bind('g_object_unref', None, pointer)
        bind('g_error_free', None, pointer)
        bind('g_cancellable_new', pointer)
        bind('g_cancellable_cancel', None, pointer)
        bind('g_hash_table_new', pointer, pointer, pointer)
        bind('g_hash_table_insert', integer, pointer, string, string)
        bind('g_hash_table_unref', None, pointer)
        bind('g_list_free_full', None, pointer, pointer)
        bind('secret_service_get_sync', pointer, integer, *sync)
        bind('secret_collection_for_alias_sync', pointer, pointer, string, integer, *sync)
        bind('secret_collection_get_locked', integer, pointer)
        bind('secret_collection_search_sync', C.POINTER(_List), pointer, pointer, pointer, integer, *sync)
        bind('secret_item_get_locked', integer, pointer)
        bind('secret_item_load_secret_sync', integer, pointer, *sync)
        bind('secret_item_get_secret', pointer, pointer)
        bind('secret_item_create_sync', pointer, pointer, pointer, pointer, string, pointer, integer, *sync)
        bind('secret_item_set_secret_sync', integer, pointer, pointer, *sync)
        bind('secret_item_delete_sync', integer, pointer, *sync)
        bind('secret_value_new', pointer, string, C.c_ssize_t, string)
        bind('secret_value_get', pointer, pointer, C.POINTER(C.c_size_t))
        bind('secret_value_unref', None, pointer)
        return lib
    except (OSError, AttributeError):
        raise RuntimeError('请安装 libsecret-1 和支持 Secret Service 的桌面密钥环，或使用官网工作室') from None


def _require(result):
    if not result:
        raise RuntimeError(_ERROR)
    return result


def _call(lib, cancel, fn, *args):
    error = C.c_void_p()
    result = fn(*args, cancel, C.byref(error))
    if error:
        # Do not propagate provider diagnostics. Never interpret an error as absence.
        lib.g_error_free(error)
        raise RuntimeError(_ERROR)
    return result


@contextmanager
def _entry(service):
    if not isinstance(service, str) or not re.fullmatch(
            r'ai\.ourart\.cospark\.creator(?:\.test\.[0-9a-f]{32})?', service):
        raise RuntimeError('无效的设备授权标识')
    lib = _api()
    with ExitStack() as cleanup:
        cancel = _require(lib.g_cancellable_new())
        cleanup.callback(lib.g_object_unref, cancel)
        timer = threading.Timer(20, lib.g_cancellable_cancel, (cancel,))
        timer.daemon = True
        timer.start()
        cleanup.callback(timer.join)
        cleanup.callback(timer.cancel)

        def call(fn, *args):
            return _call(lib, cancel, fn, *args)

        bus = _require(call(lib.secret_service_get_sync, _SERVICE_OPEN_SESSION))
        cleanup.callback(lib.g_object_unref, bus)
        collection = _require(call(lib.secret_collection_for_alias_sync, bus, b'default', 0))
        cleanup.callback(lib.g_object_unref, collection)
        if lib.secret_collection_get_locked(collection):
            raise RuntimeError(_LOCKED)

        attrs = _require(lib.g_hash_table_new(lib.g_str_hash, lib.g_str_equal))
        cleanup.callback(lib.g_hash_table_unref, attrs)
        # The hash table borrows these byte strings through the final native call.
        fields = ((b'service', service.encode('ascii')), (b'account', b'creator-device-v1'))
        for k, v in fields:
            lib.g_hash_table_insert(attrs, k, v)
        matches = call(lib.secret_collection_search_sync, collection, None, attrs, _SEARCH_ALL)
        item = None
        if matches:
            cleanup.callback(lib.g_list_free_full, matches, lib.g_object_unref)
            if matches.contents.next:
                raise RuntimeError('密钥环存在重复的创作者授权，未更改任何条目')
            item = _require(matches.contents.data)
            if lib.secret_item_get_locked(item):
                raise RuntimeError(_LOCKED)
        yield lib, call, collection, attrs, item


def read(service: str) -> Optional[bytes]:
    with _entry(service) as (lib, call, _, _, item):
        if item is None:
            return None
        _require(call(lib.secret_item_load_secret_sync, item))
        value = _require(lib.secret_item_get_secret(item))
        try:
            length = C.c_size_t()
            raw = _require(lib.secret_value_get(value, C.byref(length)))
            if not 0 < length.value <= _MAX_BYTES:
                raise RuntimeError('密钥环中的设备记录不完整')
            return C.string_at(raw, length.value)
        finally:
            lib.secret_value_unref(value)


def write(service: str, data: bytes, *, replace: bool) -> None:
    if type(replace) is not bool or not isinstance(data, bytes) or not 0 < len(data) <= _MAX_BYTES:
        raise RuntimeError('无效的设备记录')
    with _entry(service) as (lib, call, collection, attrs, item):
        if replace != (item is not None):
            raise RuntimeError('本机设备记录已更改，未覆盖')
        value = _require(lib.secret_value_new(data, len(data), b'application/octet-stream'))
        try:
            if replace:
                _require(call(lib.secret_item_set_secret_sync, item, value))
            else:
                created = _require(call(lib.secret_item_create_sync, collection, None, attrs,
                                        b'OurArt CoSpark Creator', value, 0))
                lib.g_object_unref(created)
        finally:
            lib.secret_value_unref(value)


def remove(service: str) -> None:
    with _entry(service) as (lib, call, _, _, item):
        if item is not None:
            _require(call(lib.secret_item_delete_sync, item))
