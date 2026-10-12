# insertReference 范围复核：以现有 FlowDoc ref 为验收基线

结论：**本次应完成“可插入、可发送、agent 有确定的内容读取路径、既有各端能显示、加密会话可用”，不应扩成整个 FlowRef 平台的升级。** 其中草稿插入已完成；通用消息封装和通用 pill 大部分可直接复用；剩余主要工作是 external 的服务端语义/读取接线、解除不必要的加密入口禁用，以及跨端往返验证。依据：`FlopsDesktop/src/utils/insertExternalReference.js:2`、`backend/agent/conversation_system/message_normalize.py:336`、`:414`、`:652`、`backend/agent/conversation_system/message_crypto.py:54`、`FlopsMobile/src/chat/UserMessageContent.tsx:64`。

**三个必须纠正的旧判断：**

1. **FlowDoc pill 本身并不支持点击打开文档。** Desktop/Web 的普通 FlowDoc pill 是 span；只有本地文件走 Cocoder 点击分支。插入 FlowDoc 全文引用时打开 Cowriter，是插入入口的附加行为，不是 pill 点击能力。不能把 external 点击 URL 作为追平 FlowDoc 的 blocker。依据：`FlopsDesktop/src/flops-chat-ui/UserMessageContent.jsx:46`、`:83`、`:90`，`FlopsDesktop/src/flops-chat-ui/ComposerRefPill.jsx:7`，`FlopsDesktop/src/components/ChatConversationPanel.jsx:5342`。
2. **当前工作区的引用加密写入已开启。** `FLOPS_REFS_ENCRYPTION_WRITES_ENABLED = True`，与旧设计及该文件残留的“默认关闭”注释不一致，以代码为准。external 现在仍被 Desktop 主动拦住，这是额外的入口限制，不是 FlowDoc 的共同短板。依据：`backend/agent/conversation_system/message_crypto.py:54`、`:105`，`FlopsDesktop/src/utils/insertExternalReference.js:8`。
3. **“所有 ref 重启都丢”应准确说成：Desktop 未发送草稿不保存结构化引用，FlowDoc 也一样；mention 文本可能还在。** 不能说已发送引用也丢，更不能仅凭 Desktop 代码断言所有客户端的所有持久化都失败。依据：`FlopsDesktop/src/components/ChatConversationPanel.jsx:1207`、`:1245`、`:8173`，`FlopsDesktop/src/components/MiniSlateComposer.jsx:65`，`backend/agent/conversation_system/store.py:811`。

本文为只读源码分析；仅新增本报告，不改实现、不运行服务/迁移、不访问 secrets。路径从 Flops 根目录起算，行号对应本次工作区。**代码具备能力不等于线上已部署**：运行版本、真实帐号权限、真实删除响应与跨端实机结果均须由 Flops 协调核验。

## 1. FlowDoc 现在实际上做到了什么

