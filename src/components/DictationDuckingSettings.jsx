import React, { useEffect, useState } from 'react';
import {
  getDictationDuckingEnabled, setDictationDuckingEnabled,
  getDictationCaptureStatus, subscribeDictationCaptureStatus,
} from '../utils/voiceDictation.js';

export default function DictationDuckingSettings() {
  const [enabled, setEnabled] = useState(getDictationDuckingEnabled);
  const [status, setStatus] = useState(getDictationCaptureStatus);
  useEffect(() => subscribeDictationCaptureStatus(setStatus), []);
  if (window.flopsCore?.platform !== 'darwin') return null;
  const labels = {
    idle: '待开始录音', starting: '正在启动麦克风', native: '本次录音已启用音频压低',
    fallback: '本次使用普通录音，未压低其它音频', browser: '本次使用普通录音', failed: '上次原生录音中断',
  };
  return <section className="settings-section">
    <h4 className="settings-section-title">语音输入</h4>
    <label>
      <input type="checkbox" checked={enabled} onChange={(event) => {
        const value = event.target.checked;
        setEnabled(value); setDictationDuckingEnabled(value);
      }} /> 录音时压低其它应用音频
    </label>
    <p className="settings-section-desc">停止录音后恢复音量。更改在下次录音时生效。</p>
    <p className="settings-section-desc">{labels[status.mode] || status.mode}{status.reason ? `：${status.reason}` : ''}</p>
  </section>;
}
