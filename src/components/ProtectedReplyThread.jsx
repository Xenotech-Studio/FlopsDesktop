import React, { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import ReplyRecommendations from "./ReplyRecommendations.jsx";
import { prependConversationResumeSuggestion } from "../lib/conversationResumeSuggestion.js";
import { watchProtectedReplies } from "../lib/watchProtectedReplies.js";

export default function ProtectedReplyThread({
  conversationId, enabled, canChoose, composerEmpty = true, nativeReply, onEditing, onOptionsAvailable, composerHost, controlRef, writeComposer, accountId,
  resumeAccount, resumeText, isResumeCurrent, onResumeHistory, onSubmitStarted,
}) {
  const [state, setState] = useState(null);
  const [draft, setDraft] = useState(null);
  const [sending, setSending] = useState(false);
  const [error, setError] = useState("");
  const [linked, setLinked] = useState(false);
  const current = useRef(null);
  const attempt = useRef(null);
  const selected = useRef(null);
  const draftRef = useRef(null);
  const submitting = useRef(false);
  const offerIdentity = offer => JSON.stringify([offer?.options_id, offer?.scope]);
  const updateDraft = useCallback(text => {
    draftRef.current = text;
    setDraft(text);
  }, []);
  const closeDraft = useCallback(() => {
    const hadDraft = draftRef.current !== null;
    updateDraft(null);
    setLinked(false);
    if (hadDraft) writeComposer(null);
  }, [updateDraft, writeComposer]);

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
    closeDraft();
    setSending(false);
    setError("");
    if (!enabled || !nativeReply) return () => load.abort();
    const resetSelection = () => {
      selected.current = null;
      attempt.current = null;
      submitting.current = false;
      closeDraft();
      setSending(false);
    };
    const watcher = watchProtectedReplies({
      conversationId,
      load: () => request("snapshot", {}, load.signal),
      update: ({ offer, messages, eligible }) => {
        setState({ conversationId, accountId, offer, messages: messages || [],
          resumeHistoryKnown: eligible !== false && Array.isArray(messages) && messages.length === 0 });
        const pending = attempt.current;
        if (pending && messages?.some(message => message.role === "user" && message.turn_id === pending.turn_id)) {
          resetSelection();
          setError("");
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
  }, [conversationId, nativeReply, enabled, accountId, closeDraft]);

  const currentState = enabled && state?.conversationId === conversationId && state.accountId === accountId;
  const validOffer = currentState && state.offer &&
    (!state.offer.expires_at || state.offer.expires_at * 1000 > Date.now());
  const editing = Boolean(currentState && draft !== null && (validOffer || attempt.current));
  const safeResumeHistory = Boolean(currentState && state.resumeHistoryKnown);
  const hasOffer = Boolean(validOffer);
  useEffect(() => {
    onResumeHistory?.({ id: conversationId, account: resumeAccount, safe: safeResumeHistory, hasOffer });
  }, [conversationId, resumeAccount, safeResumeHistory, hasOffer, onResumeHistory]);
  useEffect(() => {
    if (!state?.offer?.expires_at) return undefined;
    const expire = setTimeout(() => {
      setState(value => value?.offer === state.offer ? { ...value, offer: null } : value);
      if (attempt.current) return;
      selected.current = null;
      closeDraft();
    }, Math.max(0, state.offer.expires_at * 1000 - Date.now()));
    return () => clearTimeout(expire);
  }, [state?.offer, closeDraft]);
  const candidateOptions = validOffer && canChoose && !attempt.current && !sending
    ? prependConversationResumeSuggestion(resumeText, state.offer.options) : null;
  const effectiveLinked = Boolean(editing && linked && candidateOptions?.includes(draft));
  const options = candidateOptions && (editing ? effectiveLinked : composerEmpty)
    ? candidateOptions : null;
  const hasAvailableOptions = Boolean(options?.length);
  const readOnly = sending || Boolean(attempt.current);
  const canSubmit = editing && !sending && draft.length <= 4096 && Boolean(draft.trim());
  useLayoutEffect(() => {
    onEditing(editing ? { conversationId, accountId, linked: effectiveLinked, readOnly, canSubmit } : null);
  }, [editing, conversationId, accountId, effectiveLinked, readOnly, canSubmit, onEditing]);
  useLayoutEffect(() => {
    onOptionsAvailable?.(hasAvailableOptions ? { conversationId, accountId, available: true } : null);
    return () => {
      onOptionsAvailable?.(null);
    };
  }, [hasAvailableOptions, conversationId, accountId, onOptionsAvailable]);
  useEffect(() => {
    if (linked && !effectiveLinked) setLinked(false);
  }, [linked, effectiveLinked]);

  async function submit(text) {
    if (submitting.current || !currentState || current.current?.load.signal.aborted ||
      !text?.trim() || text.length > 4096) return;
    if (!attempt.current) {
      if (!validOffer || !state.offer.scope || selected.current !== offerIdentity(state.offer)) return;
      attempt.current = { scope: state.offer.scope, options_id: state.offer.options_id, turn_id: crypto.randomUUID(), text };
    }
    const scope = current.current;
    const pending = attempt.current;
    const isCurrent = () => current.current === scope && !scope.load.signal.aborted && attempt.current === pending;
    onSubmitStarted?.();
    submitting.current = true;
    setSending(true);
    setLinked(false);
    setError("");
    const fromButton = draftRef.current === null;
    updateDraft(text);
    if (fromButton) writeComposer(text);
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

  function selectDraft(option) {
    if (option === resumeText && !isResumeCurrent?.(option)) return false;
    selected.current = offerIdentity(state.offer);
    updateDraft(option);
    setLinked(true);
    writeComposer(option);
    return true;
  }
  function selectNext() {
    if (!options?.length) return false;
    const currentIndex = effectiveLinked ? options.indexOf(draft) : -1;
    if (currentIndex === options.length - 1) {
      closeDraft();
      return true;
    }
    return selectDraft(options[currentIndex + 1]);
  }
  useImperativeHandle(controlRef, () => ({
    selectNext,
    hasDraft: () => draftRef.current !== null,
    changeDraft(text, meta = {}) {
      if (attempt.current || sending) return;
      const isEmpty = typeof meta.isEmpty === "boolean" ? meta.isEmpty : text === "";
      const isPlain = meta.isPlain !== false;
      const isComposing = Boolean(meta.isComposing);
      if (isEmpty) {
        if (draftRef.current !== null) {
          updateDraft(null);
          setLinked(false);
        }
        return;
      }
      if (isPlain && !isComposing && candidateOptions?.includes(text)) {
        if (text === resumeText && !isResumeCurrent?.(text)) {
          if (draftRef.current !== null) {
            if (text !== draftRef.current) updateDraft(text);
            setLinked(false);
          }
          return;
        }
        selected.current = offerIdentity(state.offer);
        if (text !== draftRef.current) updateDraft(text);
        setLinked(true);
        return;
      }
      if (draftRef.current === null) return;
      if (text !== draftRef.current) updateDraft(text);
      setLinked(false);
    },
    submitDraft() {
      if (draftRef.current === null) return false;
      void submit(draftRef.current);
      return true;
    },
    cancelDraft() {
      if (draftRef.current === null || attempt.current) return false;
      setError("");
      closeDraft();
      return true;
    },
  }));

  if (!currentState) return null;

  const controls = <>
    <ReplyRecommendations options={options} onSelect={option => {
      if (option === resumeText && !isResumeCurrent?.(option)) return;
      selected.current = offerIdentity(state.offer);
      void submit(option);
    }} selected={effectiveLinked ? draft : null} />
    {(sending || error) && <span role="status">{sending ? "正在发送…" : error}</span>}
  </>;

  return (
    <section aria-label="受保护的对话内容">
      {state.messages.map(message => <p key={message.turn_id + message.role}>{message.text}</p>)}
      {composerHost ? createPortal(controls, composerHost) : controls}
    </section>
  );
}