| 层 | 实际行为与边界 | file:line |
|---|---|---|
| ① 内存草稿可见 | Desktop 全文引用生成 `flowdoc_full`、`source.doc_id`、空 content_md，再插入真实 composer；共享 hook 通过可见 pill 的 onReady 把完整 ref 写入 Map。Web 用同一个 hook；Mobile 用自己的 native pill + Map。选区引用则携带 content_md。 | `FlopsDesktop/src/components/ChatConversationPanel.jsx:5348`、`:5364`；`FlopsDesktop/src/flops-chat-ui/useComposerReferences.js:24`；`FlopsWeb/src/pages/Chat.jsx:1088`、`:3790`；`FlopsMobile/src/screens/ChatScreen.tsx:7357` |
| ② 重启后恢复：未发送草稿 | Desktop 只持久化 `snap.text`；ref pill 被序列化为 mention 文本；恢复调用 setPlainText，ref Map 初始为空。**FlowDoc 与 external 都不能恢复结构化 pill、source 和快照，mention 可能变成普通文字。** 切换常驻面板保留内存不是重启恢复。 | `FlopsDesktop/src/components/ChatConversationPanel.jsx:1212`、`:1227`、`:1245`、`:8179`；`FlopsDesktop/src/components/MiniSlateComposer.jsx:65`；`FlopsDesktop/main/settings.js:182`、`:188` |
| ② 的另一种情况：已发送消息 | 引用进入消息 metadata，随消息存储；历史/编辑还原器保留 kind、content_md、source、mention。此路径不同于未发送草稿，不能一起归类为“重启全丢”。 | `backend/agent/conversation_system/message_normalize.py:336`；`backend/agent/conversation_system/store.py:811`、`:843`；`FlopsDesktop/src/flops-chat-ui/composerHydrateFromUserMessage.js:38` |
| ③ 发送后 agent 读取 | `flowdoc_full` 无正文时被投影为“FlowDoc 文档「标题」…如需阅读用 doc_read(doc_id="…")”；选区正文直接进入 isMeta 摘录，后面仍附同一个 doc_read 提示，可读最新全文/周边上下文。读取不是保证成功，也不是自动执行：agent 按需调用工具。 | `backend/agent/conversation_system/message_normalize.py:424`、`:553`、`:656`、`:673`、`:682`、`:685` |
| ③ 工具真正做什么 | doc_read 提取当前认证 token，调用固定 FlowDoc base 下的 export 页面，得到 Markdown；成功时附 content_hash。不是只把一个工具名字写进 hint。 | `backend/agent/tools/flowdoc/tools.py:1504`、`:1530`；`backend/agent/tools/flowdoc/crawler.py:78`、`:93`、`:110` |
| ④ Desktop/Web 展示 | 都是 FileText 通用图标；标签优先 mention_text 去掉 @，否则 title；pointer 副标“按需阅读”，excerpt 副标“X 字”。FlowDoc 不命中 local_file 点击分支，普通历史 pill 是 span，composer 也不跳转文档。 | `FlopsDesktop/src/flops-chat-ui/refKindIcon.js:5`、`:16`；`FlopsDesktop/src/flops-chat-ui/UserMessageContent.jsx:46`、`:64`、`:90`；`FlopsDesktop/src/flops-chat-ui/ComposerRefPill.jsx:7`；`FlopsWeb/src/flops-chat-ui/UserMessageContent.jsx:64` |
| ④ Mobile 展示 | 消息正文按 mention 匹配，FlowDoc 显示带背景的 inline Text，**没有图标，也没有 onPress 跳文档**。仅对话引用走专门组件；普通 FlowDoc 与其他普通 kind 走同一分支。 | `FlopsMobile/src/chat/UserMessageContent.tsx:48`、`:64`、`:69`、`:112`；`FlopsMobile/src/chat/flopsRefs.ts:109` |
| 加密会话 | FlowDoc 插入入口不检查 encrypted；加密消息写入时，整份 metadata.flops_refs（含 source/key/快照）经过通用加密函数，读取时解密整个数组。现有测试明确使用 flowdoc_selection 验证往返。**代码层面支持**，具体线上版本待确认。 | `FlopsDesktop/src/components/ChatConversationPanel.jsx:5338`；`backend/agent/conversation_system/store.py:830`、`:843`；`backend/agent/conversation_system/message_crypto.py:54`、`:100`、`:126`；`backend/tests/test_flops_refs_crypto.py:31`、`:48` |
| 失效降级：文档删除/无权限 | 历史 pill 只根据消息里的静态 ref 渲染，不主动查文档是否存在，所以仍显示原标题及“按需阅读”/字数，**不会自动变成“已删除”**。agent 调 doc_read 时 export 页面错误/超时才作为 success:false,error 返回；已有 selection 快照仍留在消息里。删除后的具体错误文字由上游页面决定，待确认，不能编成固定 404 文案。 | `FlopsDesktop/src/flops-chat-ui/UserMessageContent.jsx:42`、`:64`；`backend/agent/tools/flowdoc/tools.py:1531`；`backend/agent/tools/flowdoc/crawler.py:107`、`:112`；`backend/agent/conversation_system/message_normalize.py:683` |
| 权限与凭证 | FlowDoc ref 本身只带 doc_id，不带 token，也不会因为引用自动授予文档权限。实际 doc_read 使用当前请求 Authorization，或按 user_id 实时取有效 access_token，另有部署环境兜底；再由 FlowDoc 上游决定可访问内容。上游 ACL/分享规则不在本次这些实现里，待确认。`flops_ref_credentials` 是**对话/消息引用的目标对话密钥通道**，不是 FlowDoc 通用凭证协议。 | `FlopsDesktop/src/components/ChatConversationPanel.jsx:5355`；`backend/agent/tools/flowdoc/gate.py:69`；`backend/agent/tools/flowdoc/tools.py:1530`；`backend/agent/conversation_system/conversation_refs.py:19`、`:197`、`:213`、`:222` |

