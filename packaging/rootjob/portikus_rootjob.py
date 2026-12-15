"""The request queue every root job shares (SPEC.md section 24).

The API writes request-<id>.json into a job's directory and a path unit starts the job as root.
Each job lists the names, takes one at a time, and removes every name it takes, whatever it is,
because the path unit's glob matches any type and would start the job again at once.
Installed beside the jobs in /usr/lib/portikus, which import it from there.
"""

import fcntl
import json
import os
import pwd
import re
import shutil
import stat
import sys
import time

API_USER = "portikus"
REQUEST_NAME_RE = re.compile(r"request-(.*)\.json", re.ASCII | re.DOTALL)
UUID_RE = re.compile(r"[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}", re.ASCII)


def no_duplicates(pairs):
    """json.loads's object_pairs_hook: a repeated key is refused, never silently last-wins."""
    out = {}
    for key, value in pairs:
        if key in out:
            raise ValueError("duplicate key")
        out[key] = value
    return out


def api_uid():
    """Whose request files are read: the API's account as root (none if it is missing), else the current user."""
    if os.geteuid() != 0:
        return os.geteuid()
    try:
        return pwd.getpwnam(API_USER).pw_uid
    except KeyError:
        return None


# ---- Files inside a directory descriptor, never through a link ----

def write_all(fd, data):
    """Write every byte of data to fd. os.write may take only part of it, as a nearly full disk does."""
    view = memoryview(data)
    while view:
        written = os.write(fd, view)
        if written <= 0:
            raise OSError("write made no progress")
        view = view[written:]


def write_at(dir_fd, name, data, mode, uid, gid, own):
    """Write name inside dir_fd atomically (temporary file, then rename), never following a link."""
    temp = f".{name}.tmp"
    try:
        os.unlink(temp, dir_fd=dir_fd)
    except FileNotFoundError:
        pass
    fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, mode, dir_fd=dir_fd)
    try:
        if own:
            os.fchown(fd, uid, gid)
        os.fchmod(fd, mode)
        write_all(fd, data.encode() if isinstance(data, str) else data)
        os.fsync(fd)
    finally:
        os.close(fd)
    os.rename(temp, name, src_dir_fd=dir_fd, dst_dir_fd=dir_fd)


def read_at(dir_fd, name, limit):
    """A regular file's bytes inside dir_fd, or None for anything else, a link included."""
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=dir_fd)
    except OSError:
        return None
    try:
        if not stat.S_ISREG(os.fstat(fd).st_mode):
            return None
        data = os.read(fd, limit + 1)
        return data if len(data) <= limit else None
    finally:
        os.close(fd)


def remove_at(dir_fd, name):
    """Remove name inside dir_fd, a directory with all it holds, without following a link."""
    try:
        st = os.stat(name, dir_fd=dir_fd, follow_symlinks=False)
    except FileNotFoundError:
        return
    if stat.S_ISDIR(st.st_mode):
        shutil.rmtree(name, dir_fd=dir_fd)
    else:
        os.unlink(name, dir_fd=dir_fd)


# ---- The queue ----

def pending(jobs_fd):
    """Every request name, whatever its type, as (modification time, name), oldest first."""
    names = []
    for name in os.listdir(jobs_fd):
        if REQUEST_NAME_RE.fullmatch(name):
            try:
                st = os.stat(name, dir_fd=jobs_fd, follow_symlinks=False)
            except FileNotFoundError:
                continue
            names.append((st.st_mtime_ns, name))
    return sorted(names)


