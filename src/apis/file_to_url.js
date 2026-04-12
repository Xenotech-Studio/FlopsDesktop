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