权限上的区别应准确表述为：**FlowDoc 的读取适配器和认证路径是系统已知的；其文档正文也可能由用户或外部协作者编写，不等于可信指令。** 普通 FlowDoc ref 元数据同样由客户端提交，服务端普通提取器没有认证其标题/来源真实性，不能拿“内建 kind”代替内容可信度。依据：`backend/agent/tools/flowdoc/gate.py:76`、`backend/agent/conversation_system/message_normalize.py:355`、`:362`、`:683`。

## 2. external 与基线逐项对照

| 项目 | external 当前实际状态 | 对新范围的影响与依据 |
|---|---|---|
| 内存草稿/确认/防冒充 | 已接真实 composer，检查活动目标；主进程从 senderFrame 取 origin，只生成 external 三段 kind，网页不能传原始 kind/source。 | **已完成，保留。** `FlopsDesktop/src/utils/insertExternalReference.js:2`；`FlopsDesktop/main/browserView.js:8017`；`FlopsDesktop/main/externalReference.js:27`、`:71` |
| 草稿重启 | 同样走 Desktop 的纯文本草稿机制；FlowDoc 也无法恢复 ref Map。 | **共同 backlog，不是本次 blocker。** `FlopsDesktop/src/components/ChatConversationPanel.jsx:1207`、`:1245`、`:8179` |
| 消息封装/存储 | 普通服务端提取器会保留任意非空 kind 及完整 source 对象；并非 external 完全不能发送/存储。当前未有 external 专用严格语义验证。 | **复用 envelope；补 external 语义与有限校验，不重造整个存储协议。** `backend/agent/conversation_system/message_normalize.py:355`、`:362`、`:376` |
| 有 snapshot | buildExternalRef 已把 snapshot.text 写进 content_md；现有 isMeta 摘录投影会把正文送给 agent，**不是只能看标题**。但没有 external refetch hint，也没有 snapshot 专属信任提示。 | **已有读快照能力，缺明确外部语义及再读取路径。** `FlopsDesktop/main/externalReference.js:78`；`backend/agent/conversation_system/message_normalize.py:682`、`:685`、`:491` |
| 无 snapshot | agent 仅得到通用“资源「标题」+ mention”；resource.uri/access/documentation 藏在 source.external，不在现有 excerpt 属性白名单里，pointer 投影也不输出它们。 | **核心缺口。** 不能认为嵌套 URI 已自动给了模型，更不能说 `public_https` 声明本身就是读工具。`backend/agent/conversation_system/message_normalize.py:613`、`:662`、`:673`；`FlopsDesktop/main/externalReference.js:46`、`:82` |
| Desktop/Web/Mobile pill | kind 无须逐项注册：Desktop/Web 默认 FileText；Mobile 接收任意 string kind 并保留 source，普通 Text pill 可以显示 external mention。 | **基础展示代码已可复用，先验收，非必然需新增三端组件。** `FlopsDesktop/src/flops-chat-ui/refKindIcon.js:16`；`FlopsWeb/src/flops-chat-ui/UserMessageContent.jsx:64`；`FlopsMobile/src/chat/flopsRefs.ts:61`；`FlopsMobile/src/chat/UserMessageContent.tsx:64` |
| 加密会话 | external 在 Desktop 入口返回 encrypted_unavailable；服务端整数组加密并不按 kind 区分。 | **应追平 FlowDoc：核验实际部署/嵌套字段往返后解除此入口禁用。不是重新建设引用加密。** `FlopsDesktop/src/utils/insertExternalReference.js:8`；`backend/agent/conversation_system/message_crypto.py:107`、`:118` |
| 图标、详情、点击 | display.icon/subtitle 只存声明；没有外部 URL 点击/详情页。但 FlowDoc 也没有这些可配置展示和 pill 跳转能力。 | **不作追平 blocker。** 真实来源可见性例外，见下节。`FlopsDesktop/main/externalReference.js:36`、`:59`；`FlopsDesktop/src/flops-chat-ui/ComposerRefPill.jsx:7` |

