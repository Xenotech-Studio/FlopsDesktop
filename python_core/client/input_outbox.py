"""Client outbox: keep unacknowledged input across refresh/crash; no TTL eviction."""
from __future__ import annotations
import base64
import os
import sys
from contextlib import contextmanager
import json
import sqlite3
import time
from pathlib import Path
from .srp_client import _aes_gcm_encrypt, _aes_gcm_decrypt


class InputOutbox:
    def __init__(self, path=None):
        location = path or os.environ.get('FLOPS_INPUT_OUTBOX_PATH')
        if 'pytest' in sys.modules and not location:
            raise RuntimeError('tests must provide an isolated input outbox path')
        self.path=Path(location) if location else Path.home()/'.flops-desktop'/'input_outbox.sqlite'
        self.path.parent.mkdir(parents=True,exist_ok=True)
        with self.connect() as conn:
            conn.execute('CREATE TABLE IF NOT EXISTS inputs(scope TEXT,mid TEXT,payload TEXT,encrypted INTEGER,created REAL,PRIMARY KEY(scope,mid))')

    @contextmanager
    def connect(self):
        conn=sqlite3.connect(self.path,timeout=10)
        conn.execute('PRAGMA synchronous=FULL')
        try:
            with conn:
                yield conn
        finally:
            conn.close()

    def put(self,scope,mid,payload,key=None):
        encoded=json.dumps(payload,ensure_ascii=False).encode()
        if key:encoded=base64.b64encode(_aes_gcm_encrypt(encoded,key))
        with self.connect() as conn:
            conn.execute('INSERT OR IGNORE INTO inputs VALUES (?,?,?,?,?)',(scope,mid,encoded.decode(),int(key is not None),time.time()))

    def list(self,scope,key=None):
        with self.connect() as conn:
            rows=conn.execute('SELECT mid,payload,encrypted FROM inputs WHERE scope=? ORDER BY created',(scope,)).fetchall()
        out=[]
        for mid,payload,encrypted in rows:
            if encrypted:
                if key is None:continue  # retained on disk; reveal only after key recovery
                payload=_aes_gcm_decrypt(base64.b64decode(payload),key).decode()
            out.append({'id':mid,**json.loads(payload),'local_pending':True})
        return out

    def acknowledge(self,scope,mid,response):
        if response.get('protocol')!=2 or response.get('receipt',{}).get('client_msg_id')!=mid:
            raise ValueError('服务端未确认持久接收，消息已保留，请升级服务端后重试')
        with self.connect() as conn:conn.execute('DELETE FROM inputs WHERE scope=? AND mid=?',(scope,mid))

    def discard(self,scope,mid):
        with self.connect() as conn:
            conn.execute('DELETE FROM inputs WHERE scope=? AND mid=?',(scope,mid))
