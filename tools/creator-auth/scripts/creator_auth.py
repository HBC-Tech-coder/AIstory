"""Device delegation for CoSpark. No browser session data or project credentials."""
import base64
from contextlib import contextmanager
import ctypes
import hashlib
import http.client
import json
import os
from pathlib import Path
import re
import secrets
import ssl
import tempfile
import time
import webbrowser

if os.name == 'posix':
    import creator_posix

HOST = 'ourart.ai'
PREFIX = '/api/market/v1'
VERIFY = 'https://ourart.ai/market/#device'
SCOPES = ('assets:read', 'assets:claim', 'works:read', 'works:publish', 'story:read', 'story:run')
DEFAULT_SCOPES = ('assets:read', 'works:read')
MIB = 1024 ** 2
RENEW_BEFORE_SECONDS = 120


class APIError(RuntimeError):
    def __init__(self, status, code):
        self.status, self.code = status, code
        super().__init__('HTTP %d %s' % (status, code))


class _GrantInactive(APIError):
    """Only the rotation service can confirm a remembered grant is inactive."""


def _expired(exc):
    return exc.status == 401 and exc.code == 'DEVICE_EXPIRED_OR_REVOKED'


def check(ok, message):
    if not ok:
        raise RuntimeError(message)


def _safe_path(path):
    check(isinstance(path, str) and len(path) <= 4096 and path.isascii()
          and re.fullmatch(r'/[!-~]+', path) and '#' not in path and '\\' not in path,
          '无效接口路径')
    parts = path.partition('?')[0][1:].split('/')
    check(all(re.fullmatch(r'[A-Za-z0-9_.~-]+', s) and s not in ('.', '..') for s in parts)
          and parts[:2] != ['aistory', 'worker']
          and parts[0] in {'aistory', 'device', 'catalog', 'claim', 'download', 'submit', 'films'},
          '接口路径超出授权范围')


def _object(data):
    value = json.loads(data.decode('utf-8'))
    check(isinstance(value, dict), '接口未返回 JSON 对象')
    return value


def _file(response, output):
    target = Path(output)
    size = response.getheader('Content-Length')
    limit = 512 * MIB
    if size is not None:
        check(size.isdigit() and 0 < int(size) <= limit, '下载长度缺失或超限')
    check(response.status == 200 and response.getheader('Content-Encoding', 'identity') == 'identity',
          '需要未压缩的完整下载')
    # Exclusive create. Never truncate an existing file, including on failure.
    n, digest = 0, hashlib.sha256()
    stream = target.open('xb')
    try:
        with stream:
            while True:
                chunk = response.read(MIB)
                if not chunk:
                    break
                n += len(chunk)
                check(n <= limit, '下载内容超过 512 MiB')
                digest.update(chunk)
                stream.write(chunk)
            check(n and (size is None or n == int(size)), '下载内容不完整')
    except BaseException:
        target.unlink(missing_ok=True)
        raise
    return {'sha256': digest.hexdigest(), 'bytes': n}


