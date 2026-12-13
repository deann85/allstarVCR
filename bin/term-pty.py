#!/usr/bin/env python3
"""
Settings -> Terminal: runs "su -l USER" on a pseudo-terminal for the dashboard's web terminal.

allstarVCR runs as the asterisk user, so the shell is only ever reached with that Linux account's
own password (su asks for it); after that it is that user's normal shell, sudo included.

  term-pty.py USER ROWS COLS
stdin/stdout: the terminal's bytes. fd 3: resize lines "ROWS COLS\n" from the dashboard.
Python standard library only. Exits when the shell does or when the dashboard closes stdin.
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


def size(fd, rows, cols):
    rows = max(5, min(500, rows))
    cols = max(20, min(500, cols))
    fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', rows, cols, 0, 0))


def main():
    if len(sys.argv) != 4 or not re.fullmatch(r'[a-z_][a-z0-9_.-]{0,31}', sys.argv[1]):
        sys.stderr.write('usage: term-pty.py USER ROWS COLS\n')
        return 2
    user = sys.argv[1]
    try:
        pw = pwd.getpwnam(user)
    except KeyError:
        sys.stdout.write(f'There is no user "{user}" on this computer.\r\n')
        return 1
    if pw.pw_shell.endswith(('nologin', '/false')) or not pw.pw_shell:
        sys.stdout.write(f'"{user}" is a system account without a login shell.\r\n')
        return 1

    pid, fd = pty.fork()
    if pid == 0:
        env = {'TERM': 'xterm-256color', 'LANG': os.environ.get('LANG', 'C.UTF-8'), 'PATH': '/usr/sbin:/usr/bin:/sbin:/bin'}
        os.execvpe('su', ['su', '-l', user], env)

    size(fd, int(sys.argv[2] or 24), int(sys.argv[3] or 80))
    ctl = 3 if os.path.exists('/proc/self/fd/3') else None
    stdin, stdout = sys.stdin.fileno(), sys.stdout.fileno()
    ctl_buf = b''
    watch = [fd, stdin] + ([ctl] if ctl is not None else [])
    try:
        while True:
            r, _, _ = select.select(watch, [], [])
            if fd in r:
                try:
                    data = os.read(fd, 65536)
                except OSError:
                    break  # shell ended
                if not data:
                    break
                os.write(stdout, data)
            if stdin in r:
                data = os.read(stdin, 65536)
                if not data:
                    break  # dashboard closed the terminal
                os.write(fd, data)
            if ctl is not None and ctl in r:
                data = os.read(ctl, 4096)
                if not data:
                    watch.remove(ctl)
                    ctl = None
                    continue
                ctl_buf += data
                while b'\n' in ctl_buf:
                    line, ctl_buf = ctl_buf.split(b'\n', 1)
                    m = re.fullmatch(rb'(\d+) (\d+)', line.strip())
                    if m:
                        size(fd, int(m[1]), int(m[2]))  # the kernel tells the shell (SIGWINCH)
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
