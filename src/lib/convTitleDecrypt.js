/**
 * 给「直连远端网关拉对话列表」的组件用（ConversationSidebar 项目展开行 /
 * ProjectWorkspace 对话面板）：把每条 encrypted conv 的 title_ciphertext 用本机
 * K_user 派 K_conv 解出 plain title 写回 c.title。
 *
 * 经 core IPC 的列表（coreApi.listConversations → historyList）由 Core 侧
 * runtime_service.list_conversations 解好，不需要这层；只有绕过 Core 的
 * fetch(`${base}/api/conversations?...`) 路径要走这里，否则加密对话一直显示
 * server 落库的哨兵 [encrypted title]。
 *
 * server 端列表接口（/api/conversations 及变体）会在每条 conv 上带：
 *   - encrypted: bool
 *   - title_ciphertext: base64 (空时 falsy)
 *   - k_conv_blob: base64
 * 三件套缺一就走「原 sentinel 显示」路径，不抛错。
 *
 * 失败一律保持原 c.title（sentinel），不替换；K_user 缺时直接 noop 返原列表。
 * 复用 chat-ui module-level K_conv cache，多次刷新不重派。
 * 与 FlopsWeb src/utils/convTitleDecrypt.js 同构，仅 localStorage key 不同
 * （Desktop 用 flowuser_kUser，Web 用 flops_kUser）。
 */

import {
    deriveKConvFromBlob,
    getCachedKConv,
    setCachedKConv,
    base64ToBytes,
    aesGcmDecrypt,
} from '../flops-chat-ui';

export function decryptConvListTitles(list) {
    if (!Array.isArray(list) || list.length === 0) return list;
    let kUserBytes = null;
    try {
        const kUserStr = window.localStorage?.getItem('flowuser_kUser');
        if (kUserStr) kUserBytes = base64ToBytes(kUserStr);
    } catch { /* noop */ }
    if (!kUserBytes) return list;
    return list.map((c) => {
        if (!c || !c.encrypted || !c.title_ciphertext) return c;
        let kConv = getCachedKConv(c.id);
        if (!kConv && c.k_conv_blob) {
            try {
                kConv = deriveKConvFromBlob(c.k_conv_blob, kUserBytes);
                setCachedKConv(c.id, kConv);
            } catch { return c; }
        }
        if (!kConv) return c;
        try {
            const pt = aesGcmDecrypt(base64ToBytes(c.title_ciphertext), kConv);
            return { ...c, title: JSON.parse(new TextDecoder().decode(pt)) };
        } catch { return c; }
    });
}