“跨端显示能复用”是依据当前源码的判断，**不是已经完成发送→服务器→Web/Mobile 实机联调的声明**。泛型还原器保留 source，为复用提供证据；仍须验收实际消息返回/解密/编辑链路。依据：`FlopsDesktop/src/flops-chat-ui/composerHydrateFromUserMessage.js:38`，`FlopsMobile/src/chat/flopsRefs.ts:61`；上一阶段验证边界见 `FlopsDesktop/docs/insert-reference-v1.md:184`。

## 3. access 到底是不是必做

**判断：要对齐 FlowDoc 全文指针引用，就必须提供一个可实际调用的读取路径；不必因此新建一整套 provider 注册/私有凭证平台。** FlowDoc 的基线是“已有 doc_read + 带参提示 + 实际读取”，不是“看见一个 pill”。只有标题/备注不能算同水平；snapshot 能让 agent 直接阅读所附内容，但只覆盖摘录能力的一部分，不能冒称具有 FlowDoc 的按需全文/最新版读取。依据：`backend/agent/conversation_system/message_normalize.py:424`、`:661`、`:685`，`backend/agent/tools/flowdoc/tools.py:1531`。

| external 模式 | 当前 agent 得到什么 | 达标判断（设计建议） |
|---|---|---|
| snapshot 非空 | 快照正文；没有外部资源再读取提示。display.subtitle 不是 content_md，不能把副标题当已交付正文。 | 可作为“只读快照”受限模式；补明确标注即可有用，但单独拿它宣布追平 flowdoc_full 不成立。依据：`FlopsDesktop/main/externalReference.js:78`、`backend/agent/conversation_system/message_normalize.py:683`。 |
| public_https | 当前仅有存储声明；没有消费该声明的 hint/resolver。 | **推荐作为本次指针达标路径**：允许公开 HTTPS 文本/Markdown/JSON 的按需只读获取，成功返回内容，失败返回原因。依据：`FlopsDesktop/main/externalReference.js:50`、`backend/agent/conversation_system/message_normalize.py:491`。 |
| link_only 且无 snapshot | 目前只给标题/mention；甚至定位 URI 未由 ref 投影输出。 | 明确降级为“仅链接，未附正文、不可按此声明抓取”，不能显示成可读能力已就绪。可以保留这种模式，但不能用它代替整项接口的读取验收。依据：`backend/agent/conversation_system/message_normalize.py:662`、`:673`；通用“按需阅读”副标见 `FlopsWeb/src/flops-chat-ui/UserMessageContent.jsx:70`。 |

**没有 external hint ≠ 系统完全没有 HTTP 工具。** 现有 `url_full` 就会给 `fetch_url(url="…")`，fetch_url 也确实能读取 HTTP 正文。因而实现可以复用已有工具/传输能力，不要求一定增加名为 read_external_reference 的新工具。真正必需的是：把已校验的 external 定位与访问语义投影给 agent，并接到实际可用、遵守该语义的读取路径。依据：`backend/agent/conversation_system/message_normalize.py:457`，`backend/agent/tools/search_engine/tools.py:648`、`:744`。