def take(jobs_fd, name, limit, uid):
    """Read one request and remove its name. Returns (the id in the name, the bytes or None).

    Only a regular file that uid owns, with a single link, is read, and at most limit + 1 bytes
    of it, so the caller can tell an oversized one. Anything else is removed unread. A request
    whose file cannot be removed is returned as None, so it is acted on only once its file is gone.
    """
    raw = None
    try:
        fd = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=jobs_fd)
        try:
            st = os.fstat(fd)
            if stat.S_ISREG(st.st_mode) and st.st_uid == uid and st.st_nlink == 1:
                raw = os.read(fd, limit + 1)
        finally:
            os.close(fd)
    except OSError:
        pass
    # A request may hold secrets, so it leaves the directory before anything reads what it says.
    try:
        remove_at(jobs_fd, name)
    except OSError:
        # The file name only: the request may hold secrets.
        print(f"portikus: could not remove {name}; the request is dropped", file=sys.stderr)
        raw = None
    return REQUEST_NAME_RE.fullmatch(name).group(1), raw


def drain(jobs_fd, handle):
    """Call handle(name) once for each request, oldest first, until none is waiting.

    A name is handled once, so one the job cannot remove cannot loop.
    """
    taken = set()
    while True:
        names = [name for _, name in pending(jobs_fd) if name not in taken]
        if not names:
            return
        for name in names:
            taken.add(name)
            handle(name)


def run_one_at_a_time(jobs_fd, refuse, run):
    """Run the oldest request; refuse(name) every request that waited while one ran.

    run(name) returns whether a job ran. A name is handled once, so one the job cannot remove cannot loop.
    """
    last_finish = 0
    taken = set()
    while True:
        waiting = [(mtime, name) for mtime, name in pending(jobs_fd) if name not in taken]
        if not waiting:
            return
        # Anything written before the last job finished arrived while one ran.
        for mtime, name in waiting:
            if mtime < last_finish:
                taken.add(name)
                refuse(name)
        fresh = [name for mtime, name in waiting if mtime >= last_finish]
        if not fresh:
            continue
        # The next pass refuses the rest, which waited while this one ran.
        taken.add(fresh[0])
        if run(fresh[0]):
            last_finish = time.time_ns()


def locked(path, blocking):
    """An exclusive lock's descriptor, or None when another job holds it and blocking is False."""
    fd = os.open(path, os.O_RDWR | os.O_CREAT, 0o600)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX | (0 if blocking else fcntl.LOCK_NB))
    except BlockingIOError:
        os.close(fd)
        return None
    return fd


# ---- Job directories, <id>/ beside the requests ----

def job_directories(jobs_fd):
    """The job directories this process's user owns, as (modification time, name); a planted one is skipped."""
    jobs = []
    for name in os.listdir(jobs_fd):
        if not UUID_RE.fullmatch(name):
            continue
        try:
            st = os.stat(name, dir_fd=jobs_fd, follow_symlinks=False)
        except FileNotFoundError:
            continue
        if stat.S_ISDIR(st.st_mode) and st.st_uid == os.geteuid():
            jobs.append((st.st_mtime_ns, name))
    return jobs


def drop_old_jobs(jobs_fd, jobs_dir, keep):
    """Keep the newest `keep` job directories, by when each last changed."""
    for _, name in sorted(job_directories(jobs_fd), reverse=True)[keep:]:
        shutil.rmtree(os.path.join(jobs_dir, name), ignore_errors=True)


def interrupted_jobs(jobs_fd):
    """Yield (name, directory descriptor, status) for each owned job whose status.json still says running.

    The descriptor stays open only until the caller asks for the next one.
    """
    for name in os.listdir(jobs_fd):
        if not UUID_RE.fullmatch(name):
            continue
        try:
            dir_fd = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=jobs_fd)
        except OSError:
            continue
        try:
            if os.fstat(dir_fd).st_uid != os.geteuid():
                continue
            try:
                fd = os.open("status.json", os.O_RDONLY | os.O_NOFOLLOW, dir_fd=dir_fd)
                with os.fdopen(fd, encoding="utf-8") as f:
                    status = json.load(f)
            except (OSError, ValueError):
                continue
            if isinstance(status, dict) and status.get("state") == "running":
                yield name, dir_fd, status
        finally:
            os.close(dir_fd)
