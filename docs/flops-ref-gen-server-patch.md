# cobrowser ref 快照代数（snapshot generation）· 服务端补丁（Flops backend）

修 P0：`local_browser_query` 与 `local_browser_read` 共用同一套 `data-flops-ref=N` 命名空间，每次调用
清空并从 1 重编号。agent「query/read 后直接拿旧 ref 去 click」时，低位 ref 几乎必然仍能解析，却**指向
另一个元素** —— 静默错位（实战：query(selector=a) 后盲点 ref 17 碰巧命中下载链接，下一次可能错点
「删除 / 支付」）。

**执行端侧（FlopsDesktop）已实现**：机制层给每个窗口维护单调递增的采样代数，ref 带代数返回，
click/type/hover 消费时校验代数、过期即硬报错。本文件是**服务端**（`Flops/backend`）需要手工应用的
配套改动：工具 schema 的 `ref` 类型放开到 string + 工具描述/提示词说明「ref 会过期」。

> 与 `flops-refs-server-patch.md` 同一套「Desktop 改代码 + backend 照本补丁」的分工。**两侧要一起上**：
> 只上 Desktop 不上本补丁，agent 仍会把 `ref` 当整数发（多数 provider 不强校验能通，但 schema 与提示词
> 会与实际行为不符）；只上 backend 不上 Desktop 则没有代数可校验。

---

## 0. 执行端侧契约（已在 FlopsDesktop 落地，此处仅列供对照）

`local_browser_read` / `local_browser_query` / `local_browser_hover` 的返回：

```jsonc
{
  "ok": true,
  "snapshot_gen": 7,                 // 本次采样代数（每次 read/query/hover 采样都取一个全局唯一的新值）
  "elements": [
    { "ref": "g7:1", "tag": "a", "label": "下载", ... },   // ref 现在是 "g<gen>:<n>" 字符串（原来是整数 n）
    { "ref": "g7:2", "tag": "button", "label": "删除", ... }
  ],
  ...
}
```

`local_browser_click` / `local_browser_type` / `local_browser_hover` 消费 `ref`：

- 传 `"g<gen>:<n>"`：校验 `gen === 当前窗口代数`。**不匹配 → `{"ok": false, "error": "ref 已过期：…请重新
  local_browser_read 或 local_browser_query 取最新 ref…"}`**（把静默错位升级为显式错误）。
- 传**纯数字**（旧习惯 / 向后兼容）：按当前代数解析，不做过期校验 —— 平滑过渡，老调用不报错，但也不受保护。
- 任何 read / query / hover 采样都会推进代数，令**此前所有窗口内旧 ref 过期**（包括「query 后用 read 的 ref」
  与「read 后又 query 再用 read 的 ref」）。代数全局唯一，故跨窗口错用（拿 A 窗口的 ref 去 B 窗口点）也会被拦。

`local_browser_click` 成功返回新增**点击回显**（供 agent 事后核对「点的真是目标吗」）：

```jsonc
{ "ok": true, "ref": 17, "via": "cdp", "clicked_tag": "a", "clicked_label": "下载", "clicked_href": "https://…/setup.exe" }
```

> `data-flops-ref` DOM 属性本身仍是纯数字；代数只活在执行端主进程与返回给 agent 的 ref 串里，DOM 不改。

---

## 1. `backend/tools/tool_defs.py` —— `ref` 参数类型放开到 string

`local_browser_click` / `local_browser_type` / `local_browser_hover` 三个工具的 `ref` 参数，
把 `"type": "integer"` 改成 `"type": "string"`，并换用下面的描述（形态从「read 返回的整数编号」
改为「read/query 返回的 ref，形如 `g7:2`，会过期」）：

```python
"ref": {
    "type": "string",
    "description": (
        "要操作的元素 ref，取自最近一次 local_browser_read / local_browser_query 返回的 elements[].ref"
        "（形如 \"g7:2\"）。ref 带**采样代数**：任何一次 read / query / hover 都会把页面重新采样、"
        "令此前的 ref 全部过期——用过期 ref 会直接报错（不会盲点到别的元素）。**query 之后要点击，"
        "必须用 query 这次返回的 ref；若中间又 read/hover 过，则重新取一次 ref**。也接受纯数字（按当前"
        "采样解析，无过期保护，仅为兼容旧用法，不建议）。"
    ),
},
```

> `local_browser_type` 的 `ref` 可选（省略＝往当前聚焦元素输入）——保持 `required` 不含 `ref` 即可，
> 只改类型与描述。

---

## 2. `backend/tools/tool_defs.py` —— read / query 工具描述补一句「ref 会过期」

在 `local_browser_read` 与 `local_browser_query` 的 `description` 末尾各追加（措辞按现有风格调整）：

- `local_browser_read`：
  > 返回的 elements[].ref 形如 `g7:2`，带采样代数。**每次 read/query/hover 都会重新采样、令旧 ref 全部
  > 过期**；要 click/type/hover 某个元素，请用**最近一次**采样返回的 ref，别沿用更早的编号（会报「ref 已过期」）。

- `local_browser_query`：
  > 本工具会**重新采样并重排 ref**（与 read 共享同一套编号空间）。因此 **query 之后要操作某个结果，必须
  > 用 query 这次返回的 ref**；若期间又调用了 read/hover，则以最后一次的 ref 为准。旧 ref 会报「ref 已过期」而非盲点。

---

## 3. cobrowser 工具包系统提示词（若有）—— 补充 ref 过期语义

若浏览器工具包有独立的 `system_prompt`（如 `/tools/on_executor/*` 那类包元数据里的提示词），
加一段：

```
**ref 会过期（重要）**：read / query / hover 返回的元素 ref 形如 `g7:2`，前缀是采样代数。
每调用一次 read / query / hover，页面就被重新采样、所有旧 ref 作废。所以：
- 想 click / type / hover 一个元素，用**最近一次**采样返回的那个 ref；
- 尤其是 **query 之后直接点**：用 query 返回的 ref，别用更早 read 的旧编号；
- 用了过期 ref 会收到明确报错「ref 已过期，请重新 read/query」——这是保护，不是故障，按提示重取即可。
click 成功后返回里带 clicked_label / clicked_href，可核对「点中的真是目标」。
```

---

## 4. 验证

- 执行端侧：`node --check main/browserView.js` 通过；无渲染层/无 python 改动（dispatch 里 `ref` 原样透传，
  string 天然可过）。
- 服务端侧：应用本补丁后，`ref` schema 为 string，工具描述/提示词与执行端行为一致；跑一遍
  read → query → 用旧 read 的 ref click（应报「ref 已过期」）→ 用 query 的 ref click（应成功且回显 clicked_*）。
