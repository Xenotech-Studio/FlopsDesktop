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
  formData.append("file", file);
  formData.append("folder", folder);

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
 * 对话图片上传：POST 远端 `/api/file_to_url`（与 FlopsWeb 一致）。
 * @param {File[]} files
 * @param {{ baseUrl: string, headers?: Record<string, string> }} opts
 * @returns {Promise<Array<{ name: string, url: string }>>}
 */
export async function uploadFilesForChatApi(files, opts) {
  const root = String(opts?.baseUrl || "")
    .trim()
    .replace(/\/$/, "");
  if (!root) {
    throw new Error("未配置服务器地址，无法上传图片");
  }
  const uploadUrl = `${root}/api/file_to_url`;
  const headers = { ...(opts?.headers || {}) };
  const out = [];
  for (const file of files) {
    const fd = new FormData();
    fd.append("file", file);
    fd.append("folder", "");
    const res = await fetch(uploadUrl, {
      method: "POST",
      headers,
      body: fd,
    });
    if (!res.ok) {
      const err = await res.json().catch(() => ({}));
      throw new Error(err.detail || `上传失败: ${res.status}`);
    }
    const data = await res.json();
    if (!data.url) {
      throw new Error("上传未返回 URL");
    }
    out.push({ name: file.name, url: data.url });
  }
  return out;
}