def _exchange(method, path, *, body=None, content_type=None, timeout=120, output=None, token=None):
    _safe_path(path)
    check(method in ('GET', 'POST', 'PUT', 'DELETE', 'PATCH'), '不支持的请求方法')
    headers = {'Accept': '*/*' if output is not None else 'application/json',
               'Accept-Encoding': 'identity', 'Cache-Control': 'no-store'}
    if token is not None:
        check(re.fullmatch(r'[A-Za-z0-9_-]{43}', token), '设备授权格式不正确')
        headers['Authorization'] = 'Bearer ' + token
    sensitive = [token] if token else []
    if isinstance(body, dict):
        if path in ('/device/token', '/device/refresh'):
            sensitive.extend(x for x in body.values() if isinstance(x, str))
        body = json.dumps(body, ensure_ascii=False, allow_nan=False).encode()
        content_type = content_type or 'application/json'
    if body is not None:
        check(isinstance(body, bytes) and method != 'GET', '需要 JSON 对象或原始字节')
        ctype = content_type or 'application/octet-stream'
        check(re.fullmatch(r'[ -~]{1,200}', ctype), '无效的请求类型')
        headers['Content-Type'] = ctype
    # Direct, fixed-origin TLS. http.client neither follows redirects nor keeps cookies.
    conn = http.client.HTTPSConnection(HOST, timeout=timeout, context=ssl.create_default_context())
    try:
        conn.request(method, PREFIX + path, body=body, headers=headers)
        with conn.getresponse() as res:
            if not 200 <= res.status < 300:
                code = 'REQUEST_FAILED'
                if 400 <= res.status < 600:
                    try:
                        reason = _object(res.read(8192)).get('error')
                        if (isinstance(reason, str) and re.fullmatch('[A-Z][A-Z0-9_]{0,79}', reason)
                                and all(x not in reason for x in sensitive)):
                            code = reason
                    except (ValueError, RuntimeError, RecursionError):
                        pass
                raise APIError(res.status, code)
            if output is not None:
                return res.status, _file(res, output)
            if res.status == 204:
                return res.status, {}
            raw = res.read(16*MIB + 1)
            check(len(raw) <= 16*MIB, 'JSON 响应过大')
            if token:
                check(token.encode() not in raw, '接口返回中包含设备凭据')
            return res.status, _object(raw)
    except FileExistsError:
        raise RuntimeError('下载目标已存在，未覆盖') from None
    except (OSError, ValueError, http.client.HTTPException, RecursionError):
        raise RuntimeError('网络请求、数据校验或本机文件操作失败') from None
    finally:
        conn.close()


def _base_vault():
    if os.name != 'nt':
        raise RuntimeError('当前系统缺少支持的安全凭据存储，请使用官网工作室')
    folder = ctypes.create_unicode_buffer(260)
    # CSIDL_LOCAL_APPDATA: resolve from the user's shell, not project environment overrides.
    check(ctypes.windll.shell32.SHGetFolderPathW(None, 0x001c, None, 0, folder) == 0,
          '无法获取用户应用数据目录')
    root = Path(folder.value) / 'OurArt' / 'Creator'
    check(root.is_absolute() and root.resolve() == root, '凭据目录不可重定向')
    root.mkdir(parents=True, exist_ok=True)
    vault = root / 'ourart.ai.device'
    check(not vault.is_symlink() and vault.resolve() == vault, '凭据文件不可重定向')
    return vault


def _remembered():
    # Earlier clients treat an expired access token as a reason to delete the file.
    base = _base_vault()
    dest = base.with_name(base.name + '.remember')
    check(not dest.is_symlink() and dest.resolve() == dest, '凭据文件不可重定向')
    return dest


def _vault():
    old, durable = _base_vault(), _remembered()
    check(not (old.exists() and durable.exists()),
          '同时存在旧版与长期授权，请先在旧版退出，避免混用作者身份')
    return durable if durable.exists() else old


@contextmanager
def _device_lock():
    """Hold the same per-user lock throughout authorization and each rotation."""
    if os.name == 'posix':
        with creator_posix.device_lock():
            yield
        return
    base = _base_vault()
    import msvcrt
    lock = base.with_name(base.name + '.lock')
    check(not lock.is_symlink() and lock.resolve() == lock, '锁文件不可重定向')
    with lock.open('a+b') as f:
        f.seek(0)
        deadline = time.monotonic() + 45
        while True:
            try:
                msvcrt.locking(f.fileno(), msvcrt.LK_NBLCK, 1)
                break
            except OSError:
                check(time.monotonic() < deadline, '本设备正在授权或续期，请稍后再试')
                time.sleep(0.08)
        try:
            yield
        finally:
            msvcrt.locking(f.fileno(), msvcrt.LK_UNLCK, 1)


