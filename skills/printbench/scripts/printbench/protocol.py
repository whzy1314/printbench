"""Management protocol constants and protected token files shared by client and server."""
from contextlib import contextmanager
import os
import re
import stat

from .common import child_directory, directory

MANAGEMENT_ROOT = '/manage/v1/'
PREFIX = MANAGEMENT_ROOT + 'projects/'
TOKEN = re.compile(rb'[a-f0-9]{64}\n?')
MAX_ARTIFACT_BYTES = 64 * 1024 * 1024


@contextmanager
def protected_file(path, *, projection=False):
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK

    @contextmanager
    def checked(fd, name):
        with os.fdopen(os.open(name, flags, dir_fd=fd), 'rb') as stream:
            info = os.fstat(stream.fileno())
            mode = stat.S_IMODE(info.st_mode)
            own = info.st_uid == os.geteuid() and mode in (0o400, 0o600)
            kube = projection and info.st_uid == 0 and info.st_gid == os.getegid() and mode == 0o440
            if not stat.S_ISREG(info.st_mode) or not (own or kube):
                raise OSError('Expected a protected regular file')
            yield stream

    with directory(path.parent) as parent:
        name = path.name
        # Native Secret volumes use <key> -> ..data/<key>, not a subPath mount.
        if projection and stat.S_ISLNK(os.stat(name, dir_fd=parent, follow_symlinks=False).st_mode):
            if os.readlink(name, dir_fd=parent) != f'..data/{name}':
                raise OSError('Invalid credential projection')
            version = os.readlink('..data', dir_fd=parent)
            if not re.fullmatch(r'\.\.[0-9][0-9_.-]{1,100}', version):
                raise OSError('Invalid credential projection')
            with child_directory(parent, version) as projected:
                with checked(projected, name) as stream:
                    yield stream
        else:
            with checked(parent, name) as stream:
                yield stream


def read_token(path, *, projection=False):
    with protected_file(path, projection=projection) as stream:
        token = stream.read(66)
    if not TOKEN.fullmatch(token):
        raise OSError('Invalid credential format')
    return token.rstrip(b'\n').decode('ascii')
