// Mute Chromium playback sources independently of hardware attenuation. Cover
// new tabs and playback started during dictation, preserving existing mute state.
class DictationTabAudio {
  constructor() { this.active = false; this.tabs = new Map(); }
  register(contents, changed = () => {}) {
    const entry = { changed, restore: false };
    this.tabs.set(contents, entry);
    contents.once('destroyed', () => this.tabs.delete(contents));
    if (this.active) this.apply(contents, entry, true);
  }
  apply(contents, entry, active) {
    if (contents.isDestroyed()) return;
    if (active) {
      entry.restore = !contents.isAudioMuted();
      if (entry.restore) contents.setAudioMuted(true);
    } else {
      if (entry.restore && contents.isAudioMuted()) contents.setAudioMuted(false);
      entry.restore = false;
    }
    entry.changed(active && entry.restore);
  }
  setActive(active) {
    if (this.active === active) return;
    this.active = active;
    for (const [contents, entry] of this.tabs) {
      // A disappearing tab must not strand the remaining tabs in mute.
      try { this.apply(contents, entry, active); } catch (error) {
        console.warn('[dictation-tab-audio]', error.message);
      }
    }
  }
}
module.exports = { DictationTabAudio };
