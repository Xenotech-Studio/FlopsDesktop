import { useLayoutEffect, useRef, useState } from "react";
import { computeNextStackedLayoutState } from "./composerMultilineLayout.mjs";

/**
 * 多行 stacked 布局（Slate）：与 FlopsWeb Chat.jsx 一致——内容非空时一旦多行则粘滞到清空为止，
 * 并在跨会话切换或整篇文档替换时重置粘滞（若从 stacked 回到单行宽度，同帧同步复测一次）。
 */
export function useComposerStackedForSlate({
  isEmpty,
  isMultiline,
  resetKey,
  replaceEpoch = 0,
  onReverifySingleLine,
}) {
  const [composerStacked, setComposerStacked] = useState(false);
  const stickyMultilineRef = useRef(false);
  const prevResetKeyRef = useRef(resetKey);
  const prevReplaceEpochRef = useRef(replaceEpoch);
  const pendingReverifyRef = useRef(false);

  useLayoutEffect(() => {
    const result = computeNextStackedLayoutState({
      prevSticky: stickyMultilineRef.current,
      prevResetKey: prevResetKeyRef.current,
      prevReplaceEpoch: prevReplaceEpochRef.current,
      isEmpty,
      isMultiline,
      resetKey,
      replaceEpoch,
    });
    prevResetKeyRef.current = resetKey;
    prevReplaceEpochRef.current = replaceEpoch;
    stickyMultilineRef.current = result.nextSticky;
    if (result.shouldReverifySingleLine) {
      pendingReverifyRef.current = true;
    } else if (result.stacked || isEmpty) {
      pendingReverifyRef.current = false;
    }
    setComposerStacked((prev) => (prev !== result.stacked ? result.stacked : prev));
  }, [isEmpty, isMultiline, resetKey, replaceEpoch]);

  useLayoutEffect(() => {
    if (!composerStacked && !isEmpty && pendingReverifyRef.current) {
      pendingReverifyRef.current = false;
      onReverifySingleLine?.();
    }
  }, [composerStacked, isEmpty, onReverifySingleLine]);

  return composerStacked;
}
