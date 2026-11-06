import React, { useEffect, useState } from 'react';
import {
  getDictationDuckingEnabled, setDictationDuckingEnabled,
  getDictationCaptureStatus, subscribeDictationCaptureStatus, describeDictationCapture,
} from '../utils/voiceDictation.js';

export default function DictationDuckingSettings() {
  const [enabled, setEnabled] = useState(getDictationDuckingEnabled);
  const [status, setStatus] = useState(getDictationCaptureStatus);
  useEffect(() => subscribeDictationCaptureStatus(setStatus), []);
  if (window.flopsCore?.platform !== 'darwin') return null;
  return <section className="settings-section">
    <h4 className="settings-section-title">语音输入</h4>
    <label>
      <input type="checkbox" checked={enabled} onChange={(event) => {
        const value = event.target.checked;
        setEnabled(value); setDictationDuckingEnabled(value);
      }} /> 录音时压低其它应用音频
    </label>
    <p className="settings-section-desc">停止录音后恢复音量。更改在下次录音时生效。</p>
    <p role="status" aria-live="polite" className="settings-section-desc">{describeDictationCapture(status)}</p>
  </section>;
}
