// Register the actual button action, not a DOM click or another keyboard listener.
// The active composer registry remains the authority when conversations change.
const microphones = new Map();
export function registerQuickOpenMic(composerRef, read) {
  microphones.set(composerRef, read);
  return () => { if (microphones.get(composerRef) === read) microphones.delete(composerRef); };
}
export function getQuickOpenMic(composer) {
  if (!composer) return null;
  for (const [ref, read] of microphones) if (ref.current === composer) return read();
  return null;
}
