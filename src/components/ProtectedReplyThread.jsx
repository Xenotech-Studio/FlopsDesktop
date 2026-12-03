import React, { useEffect, useImperativeHandle, useRef, useState } from "react";
import { createPortal } from "react-dom";
import ReplyRecommendations from "./ReplyRecommendations.jsx";
import { watchProtectedReplies } from "../lib/watchProtectedReplies.js";

export default function ProtectedReplyThread({
  conversationId, enabled, canChoose, nativeReply, onEditing, composerHost, controlRef, focusComposer, accountId,
}) {
  const [state, setState] = useState(null);
  const [draft, setDraft] = useState(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [linked, setLinked] = useState(false);
  const current = useRef(null);
  const attempt = useRef(null);
  const selected = useRef(null);
  const input = useRef(null);
  const composing = useRef(false);
  const submitting = useRef(false);
  const offerIdentity = offer => JSON.stringify([offer?.options_id, offer?.scope]);

  async function request(operation, data, signal) {
    if (signal.aborted) return {};
    const result = await nativeReply({ conversation_id: conversationId, operation, ...data });
    return signal.aborted ? {} : result || {};
  }

  useEffect(() => {
    const load = new AbortController();
    const scope = { conversationId, load };
    current.current = scope;
    attempt.current = null;
    selected.current = null;
    submitting.current = false;
    setState(null);
    setDraft(null);
    setSending(false);
    setError("");
    setLinked(false);
    if (!enabled || !nativeReply) return () => load.abort();
    const resetSelection = () => {
      selected.current = null;
      attempt.current = null;
      submitting.current = false;
      setDraft(null);
      setLinked(false);
      setSending(false);
    };
    const watcher = watchProtectedReplies({
      conversationId,
      load: () => request("snapshot", {}, load.signal),
      update: ({ offer, messages, eligible }) => {
        setState({ conversationId, accountId, offer, messages: messages || [] });
        const pending = attempt.current;
        if (pending && messages?.some(message => message.role === "user" && message.turn_id === pending.turn_id)) {
          resetSelection();
          setError("");
          requestAnimationFrame(() => focusComposer?.());
          return;
        }
        // While a protected run is active the server omits the offer from snapshots.
        if (pending && !offer && eligible !== false) return;
        if (selected.current !== offerIdentity(offer)) resetSelection();
      },
      invalidate: offerOnly => {
        setState(value => offerOnly && value ? { ...value, offer: null } : null);
        if (!offerOnly || !attempt.current) resetSelection();
      },
    });
    scope.refresh = watcher.refresh;
    return () => {
      watcher.stop();
      load.abort();
    };
  }, [conversationId, nativeReply, enabled, accountId]);

  const currentState = enabled && state?.conversationId === conversationId && state.accountId === accountId;
  const validOffer = currentState && state.offer &&
    (!state.offer.expires_at || state.offer.expires_at * 1000 > Date.now());
  const editing = Boolean(currentState && draft !== null && (validOffer || attempt.current));
  useEffect(() => {
    if (!state?.offer?.expires_at) return undefined;
    const expire = setTimeout(() => {
      setState(value => value?.offer === state.offer ? { ...value, offer: null } : value);
      if (attempt.current) return;
      selected.current = null;
      setDraft(null);
      setLinked(false);
    }, Math.max(0, state.offer.expires_at * 1000 - Date.now()));
    return () => clearTimeout(expire);
  }, [state?.offer]);
  useEffect(() => {
    onEditing(editing);
    return () => onEditing(false);
  }, [editing, onEditing]);
  useEffect(() => {
    if (editing) input.current?.focus();
  }, [editing]);

  function closeDraft() {
    setDraft(null);
    setLinked(false);
    requestAnimationFrame(() => focusComposer?.());
  }

  async function submit(text) {
    if (submitting.current || !currentState || !text?.trim()) return;
    if (!attempt.current) {
      if (!validOffer || !state.offer.scope || selected.current !== offerIdentity(state.offer)) return;
      attempt.current = { scope: state.offer.scope, options_id: state.offer.options_id, turn_id: crypto.randomUUID(), text };
    }
    const scope = current.current;
    const pending = attempt.current;
    const isCurrent = () => current.current === scope && !scope.load.signal.aborted && attempt.current === pending;
    submitting.current = true;
    setSending(true);
    setLinked(false);
    setError("");
    setDraft(text);
    try {
      const receipt = await request("submit", pending, scope.load.signal);
      if (!isCurrent()) return;
      if (receipt.state === "accepted") {
        attempt.current = null;
        closeDraft();
      } else if (receipt.state === "revoked") {
        attempt.current = null;
        closeDraft();
        setState(value => value ? { ...value, offer: null } : value);
        setError("推荐回复已失效，请重新选择。");
      } else if (["failed", "cancelled", "invalid", "history_limit"].includes(receipt.state)) {
        attempt.current = null;
        setError("发送失败。");
      } else {
        setError("发送未确认，可重试。");
      }
      scope.refresh?.();
    } catch {
      if (isCurrent()) {
        setError("发送未确认，可重试。");
        scope.refresh?.();
      }
    } finally {
      if (current.current === scope && !scope.load.signal.aborted && (!attempt.current || attempt.current === pending)) {
        submitting.current = false;
        setSending(false);
      }
    }
  }

  const options = validOffer && canChoose &&
    !attempt.current && !sending && (!editing || linked) ? state?.offer?.options : null;
  function selectNext() {
    if (!options?.length) return false;
    selected.current = offerIdentity(state.offer);
    setDraft(options[(options.indexOf(draft) + 1) % options.length]);
    setLinked(true);
    return true;
  }
  useImperativeHandle(controlRef, () => ({ selectNext }));

  if (!currentState) return null;

  const controls = <>
    <ReplyRecommendations options={options} onSelect={option => {
      selected.current = offerIdentity(state.offer);
      void submit(option);
    }} selected={linked ? draft : null} />
    {editing && (
      <form className="protected-reply-composer" onSubmit={event => {
        event.preventDefault();
        event.stopPropagation();
        void submit(draft);
      }}>
        <textarea ref={input} aria-label="受保护的回复" value={draft} readOnly={sending || !!attempt.current}
          onChange={event => { setDraft(event.target.value); setLinked(false); }}
          onCompositionStart={() => { composing.current = true; }}
          onCompositionEnd={() => { composing.current = false; }}
          onKeyDown={event => {
            if (event.defaultPrevented || composing.current || event.nativeEvent.isComposing ||
                event.nativeEvent.keyCode === 229 || event.shiftKey || event.metaKey || event.ctrlKey || event.altKey) return;
            if (event.key === "Tab" && selectNext()) event.preventDefault();
            if (event.key === "Enter") {
              event.preventDefault();
              if (!event.repeat) void submit(draft);
            }
          }}
          autoComplete="off" spellCheck={false} maxLength={4096} />
        <button disabled={sending || !draft.trim()} type="submit">发送</button>
        <button disabled={sending || !!attempt.current} type="button" onClick={closeDraft}>取消</button>
      </form>
    )}
    {(sending || error) && <span role="status">{sending ? "正在发送…" : error}</span>}
  </>;

  return (
    <section aria-label="受保护的对话内容">
      {state.messages.map(message => <p key={message.turn_id + message.role}>{message.text}</p>)}
      {composerHost ? createPortal(controls, composerHost) : controls}
    </section>
  );
}
