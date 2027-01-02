import React, { useState, useEffect, useCallback, useRef } from "react";

/**
 * 可编辑标题：contenteditable h1，Enter 保存，Escape 取消，失焦保存
 */
export default function EditableTitle({
  title,
  onSave,
  placeholder = "无标题",
  className = "doc-title-container",
  titleClassName = "doc-title-display",
  style,
}) {
  const [isSaving, setIsSaving] = useState(false);
  const [isFocused, setIsFocused] = useState(false);
  const titleRef = useRef(null);
  const lastSavedTitleRef = useRef(title || "");

  const updateEmptyState = useCallback(() => {
    if (!titleRef.current) return;
    const text = (titleRef.current.textContent || "").trim();
    if (text === "") {
      titleRef.current.classList.add("empty");
    } else {
      titleRef.current.classList.remove("empty");
    }
    if (text !== lastSavedTitleRef.current) {
      titleRef.current.setAttribute("data-editable-title-dirty", "true");
    } else {
      titleRef.current.removeAttribute("data-editable-title-dirty");
    }
  }, []);

  useEffect(() => {
    if (titleRef.current && document.activeElement !== titleRef.current) {
      const currentText = (titleRef.current.textContent || "").trim();
      const newTitle = title || "";
      if (currentText !== newTitle) {
        titleRef.current.textContent = newTitle;
        lastSavedTitleRef.current = newTitle;
      }
      // 挂载/更新时无条件同步 empty 态：标题为空（如未加载到）时也加上 .empty，
      // 让 data-placeholder（“无标题”）占位符能渲染，而非留一个空白盒子。
      updateEmptyState();
    }
  }, [title, updateEmptyState]);

  const getTextContent = useCallback(() => {
    if (!titleRef.current) return "";
    return (titleRef.current.textContent || "").replace(/[\r\n]+/g, "").trim();
  }, []);

  const handleSave = useCallback(async () => {
    if (!onSave || isSaving) return;

    const textContent = getTextContent();
    const lastSaved = lastSavedTitleRef.current;

    if (textContent !== lastSaved) {
      setIsSaving(true);
      try {
        await onSave(textContent);
        lastSavedTitleRef.current = textContent;
        updateEmptyState();
      } catch {
        if (titleRef.current) {
          titleRef.current.textContent = lastSaved;
          updateEmptyState();
        }
      } finally {
        setIsSaving(false);
      }
    }
    updateEmptyState();
  }, [onSave, getTextContent, isSaving, updateEmptyState]);

  const handleCancel = useCallback(() => {
    if (titleRef.current) {
      titleRef.current.textContent = lastSavedTitleRef.current;
      updateEmptyState();
    }
  }, [updateEmptyState]);

  const handlePaste = useCallback(
    (e) => {
      e.preventDefault();
      const pastedText = (e.clipboardData || window.clipboardData).getData("text");
      const cleanedText = pastedText.replace(/[\r\n]+/g, "").trim();

      if (titleRef.current) {
        const selection = window.getSelection();
        const range = selection.rangeCount > 0 ? selection.getRangeAt(0) : null;

        if (range) {
          range.deleteContents();
          const textNode = document.createTextNode(cleanedText);
          range.insertNode(textNode);
          range.setStartAfter(textNode);
          range.collapse(true);
          selection.removeAllRanges();
          selection.addRange(range);
        } else {
          titleRef.current.textContent = (titleRef.current.textContent || "") + cleanedText;
          const newRange = document.createRange();
          const textNode = titleRef.current.firstChild || titleRef.current;
          newRange.selectNodeContents(textNode);
          newRange.collapse(false);
          selection.removeAllRanges();
          selection.addRange(newRange);
        }

        updateEmptyState();
      }
    },
    [updateEmptyState],
  );

  const handleInput = useCallback(() => {
    if (titleRef.current) {
      const text = titleRef.current.textContent || "";
      const cleanedText = text.replace(/[\r\n]+/g, "");
      if (text !== cleanedText) {
        const selection = window.getSelection();
        const range = selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
        const cursorOffset = range ? range.startOffset : 0;
        const beforeText = cleanedText.substring(0, cursorOffset);

        titleRef.current.textContent = cleanedText;

        if (range) {
          const newRange = document.createRange();
          const textNode = titleRef.current.firstChild || titleRef.current;
          const newOffset = Math.min(beforeText.length, textNode.textContent.length);
          newRange.setStart(textNode, newOffset);
          newRange.setEnd(textNode, newOffset);
          selection.removeAllRanges();
          selection.addRange(newRange);
        }
      }
    }
    updateEmptyState();
  }, [updateEmptyState]);

  const handleKeyDown = useCallback(
    (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        titleRef.current?.blur();
      } else if (e.key === "Escape") {
        e.preventDefault();
        handleCancel();
        titleRef.current?.blur();
      } else if (e.shiftKey || e.ctrlKey || e.metaKey) {
        if (e.key === "Enter") e.preventDefault();
      }
    },
    [handleCancel],
  );

  const handleClick = useCallback(() => {
    if (titleRef.current) {
      const text = getTextContent();
      if (text === "") {
        titleRef.current.classList.remove("empty");
        setTimeout(() => {
          if (titleRef.current) {
            titleRef.current.focus();
            const range = document.createRange();
            const sel = window.getSelection();
            range.selectNodeContents(titleRef.current);
            range.collapse(false);
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }, 0);
      }
    }
  }, [getTextContent]);

  const handleFocus = useCallback(() => {
    setIsFocused(true);
    updateEmptyState();
  }, [updateEmptyState]);

  const handleBlur = useCallback(() => {
    setIsFocused(false);
    if (titleRef.current) {
      const cleanedText = getTextContent();
      titleRef.current.textContent = cleanedText;
      updateEmptyState();
    }
    handleSave();
  }, [handleSave, getTextContent, updateEmptyState]);

  useEffect(() => {
    if (titleRef.current) {
      titleRef.current.textContent = title || "";
      lastSavedTitleRef.current = title || "";
      updateEmptyState();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 仅挂载时初始化
  }, []);

  return (
    <div className={className} style={style}>
      <h1
        ref={titleRef}
        className={titleClassName}
        contentEditable={true}
        suppressContentEditableWarning={true}
        spellCheck={false}
        autoCorrect="off"
        autoCapitalize="off"
        autoComplete="off"
        onInput={handleInput}
        onPaste={handlePaste}
        onKeyDown={handleKeyDown}
        onClick={handleClick}
        onFocus={handleFocus}
        onBlur={handleBlur}
        data-editable-title-managed="true"
        data-editable-title-editing={isFocused ? "true" : undefined}
        data-editable-title-saving={isSaving ? "true" : undefined}
        onDragOver={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        onDrop={(e) => {
          e.preventDefault();
          e.stopPropagation();
        }}
        data-placeholder={placeholder}
      />
    </div>
  );
}
