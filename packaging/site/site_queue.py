"""The job queue: request files in, status files out (SPEC.md section 5.1, ADR 0059).

QueueFiles is a mixin of Runner. The API writes request files; this lists them oldest first, takes
one and deletes it at once, and keeps status/<id>.json and status/<id>.log for the page to read.
"""

import json
import os
import re

from portikus_rootjob import read_at, remove_at, take, write_at
from site_common import MAX_FILE_BYTES, RunnerBase, journal, make_dir

MAX_REQUEST_BYTES = 512 * 1024
KEEP_JOBS = 50
LOG_LINES = 2000
STATUS_NAME_RE = re.compile(r"([0-9a-f-]{36})\.(json|log)", re.ASCII)


class QueueFiles(RunnerBase):
    # -- status files --

    def status_gid(self):
        try:
            return os.stat(self.jobs_dir).st_gid
        except OSError:
            return os.getegid()

    def status_fd(self):
        fd = make_dir(os.path.join(self.jobs_dir, "status"), 0o750)
        if self.own:
            os.fchown(fd, 0, self.jobs_gid)
        os.fchmod(fd, 0o750)
        return fd

    def write_status(self, record):
        fd = self.status_fd()
        try:
            write_at(fd, f"{record['id']}.json", json.dumps(record, indent=2) + "\n", 0o640, 0, self.jobs_gid,
                     self.own)
        finally:
            os.close(fd)

    def update_status(self, job_id, change):
        fd = self.status_fd()
        try:
            raw = read_at(fd, f"{job_id}.json", MAX_FILE_BYTES)
        finally:
            os.close(fd)
        try:
            record = json.loads(raw) if raw is not None else None
        except ValueError:
            record = None
        if not isinstance(record, dict):
            journal(f"the status of {job_id} is missing")
            return
        record.update(change)
        self.write_status(record)

    def append_log(self, job_id, lines):
        fd = self.status_fd()
        try:
            name = f"{job_id}.log"
            old = read_at(fd, name, MAX_FILE_BYTES * 4) or b""
            kept = (old.decode("utf-8", "replace").splitlines() + lines)[-LOG_LINES:]
            write_at(fd, name, "".join(line + "\n" for line in kept), 0o640, 0, self.jobs_gid, self.own)
        finally:
            os.close(fd)

    # -- requests --

    def take(self, jobs_fd, name):
        """Read one request file and delete it at once, whatever it is. Returns (id, raw or None)."""
        # A signin request may hold the client secret, so it leaves the job directory before anything else.
        return take(jobs_fd, name, MAX_REQUEST_BYTES, self.api_uid())

    def prune(self, keep_id):
        fd = self.status_fd()
        try:
            jobs = {}
            for name in os.listdir(fd):
                match = STATUS_NAME_RE.fullmatch(name)
                if match and match.group(1) != keep_id:
                    st = os.stat(name, dir_fd=fd, follow_symlinks=False)
                    jobs[match.group(1)] = max(jobs.get(match.group(1), 0), st.st_mtime_ns)
            for job_id, _ in sorted(jobs.items(), key=lambda item: item[1])[:-KEEP_JOBS]:
                remove_at(fd, f"{job_id}.json")
                remove_at(fd, f"{job_id}.log")
        finally:
            os.close(fd)