def _dpapi(data, protect):
    from ctypes import wintypes as w
    class Blob(ctypes.Structure):
        _fields_ = [('size', w.DWORD), ('data', ctypes.c_void_p)]
    buffer = ctypes.create_string_buffer(data)
    src, dst = Blob(len(data), ctypes.addressof(buffer)), Blob()
    fn = (ctypes.windll.crypt32.CryptProtectData if protect
          else ctypes.windll.crypt32.CryptUnprotectData)
    fn.argtypes = [ctypes.POINTER(Blob), ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p,
                   ctypes.c_void_p, w.DWORD, ctypes.POINTER(Blob)]
    fn.restype = w.BOOL
    # CurrentUser only, CRYPTPROTECT_UI_FORBIDDEN, no machine-level fallback.
    check(fn(ctypes.byref(src), None, None, None, None, 1, ctypes.byref(dst)),
          '本机无法加密或读取设备授权')
    try:
        return ctypes.string_at(dst.data, dst.size)
    finally:
        ctypes.memset(dst.data, 0, dst.size)
        ctypes.windll.kernel32.LocalFree(ctypes.c_void_p(dst.data))


def _save(record, *, replace=False):
    if os.name == 'posix':
        creator_posix.write(json.dumps(record).encode('ascii'), replace=replace)
        return
    dest = _remembered() if record.get('persistent') else _base_vault()
    check(not replace or (dest == _vault() and dest.is_file()), '本机设备记录已更改')
    check(replace or not _vault().exists(), '已有本机授权，未覆盖')
    data = _dpapi(json.dumps(record).encode(), True)
    with tempfile.NamedTemporaryFile(dir=dest.parent, delete=False) as file:
        tmp = Path(file.name)
        try:
            file.write(data)
            file.flush()
            os.fsync(file.fileno())
            file.close()
            if replace:
                os.replace(tmp, dest)
            else:
                os.rename(tmp, dest)  # Windows refuses to replace an existing device.
        finally:
            file.close()
            tmp.unlink(missing_ok=True)


def _secret(value):
    return isinstance(value, str) and bool(re.fullmatch(r'[A-Za-z0-9_-]{43}', value))


def _summary(record):
    return dict({key:record[key] for key in ('ownerId', 'deviceId', 'scopes', 'expiresAt')},
                persistent=record.get('persistent', False))


def _identity(result, scopes, expected=None):
    granted = result.get('scopes')
    check(isinstance(granted, list) and granted and all(isinstance(x, str) for x in granted)
          and len(granted) == len(set(granted)) and set(granted) <= set(scopes)
          and re.fullmatch('[0-9a-f]{64}', result.get('ownerId', ''))
          and re.fullmatch('[0-9a-f-]{36}', result.get('deviceId', ''))
          and type(result.get('expiresAt')) is int
          and type(result.get('persistent', False)) is bool, '设备授权身份或范围无效')
    if expected is not None:
        check(all(expected[k] == result[k] for k in ('ownerId','deviceId'))
              and expected.get('persistent', False) == result.get('persistent', False)
              and set(granted) == set(expected['scopes']), '授权身份或权限与本机不一致')
    return _summary(result)


def _validated(result, scopes, expected=None):
    info = _identity(result, scopes, expected)
    check(result['expiresAt'] > time.time() * 1000 and _secret(result.get('accessToken')),
          '设备授权响应无效')
    info['accessToken'] = result['accessToken']
    if info['persistent']:
        check(_secret(result.get('refreshToken')) and result['refreshToken'] != result['accessToken'],
              '缺少有效的设备续期凭据')
        info['refreshToken'] = result['refreshToken']
    else:
        check('refreshToken' not in result, '临时授权不可续期')
    return info


def _remove():
    if os.name == 'posix':
        creator_posix.remove()
    else:
        _vault().unlink()