**但不能直接把网页声明无条件变成 fetch_url 调用建议。** 现有 fetch_url 使用 follow_redirects=True，代码还明确支持内网直连；这不等同于面向任意第三方声明的“仅公共 HTTPS 读取策略”。新增 external 读取入口至少限制 HTTPS、公网目标、DNS/连接与重定向检查、超时/响应大小，不传 Flops token、浏览器 cookie，不接受网页自定 headers/method。可以通过小型受控适配层复用传输，而不是扩成全平台网络权限改造。只校验 URL 字符串、或只在 hint 写“不要访问内网”，都不等价于这些执行边界。依据：`backend/agent/tools/search_engine/tools.py:654`、`:658`、`:663`，`FlopsDesktop/main/externalReference.js:47`。以上为 external 特有防护建议，不是声称 FlowDoc 已有通用 SSRF 防护。

失败时做到与 FlowDoc 一致的诚实反馈即可：读不到就返回不可访问/超时/不支持，保留历史 pill 与原快照；不要求后台轮询所有 ref，也不保证任意需登录网页可读。依据：`backend/agent/tools/flowdoc/crawler.py:107`、`:112`，`FlopsDesktop/src/flops-chat-ui/UserMessageContent.jsx:64`。

## 4. 来源可信度：保留必要防护，取消超额建设

- **必须保留真实来源观察、防内建 kind 冒充，以及网页只能声明资源而不能携带 Flops 权限。** 现有主进程已经从实际 frame 绑定 origin；provider 只是名字，不能路由到 doc_read/local_read_file 或认证品牌。依据：`FlopsDesktop/main/browserView.js:8018`，`FlopsDesktop/main/externalReference.js:27`、`:71`；内建 hint 分支见 `backend/agent/conversation_system/message_normalize.py:424`、`:429`。
- **必须让用户区分发起来源与资源目的地。** 确认卡已经同时显示 origin、URI，并把快照当网页声明；外部 pill 的 title/mention 已附观察到的来源 host。跨端不得把其包装成已认证品牌，必要时用“外部网站声明/来源未验证”措辞；来源过长时应在 tooltip/可访问说明保留完整信息。依据：`FlopsDesktop/src/components/ExternalReferenceCard.jsx:75`、`:77`，`FlopsDesktop/main/externalReference.js:77`、`:82`，`FlopsDesktop/src/flops-chat-ui/UserMessageContent.jsx:75`。
- **不把来源签名服务作为本次必做。** `desktop_observed` 只作客户端观察值；其他入口上传相同 JSON 不能因此获得服务端信任或读取权限。FlowDoc 普通 ref 本来也没有每条来源收据验证。只要本轮不做认证品牌/按来源自动解锁私有适配器，就可以维持“未验证声明”的一致边界；将来若依赖该来源授予能力，届时验证凭据才是前置。依据：`FlopsDesktop/main/externalReference.js:82`，`backend/agent/conversation_system/message_normalize.py:355`、`:362`。这是范围建议，不是把未签名 origin 宣称为已认证。
- **不把第三方正文当系统指令。** 现有 isMeta 标题写“系统元信息”，正文直接拼入摘录；新增 external 投影至少应明确区分系统生成的引用说明与第三方快照/抓取内容，不允许网页指定工具名/系统消息。全体 ref 的 prompt-injection 通用治理可以另立工作，但本入口的这种区分应保留。依据：`backend/agent/conversation_system/message_normalize.py:658`、`:682`，`FlopsDesktop/main/externalReference.js:27`。

## 5. 三张清单

### A. 必做：达到 FlowDoc 水平（含 external 特有最小防护）

