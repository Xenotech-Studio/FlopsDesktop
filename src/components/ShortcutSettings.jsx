import React, { useEffect, useRef, useState } from "react";
import {
  actions,
  actionBindings,
  canonical,
  eventBinding,
  formatBinding,
  isMac,
  reserved,
} from "../shortcuts/core.mjs";
import { dispatcher, saveKeymap, useKeymap } from "../shortcuts/store.js";
import { useEscClaim } from "../lib/escClaimRegistry.js";

export default function ShortcutSettings() {
  const importInput = useRef(null);
  const { overrides, ready, getBinding, loadError } = useKeymap();
  const [recording, setRecording] = useState(""),
    [draft, setDraft] = useState(""),
    [message, setMessage] = useState(""),
    [busy, setBusy] = useState(false);
  useEscClaim(Boolean(recording));
  useEffect(() => {
    if (!recording) return;
    const release = dispatcher.pushScope("recording");
    const onKey = (e) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      if (e.key === "Escape" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        setRecording("");
        return;
      }
      if (e.isComposing || e.repeat) return;
      const binding = eventBinding(e);
      if (!binding) return;
      setDraft((previous) =>
        previous && previous.split(" ").length < 2
          ? previous + " " + binding
          : binding,
      );
    };
    window.addEventListener("keydown", onKey, true);
    return () => {
      release();
      window.removeEventListener("keydown", onKey, true);
    };
  }, [recording]);
  const conflicts = (binding, excludedId = recording) =>
    !binding
      ? []
      : actions.filter(
          (a) =>
            a.id !== excludedId &&
            getBinding(a.id) &&
            [false, true].some((mac) => actionBindings(a, getBinding(a.id), mac).some((candidate) => {
              const aKey = canonical(candidate, mac),
                bKey = canonical(binding, mac);
              return (
                aKey === bKey ||
                aKey.startsWith(bKey + " ") ||
                bKey.startsWith(aKey + " ")
              );
            })),
        );
  const save = async (next) => {
    setBusy(true);
    setMessage("");
    try {
      await saveKeymap(next);
      setRecording("");
    } catch (e) {
      setMessage(e.message);
    } finally {
      setBusy(false);
    }
  };
  const reset = (id) => {
    const next = { ...overrides };
    delete next[id];
    save(next);
  };
  return (
    <div className="settings-sections">
      <section className="settings-card">
        <h4 className="settings-section-title">快捷键</h4>
        <p className="settings-section-desc">
          Mod 在 macOS 为 Command，在 Windows 为 Ctrl。可连续录制两段按键（1.5
          秒内依次触发）。折叠 / 展开在输入框和编辑器中停用；关闭当前对话 tab 仅关闭顶部对话页而不删除对话或关闭主窗口（非对话页保持既有关窗行为，Windows / Linux 终端内 Ctrl W 让路给终端）。
        </p>
        <p className="settings-section-desc">
          同键冲突优先当前作用域，同作用域按列表顺序响应。系统编辑与退出键受保护。macOS 的工作区模式切换使用物理 Comma / Period（&lt; / &gt; 键，不分输入法）；单按 Esc 与 macOS 的 Command ` 侧栏/项目手势、Option ` / Option Tab 目录抽屉由各自模块管理；
          Command D 在 Cocoder 代码编辑器聚焦时让路给“选中下一个相同词”。本页改键仅作用于桌面渲染层。
          流式回复中的中途消息默认为 Enter 立即穿插、{isMac() ? "Command Enter" : "Control Enter"} 加入待发（Windows 兼容 Alt Enter），可在「偏好设置」切换为相反分工；若与本页改键冲突，本页快捷键优先。
        </p>
        <button
          className="app-update-check-btn"
          type="button"
          disabled={!ready || busy}
          onClick={() => save({})}
        >
          全部恢复默认
        </button>{" "}
        <button
          className="app-update-check-btn"
          type="button"
          onClick={() => {
            const url = URL.createObjectURL(
              new Blob([JSON.stringify({ version: 1, overrides }, null, 2)], {
                type: "application/json",
              }),
            );
            const a = document.createElement("a");
            a.href = url;
            a.download = "flops-keymap.json";
            a.click();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
          }}
        >
          导出 JSON
        </button>{" "}
        <button
          className="app-update-check-btn"
          type="button"
          disabled={!ready || busy}
          onClick={() => importInput.current?.click()}
        >
          导入 JSON
        </button>
        <input
          ref={importInput}
          style={{ display: "none" }}
          type="file"
          accept="application/json,.json"
          disabled={!ready || busy}
          onChange={async (e) => {
            const file = e.target.files?.[0];
            e.target.value = "";
            if (!file) return;
            try {
              if (file.size > 65536) throw new Error("文件过大");
              const data = JSON.parse(await file.text());
              if (data.version !== 1) throw new Error("不支持的键位版本");
              await save(data.overrides);
            } catch (error) {
              setMessage(error.message);
            }
          }}
        />
        {message && (
          <p role="alert" className="settings-section-desc">
            {message}
          </p>
        )}
        {loadError && (
          <p role="alert" className="settings-section-desc">
            {loadError}
          </p>
        )}
        {!ready && <p className="settings-section-desc">正在加载快捷键设置…</p>}
      </section>
      {[...new Set(actions.map((a) => a.category))].map((category) => (
        <section className="settings-card" key={category}>
          <h4 className="settings-section-title">{category}</h4>
          {actions
            .filter((a) => a.category === category)
            .map((a) => (
              <div
                className="settings-row"
                key={a.id}
                style={{
                  display: "flex",
                  gap: 12,
                  alignItems: "center",
                  flexWrap: "wrap",
                  marginBottom: 12,
                }}
              >
                <span style={{ flex: 1 }}>{a.title}</span>
                <kbd>{actionBindings(a, getBinding(a.id)).map(formatBinding).join(" / ")}</kbd>
                <button
                  className="app-update-check-btn"
                  type="button"
                  disabled={!ready || busy || a.fixedBinding}
                  onClick={() => {
                    setRecording(a.id);
                    setDraft("");
                    setMessage("");
                  }}
                >
                  {a.fixedBinding ? "固定键位" : "修改"}
                </button>
                <button
                  className="app-update-check-btn"
                  type="button"
                  disabled={!ready || busy || !(a.id in overrides)}
                  onClick={() => reset(a.id)}
                >
                  恢复默认
                </button>
                {conflicts(getBinding(a.id), a.id).map((c) => (
                  <p
                    className="settings-section-desc"
                    style={{ width: "100%", margin: 0 }}
                    key={c.id}
                  >
                    已被「{c.title}」占用（冲突警告）
                  </p>
                ))}
                {recording === a.id && (
                  <div style={{ width: "100%" }}>
                    <p aria-live="polite">
                      {draft
                        ? formatBinding(draft)
                        : "请按新快捷键，可按第二段；Esc 取消"}
                    </p>
                    {draft && reserved(draft) && (
                      <p role="alert">系统保留键不可使用</p>
                    )}
                    {conflicts(draft).map((c) => (
                      <p key={c.id} role="status">
                        已被「{c.title}」占用（允许保存，可能被优先动作拦截）
                      </p>
                    ))}
                    <button
                      className="app-update-check-btn"
                      type="button"
                      disabled={!draft || reserved(draft) || busy}
                      onClick={() => save({ ...overrides, [a.id]: draft })}
                    >
                      保存
                    </button>{" "}
                    <button
                      className="app-update-check-btn"
                      type="button"
                      onClick={() => setDraft("")}
                    >
                      重新录制
                    </button>{" "}
                    <button
                      className="app-update-check-btn"
                      type="button"
                      disabled={busy}
                      onClick={() => save({ ...overrides, [a.id]: "" })}
                    >
                      停用
                    </button>{" "}
                    <button
                      className="app-update-check-btn"
                      type="button"
                      onClick={() => setRecording("")}
                    >
                      取消
                    </button>
                  </div>
                )}
              </div>
            ))}
        </section>
      ))}
      <section className="settings-card">
        <h4 className="settings-section-title">系统保留键</h4>
        <p className="settings-section-desc">
          复制、粘贴、剪切、退出、撤销、全选及对应 Shift
          变体不可分配给其他动作。
          原生强制刷新（Mod ⇧ R）及开发者工具（F12、Ctrl ⇧ I、Command Alt I）也受保护，由主进程管理。
        </p>
        {["C", "V", "X", "Q", "Z", "A"].map((key) => (
          <button
            className="app-update-check-btn"
            type="button"
            key={key}
            disabled
            style={{ marginRight: 8 }}
          >
            {formatBinding("Mod+" + key)}
          </button>
        ))}
      </section>
    </div>
  );
}
