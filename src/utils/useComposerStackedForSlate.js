import { useLayoutEffect, useRef, useState } from "react";

/**
 * 多行 stacked 布局（Slate）：与 FlopsWeb Chat.jsx 一致——内容非空时一旦多行则粘滞到清空为止。
 */
export function useComposerStackedForSlate({ isEmpty, isMultiline }) {
  const [composerStacked, setComposerStacked] = useState(false);
  const stickyMultilineRef = useRef(false);

  useLayoutEffect(() => {
    if (isEmpty) {
      stickyMultilineRef.current = false;
    } else if (isMultiline) {
      stickyMultilineRef.current = true;
    }
    const next = !isEmpty && stickyMultilineRef.current;
    setComposerStacked((prev) => (prev !== next ? next : prev));
  }, [isEmpty, isMultiline]);

  return composerStacked;
}
