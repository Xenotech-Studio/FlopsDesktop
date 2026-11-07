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
        setDictationDuckingEnabled(value).catch(() => setStatus({ mode: 'failed', reason: '原生采集清理失败，请重试关闭' }));
      }} /> 录音时压低其它应用音频
    </label>
    <p className="settings-section-desc">默认关闭。开启后每次录音需要数秒准备；看到“可以说话”再开始。使用中等压低强度，停止后释放音频引擎。关闭时立即清理空闲采集进程，下次录音即生效。</p>
    <p role="status" aria-live="polite" className="settings-section-desc">{enabled ? '开关已开启 · ' : '开关已关闭 · '}{describeDictationCapture(status)}</p>
  </section>;
}
