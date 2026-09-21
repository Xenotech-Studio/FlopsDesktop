import base64
import hashlib
from pathlib import Path
import queue
import tempfile
import time
import unittest

from python_core.executor.file_stream import CHUNK, FileError, FileStreams, select_range


class FileStreamTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = Path(self.tmp.name) / 'file'
        self.frames = queue.Queue()
        self.manager = FileStreams(lambda p: self.path, self.frames.put)

    def tearDown(self):
        self.manager.close()
        self.tmp.cleanup()

    def start(self, **kwargs):
        self.manager.handle({'type': 'file_open', 'request_id': 'r', 'path': 'file', **kwargs})
        return self.frames.get(timeout=2)

    def drain(self):
        data = bytearray()
        while True:
            f = self.frames.get(timeout=2)
            if f['type'] != 'file_chunk':
                return bytes(data), f
            self.assertEqual(f['absolute_offset'], self.offset + len(data))
            data.extend(base64.b64decode(f['data']))
            self.manager.handle({'type': 'file_credit', 'request_id': 'r', 'sequence': f['sequence']})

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
        self.assertEqual(self.start(range=f'bytes={self.offset}-900003')['status'],206)
        data,end=self.drain()
        self.assertEqual(data,raw[self.offset:900004])
        self.assertEqual(end['sha256'],hashlib.sha256(data).hexdigest())

    def test_tail_and_empty(self):
        self.path.write_bytes(b'abc\r\nxyz')
        self.offset=5
        self.start(range='bytes=-3')
        data,end=self.drain()
        self.assertEqual(data,b'xyz')
        self.assertTrue(end['complete'])

    def test_backpressure_cancel_and_bounded_read(self):
        with self.path.open('wb') as f: f.truncate(1024**3)
        self.start()
        time.sleep(.15)
        self.assertEqual(self.frames.qsize(),4)
        started=time.monotonic()
        self.manager.handle({'type':'file_cancel','request_id':'r'})
        while self.manager.active and time.monotonic()-started<1: time.sleep(.01)
        self.assertFalse(self.manager.active)
        self.assertLess(time.monotonic()-started,1)
        self.assertEqual(sum(1 for f in list(self.frames.queue) if f['type']=='file_chunk'),4)

    def test_replacement_invalidates(self):
        self.path.write_bytes(b'a' * (CHUNK*5))
        self.offset=0
        self.start()
        replacement=self.path.with_suffix('.new')
        replacement.write_bytes(b'b' * (CHUNK*5))
        replacement.replace(self.path)
        _,end=self.drain()
        self.assertEqual(end['status'],412)

    def test_version_mismatch(self):
        self.path.write_bytes(b'abc')
        self.assertEqual(self.start(version='stale')['status'],412)

    def test_save_bom_crlf_noop_and_conflict(self):
        original=b'\xef\xbb\xbfhello\r\nworld\r\n'
        self.path.write_bytes(original)
        st=self.path.stat()
        version=self.manager.metadata(self.path,st)['version']
        meta=self.start(op='write',version=version,sha256=hashlib.sha256(original).hexdigest())
        self.assertEqual(meta['type'],'file_meta')
        self.manager.handle({'type':'file_write_chunk','request_id':'r','sequence':0,'data':base64.b64encode(original).decode()})
        self.assertEqual(self.frames.get(timeout=2)['type'],'file_ack')
        self.manager.handle({'type':'file_write_end','request_id':'r','bytes_sent':len(original)})
        self.assertEqual(self.frames.get(timeout=2)['type'],'file_end')
        self.assertEqual(self.path.read_bytes(),original)
        self.assertEqual(self.path.stat().st_mtime_ns,st.st_mtime_ns)

    def test_save_external_change_refuses_and_removes_temp(self):
        original=b'abc'
        self.path.write_bytes(original)
        version=self.manager.metadata(self.path,self.path.stat())['version']
        self.start(op='write',version=version,sha256=hashlib.sha256(original).hexdigest())
        self.path.write_bytes(b'xyz')
        self.manager.handle({'type':'file_write_chunk','request_id':'r','sequence':0,'data':'ZGVm'})
        self.frames.get(timeout=2)
        self.manager.handle({'type':'file_write_end','request_id':'r','bytes_sent':3})
        self.assertEqual(self.frames.get(timeout=2)['status'],412)
        self.assertEqual(self.path.read_bytes(),b'xyz')
        self.assertFalse(list(self.path.parent.glob('.flops-write-*')))

    def test_cancelled_save_preserves_original(self):
        self.path.write_bytes(b'abc')
        version=self.manager.metadata(self.path,self.path.stat())['version']
        self.start(op='write',version=version,sha256=hashlib.sha256(b'abc').hexdigest())
        self.manager.handle({'type':'file_cancel','request_id':'r'})
        self.assertEqual(self.frames.get(timeout=2)['status'],499)
        self.assertEqual(self.path.read_bytes(),b'abc')

    def test_empty_read_completes(self):
        self.path.write_bytes(b'')
        self.offset = 0
        self.start()
        data, end = self.drain()
        self.assertEqual(data, b'')
        self.assertTrue(end['complete'])

    def test_cancel_stalled_upload_cleans_temp(self):
        self.path.write_bytes(b'abc')
        version = self.manager.metadata(self.path, self.path.stat())['version']
        self.start(op='write', version=version, sha256=hashlib.sha256(b'abc').hexdigest())
        self.manager.close()
        self.assertEqual(self.frames.get(timeout=1)['status'], 499)
        deadline = time.monotonic() + 1
        while self.manager.active and time.monotonic() < deadline: time.sleep(.01)
        self.assertFalse(self.manager.active)
        self.assertFalse(list(self.path.parent.glob('.flops-write-*')))

    def test_path_permission_error_is_preserved(self):
        class Denied(Exception): status_code = 403
        def deny(path): raise Denied('outside workspace')
        self.manager.resolve = deny
        self.assertEqual(self.start()['status'], 403)