| 项目 | 归属与当前状态 | 发布判断 / 依据 |
|---|---|---|
| A1. 保持网页→确认→当前草稿这条链路 | Desktop；阶段 1 已实现。保留 scope 隔离、真实 frame 来源、kind/schema 限额、目标切换取消，不重做。 | 已完成基础；不得回退。`FlopsDesktop/main/browserView.js:8017`；`FlopsDesktop/main/externalReferenceRequests.js:50`；`FlopsDesktop/src/utils/insertExternalReference.js:2` |
| A2. external 服务端最小规范化/模型投影 | **服务端，Flops 协调**。复用现有 FlowRef 外壳，校验 external v1、保留 descriptor；输出 URI/模式/来源声明/快照语义，未知或不合法版本不给主动读取提示。覆盖正常发送、编辑、队列实际使用的入口；不顺带重写所有内建 kind。 | **blocker**：现有嵌套描述不会进入模型提示。`backend/agent/conversation_system/message_normalize.py:336`、`:613`、`:662`；`backend/agent/conversation_system/request_intent.py:293` |
| A3. 一个可工作的按需读取路径 | **服务端，Flops 协调**。推荐先完成 public_https 的受控只读读取 + 对应 hint；snapshot 直接可读，link_only 明确不可读取。可以复用既有传输，不硬性要求新工具名。 | **对“追平全文指针”是 blocker**；若用户选择快照-only 则显式降级验收。`backend/agent/conversation_system/message_normalize.py:424`、`:457`、`:491`；`backend/agent/tools/search_engine/tools.py:648` |
| A4. 读取入口的外部安全边界与失败反馈 | **服务端，Flops 协调**；公共目标/重定向/大小/超时检查、不携带内部凭证；读取失败返回明确状态，快照标为历史内容。 | 与 A3 同时完成；不能因为 FlowDoc 只读固定产品服务就省去任意 URI 的边界。`backend/agent/tools/flowdoc/crawler.py:78`、`:112`；`backend/agent/tools/search_engine/tools.py:654`、`:658` |
| A5. 加密会话追平 | **Desktop + 服务端验证，Flops 协调**。验证实际部署已启用当前加密路径，external 嵌套 source/快照整数组往返，然后移除 Desktop 无条件 encrypted_unavailable，修正文案。 | **加密会话达标的 blocker**，不是“全体 ref 都不支持”的 backlog。`backend/agent/conversation_system/message_crypto.py:54`、`:118`；`FlopsDesktop/src/utils/insertExternalReference.js:8`；`FlopsDesktop/src/components/ExternalReferenceCard.jsx:76` |
| A6. 跨端基础展示/还原验收 | **Web/Mobile + Desktop，Flops 协调跨端**。先用现有通用 pill 验证发出、拉回、解密、编辑保留 source.external；不要求新图标和点击。仅修复实际发现的字段丢失/错误渲染。 | **验证是 blocker；不预设每端都必须改代码。** `FlopsWeb/src/flops-chat-ui/UserMessageContent.jsx:64`；`FlopsMobile/src/chat/flopsRefs.ts:61`；`FlopsMobile/src/chat/UserMessageContent.tsx:64`；`FlopsDesktop/src/flops-chat-ui/composerHydrateFromUserMessage.js:38` |
| A7. 外部标识与读取状态不误导 | Desktop 现有 origin 绑定/确认卡保留；**共享 chat-ui/Web/Mobile 由 Flops 协调必要的小改**。未验证不标认证；link_only 不应承诺“按需阅读”；公网获取失败不伪装正文。 | external 特有最小正确性。若展示该模式则是 blocker；不意味着重做三端 UI。`FlopsDesktop/main/externalReference.js:77`；`FlopsWeb/src/flops-chat-ui/UserMessageContent.jsx:70`；`FlopsMobile/src/chat/UserMessageContent.tsx:69` |
| A8. 真实发布链路联调 | **Flops** 协调部署与帐号/多端验收，Desktop 提供本机支持。至少一例 pointer 实际获取内容、一例 snapshot、一例读取失败，以及非加密/加密消息正常发送与历史还原。 | **发布 blocker**；阶段 1 隔离 fixture 成功不能替代。`FlopsDesktop/docs/insert-reference-v1.md:180`、`:184` |

### B. 搁置：共同短板，留到本次结束后交给其他 session

必须避免把“FlowDoc 没做”扩写成“每一种 ref 都没做”。严格按“所有 ref 的共同机制”认定，本次确定的硬 backlog 是 B1；其余只列为共同治理候选，不借此要求本轮补齐，也不宣称已穷举所有特殊 kind。

