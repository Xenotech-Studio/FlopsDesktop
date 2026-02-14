import React, { useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";

const DEFAULT_SERVER_URL = "http://flops.xenotech.studio/";

const styles = {
  page: {
    minHeight: "100vh",
    margin: 0,
    padding: "28px 24px",
    background: "#f3f5f9",
    color: "#121826",
    fontFamily:
      '-apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif',
    boxSizing: "border-box",
  },
  shell: {
    width: "100%",
    maxWidth: 980,
    margin: "0 auto",
    background: "#ffffff",
    border: "1px solid #e5e7eb",
    borderRadius: 14,
    boxShadow: "0 10px 28px rgba(18, 24, 38, 0.08)",
    overflow: "hidden",
  },
  header: {
    borderBottom: "1px solid #edf0f5",
    padding: "20px 22px 16px",
    display: "grid",
    gap: 10,
  },
  title: {
    margin: 0,
    fontSize: 30,
    lineHeight: 1.15,
    letterSpacing: "-0.02em",
  },
  subtitle: {
    margin: 0,
    color: "#4b5565",
    fontSize: 14,
  },
  statusRow: {
    display: "flex",
    alignItems: "center",
    gap: 10,
    flexWrap: "wrap",
  },
  userTag: {
    background: "#f0f7ff",
    color: "#084298",
    border: "1px solid #d5e6ff",
    borderRadius: 999,
    padding: "3px 12px",
    fontSize: 13,
    fontWeight: 600,
  },
  badge: {
    background: "#e8f8ef",
    color: "#106b36",
    border: "1px solid #c8f0d8",
    borderRadius: 999,
    padding: "3px 10px",
    fontSize: 12,
    fontWeight: 600,
  },
  codeChip: {
    background: "#f8fafc",
    color: "#334155",
    border: "1px solid #e2e8f0",
    borderRadius: 8,
    padding: "2px 8px",
    fontSize: 12,
  },
  content: {
    padding: 20,
    display: "grid",
    gap: 14,
  },
  card: {
    border: "1px solid #e5e7eb",
    borderRadius: 12,
    padding: 14,
    background: "#ffffff",
  },
  formGrid: {
    display: "grid",
    gap: 10,
    maxWidth: 460,
  },
  field: {
    width: "100%",
    boxSizing: "border-box",
    border: "1px solid #d1d5db",
    borderRadius: 10,
    background: "#ffffff",
    padding: "10px 12px",
    outline: "none",
    fontSize: 14,
  },
  actionsRow: {
    display: "flex",
    gap: 8,
    alignItems: "center",
    flexWrap: "wrap",
  },
  conversationMeta: {
    fontSize: 13,
    color: "#475569",
    background: "#f8fafc",
    border: "1px solid #e2e8f0",
    borderRadius: 8,
    padding: "6px 10px",
  },
  chatArea: {
    border: "1px solid #e5e7eb",
    borderRadius: 12,
    background: "#f8fafc",
    padding: 14,
    minHeight: 340,
    maxHeight: 520,
    overflowY: "auto",
    display: "grid",
    gap: 10,
    alignContent: "start",
  },
  empty: {
    color: "#64748b",
    fontSize: 14,
  },
  userBubbleWrap: {
    display: "flex",
    justifyContent: "flex-end",
  },
  assistantBubbleWrap: {
    display: "flex",
    justifyContent: "flex-start",
  },
  bubble: {
    maxWidth: "78%",
    borderRadius: 12,
    padding: "10px 12px",
    lineHeight: 1.45,
    whiteSpace: "pre-wrap",
    wordBreak: "break-word",
    boxShadow: "0 2px 8px rgba(15, 23, 42, 0.06)",
  },
  userBubble: {
    background: "#2563eb",
    color: "#ffffff",
    border: "1px solid #1d4ed8",
  },
  assistantBubble: {
    background: "#ffffff",
    color: "#111827",
    border: "1px solid #e2e8f0",
  },
  bubbleRole: {
    display: "block",
    fontSize: 11,
    opacity: 0.78,
    marginBottom: 6,
    fontWeight: 600,
    textTransform: "uppercase",
    letterSpacing: "0.04em",
  },
  composer: {
    display: "flex",
    gap: 8,
  },
  toolCardsWrap: {
    display: "grid",
    gap: 8,
    marginTop: 8,
  },
  toolCard: {
    border: "1px solid #dbe4f0",
    background: "#f8fbff",
    borderRadius: 10,
    padding: "8px 10px",
  },
  toolCardHeader: {
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    fontSize: 12,
    color: "#334155",
    fontWeight: 600,
    marginBottom: 6,
  },
  toolCardBadge: {
    fontSize: 11,
    border: "1px solid #c7d8ef",
    borderRadius: 999,
    padding: "1px 8px",
    color: "#335a8a",
    background: "#eef5ff",
  },
  toolCardBody: {
    fontSize: 12,
    lineHeight: 1.45,
    color: "#1e293b",
    whiteSpace: "pre-wrap",
    wordBreak: "break-word",
  },
  assistantTextBlock: {
    whiteSpace: "pre-wrap",
    wordBreak: "break-word",
    lineHeight: 1.5,
    fontSize: 15,
  },
  error: {
    margin: 0,
    padding: "10px 12px",
    background: "#fff1f1",
    border: "1px solid #fecaca",
    color: "#9f1239",
    borderRadius: 10,
    whiteSpace: "pre-wrap",
    fontSize: 14,
  },
};

function buttonStyle(kind, disabled) {
  const shared = {
    borderRadius: 10,
    border: "1px solid transparent",
    padding: "8px 12px",
    fontSize: 14,
    fontWeight: 600,
    cursor: disabled ? "not-allowed" : "pointer",
    opacity: disabled ? 0.55 : 1,
  };
  if (kind === "primary") {
    return {
      ...shared,
      background: "#2563eb",
      borderColor: "#1d4ed8",
      color: "#ffffff",
    };
  }
  return {
    ...shared,
    background: "#ffffff",
    borderColor: "#d1d5db",
    color: "#1f2937",
  };
}

function ExpandableResult({ text, maxLines = 3 }) {
  const [expanded, setExpanded] = useState(false);
  const lineCount = String(text || "").split("\n").length;
  const shouldCollapse = lineCount > maxLines || String(text || "").length > 220;

  return (
    <div>
      <div
        style={{
          whiteSpace: "pre-wrap",
          wordBreak: "break-word",
          ...(shouldCollapse && !expanded
            ? {
                display: "-webkit-box",
                WebkitLineClamp: maxLines,
                WebkitBoxOrient: "vertical",
                overflow: "hidden",
              }
            : {}),
        }}
      >
        {text}
      </div>
      {shouldCollapse ? (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          style={{
            marginTop: 6,
            border: "1px solid #c7d8ef",
            background: "#ffffff",
            color: "#335a8a",
            borderRadius: 8,
            fontSize: 11,
            padding: "2px 8px",
            cursor: "pointer",
          }}
        >
          {expanded ? "收起" : "展开"}
        </button>
      ) : null}
    </div>
  );
}

function App() {
  const coreApi = window.flopsCore;
  const [serverBaseUrl, setServerBaseUrl] = useState(DEFAULT_SERVER_URL);
  const [userId, setUserId] = useState("");
  const [password, setPassword] = useState("");
  const [session, setSession] = useState(null);
  const [conversationId, setConversationId] = useState("");
  const [messageInput, setMessageInput] = useState("");
  const [messages, setMessages] = useState([]);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [streamingText, setStreamingText] = useState("");
  const [currentAssistantBlocks, setCurrentAssistantBlocks] = useState([]);
  const [streamStatus, setStreamStatus] = useState("");
  const [runtimeInfo, setRuntimeInfo] = useState(null);
  const [runtimeCtlLoading, setRuntimeCtlLoading] = useState(false);
  const currentStreamAbortRef = useRef(null);
  const manualStopRef = useRef(false);

  const canSend = useMemo(
    () => Boolean(session && messageInput.trim() && !loading),
    [session, messageInput, loading],
  );

  function withTimeout(promise, ms, message) {
    let timerId;
    const timeoutPromise = new Promise((_, reject) => {
      timerId = setTimeout(() => reject(new Error(message)), ms);
    });
    return Promise.race([promise, timeoutPromise]).finally(() => {
      clearTimeout(timerId);
    });
  }

  async function streamChatMessage(payload, onEvent, signal) {
    if (!coreApi || !coreApi.runtimeBaseUrl) {
      throw new Error("Core bridge is not available");
    }
    const response = await fetch(`${coreApi.runtimeBaseUrl}/v1/chat/stream`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      signal,
    });
    if (!response.ok) {
      let detail = `Runtime stream failed: ${response.status}`;
      try {
        const errorPayload = await response.json();
        if (errorPayload && errorPayload.error) {
          detail = errorPayload.error;
        }
      } catch (_e) {
        // Ignore parse error and use fallback message.
      }
      throw new Error(detail);
    }
    if (!response.body) {
      throw new Error("Runtime stream response has no body");
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let shouldStop = false;
      let boundary = buffer.indexOf("\n\n");
      while (boundary !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);

        const dataLine = frame
          .split("\n")
          .map((line) => line.trim())
          .find((line) => line.startsWith("data:"));
        if (dataLine) {
          const raw = dataLine.slice(5).trim();
          if (raw) {
            try {
              const parsed = JSON.parse(raw);
              onEvent(parsed);
              if (parsed && parsed.done === true) {
                shouldStop = true;
                break;
              }
            } catch (_e) {
              // Ignore malformed frame.
            }
          }
        }
        boundary = buffer.indexOf("\n\n");
      }
      if (shouldStop) {
        try {
          reader.cancel();
        } catch (_e) {
          // ignore cancel errors
        }
        break;
      }
    }
  }

  useEffect(() => {
    if (!coreApi || typeof coreApi.session !== "function") {
      setError("Core bridge is not available. Please restart Electron app.");
      return;
    }
    coreApi
      .session()
      .then((res) => {
        if (res && res.session) {
          setSession(res.session);
          setUserId(res.session.user_id || "");
          setServerBaseUrl(res.session.server_base_url || DEFAULT_SERVER_URL);
        }
      })
      .catch((e) => setError(e.message || String(e)));

    if (typeof coreApi.runtimeInfo === "function") {
      coreApi
        .runtimeInfo()
        .then((res) => setRuntimeInfo(res))
        .catch((e) => setError(e.message || String(e)));
      const timer = setInterval(() => {
        coreApi.runtimeInfo().then((res) => setRuntimeInfo(res)).catch(() => {});
      }, 8000);
      return () => clearInterval(timer);
    }
    return undefined;
  }, [coreApi]);

  async function handleLogin(event) {
    event.preventDefault();
    setError("");
    setLoading(true);
    try {
      if (!coreApi || typeof coreApi.login !== "function") {
        throw new Error("Core bridge is not available");
      }
      const result = await coreApi.login({
        user_id: userId,
        password,
        server_base_url: serverBaseUrl,
        device_name: "FlopsDesktopGUI",
      });
      setSession(result.session);
      setPassword("");
      setMessages([]);
      setConversationId("");
      if (typeof coreApi.runtimeInfo === "function") {
        const info = await coreApi.runtimeInfo();
        setRuntimeInfo(info);
      }
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setLoading(false);
    }
  }

  async function handleStartConversation() {
    setError("");
    setLoading(true);
    try {
      if (!coreApi || typeof coreApi.startConversation !== "function") {
        throw new Error("Core bridge is not available");
      }
      const result = await coreApi.startConversation();
      setConversationId(result.conversation.id);
      setMessages([]);
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setLoading(false);
    }
  }

  async function handleSendMessage(event) {
    event.preventDefault();
    if (!canSend) {
      return;
    }
    const nextMessage = messageInput.trim();
    setMessageInput("");
    setError("");
    setLoading(true);
    setStreamingText("");
    setCurrentAssistantBlocks([]);
    setStreamStatus("thinking");
    setMessages((prev) => [...prev, { role: "user", content: nextMessage }]);

    try {
      const abortController = new AbortController();
      currentStreamAbortRef.current = abortController;
      let finalText = "";
      let streamDone = false;
      let localAssistantBlocks = [];

      const syncBlocks = () => {
        setCurrentAssistantBlocks([...localAssistantBlocks]);
        finalText = localAssistantBlocks
          .filter((b) => b.type === "text")
          .map((b) => b.content)
          .join("");
        setStreamingText(finalText);
      };

      const appendTextChunk = (chunk) => {
        if (!chunk) {
          return;
        }
        const last = localAssistantBlocks[localAssistantBlocks.length - 1];
        if (last && last.type === "text") {
          last.content += chunk;
        } else {
          localAssistantBlocks = [...localAssistantBlocks, { type: "text", content: chunk }];
        }
        syncBlocks();
      };

      const upsertToolBlock = (toolName, patch) => {
        const normalizedName = String(toolName || "unknown_tool");
        let updated = false;
        localAssistantBlocks = localAssistantBlocks.map((item) => {
          if (
            !updated &&
            item.type === "tool" &&
            item.tool_name === normalizedName &&
            item.status !== "completed"
          ) {
            updated = true;
            return { ...item, ...patch };
          }
          return item;
        });
        if (!updated) {
          localAssistantBlocks = [
            ...localAssistantBlocks,
            {
              type: "tool",
              tool_name: normalizedName,
              status: patch.status || "running",
              arguments: patch.arguments ?? "",
              result: patch.result ?? null,
            },
          ];
        }
        syncBlocks();
      };

      await withTimeout(
        streamChatMessage(
          {
            conversation_id: conversationId || undefined,
            message: nextMessage,
          },
          (eventPayload) => {
            if (eventPayload.conversation_id && !conversationId) {
              setConversationId(eventPayload.conversation_id);
            }
            if (eventPayload.error) {
              throw new Error(eventPayload.error);
            }
            if (eventPayload.type === "thinking") {
              setStreamStatus("thinking");
            }
            if (eventPayload.type === "checking_tools") {
              setStreamStatus("checking_tools");
            }
            if (eventPayload.type === "tool_start") {
              setStreamStatus("tool_running");
              upsertToolBlock(eventPayload.tool_name, {
                status: "running",
                arguments: eventPayload.arguments ?? "",
              });
            }
            if (eventPayload.type === "tool_result") {
              setStreamStatus("tool_result");
              upsertToolBlock(eventPayload.tool_name, {
                status: "completed",
                result: eventPayload.result,
              });
            }
            if (typeof eventPayload.content === "string" && eventPayload.content.length > 0) {
              setStreamStatus("streaming_text");
              appendTextChunk(eventPayload.content);
            }
            if (eventPayload.done === true) {
              streamDone = true;
            }
          },
          abortController.signal,
        ),
        90000,
        "响应超时：已自动结束本轮请求，请重试。",
      );

      if (streamDone || finalText.trim()) {
        setMessages((prev) => [
          ...prev,
          {
            role: "assistant",
            content: finalText.trim() || "(empty response)",
            blocks: localAssistantBlocks,
          },
        ]);
      }
      setStreamingText("");
      setCurrentAssistantBlocks([]);
      setStreamStatus("");
    } catch (e) {
      if (e?.name === "AbortError" && manualStopRef.current) {
        // Stop 按钮触发的中断：由 stop handler 接管 UI 收尾。
      } else {
        const message = e?.name === "AbortError" ? "已手动停止本轮执行。" : e.message || String(e);
        setError(message);
        setStreamingText("");
        setCurrentAssistantBlocks([]);
        setStreamStatus("");
      }
    } finally {
      currentStreamAbortRef.current = null;
      manualStopRef.current = false;
      setLoading(false);
    }
  }

  async function handleStopCurrentRun() {
    setError("");
    try {
      manualStopRef.current = true;
      const snapshotBlocks = currentAssistantBlocks;
      const snapshotText = streamingText;

      // 先把已显示内容固化到消息历史，避免 Stop 后消失。
      if ((snapshotBlocks && snapshotBlocks.length > 0) || (snapshotText && snapshotText.trim())) {
        const stoppedPrefix = "[已停止]\n";
        const normalizedText = (snapshotText || "").trim();
        const stoppedText = normalizedText ? `${stoppedPrefix}${normalizedText}` : "[已停止]";
        const stoppedBlocks =
          snapshotBlocks && snapshotBlocks.length > 0
            ? [
                { type: "text", content: stoppedPrefix },
                ...snapshotBlocks,
              ]
            : [{ type: "text", content: stoppedText }];
        setMessages((prev) => [
          ...prev,
          {
            role: "assistant",
            content: stoppedText,
            blocks: stoppedBlocks,
          },
        ]);
      }

      if (currentStreamAbortRef.current) {
        currentStreamAbortRef.current.abort();
      }
      if (coreApi && typeof coreApi.cancelMessage === "function" && conversationId) {
        await coreApi.cancelMessage({ conversation_id: conversationId });
      }
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setLoading(false);
      setStreamStatus("");
      setStreamingText("");
      setCurrentAssistantBlocks([]);
    }
  }

  async function handleLogout() {
    setLoading(true);
    setError("");
    try {
      if (!coreApi || typeof coreApi.logout !== "function") {
        throw new Error("Core bridge is not available");
      }
      await coreApi.logout();
      setSession(null);
      setConversationId("");
      setMessages([]);
      setStreamingText("");
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setLoading(false);
    }
  }

  async function refreshRuntimeInfo() {
    if (!coreApi || typeof coreApi.runtimeInfo !== "function") {
      return;
    }
    const info = await coreApi.runtimeInfo();
    setRuntimeInfo(info);
  }

  async function handleRuntimeStart() {
    setRuntimeCtlLoading(true);
    setError("");
    try {
      if (!coreApi || typeof coreApi.runtimeStart !== "function") {
        throw new Error("Core bridge is not available");
      }
      await coreApi.runtimeStart();
      await refreshRuntimeInfo();
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setRuntimeCtlLoading(false);
    }
  }

  async function handleRuntimeRestart() {
    setRuntimeCtlLoading(true);
    setError("");
    try {
      if (!coreApi || typeof coreApi.runtimeRestart !== "function") {
        throw new Error("Core bridge is not available");
      }
      await coreApi.runtimeRestart();
      await refreshRuntimeInfo();
    } catch (e) {
      setError(e.message || String(e));
    } finally {
      setRuntimeCtlLoading(false);
    }
  }

  return (
    <div style={styles.page}>
      <div style={styles.shell}>
        <div style={styles.header}>
          <h2 style={styles.title}>Flops Desktop</h2>
          <p style={styles.subtitle}>Core-first Auth + Chat</p>
          {session ? (
            <div style={styles.statusRow}>
              <span style={styles.userTag}>{session.user_id}</span>
              <span style={styles.badge}>Connected</span>
              <code style={styles.codeChip}>{session.server_base_url}</code>
              {runtimeInfo?.device?.device_id ? (
                <code style={styles.codeChip}>device: {runtimeInfo.device.device_id}</code>
              ) : null}
              <span style={styles.codeChip}>
                executor: {runtimeInfo?.executor?.registered ? "registered" : "pending"}
              </span>
              <button
                onClick={handleRuntimeStart}
                disabled={runtimeCtlLoading}
                style={buttonStyle("secondary", runtimeCtlLoading)}
              >
                Start Core
              </button>
              <button
                onClick={handleRuntimeRestart}
                disabled={runtimeCtlLoading}
                style={buttonStyle("secondary", runtimeCtlLoading)}
              >
                Restart Core
              </button>
              <button onClick={handleLogout} disabled={loading} style={buttonStyle("secondary", loading)}>
                Logout
              </button>
            </div>
          ) : (
            <div style={styles.statusRow}>
              <span style={styles.badge}>Not logged in</span>
              <code style={styles.codeChip}>{serverBaseUrl}</code>
            </div>
          )}
        </div>

        <div style={styles.content}>
          {error ? <p style={styles.error}>{error}</p> : null}

          {!session ? (
            <div style={styles.card}>
              <form onSubmit={handleLogin} style={styles.formGrid}>
                <input
                  style={styles.field}
                  placeholder="Server URL"
                  value={serverBaseUrl}
                  onChange={(e) => setServerBaseUrl(e.target.value)}
                  disabled={loading}
                />
                <input
                  style={styles.field}
                  placeholder="User ID"
                  value={userId}
                  onChange={(e) => setUserId(e.target.value)}
                  disabled={loading}
                />
                <input
                  style={styles.field}
                  placeholder="Password"
                  type="password"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  disabled={loading}
                />
                <div style={styles.actionsRow}>
                  <button type="submit" disabled={loading || !userId || !password} style={buttonStyle("primary", loading || !userId || !password)}>
                    {loading ? "Logging in..." : "Login"}
                  </button>
                </div>
              </form>
            </div>
          ) : (
            <>
              <div style={styles.actionsRow}>
                <button onClick={handleStartConversation} disabled={loading} style={buttonStyle("secondary", loading)}>
                  New Conversation
                </button>
                <span style={styles.conversationMeta}>
                  Conversation: {conversationId || "auto create on first send"}
                </span>
              </div>

              <div style={styles.chatArea}>
                {messages.length === 0 ? (
                  <div style={styles.empty}>No messages yet. Start with a greeting.</div>
                ) : (
                  messages.map((msg, idx) => {
                    const isUser = msg.role === "user";
                    return (
                      <div key={`${msg.role}-${idx}`} style={isUser ? styles.userBubbleWrap : styles.assistantBubbleWrap}>
                        <div style={{ ...styles.bubble, ...(isUser ? styles.userBubble : styles.assistantBubble) }}>
                          <span style={styles.bubbleRole}>{isUser ? "You" : "Flops"}</span>
                          {!isUser && msg.blocks && msg.blocks.length > 0 ? (
                            <div style={styles.toolCardsWrap}>
                              {msg.blocks.map((block, blockIdx) =>
                                block.type === "text" ? (
                                  <div key={`msg-text-${idx}-${blockIdx}`} style={styles.assistantTextBlock}>
                                    {block.content}
                                  </div>
                                ) : (
                                  <div key={`msg-tool-${idx}-${blockIdx}`} style={styles.toolCard}>
                                    <div style={styles.toolCardHeader}>
                                      <span>{block.tool_name}</span>
                                      <span style={styles.toolCardBadge}>{block.status}</span>
                                    </div>
                                    {block.arguments ? (
                                      <div style={styles.toolCardBody}>args: {String(block.arguments)}</div>
                                    ) : null}
                                    {block.result ? (
                                      <div style={styles.toolCardBody}>
                                        <ExpandableResult
                                          text={`result: ${JSON.stringify(block.result, null, 2)}`}
                                        />
                                      </div>
                                    ) : null}
                                  </div>
                                ),
                              )}
                            </div>
                          ) : (
                            msg.content
                          )}
                        </div>
                      </div>
                    );
                  })
                )}
                {loading ? (
                  <div style={styles.assistantBubbleWrap}>
                    <div style={{ ...styles.bubble, ...styles.assistantBubble }}>
                      <span style={styles.bubbleRole}>Flops (streaming)</span>
                      {streamStatus === "checking_tools" ? "Checking tools..." : null}
                      {streamStatus === "tool_running" ? "Running local tools..." : null}
                      {currentAssistantBlocks.length > 0 ? (
                        <div style={styles.toolCardsWrap}>
                          {currentAssistantBlocks.map((block, idx) =>
                            block.type === "text" ? (
                              <div key={`stream-text-${idx}`} style={styles.assistantTextBlock}>
                                {block.content}
                              </div>
                            ) : (
                              <div key={`stream-tool-${idx}`} style={styles.toolCard}>
                                <div style={styles.toolCardHeader}>
                                  <span>{block.tool_name}</span>
                                  <span style={styles.toolCardBadge}>{block.status}</span>
                                </div>
                                {block.arguments ? (
                                  <div style={styles.toolCardBody}>args: {String(block.arguments)}</div>
                                ) : null}
                                {block.result ? (
                                  <div style={styles.toolCardBody}>
                                    <ExpandableResult
                                      text={`result: ${JSON.stringify(block.result, null, 2)}`}
                                    />
                                  </div>
                                ) : null}
                              </div>
                            ),
                          )}
                        </div>
                      ) : null}
                      {currentAssistantBlocks.length === 0 ? (
                        <div style={styles.toolCardsWrap}>
                          <div style={styles.assistantTextBlock}>
                            {streamingText || "Thinking..."}
                          </div>
                        </div>
                      ) : null}
                    </div>
                  </div>
                ) : null}
              </div>

              <form onSubmit={handleSendMessage} style={styles.composer}>
                <input
                  style={styles.field}
                  value={messageInput}
                  onChange={(e) => setMessageInput(e.target.value)}
                  placeholder="Type a message"
                  disabled={loading}
                />
                <button type="submit" disabled={!canSend} style={buttonStyle("primary", !canSend)}>
                  {loading ? "Sending..." : "Send"}
                </button>
                <button
                  type="button"
                  onClick={handleStopCurrentRun}
                  disabled={!loading}
                  style={buttonStyle("secondary", !loading)}
                >
                  Stop
                </button>
              </form>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

const root = createRoot(document.getElementById("root"));
root.render(<App />);
