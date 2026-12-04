/**
 * 上传文件到远端 Flops POST /api/file_to_url（与 Web 同源契约）
 * Desktop：须先设置 `setFlowdocRemoteBase(session.server_base_url)`。
 */
let remoteBase = "";

export function setFlowdocRemoteBase(url) {
  remoteBase = String(url || "").trim().replace(/\/$/, "");
}

export function uploadFileToURL(file, folder, callback, onProgress) {
  const path = "/api/file_to_url";
  const url = remoteBase ? `${remoteBase}${path}` : path;
  const formData = new FormData();
  formData.append("folder", folder);
  formData.append("file", file);

  const xhr = new XMLHttpRequest();

  if (onProgress) {
    onProgress(1);
    xhr.upload.addEventListener("progress", (e) => {
      if (e.lengthComputable && e.total > 0) {
        const progress = Math.round((e.loaded / e.total) * 100);
        onProgress(progress);
      }
    });
  }

  xhr.addEventListener("load", () => {
    if (onProgress) {
      onProgress(100);
    }
    if (xhr.status === 200) {
      try {
        const data = JSON.parse(xhr.responseText);
        if (data.url) {
          callback(null, data.url);
        } else {
          callback(new Error("上传失败：接口没有返回URL"));
        }
      } catch {
        callback(new Error("上传失败：响应解析错误"));
      }
    } else {
      callback(new Error(`上传失败：HTTP ${xhr.status}`));
    }
  });

  xhr.addEventListener("error", () => {
    callback(new Error("上传失败：网络错误"));
  });

  xhr.addEventListener("abort", () => {
    callback(new Error("上传已取消"));
  });

  xhr.open("POST", url);
  xhr.send(formData);
}

/**
 * 对话单文件上传：POST `/api/file_to_url`。使用 XHR 以支持 upload progress（fetch 无法上报）。
 * @param {File} file
 * @param {{ baseUrl?: string, headers?: Record<string, string>, signal?: AbortSignal }} [opts]
 * @param {(pct: number) => void} [onProgress] 0–100；若浏览器无法计算总长度，可能仅在开始/结束时回调
 * @returns {Promise<{ name: string, url: string }>}
 */
export function uploadFileForChatApi(file, opts = {}, onProgress) {
  return new Promise((resolve, reject) => {
    const root = String(opts?.baseUrl ?? "")
      .trim()
      .replace(/\/$/, "");
    if (!root) {
      reject(new Error("未配置服务器地址，无法上传附件"));
      return;
    }
    const signal = opts?.signal;
    if (signal?.aborted) {
      reject(new Error("上传已取消"));
      return;
    }
    const uploadPath = "/api/file_to_url";
    const uploadUrl = `${root}${uploadPath}`;
    const fd = new FormData();
    fd.append("folder", "");
    fd.append("file", file);
    const xhr = new XMLHttpRequest();
    const onAbortSignal = () => xhr.abort();
    const cleanupSignal = () => {
      signal?.removeEventListener?.("abort", onAbortSignal);
    };
    signal?.addEventListener?.("abort", onAbortSignal, { once: true });
    xhr.open("POST", uploadUrl);
    const headers = { ...(opts?.headers || {}) };
    for (const [k, v] of Object.entries(headers)) {
      if (v != null && String(v).length) {
        xhr.setRequestHeader(k, String(v));
      }
    }
    if (typeof onProgress === "function") {
      onProgress(0);
      xhr.upload.addEventListener("progress", (e) => {
        if (e.lengthComputable && e.total > 0) {
          onProgress(Math.min(100, Math.round((e.loaded / e.total) * 100)));
        }
      });
    }
    xhr.addEventListener("load", () => {
      cleanupSignal();
      if (typeof onProgress === "function") {
        onProgress(100);
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const data = JSON.parse(xhr.responseText || "{}");
          if (data.url) {
            resolve({ name: file.name, url: data.url });
          } else {
            reject(new Error("上传未返回 URL"));
          }
        } catch {
          reject(new Error("上传失败：响应解析错误"));
        }
      } else {
        let detail = `上传失败: ${xhr.status}`;
        try {
          const j = JSON.parse(xhr.responseText || "{}");
          if (j.detail) {
            detail = typeof j.detail === "string" ? j.detail : JSON.stringify(j.detail);
          }
        } catch {
          /* ignore */
        }
        reject(new Error(detail));
      }
    });
    xhr.addEventListener("error", () => {
      cleanupSignal();
      reject(new Error("上传失败：网络错误"));
    });
    xhr.addEventListener("abort", () => {
      cleanupSignal();
      reject(new Error("上传已取消"));
    });
    xhr.send(fd);
  });
}

/**
 * 多文件顺序上传（无逐文件进度；需要进度请对每文件调用 {@link uploadFileForChatApi}）。
 * @param {File[]} files
 * @param {{ baseUrl?: string, headers?: Record<string, string> }} [opts]
 * @returns {Promise<Array<{ name: string, url: string }>>}
 */
export async function uploadFilesForChatApi(files, opts = {}) {
  const out = [];
  for (const file of files) {
    out.push(await uploadFileForChatApi(file, opts));
  }
  return out;
}
