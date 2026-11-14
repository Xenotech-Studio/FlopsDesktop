import { useEffect, useRef } from 'react';
import { useLocalDictation } from './localDictationStore.jsx';
import { useRemoteMicRegistry } from './remoteMicStore.jsx';
import { getQuickOpenMic } from './quickOpenMic.js';

export default function QuickOpenVoiceHost({ coreApi, chatActive, target, onOpen }) {
  const { getDictationStatus, toggleLocalDictation } = useLocalDictation();
  const { getActiveComposer } = useRemoteMicRegistry();
  const latest = useRef(null);
  latest.current = { chatActive, target, onOpen, getDictationStatus, toggleLocalDictation, getActiveComposer };
  useEffect(() => {
    if (coreApi?.platform !== 'darwin' || !coreApi.onQuickOpenCommand) return undefined;
    let alive = true;
    const readMic = () => getQuickOpenMic(latest.current.getActiveComposer());
    // This waits for React/composer readiness, never for a keyboard debounce.
    async function waitForTarget(expected) {
      const deadline = Date.now() + 15000;
      do {
        await new Promise(resolve => setTimeout(resolve, 16));
        if (!alive || !latest.current.chatActive || latest.current.target !== expected) return false;
        const mic = readMic();
        if (mic?.target === expected && mic.available && mic.ready) return true;
      } while (Date.now() < deadline);
      return false;
    }
    const unsubscribe = coreApi.onQuickOpenCommand(async ({ action, foreground }) => {
      if (!alive) return 'failed';
      if (action === 'open') {
        const expected = await latest.current.onOpen();
        if (expected === null || expected === undefined) return 'failed';
        return await waitForTarget(expected) ? 'handled' : 'failed';
      }
      if (action !== 'voice') return 'failed';
      const state = latest.current.getDictationStatus();
      if (state.phase === 'finalizing') return 'handled';
      if (state.phase !== 'idle' || state.locked) {
        latest.current.toggleLocalDictation();
        return 'handled';
      }
      if (!foreground || !latest.current.chatActive) return 'open';
      let mic = readMic();
      if (!mic?.available) return 'open';
      if (!mic.ready) {
        if (!await waitForTarget(latest.current.target)) return 'failed';
        mic = readMic();
      }
      // Same callback as the mic button, including remote-mic and lock semantics.
      mic.invoke();
      return 'handled';
    });
    return () => { alive = false; unsubscribe(); };
  }, [coreApi]);
  return null;
}
