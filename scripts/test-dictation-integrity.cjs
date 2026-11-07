const {test} = require('node:test');
const assert = require('node:assert/strict');
const {fixture} = require('./fixtures/dictation-session.cjs');
function count(socket, value) {const b = socket.pcm(); let n = 0; for(let i=0;i<b.length;i+=2) if(b.readInt16LE(i)===value) n++; return n;}
for (const platform of ['darwin', 'win32']) {
  test(`${platform}: a complete utterance during previous finalization reaches the next WS`, async () => {
    const f = fixture({platform}); await f.session.start();
    f.tone(800); f.sockets[0].ready(); f.tone(1600,0);
    assert.equal(f.session._leg,'finalizing');
    f.tone(1000,.06); f.tone(1600,0); f.sockets[0].finish('第一句');
    assert.equal(f.sockets.length,2); f.sockets[1].ready();
    assert.equal(count(f.sockets[1],1966),16000);
    assert.deepEqual(f.segments,['第一句']);
    await f.session.stop(); f.sockets[1].finish('第二句');
    assert.deepEqual(f.done,['第二句']); assert.deepEqual(f.volume,['start','stop']);
    assert.deepEqual(f.errors,[]); assert.equal(f.timers.size,0);
  });
  test(`${platform}: unlock drains queued speech before completing the session`, async () => {
    const f = fixture({platform}); await f.session.start();
    f.tone(800); f.sockets[0].ready(); f.tone(1600,0);
    f.tone(1000,.06); await f.session.stop();
    assert.deepEqual(f.volume,['start','stop']);
    f.sockets[0].finish('第一句'); assert.equal(f.done.length,0);
    f.sockets[1].ready(); assert.equal(count(f.sockets[1],1966),16000);
    assert.equal(f.sockets[1].messages.at(-1).type,'finish');
    f.sockets[1].finish('第二句'); assert.deepEqual(f.segments,['第一句']); assert.deepEqual(f.done,['第二句']);
    assert.equal(f.timers.size,0);
  });
}
test('continuous detected speech is not learned into the noise floor', async () => {
  const f=fixture(); await f.session.start(); f.tone(10000); f.sockets[0].ready();
  assert.equal(f.session._speaking,true); assert.equal(f.session._leg,'active');
  assert.equal(f.sockets.length,1); assert.equal(count(f.sockets[0],983),160000); f.session.cancel();
});
test('late ready sends the completed segment tail, never the following segment carry', async () => {
  const f=fixture(); await f.session.start(); f.tone(808); f.tone(1600,0);
  const expected = (808 + 1496) * 32; // cutoff precedes the frame that reaches 1504ms silence
  f.tone(104,.06); f.sockets[0].ready();
  assert.equal(f.sockets[0].pcm().length,expected); assert.equal(count(f.sockets[0],1966),0);
  assert.equal(f.sockets[0].messages.at(-1).type,'finish');
  f.sockets[0].finish('第一句'); f.sockets[1].ready(); await f.session.stop();
  assert.equal(count(f.sockets[1],1966),1664); f.sockets[1].finish('第二句');
});
test('ordinary stop before ready retains all PCM including a partial packet', async () => {
  const f=fixture({continuous:false}); await f.session.start(); f.tone(808); await f.session.stop();
  f.sockets[0].ready(); assert.equal(f.sockets[0].pcm().length,808*32);
  assert.equal(f.sockets[0].messages.at(-1).type,'finish'); f.sockets[0].finish('完整');
  assert.deepEqual(f.done,['完整']); assert.equal(f.timers.size,0);
});
test('cancel and reset discard queued speech without reviving cancelled sockets', async () => {
  for(const cancel of [true,false]) {
    const f=fixture(); await f.session.start(); f.tone(800); f.sockets[0].ready(); f.tone(1600,0); f.tone(1000,.06);
    if(cancel) f.session.cancel(); else f.session.resetSegment();
    f.sockets[0].finish('迟到结果'); assert.equal(f.sockets.length,1); assert.equal(f.session._preroll.length,0);
    assert.deepEqual(f.segments,[]); assert.deepEqual(f.done,[]); f.session.cancel();
  }
});
test('finalization backlog is bounded and reports failure instead of silent overwriting', async () => {
  const f=fixture(); await f.session.start(); f.tone(800); f.sockets[0].ready(); f.tone(1600,0); f.tone(12000,.06);
  assert.equal(f.session.state,'closed'); assert.equal(f.errors.length,1); assert.match(f.errors[0],/定稿超时/);
  assert.deepEqual(f.volume,['start','stop']); assert.equal(f.timers.size,0);
});

test('quiet background stays idle and the finalization timeout preserves queued speech', async () => {
  const f=fixture(); await f.session.start(); f.tone(10000,.003);
  assert.equal(f.sockets.length,0);
  f.tone(800); f.sockets[0].ready(); f.tone(1600,0); f.tone(1000,.06);
  const timeout=[...f.timers.values()].find(t=>t.ms===6000); assert.ok(timeout); timeout.fn();
  assert.equal(f.sockets.length,2); f.sockets[1].ready(); await f.session.stop();
  assert.equal(count(f.sockets[1],1966),16000); f.sockets[1].finish('保留'); assert.equal(f.timers.size,0);
});

test('overflow while flushing the last partial packet stays closed without a timer leak', async () => {
  const f=fixture({continuous:false}); await f.session.start(); f.tone(10008);
  assert.equal(f.errors.length,0); await f.session.stop();
  assert.equal(f.session.state,'closed'); assert.equal(f.errors.length,1);
  assert.equal(f.timers.size,0); assert.deepEqual(f.done,[]);
});
