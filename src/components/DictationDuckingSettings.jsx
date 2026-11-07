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
        setEnabled(value);
        setDictationDuckingEnabled(value).catch(() => setStatus({ mode: 'failed', reason: '系统音量恢复请求失败，请重试关闭' }));
      }} /> 录音时自动降低系统音量
    </label>
    <p className="settings-section-desc">默认开启。录音时将系统音量降至原值的 25%，系统音量滑块会随之变化；停止后恢复。很低的音量和静音保持不变，录音中手动调整音量则保留您的选择。不支持的设备直接正常录音。</p>
    <p role="status" aria-live="polite" className="settings-section-desc">{enabled ? '开关已开启 · ' : '开关已关闭 · '}{describeDictationCapture(status)}</p>
  </section>;
}
