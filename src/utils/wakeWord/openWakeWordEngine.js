/**
 * openWakeWord（https://github.com/dscripka/openWakeWord）的纯推理实现：三段 ONNX 串联
 *   16k int16 PCM → melspectrogram → embedding（Google speech_embedding）→ 唤醒词分类头 → 分数 [0,1]
 * 流式参数照搬上游 openwakeword/utils.py（AudioFeatures）与 model.py：
 *   - 每次喂 1280 样本（80ms），melspec 输入带前 480 样本（160×3）上下文，输出 x/10+2 变换；
 *   - embedding 每 80ms 取最近 76 帧 mel 算一个 96 维向量；
 *   - 分类头吃最近 N 个 embedding（N 从模型输入形状读，hey_jarvis 为 16）。
 *
 * 本类不碰麦克风、不碰网络：ort 运行时与三份模型字节都由调用方注入（renderer 见 engine.js，
 * 单测里直接喂 Node 读出的文件）。接口约定见 engine.js。
 */

export const OWW_SAMPLE_RATE = 16000;
export const OWW_FRAME_SAMPLES = 1280; // 80ms @ 16k
const MEL_CONTEXT_SAMPLES = 160 * 3;
const MEL_BINS = 32;
const EMB_WINDOW_FRAMES = 76;
const EMB_DIM = 96;
const DEFAULT_CLASSIFIER_WINDOW = 16;

export class OpenWakeWordEngine {
  /**
   * @param {object} opts
   * @param {object} opts.ort           onnxruntime-web 模块（InferenceSession / Tensor）
   * @param {Uint8Array} opts.melModel        melspectrogram.onnx
   * @param {Uint8Array} opts.embeddingModel  embedding_model.onnx
   * @param {Uint8Array} opts.classifierModel 唤醒词分类头（如 hey_jarvis_v0.1.onnx）
   * @param {string} opts.id      引擎/词标识（日志与切换用）
   * @param {string} opts.phrase  给用户看的唤醒词
   * @param {number} [opts.threshold=0.5] 上游默认阈值
   */
  constructor({ ort, melModel, embeddingModel, classifierModel, id, phrase, threshold = 0.5 }) {
    this.ort = ort;
    this.id = id;
    this.phrase = phrase;
    this.threshold = threshold;
    this.frameSamples = OWW_FRAME_SAMPLES;
    this._models = { melModel, embeddingModel, classifierModel };
    this._mel = null;
    this._emb = null;
    this._cls = null;
    this._clsWindow = DEFAULT_CLASSIFIER_WINDOW;
    this.reset();
  }

  async load() {
    const { InferenceSession } = this.ort;
    const opts = { executionProviders: ['wasm'], graphOptimizationLevel: 'all' };
    const { melModel, embeddingModel, classifierModel } = this._models;
    this._mel = await InferenceSession.create(melModel, opts);
    this._emb = await InferenceSession.create(embeddingModel, opts);
    this._cls = await InferenceSession.create(classifierModel, opts);
    this._models = null; // 字节已进 wasm 堆，JS 侧不再持有
    const shape = this._cls.inputMetadata?.[0]?.shape;
    if (Array.isArray(shape) && Number(shape[1]) > 0) this._clsWindow = Number(shape[1]);
  }

  /** 清掉流式上下文（命中后调用，避免同一句话连环触发） */
  reset() {
    this._raw = new Float32Array(0); // 上一帧尾部 MEL_CONTEXT_SAMPLES 个样本
    // 上游以全 1 预填 76 帧 mel，保证第一帧就能出 embedding
    this._melFrames = Array.from({ length: EMB_WINDOW_FRAMES }, () => new Float32Array(MEL_BINS).fill(1));
    this._features = [];
  }

  /**
   * 喂一帧 16k int16 PCM（长度须为 frameSamples），返回该帧唤醒分数 [0,1]。
   * 上下文未攒满（约前 1.3s）时返回 0。调用方须串行调用（await 完再喂下一帧）。
   */
  async process(int16) {
    const { Tensor } = this.ort;
    const n = int16.length;
    // melspec 输入：上一帧尾部上下文 + 本帧；上游用 int16 原值转 float，不做归一化
    const input = new Float32Array(this._raw.length + n);
    input.set(this._raw, 0);
    for (let i = 0; i < n; i++) input[this._raw.length + i] = int16[i];
    this._raw = input.slice(Math.max(0, input.length - MEL_CONTEXT_SAMPLES));

    const melOut = await this._run(this._mel, new Tensor('float32', input, [1, input.length]));
    const mel = melOut.data;
    const frames = Math.floor(mel.length / MEL_BINS);
    for (let f = 0; f < frames; f++) {
      const row = new Float32Array(MEL_BINS);
      for (let b = 0; b < MEL_BINS; b++) row[b] = mel[f * MEL_BINS + b] / 10 + 2;
      this._melFrames.push(row);
    }
    if (this._melFrames.length > EMB_WINDOW_FRAMES) {
      this._melFrames.splice(0, this._melFrames.length - EMB_WINDOW_FRAMES);
    }

    const window = new Float32Array(EMB_WINDOW_FRAMES * MEL_BINS);
    this._melFrames.forEach((row, i) => window.set(row, i * MEL_BINS));
    const embOut = await this._run(this._emb, new Tensor('float32', window, [1, EMB_WINDOW_FRAMES, MEL_BINS, 1]));
    this._features.push(Float32Array.from(embOut.data.subarray(0, EMB_DIM)));
    if (this._features.length > this._clsWindow) this._features.shift();
    if (this._features.length < this._clsWindow) return 0;

    const feats = new Float32Array(this._clsWindow * EMB_DIM);
    this._features.forEach((v, i) => feats.set(v, i * EMB_DIM));
    const clsOut = await this._run(this._cls, new Tensor('float32', feats, [1, this._clsWindow, EMB_DIM]));
    return Number(clsOut.data[0]) || 0;
  }

  async dispose() {
    const sessions = [this._mel, this._emb, this._cls];
    this._mel = this._emb = this._cls = null;
    await Promise.all(sessions.map((s) => s?.release?.().catch(() => {})));
  }

  async _run(session, tensor) {
    const out = await session.run({ [session.inputNames[0]]: tensor });
    return out[session.outputNames[0]];
  }
}