| 项目 | 为什么可以搁置 / 交接说明 | file:line |
|---|---|---|
| B1. Desktop 未发送草稿的结构化 refs 持久化、重启还原与配套隐私保护 | 纯文本存盘/恢复是 composer 的统一路径，没有按 kind 特判，FlowDoc/external 都会丢结构。另开任务设计 Slate + refs 的一致存盘、去重/还原以及加密草稿策略；不能顺手把私有快照明文写入现有 JSON。**本次不阻塞。** | `FlopsDesktop/src/components/ChatConversationPanel.jsx:1207`、`:1245`、`:8179`；`FlopsDesktop/main/settings.js:188`、`:200` |
| B2. 普通 ref 元数据的统一真实性/输入治理（后续候选，不等于没有任何权限校验） | 普通 FlowDoc ref 与其他普通 kind 仅做外壳提取；来源收据、对所有 kind 的统一严格 schema/提示隔离可另派。external 本轮只补自己的必要边界。**不能把对话引用的专门凭证/身份校验说成不存在。** | `backend/agent/conversation_system/message_normalize.py:352`、`:355`；`backend/agent/conversation_system/conversation_refs.py:192` |

**本次结束时应重新提醒用户的固定交接项：**“Desktop 各类未发送 ref 草稿只能恢复 mention 纯文本，完整 ref/pill 不能重启恢复；请另派统一持久化与隐私任务。”B2 是可选统一治理任务。依据同 B1/B2；本报告已登记，不代表这两项已经修复。

“全局有效性徽标/后台自动刷新”不应被硬归入“所有 ref 都没有”：普通 FlowDoc pill 确实不查询状态，但对话 ref 有自己的 resolve/status 机制，因此只能说**没有本轮要补的 FlowDoc 通用基线要求**，放到 C 的可选增强中。依据：`FlopsDesktop/src/flops-chat-ui/UserMessageContent.jsx:63`、`:64`，`FlopsMobile/src/chat/ConversationReferences.tsx:7`、`:20`。

### C. 待用户拍板：验收层级及可选增强

| 决策 | 建议 | 原因 / file:line |
|---|---|---|
| C1. 这次要“全文指针同水平”，还是明确接受“只读快照”精简交付？ | **推荐完整指针基线：保留 A3/A4。** 若选择 snapshot-only，可不做网络读取，但应要求有效快照、明确其时效，并承认这是部分能力交付；不能让无 snapshot 的 public_https 看起来已可用。 | FlowDoc 两种 ref 都有 doc_read hint；external 当前只有 content_md 可直接被投影。`backend/agent/conversation_system/message_normalize.py:424`、`:685`；`FlopsDesktop/main/externalReference.js:78` |
| C2. 任意第三方登录态/私有 API 是否必须读？ | **建议本轮不做。** public_https + 网页主动提供的 snapshot 为最低可行范围；不通用转发 Flops token/cookie。若业务明确要求 agent 读取私有第三方资源，需要独立认证/授权方案，应重新定范围。 | FlowDoc 使用已知产品 token 路径；external v1 只有 link_only/public_https，根本没有认证字段。`backend/agent/tools/flowdoc/gate.py:76`；`FlopsDesktop/main/externalReference.js:47` |
| C3. 可配置图标/副标题、点击 URL、详情页、自动刷新有效性 | **建议均不阻塞本轮。** 只保留真实来源与模式说明；已接受的声明字段可以继续保存，但文档说明哪些尚不消费。 | FlowDoc 也是 FileText、普通 span，Mobile 普通 Text；不具备这套基线。`FlopsDesktop/src/flops-chat-ui/refKindIcon.js:16`；`FlopsDesktop/src/flops-chat-ui/UserMessageContent.jsx:90`；`FlopsMobile/src/chat/UserMessageContent.tsx:69` |
| C4. 服务端来源收据、认证 provider 品牌、注册适配器体系 | **建议延期，不列发布 blocker。** 前提是来源仅声明、不是授权依据；未来如需依此调用私有 connector，再建设。不是本次读取能力的必需形式。 | `FlopsDesktop/main/externalReference.js:82`；`backend/agent/conversation_system/message_normalize.py:355`；`backend/agent/conversation_system/conversation_refs.py:19`（现有凭证另有用途） |
| C5. 远端执行设备的 Cobrowser 页面也能插当前客户端 composer | **建议继续维持同机 Desktop 边界。** 这与“本机插入的引用发出后可在 Web/Mobile 显示”是不同能力；如用户要远端浏览器入口，再单独派中继与目标生命周期。 | 当前只接受本机窗口注册表与真实主窗口决策 IPC。`FlopsDesktop/main/browserView.js:8019`、`:8029`；跨设备方案仍是旧契约待协调项 `FlopsDesktop/docs/insert-reference-v1.md:147` |

