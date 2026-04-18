import { useCallback, useRef, useState } from "react";
import { uploadFilesForChatApi } from "../apis/file_to_url.js";

/** @param {Array<{ status?: string, cosUrl?: string | null }>} pendingAttachments */
export function getReadyCosUrlsFromPendingAttachments(pendingAttachments) {
  return (pendingAttachments || [])
    .filter((a) => a.status === "ready" && a.cosUrl)
    .map((a) => a.cosUrl);
}

/**
 * @param {string} textTrim
 * @param {string[]} readyUrls
 * @returns {string | Array<{ type: string, text?: string, image_url?: { url: string } }>}
 */
export function buildMultimodalUserMessage(textTrim, readyUrls) {
  const urls = readyUrls || [];
  if (urls.length === 0) {
    return textTrim;
  }
  const parts = [];
  parts.push({ type: "text", text: textTrim || "请结合图片回复。" });
  for (const u of urls) {
    parts.push({ type: "image_url", image_url: { url: u } });
  }
  return parts;
}

/**
 * @param {{ getServerBaseUrl: () => string, getUploadHeaders?: () => Record<string, string> }} opts
 */
export function useChatImageAttachments({ getServerBaseUrl, getUploadHeaders }) {
  const [pendingAttachments, setPendingAttachments] = useState([]);
  const attachmentInputRef = useRef(null);

  const uploadOne = useCallback(
    async (file) => {
      const baseUrl = getServerBaseUrl();
      const headers = typeof getUploadHeaders === "function" ? getUploadHeaders() : {};
      const [uploaded] = await uploadFilesForChatApi([file], { baseUrl, headers });
      return uploaded;
    },
    [getServerBaseUrl, getUploadHeaders],
  );

  const handlePickAttachments = useCallback(() => {
    attachmentInputRef.current?.click();
  }, []);

  const handleAttachmentSelected = useCallback(
    (event) => {
      const files = Array.from(event.target.files || []).filter((f) =>
        String(f.type || "").startsWith("image/"),
      );
      event.target.value = "";
      if (!files.length) return;

      for (const file of files) {
        const id = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
        const previewUrl = URL.createObjectURL(file);
        setPendingAttachments((prev) => [
          ...prev,
          {
            id,
            file,
            name: file.name,
            previewUrl,
            cosUrl: null,
            status: "uploading",
            error: null,
          },
        ]);
        void (async () => {
          try {
            const uploaded = await uploadOne(file);
            setPendingAttachments((prev) =>
              prev.map((x) => (x.id === id ? { ...x, status: "ready", cosUrl: uploaded.url } : x)),
            );
          } catch (err) {
            setPendingAttachments((prev) =>
              prev.map((x) =>
                x.id === id ? { ...x, status: "error", error: err?.message || "上传失败" } : x,
              ),
            );
          }
        })();
      }
    },
    [uploadOne],
  );

  const handleRemoveAttachment = useCallback((indexToRemove) => {
    setPendingAttachments((prev) => {
      const item = prev[indexToRemove];
      if (item?.previewUrl) URL.revokeObjectURL(item.previewUrl);
      return prev.filter((_, i) => i !== indexToRemove);
    });
  }, []);

  const clearPendingAttachments = useCallback(() => {
    setPendingAttachments((prev) => {
      for (const x of prev) {
        if (x?.previewUrl) URL.revokeObjectURL(x.previewUrl);
      }
      return [];
    });
  }, []);

  return {
    pendingAttachments,
    attachmentInputRef,
    handlePickAttachments,
    handleAttachmentSelected,
    handleRemoveAttachment,
    clearPendingAttachments,
  };
}
