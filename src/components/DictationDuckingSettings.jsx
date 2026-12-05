import React, { useState } from 'react';
import {
  getDictationDuckingEnabled, setDictationDuckingEnabled,
} from '../utils/voiceDictation.js';

export default function DictationDuckingSettings() {
  const [enabled, setEnabled] = useState(getDictationDuckingEnabled);
  const [error, setError] = useState('');
  if (!['darwin', 'win32'].includes(window.flopsCore?.platform)) return null;
  return (
    <section className="settings-card">
      <div className="settings-card-head">
        <h2 className="settings-card-title">语音输入</h2>
        <span className="settings-scope-badge settings-scope-badge--desktop">仅桌面</span>
      </div>
      <p className="settings-card-desc">
        默认开启。录音时将系统音量降至原值的 {window.flopsCore?.platform === 'win32' ? '5%' : '10%'}，系统音量滑块会随之变化；停止后恢复。内置浏览器标签页在录音期间暂时静音，结束后恢复原来的静音状态。很低的音量和静音保持不变，录音中手动调整音量则保留您的选择。不支持的设备直接正常录音。
      </p>
      <label className="settings-toggle-row">
        <input
          type="checkbox"
          checked={enabled}
          onChange={(event) => {
            const value = event.target.checked;
            setEnabled(value);
            setError('');
            setDictationDuckingEnabled(value).catch(() => setError('系统音量恢复请求失败，请重试关闭'));
          }}
        />
        <span>录音时自动降低系统音量</span>
      </label>
      {error ? <p role="alert" className="settings-error">{error}</p> : null}
    </section>
  );
}
