const {test} = require('node:test');
const assert = require('node:assert/strict');
const {EventEmitter} = require('node:events');
const {DictationTabAudio} = require('../main/dictationTabAudio');
class Tab extends EventEmitter {
  constructor(muted = false) { super(); this.muted = muted; this.destroyed = false; this.writes = []; }
  isDestroyed() { return this.destroyed; }
  isAudioMuted() { return this.muted; }
  setAudioMuted(value) { this.muted = value; this.writes.push(value); }
  close() { this.destroyed = true; this.emit('destroyed'); }
}
test('all cobrowser tabs are quiet during dictation; existing mute and unrelated contents survive', () => {
  const audio = new DictationTabAudio(), playing = new Tab(), silent = new Tab(), userMuted = new Tab(true), external = new Tab();
  const states = [];
  audio.register(playing, state => states.push(state)); audio.register(silent); audio.register(userMuted);
  audio.setActive(true); audio.setActive(true);
  assert.ok(playing.muted && silent.muted && userMuted.muted); assert.equal(external.muted, false);
  audio.setActive(false); audio.setActive(false);
  assert.equal(playing.muted, false); assert.equal(silent.muted, false); assert.equal(userMuted.muted, true);
  assert.deepEqual(playing.writes, [true, false]); assert.deepEqual(userMuted.writes, []); assert.deepEqual(states, [true, false]);
});
test('tabs opened during dictation are muted before playback and destroyed tabs are released', () => {
  const audio = new DictationTabAudio(); audio.setActive(true);
  const opened = new Tab(), closed = new Tab(); audio.register(opened); audio.register(closed);
  assert.equal(opened.muted, true); closed.close(); assert.equal(audio.tabs.size, 1);
  audio.setActive(false); assert.equal(opened.muted, false); assert.deepEqual(closed.writes, [true]);
});
test('repeated recordings snapshot current mute state rather than clearing a later user choice', () => {
  const audio = new DictationTabAudio(), tab = new Tab(); audio.register(tab);
  audio.setActive(true); audio.setActive(false); tab.setAudioMuted(true);
  audio.setActive(true); audio.setActive(false); assert.equal(tab.muted, true);
});
