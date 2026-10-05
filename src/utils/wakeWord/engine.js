/**
 * 唤醒词引擎的薄适配层：上层（wakeWordListener / wakeWordStore）只认下面这个接口，
 * 换词 / 换引擎（例如硬件线将来的自定义词）只需新增一个实现并改 createWakeWordEngine。
 *
 * 引擎接口：
 *   id: string                 引擎+词标识
 *   phrase: string             给用户看的唤醒词
 *   threshold: number          分数 ≥ 此值视为命中
 *   frameSamples: number       每次 process 需要的 16k/mono/int16 样本数
 *   load(): Promise<void>      加载模型（只读本地打包资产，不联网）
 *   process(Int16Array): Promise<number>  喂一帧，返回分数 [0,1]；须串行调用
 *   reset(): void              清流式上下文（命中后调用）
 *   dispose(): Promise<void>   释放推理会话
 *
 * 当前唯一实现：openWakeWord + 现成词 hey_jarvis（模型来源/许可见 models/README.md）。
 * 运行时 onnxruntime-web 的 wasm 后端单线程跑（渲染进程非 crossOriginIsolated，用不了多线程）。
 */
import { OpenWakeWordEngine } from './openWakeWordEngine.js';

// 资产经 webpack 的 new URL(..., import.meta.url) 产出到 dist；dev 是 http，打包后是 file://。
const MEL_URL = new URL('./models/melspectrogram.onnx', import.meta.url);
const EMBEDDING_URL = new URL('./models/embedding_model.onnx', import.meta.url);
const HEY_JARVIS_URL = new URL('./models/hey_jarvis_v0.1.onnx', import.meta.url);
// 与 onnxruntime-web/wasm bundle 内部引用的是同一文件，webpack 只产出一份
const ORT_WASM_URL = new URL(
  '../../../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm',
  import.meta.url,
);

/**
 * 读本地资产字节。用 XHR 而非 fetch：打包后页面是 file://，Chromium 的 fetch 不支持 file 协议，
 * XHR 在 Electron 里可读同为 file:// 的资产；dev（http）下两者等价。
 */
function loadBinary(url) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', String(url));
    xhr.responseType = 'arraybuffer';
    xhr.onload = () => {
      // file:// 成功时 status 为 0
      if ((xhr.status === 0 || (xhr.status >= 200 && xhr.status < 300)) && xhr.response) {
        resolve(new Uint8Array(xhr.response));
      } else {
        reject(new Error(`资源加载失败(${xhr.status}): ${url}`));
      }
    };
    xhr.onerror = () => reject(new Error(`资源加载失败: ${url}`));
    xhr.send();
  });
}

let ortPromise = null;

/** 懒加载 onnxruntime-web：只有开了待命模式才把 ~14MB wasm 读进内存 */
function loadOrt() {
  if (!ortPromise) {
    ortPromise = (async () => {
      const [ort, wasmBinary] = await Promise.all([
        import('onnxruntime-web/wasm'),
        loadBinary(ORT_WASM_URL),
      ]);
      ort.env.wasm.numThreads = 1;
      ort.env.wasm.proxy = false;
      // 直接给字节：ort 不再自己 fetch wasm（file:// 下 fetch 会失败），也绝不会去 CDN 拉
      ort.env.wasm.wasmBinary = wasmBinary;
      return ort;
    })();
    ortPromise.catch(() => {
      ortPromise = null; // 失败可重试
    });
  }
  return ortPromise;
}

/** 建并加载默认唤醒词引擎（openWakeWord / hey_jarvis） */
export async function createWakeWordEngine() {
  const [ort, melModel, embeddingModel, classifierModel] = await Promise.all([
    loadOrt(),
    loadBinary(MEL_URL),
    loadBinary(EMBEDDING_URL),
    loadBinary(HEY_JARVIS_URL),
  ]);
  const engine = new OpenWakeWordEngine({
    ort,
    melModel,
    embeddingModel,
    classifierModel,
    id: 'openwakeword/hey_jarvis_v0.1',
    phrase: 'Hey Jarvis',
  });
  await engine.load();
  return engine;
}