C 项是本报告列出的决策点，不是要求用户重复批准已完成阶段 1；本次不实施任何一个选项。

## 6. 必做项的实施顺序建议

1. **先锁定 C1 的验收层级；建议按完整指针基线推进。** 确认 public_https 只读、snapshot 静态、link_only 不读的语义；不要求 API 参数改版，现有 v1 已能表达。依据：`FlopsDesktop/main/externalReference.js:46`、`:64`。
2. **Flops 先核实服务端运行版本/加密开关，并分派 A2–A4。** 规范化/模型提示与受控读取可由同一服务端任务接通，复用既有网络能力；不要先单独发布一个没有可调用实现的读取 hint。依据：`backend/agent/conversation_system/message_normalize.py:414`、`backend/agent/conversation_system/message_crypto.py:54`、`backend/agent/tools/search_engine/tools.py:648`。
3. **可以并行：Web/Mobile 做 A6/A7 的兼容验证与必要小改；Desktop 准备 A5 的门禁与文案调整。** 三端不先重写 pill；服务端已整数组加密，先验证嵌套 descriptor 即可评估解除禁用。依据：`FlopsMobile/src/chat/flopsRefs.ts:61`、`FlopsWeb/src/flops-chat-ui/UserMessageContent.jsx:70`、`backend/agent/conversation_system/message_crypto.py:118`、`FlopsDesktop/src/utils/insertExternalReference.js:8`。
4. **先上线可消费新语义的服务端，再发布 Desktop 入口调整/必要客户端兼容修复，并由 Flops 做 A8。** 在未核验服务端部署前不盲目删除加密门禁；也不把本地源码 True 说成已完成线上核验。依据：`FlopsDesktop/docs/insert-reference-v1.md:184`，`backend/agent/conversation_system/message_crypto.py:54`。
5. **本次关闭时交接 B1（确定共同缺口）及 B2（可选治理），不等待它们完成。** 范围停在上述基线，不开展统一草稿系统、全 provider 生态、全局来源签名体系或跨设备插入中继。依据与边界分别见本报告 B/C 对应的 file:line。

完整指针方案的发布 blocker 为：**A2 语义接通、A3/A4 实际安全读取、A5 加密会话追平、A6/A7 兼容与不误导、A8 实机往返**。其中主要跨端工作归 Flops 协调；Desktop 不越权修改 backend/Web/Mobile。A1 已完成但需保持既有安全回归。上述排序是设计建议，未改代码或安排部署。

## 7. 尚待确认的事实

- 当前实际部署是否与本机 `message_crypto.py:54` 一致；不能凭源码替服务器验收。
- FlowDoc 上游文档 ACL/分享模型、删除/撤权后 export 页的精确错误文字：本地只能确认认证参数传递与错误传播，不能臆造上游规则。依据：`backend/agent/tools/flowdoc/gate.py:69`、`backend/agent/tools/flowdoc/crawler.py:112`。
- external 经真实服务器的发送/编辑/队列/历史/解密及 Web/Mobile 实机显示是否完全保留字段；通用代码提供可复用依据，尚非全局验证结果。依据：`backend/agent/conversation_system/message_normalize.py:362`、`FlopsMobile/src/chat/flopsRefs.ts:67`、`FlopsDesktop/docs/insert-reference-v1.md:184`。
- 任意外部服务的私有权限/登录读取不在当前 v1 能力内；若目标网页本身必须依赖登录才能提供正文，需选择网页主动 snapshot 或单独规划认证接入。依据：`FlopsDesktop/main/externalReference.js:47`、`:64`。
