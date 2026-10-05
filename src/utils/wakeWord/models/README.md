# 唤醒词模型（openWakeWord）

待命模式（`src/lib/wakeWordStore.jsx`）在本机跑的三份 ONNX 模型，经 `../engine.js` 里的
`new URL(..., import.meta.url)` 由 webpack 产出为静态资产，运行时只读本地文件、不联网。

| 文件 | 大小 | 作用 | SHA-256 |
| --- | --- | --- | --- |
| `melspectrogram.onnx` | 1,087,958 B | 16k PCM → 32 维 mel 帧 | `ba2b0e0f8b7b875369a2c89cb13360ff53bac436f2895cced9f479fa65eb176f` |
| `embedding_model.onnx` | 1,326,578 B | 76 帧 mel → 96 维 embedding | `70d164290c1d095d1d4ee149bc5e00543250a7316b59f31d056cff7bd3075c1f` |
| `hey_jarvis_v0.1.onnx` | 1,271,370 B | 16 个 embedding → "hey jarvis" 分数 | `94a13cfe60075b132f6a472e7e462e8123ee70861bc3fb58434a73712ee0d2cb` |

来源：openWakeWord v0.5.1 release 附件，原样下载未改动
<https://github.com/dscripka/openWakeWord/releases/tag/v0.5.1>

许可（**上线前须确认**）：

- openWakeWord 代码为 Apache-2.0；本仓只复刻了其推理流程（`../openWakeWordEngine.js`），未拷贝其代码。
- `melspectrogram.onnx` / `embedding_model.onnx` 为通用特征提取模型（embedding 源自 Google
  speech_embedding，Apache-2.0）。
- **`hey_jarvis_v0.1.onnx` 等上游预训练唤醒词模型按 CC BY-NC-SA 4.0 发布（非商用）**。
  目前仅用于内部验证「唤醒 → 对话」链路；正式发版前须换成自训练的词（openWakeWord 提供训练流程）
  或另行取得授权。

换词：把新的分类头放进本目录，在 `../engine.js` 的 `createWakeWordEngine` 里换 URL 与 `phrase`；
上层只依赖 `engine.js` 注释里的引擎接口。
