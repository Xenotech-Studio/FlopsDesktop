import base64
import errno
import hashlib
import os
from pathlib import Path
import queue
import tempfile
import time
import unittest
from unittest import mock

from python_core.executor.file_stream import CHUNK, FileError, FileStreams, fstat_path, select_range


class FileStreamTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / 'file'
        self.frames = queue.Queue()
        self.manager = FileStreams(lambda p: self.path, self.frames.put)

    def tearDown(self):
        self.manager.close()
        deadline = time.monotonic() + 2
        while self.manager.active and time.monotonic() < deadline:
            time.sleep(.01)
        self.tmp.cleanup()

    def start(self, request_id='r', **kwargs):
        self.manager.handle({'type': 'file_open', 'request_id': request_id, 'path': 'file', **kwargs})
        return self.frames.get(timeout=2)

    def drain(self, request_id='r'):
        data = bytearray()
        while True:
            f = self.frames.get(timeout=2)
            if f['type'] != 'file_chunk':
                return bytes(data), f
            self.assertEqual(f['absolute_offset'], self.offset + len(data))
            data.extend(base64.b64decode(f['data']))
            self.manager.handle({'type': 'file_credit', 'request_id': request_id, 'sequence': f['sequence']})

    def test_ranges(self):
        for value, expected in [(None,(0,10,200)),('bytes=2-4',(2,5,206)),('bytes=8-',(8,10,206)),('bytes=-3',(7,10,206)),('bytes=-30',(0,10,206)),('bytes=0-99',(0,10,206))]:
            self.assertEqual(select_range(value,10),expected)
        for value in ['bytes=10-', 'bytes=-0', 'bytes=4-2']:
            with self.assertRaises(FileError) as ctx: select_range(value,10)
            self.assertEqual(ctx.exception.status,416)
        self.assertEqual(select_range(None,0),(0,0,200))
        for value in ['bytes=0-1,4-5', 'bytes=-', 'lines=1-2']:
            with self.assertRaises(FileError): select_range(value,10)

    def test_raw_utf8_range_after_500kb(self):
        raw = ('图像🙂\r\n' * 200000).encode()
        self.path.write_bytes(raw)
        self.offset = 700003
        meta = self.start(range=f'bytes={self.offset}-900003')
        self.assertEqual(meta['type'], 'file_meta')
        self.assertEqual(meta['status'], 206)
        data, end = self.drain()
        self.assertEqual(data, raw[self.offset:900004])
        self.assertEqual(end['sha256'], hashlib.sha256(data).hexdigest())

    def test_tail_and_empty(self):
        self.path.write_bytes(b'abc\r\nxyz')
        self.offset = 5
        meta = self.start(range='bytes=-3')
        self.assertEqual(meta['type'], 'file_meta')
        self.assertEqual(meta['status'], 206)
        data, end = self.drain()
        self.assertEqual(data, b'xyz')
        self.assertTrue(end['complete'])

    def test_backpressure_cancel_and_bounded_read(self):
        with self.path.open('wb') as f: f.truncate(1024**3)
        meta = self.start()
        self.assertEqual(meta['type'], 'file_meta')
        self.assertEqual(meta['status'], 200)
        time.sleep(.15)
        self.assertEqual(self.frames.qsize(), 4)
        started = time.monotonic()
        self.manager.handle({'type': 'file_cancel', 'request_id': 'r'})
        while self.manager.active and time.monotonic() - started < 1: time.sleep(.01)
        self.assertFalse(self.manager.active)
        self.assertLess(time.monotonic() - started, 1)
        self.assertEqual(sum(1 for f in list(self.frames.queue) if f['type'] == 'file_chunk'), 4)

    def test_replacement_invalidates(self):
        self.path.write_bytes(b'a' * (CHUNK*5))
        self.offset = 0
        replacement = self.path.with_suffix('.new')
        replacement.write_bytes(b'b' * (CHUNK*5))
        if os.name == 'nt':
            # Windows forbids replacing an open file without FILE_SHARE_DELETE
            # (WinError 5/32); point post-read fstat_path at the sibling file
            # to exercise the path-identity mismatch check without leaking handles.
            real_fstat_path = fstat_path
            with mock.patch(
                'python_core.executor.file_stream.fstat_path',
                side_effect=lambda _p: real_fstat_path(replacement),
            ):
                self.assertEqual(self.start()['type'], 'file_meta')
                _, end = self.drain()
        else:
            self.assertEqual(self.start()['type'], 'file_meta')
            replacement.replace(self.path)
            _, end = self.drain()
        self.assertEqual(end['type'], 'file_error')
        self.assertEqual(end['status'], 412)

    def test_version_mismatch(self):
        self.path.write_bytes(b'abc')
        err = self.start(version='stale')
        self.assertEqual(err['type'], 'file_error')
        self.assertEqual(err['status'], 412)

    def test_save_bom_crlf_noop_and_conflict(self):
        original = b'\xef\xbb\xbfhello\r\nworld\r\n'
        self.path.write_bytes(original)
        st = fstat_path(self.path)
        version = self.manager.metadata(self.path, st)['version']
        meta = self.start(op='write', version=version, sha256=hashlib.sha256(original).hexdigest())
        self.assertEqual(meta['type'], 'file_meta')
        self.manager.handle({'type': 'file_write_chunk', 'request_id': 'r', 'sequence': 0, 'data': base64.b64encode(original).decode()})
        self.assertEqual(self.frames.get(timeout=2)['type'], 'file_ack')
        self.manager.handle({'type': 'file_write_end', 'request_id': 'r', 'bytes_sent': len(original)})
        self.assertEqual(self.frames.get(timeout=2)['type'], 'file_end')
        self.assertEqual(self.path.read_bytes(), original)
        self.assertEqual(fstat_path(self.path).st_mtime_ns, st.st_mtime_ns)

    def test_save_external_change_refuses_and_removes_temp(self):
        original = b'abc'
        self.path.write_bytes(original)
        version = self.manager.metadata(self.path, fstat_path(self.path))['version']
        meta = self.start(op='write', version=version, sha256=hashlib.sha256(original).hexdigest())
        self.assertEqual(meta['type'], 'file_meta')
        self.path.write_bytes(b'xyz')
        self.manager.handle({'type': 'file_write_chunk', 'request_id': 'r', 'sequence': 0, 'data': 'ZGVm'})
        self.assertEqual(self.frames.get(timeout=2)['type'], 'file_ack')
        self.manager.handle({'type': 'file_write_end', 'request_id': 'r', 'bytes_sent': 3})
        err = self.frames.get(timeout=2)
        self.assertEqual(err['type'], 'file_error')
        self.assertEqual(err['status'], 412)
        self.assertEqual(self.path.read_bytes(), b'xyz')
        self.assertFalse(list(self.path.parent.glob('.flops-write-*')))

    def test_cancelled_save_preserves_original(self):
        self.path.write_bytes(b'abc')
        version = self.manager.metadata(self.path, fstat_path(self.path))['version']
        meta = self.start(op='write', version=version, sha256=hashlib.sha256(b'abc').hexdigest())
        self.assertEqual(meta['type'], 'file_meta')
        self.manager.handle({'type': 'file_cancel', 'request_id': 'r'})
        err = self.frames.get(timeout=2)
        self.assertEqual(err['type'], 'file_error')
        self.assertEqual(err['status'], 499)
        self.assertEqual(self.path.read_bytes(), b'abc')

    def test_empty_read_completes(self):
        self.path.write_bytes(b'')
        self.offset = 0
        self.assertEqual(self.start()['type'], 'file_meta')
        data, end = self.drain()
        self.assertEqual(data, b'')
        self.assertTrue(end['complete'])

    def test_cancel_stalled_upload_cleans_temp(self):
        self.path.write_bytes(b'abc')
        version = self.manager.metadata(self.path, fstat_path(self.path))['version']
        meta = self.start(op='write', version=version, sha256=hashlib.sha256(b'abc').hexdigest())
        self.assertEqual(meta['type'], 'file_meta')
        self.manager.close()
        err = self.frames.get(timeout=1)
        self.assertEqual(err['type'], 'file_error')
        self.assertEqual(err['status'], 499)
        deadline = time.monotonic() + 1
        while self.manager.active and time.monotonic() < deadline: time.sleep(.01)
        self.assertFalse(self.manager.active)
        self.assertFalse(list(self.path.parent.glob('.flops-write-*')))

    def test_path_permission_error_is_preserved(self):
        class Denied(Exception): status_code = 403
        def deny(path): raise Denied('outside workspace')
        self.manager.resolve = deny
        err = self.start()
        self.assertEqual(err['type'], 'file_error')
        self.assertEqual(err['status'], 403)

    def test_windows_stat_fstat_ctime_divergence_read_and_save(self):
        """Regression: Windows Python 3.12+ os.fstat() reports NTFS ChangeTime in st_ctime_ns
        while Path.stat() reports legacy CreationTime for files modified after creation.
        Reads, ranges, and consecutive saves must stay consistent via fstat_path."""
        original = b'hello\r\nwindows\r\n'
        self.path.write_bytes(original)
        real_fstat = os.fstat

        class _DivergentStat:
            def __init__(self, inner, ctime_delta_ns):
                self._inner = inner
                self.st_ctime_ns = inner.st_ctime_ns + ctime_delta_ns

            def __getattr__(self, name):
                return getattr(self._inner, name)

        # Simulate Windows CPython 3.12+: os.fstat() sees ChangeTime != Path.stat() CreationTime.
        def win_fstat(fd):
            return _DivergentStat(real_fstat(fd), 86_400_000_000_000)

        with mock.patch('python_core.executor.file_stream.os.fstat', side_effect=win_fstat):
            # 1. HEAD -> GET with X-File-Version must succeed (not abort with mid-stream 412).
            stat_meta = self.start(request_id='r-stat', op='stat')
            self.assertEqual(stat_meta['type'], 'file_meta')
            stat_end = self.frames.get(timeout=2)
            self.assertTrue(stat_end['complete'])

            self.offset = 0
            read_meta = self.start(request_id='r-read', version=stat_meta['version'])
            self.assertEqual(read_meta['type'], 'file_meta')
            data, read_end = self.drain(request_id='r-read')
            self.assertEqual(data, original)
            self.assertTrue(read_end['complete'])
            self.assertEqual(read_end['sha256'], hashlib.sha256(original).hexdigest())

            # 2. Range read must also complete cleanly.
            self.offset = 0
            range_meta = self.start(request_id='r-range', range='bytes=0-4', version=stat_meta['version'])
            self.assertEqual(range_meta['status'], 206)
            rdata, range_end = self.drain(request_id='r-range')
            self.assertEqual(rdata, b'hello')
            self.assertTrue(range_end['complete'])

            # 3. PUT save and consecutive second PUT using file_end['version'] must succeed.
            updated_1 = b'updated\r\nonce\r\n'
            wmeta1 = self.start(request_id='r-w1', op='write', version=read_end['version'], sha256=read_end['sha256'])
            self.assertEqual(wmeta1['type'], 'file_meta')
            self.manager.handle({'type': 'file_write_chunk', 'request_id': 'r-w1', 'sequence': 0,
                                 'data': base64.b64encode(updated_1).decode()})
            self.assertEqual(self.frames.get(timeout=2)['type'], 'file_ack')
            self.manager.handle({'type': 'file_write_end', 'request_id': 'r-w1', 'bytes_sent': len(updated_1)})
            wend1 = self.frames.get(timeout=2)
            self.assertEqual(wend1['type'], 'file_end')
            self.assertTrue(wend1['complete'])
            self.assertEqual(self.path.read_bytes(), updated_1)

            updated_2 = b'updated\r\ntwice\r\n'
            wmeta2 = self.start(request_id='r-w2', op='write', version=wend1['version'], sha256=wend1['sha256'])
            self.assertEqual(wmeta2['type'], 'file_meta')
            self.manager.handle({'type': 'file_write_chunk', 'request_id': 'r-w2', 'sequence': 0,
                                 'data': base64.b64encode(updated_2).decode()})
            self.assertEqual(self.frames.get(timeout=2)['type'], 'file_ack')
            self.manager.handle({'type': 'file_write_end', 'request_id': 'r-w2', 'bytes_sent': len(updated_2)})
            wend2 = self.frames.get(timeout=2)
            self.assertEqual(wend2['type'], 'file_end')
            self.assertTrue(wend2['complete'])
            self.assertEqual(self.path.read_bytes(), updated_2)

            # Verify fstat_path matches os.fstat directly.
            with self.path.open('rb') as handle:
                self.assertEqual(fstat_path(self.path).st_ctime_ns, win_fstat(handle.fileno()).st_ctime_ns)

    def test_deletion_during_read_invalidates_with_412(self):
        self.path.write_bytes(b'a' * (CHUNK * 5))
        self.offset = 0
        if os.name == 'nt':
            # Windows forbids unlinking an open file (WinError 32); simulate
            # post-read disappearance to cover the OSError -> 412 path cleanly.
            with mock.patch(
                'python_core.executor.file_stream.fstat_path',
                side_effect=FileNotFoundError(errno.ENOENT, 'No such file or directory', str(self.path)),
            ):
                self.assertEqual(self.start()['type'], 'file_meta')
                _, end = self.drain()
        else:
            self.assertEqual(self.start()['type'], 'file_meta')
            self.path.unlink()
            _, end = self.drain()
        self.assertEqual(end['type'], 'file_error')
        self.assertEqual(end['status'], 412)

    def test_inplace_modification_during_read_invalidates_with_412(self):
        """Cross-platform real-OS test (Windows & POSIX): modifying the file in place
        while streaming must fail the post-read stamp check with 412."""
        self.path.write_bytes(b'a' * (CHUNK * 5))
        self.offset = 0
        self.assertEqual(self.start()['type'], 'file_meta')
        with self.path.open('r+b') as writer:
            writer.seek(0, os.SEEK_END)
            writer.write(b'!')
            writer.flush()
        _, end = self.drain()
        self.assertEqual(end['type'], 'file_error')
        self.assertEqual(end['status'], 412)
