import React, { useEffect, useLayoutEffect, useState } from "react";
import { watchProtectedReplies } from "../lib/watchProtectedReplies.js";

/**
 * Loads encrypted-Agent reply offers and historical sealed turns via Core
 * (`/protected-replies/snapshot`). Unadopted offers stay encrypted under K_agent
 * in storage/transit and are cleared immediately on hide, disconnect, expiry,
 * or authorization revocation. Adopted recommendations are handed up via
 * `onOfferChange` and sent as ordinary user text through the standard chat_v2 flow;
 * historical sealed turns remain readable here while authorized.
 */
export default function ProtectedReplyThread({
  conversationId, enabled, nativeReply, accountId, resumeAccount, onResumeHistory, onOfferChange,
}) {
  const [state, setState] = useState(null);

  useEffect(() => {
    const load = new AbortController();
    setState(null);
    if (!enabled || !nativeReply) return () => load.abort();
    async function readSnapshot(signal) {
      if (load.signal.aborted || signal?.aborted) return {};
      const result = await nativeReply({ conversation_id: conversationId, operation: "snapshot" });
      return (load.signal.aborted || signal?.aborted) ? {} : result || {};
    }
    const watcher = watchProtectedReplies({
      conversationId,
      load: readSnapshot,
      update: ({ offer, messages, eligible, generating }) => {
        setState({
          conversationId,
          accountId,
          offer: offer || null,
          generating: Boolean(eligible !== false && !offer?.options?.length && generating === true),
          messages: Array.isArray(messages) ? messages : [],
          resumeHistoryKnown: eligible !== false && Array.isArray(messages) && messages.length === 0,
        });
      },
      invalidate: offerOnly => {
        setState(value => (offerOnly && value
          ? { ...value, offer: null, generating: false, resumeHistoryKnown: false }
          : null));
      },
    });
    return () => {
      watcher.stop();
      load.abort();
    };
  }, [conversationId, nativeReply, enabled, accountId]);

  const currentState = enabled && state?.conversationId === conversationId && state.accountId === accountId;
  const validOffer = Boolean(
    currentState &&
    state.offer?.options?.length &&
    (!state.offer.expires_at || state.offer.persistent === true || state.offer.expires_at * 1000 > Date.now()),
  );
  const isGenerating = Boolean(currentState && !validOffer && state.generating === true);
  const safeResumeHistory = Boolean(currentState && state.resumeHistoryKnown);

  useEffect(() => {
    onResumeHistory?.({ id: conversationId, account: resumeAccount, safe: safeResumeHistory, hasOffer: validOffer });
  }, [conversationId, resumeAccount, safeResumeHistory, validOffer, onResumeHistory]);

  useLayoutEffect(() => {
    if (validOffer) {
      onOfferChange?.({ conversationId, accountId, offer: state.offer, generating: false });
    } else if (isGenerating) {
      onOfferChange?.({ conversationId, accountId, offer: null, generating: true });
    } else {
      onOfferChange?.(null);
    }
    return () => {
      onOfferChange?.(null);
    };
  }, [validOffer, isGenerating, conversationId, accountId, state?.offer, onOfferChange]);

  useEffect(() => {
    if (!state?.offer?.expires_at || state.offer.persistent === true) return undefined;
    const deadlineMs = state.offer.expires_at * 1000;
    let timer;
    const scheduleExpiry = () => {
      const remaining = deadlineMs - Date.now();
      if (remaining <= 0) {
        setState(value => (value?.offer === state.offer ? { ...value, offer: null } : value));
        return;
      }
      timer = setTimeout(() => {
        if (Date.now() >= deadlineMs) {
          setState(value => (value?.offer === state.offer ? { ...value, offer: null } : value));
        } else {
          scheduleExpiry();
        }
      }, Math.min(2_147_483_647, remaining));
    };
    scheduleExpiry();
    return () => clearTimeout(timer);
  }, [state?.offer]);

  if (!currentState || !state.messages.length) return null;

  return (
    <section aria-label="受保护的对话内容">
      <p role="note">历史受保护续聊（仅只读展示，不进入后续普通对话上下文）</p>
      {state.messages.map(message => <p key={message.turn_id + message.role}>{message.text}</p>)}
    </section>
  );
}