def _read(*, optional=False):
    if os.name == 'posix':
        data = creator_posix.read()
        if optional and data is None:
            return None
        check(data is not None, '请先运行 author.py login')
        value = _object(data)
    else:
        vault = _vault()
        if optional and not vault.exists():
            return None
        check(vault.is_file() and vault.stat().st_size <= 32768, '请先运行 author.py login')
        value = _object(_dpapi(vault.read_bytes(), False))
        check(value.get('persistent', False) == (vault == _remembered()), '设备授权类型不一致')
    _identity(value, SCOPES)
    check(_secret(value.get('accessToken'))
          and ('rotationId' not in value or _secret(value['rotationId']))
          and (not value.get('persistent') or _secret(value.get('refreshToken'))),
          '设备凭据不完整，请核对授权')
    return value


def _renew(saved, *, force=False):
    """Called under the vault lock. Only the rotation exchange can be resumed."""
    now = time.time() * 1000
    if not saved.get('persistent'):
        check(saved['expiresAt'] > now, '临时授权已过期，请重新登录')
        return saved
    if 'rotationId' not in saved:
        if not force and saved['expiresAt'] > now + RENEW_BEFORE_SECONDS * 1000:
            return saved
        # The server recognizes this exact exchange after a crash or lost response.
        saved = dict(saved, rotationId=secrets.token_urlsafe(32))
        _save(saved, replace=True)
    try:
        status, result = _exchange('POST', '/device/refresh', timeout=25,
                                   body={k:saved[k] for k in ('deviceId','refreshToken','rotationId')})
    except APIError as exc:
        if _expired(exc):
            raise _GrantInactive(exc.status, exc.code) from None
        raise
    check(status == 200, '自动续期暂不可用，保留原授权记录')
    fresh = _validated(result, saved['scopes'], saved)
    check(all(fresh[k] not in (saved['accessToken'],saved['refreshToken'],saved['rotationId'])
              for k in ('accessToken','refreshToken')), '无效的轮换响应')
    _save(fresh, replace=True)
    return fresh


def _load():
    with _device_lock():
        return _renew(_read())


def _mark_expired(saved):
    # A parallel process may have renewed, revoked, or changed the account
    # during a business request. Never alter a replacement credential.
    current = _read(optional=True)
    if current is None:
        return
    if current.get('persistent') and all(current[k] == saved[k]
            for k in ('ownerId','deviceId','accessToken','refreshToken')):
        _save(dict(current, expiresAt=0), replace=True)


class IdentityChanged(RuntimeError):
    """A preflight result no longer belongs to the active device."""


def request(method, path, *, body=None, content_type=None, timeout=120, output=None,
            expected_identity=None):
    """Request an API-relative path. Return a JSON dict or a streamed file receipt."""
    try:
        _safe_path(path)
        check(path.partition('?')[0] not in ('/device/start', '/device/token', '/device/refresh'),
              '使用 login 完成设备授权')
        saved = None if (method, path) == ('GET', '/catalog') else _load()
        if expected_identity is not None and (saved is None or any(
                saved[k] != expected_identity.get(k) for k in ('ownerId', 'deviceId'))):
            raise IdentityChanged('作者或设备已变更，请重新核对作品，未提交')
        try:
            return _exchange(method, path, body=body, content_type=content_type,
                             timeout=timeout, output=output, token=saved['accessToken'] if saved else None)[1]
        except APIError as exc:
            if saved and saved.get('persistent') and _expired(exc):
                with _device_lock():
                    _mark_expired(saved)
            raise
    except (OSError, KeyError, ValueError, TypeError, RecursionError):
        raise RuntimeError('设备授权或请求格式不正确') from None


def _device_operation(saved, revoke=False):
    """Under lock. Retry only identity or explicit revocation on a rejected ticket."""
    ticket = _renew(saved)
    for attempt in range(2):
        try:
            if revoke:
                return _exchange('POST', '/device/revoke', body={}, token=ticket['accessToken'])
            return _exchange('GET', '/device/me', token=ticket['accessToken'])
        except APIError as exc:
            if not ticket.get('persistent') or not _expired(exc):
                raise
            if attempt:
                _mark_expired(ticket)
                raise
            ticket = _renew(ticket, force=True)


