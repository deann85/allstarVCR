#!/usr/bin/env python3
"""
Settings -> Terminal: one web terminal session, like logging in at the node's own keyboard.

Started by systemd as root for each connection to /run/allstarvcr-term.sock (allstarvcr-term.socket,
Accept=yes, only the dashboard's user may connect), outside the dashboard's sandbox. It runs the
system's own /bin/login on a pseudo-terminal, so the Linux account's own password is asked for (and
logged in the auth log like any login); after that it is that user's normal shell, sudo included.

The socket is stdin/stdout. Dashboard -> here: frames of 1 type byte + 2-byte big-endian length +
payload: first b'u' "USER ROWS COLS ADDRESS", then b'd' keystrokes and b's' "ROWS COLS" resizes.
Here -> dashboard: the terminal's raw output. Python standard library only.
"""
import fcntl
import os
import pty
import pwd
import re
import select
import signal
import struct
import sys
import termios
import time

USER_RE = re.compile(r'[a-z_][a-z0-9_.-]{0,31}')
ADDR_RE = re.compile(r'[0-9A-Fa-f:.]{1,64}')
LOGIN = next((p for p in ('/bin/login', '/usr/bin/login') if os.path.exists(p)), None)


def size(fd, rows, cols):
    rows = max(5, min(500, rows))
    cols = max(20, min(500, cols))
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))


def frames(buf):
    out = []
    while len(buf) >= 3:
        n = struct.unpack('>H', buf[1:3])[0]
        if len(buf) < 3 + n:
            break
        out.append((buf[0:1], buf[3:3 + n]))
        buf = buf[3 + n:]
    return out, buf


def say(text):
    os.write(1, text.encode() + b'\r\n')


def login_user(name):
    """The account, if it is one people log in to (a real shell; not a system account)."""
    try:
        pw = pwd.getpwnam(name)
    except KeyError:
        return None, f'There is no user "{name}" on this computer.'
    if not pw.pw_shell or pw.pw_shell.endswith(('nologin', '/false')) or (pw.pw_uid < 1000 and pw.pw_uid != 0) or pw.pw_uid == 65534:
        return None, f'"{name}" is a system account; log in as the account you use for this node.'
    return pw, ''


def main():
    if os.geteuid() != 0 or not LOGIN:
        say('The terminal helper must run as root (allstarvcr-term.socket) and needs /bin/login.')
        return 1
    # The first frame says who to log in as.
    buf, first, rest = b'', None, []
    deadline = time.time() + 10
    while first is None:
        r, _, _ = select.select([0], [], [], max(0, deadline - time.time()))
        if not r:
            return 1
        data = os.read(0, 4096)
        if not data:
            return 0
        buf += data
        got, buf = frames(buf)
        if got:
            first, rest = got[0], got[1:]
    parts = first[1].decode('utf-8', 'replace').split()
    if first[0] != b'u' or len(parts) != 4 or not USER_RE.fullmatch(parts[0]) or not ADDR_RE.fullmatch(parts[3]):
        say('Bad request.')
        return 1
    user, rows, cols, addr = parts[0], int(parts[1]) if parts[1].isdigit() else 24, int(parts[2]) if parts[2].isdigit() else 80, parts[3]
    pw, why = login_user(user)
    if not pw:
        say(why)
        return 1

    pid, fd = pty.fork()
    if pid == 0:
        env = {'TERM': 'xterm-256color', 'LANG': os.environ.get('LANG', 'C.UTF-8')}
        # -h: the browser's address, in the auth log and "who", as for an SSH login.
        os.execve(LOGIN, ['login', '-h', addr, user], env)

    size(fd, rows, cols)
    pending = rest
    try:
        while True:
            for t, payload in pending:
                if t == b'd':
                    os.write(fd, payload)
                elif t == b's':
                    m = re.fullmatch(rb'(\d+) (\d+)', payload.strip())
                    if m:
                        size(fd, int(m[1]), int(m[2]))  # the kernel tells the shell (SIGWINCH)
            pending = []
            r, _, _ = select.select([fd, 0], [], [])
            if fd in r:
                try:
                    data = os.read(fd, 65536)
                except OSError:
                    break  # the session ended
                if not data:
                    break
                os.write(1, data)
            if 0 in r:
                data = os.read(0, 65536)
                if not data:
                    break  # the browser closed the terminal
                buf += data
                pending, buf = frames(buf)
    except (BrokenPipeError, ConnectionResetError):
        pass
    finally:
        # Closing our side hangs up the terminal: the shell and anything it started get SIGHUP.
        os.close(fd)
        for _ in range(30):
            try:
                if os.waitpid(pid, os.WNOHANG)[0]:
                    break
            except ChildProcessError:
                break
            time.sleep(0.1)
        else:
            try:
                os.kill(pid, signal.SIGKILL)
                os.waitpid(pid, 0)
            except (ProcessLookupError, ChildProcessError):
                pass
    return 0


if __name__ == '__main__':
    sys.exit(main())