def _confirmed_inactive(saved, exc):
    return _expired(exc) and (not saved.get('persistent') or isinstance(exc, _GrantInactive))


def _me(saved):
    _, info = _device_operation(saved)
    return _identity(info, saved['scopes'], saved)


def me():
    with _device_lock():
        return _me(_read())


def revoke():
    with _device_lock():
        return _revoke()


def _revoke():
    saved = _read(optional=True)
    if saved is None:
        return {'status':'no_local_device'}
    if not saved.get('persistent') and saved['expiresAt'] <= time.time() * 1000:
        _remove()
        return {'status':'local_expired', 'deviceId':saved['deviceId']}
    try:
        status, result = _device_operation(saved, revoke=True)
        check(status == 200 and result.get('revoked') is True and result.get('deviceId') == saved['deviceId'],
              '未核实设备已撤销，保留本机记录')
    except APIError as exc:
        if not _confirmed_inactive(saved, exc):
            raise
    _remove()
    return {'status':'revoked_or_inactive', 'deviceId':saved['deviceId']}


def login(device_name, scopes, open_browser, show_code, temporary=False):
    with _device_lock():
        return _login(device_name, scopes, open_browser, show_code, temporary)


def _login(device_name, scopes, open_browser, show_code, temporary):
    saved = _read(optional=True)
    if saved is not None:
        if saved.get('persistent') or saved['expiresAt'] > time.time() * 1000:
            try:
                summary = _me(saved)
            except APIError as exc:
                if not _confirmed_inactive(saved, exc):
                    raise
            else:
                check(not temporary or not summary['persistent'], '已有长期授权，请先撤销后再申请临时授权')
                check(set(scopes) <= set(summary['scopes']), '请先撤销旧授权，再按实际需求选择范围')
                return summary
        _remove()
    check(isinstance(device_name, str) and 1 <= len(device_name.strip()) <= 48
          and device_name.isprintable(), '请输入 1 至 48 个可见字符的设备名称')
    check(scopes and set(scopes) <= set(SCOPES), '无效授权范围')
    verifier = secrets.token_urlsafe(48)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode('ascii')).digest()).rstrip(b'=').decode()
    start = {'deviceName':device_name.strip(), 'scopes':list(dict.fromkeys(scopes)), 'challenge':challenge}
    if not temporary:
        start['rememberCapable'] = True
    _, data = _exchange('POST', '/device/start', body=start)
    check(data.get('verificationUri') == VERIFY and isinstance(data.get('deviceCode'), str)
          and re.fullmatch(r'[A-Za-z0-9_-]{43}', data['deviceCode'])
          and re.fullmatch(r'[A-Z0-9]{4}-[A-Z0-9]{4}', data.get('userCode', '')),
          '设备授权地址或确认码无效')
    deadline = time.monotonic() + min(int(data['expiresIn']), 600)
    interval = max(int(data['interval']), 3)
    show_code(VERIFY, data['userCode'])
    if open_browser:
        webbrowser.open(VERIFY)
    while time.monotonic() + interval < deadline:
        time.sleep(interval)
        try:
            status, result = _exchange('POST', '/device/token', timeout=25,
                                       body={'deviceCode':data['deviceCode'], 'verifier':verifier})
        except APIError as exc:
            if exc.status == 429 and exc.code == 'SLOW_DOWN':
                interval += 5
                continue
            raise
        if status == 202 and result.get('status') == 'pending':
            continue
        check(status == 200 and (not temporary or not result.get('persistent')), '授权类型与申请不一致')
        record = _validated(result, scopes)
        try:
            _save(record)
        except (OSError, RuntimeError):
            try:
                _exchange('POST', '/device/revoke', body={}, token=result['accessToken'])
            except RuntimeError:
                pass
            raise RuntimeError('本机保存失败，请到作者工作室核对设备并撤销残留授权') from None
        return _summary(record)
    raise RuntimeError('设备确认已超时，请重新申请')
