type MediaInput =
  | { type: "url"; url: string; mimeType?: string; name?: string }
  | { type: "base64"; data: string; mimeType: string; name?: string }
  | { type: "binary"; data: Uint8Array; mimeType: string; name?: string };

type MediaAsset = { mediaType: "image" | "video"; type: "url"; url: string };

type ImageRequest = {
  model: string;
  prompt: string;
  images?: MediaInput[];
  mask?: MediaInput;
  n?: number;
  ratio?: string;
  size?: string;
  quality?: string;
  outputFormat?: string;
  other?: Record<string, unknown>;
};

type VideoRequest = {
  model: string;
  prompt: string;
  mode?: string | string[];
  images?: MediaInput[];
  videos?: MediaInput[];
  audios?: MediaInput[];
  firstFrame?: MediaInput;
  lastFrame?: MediaInput;
  duration?: number;
  ratio?: string;
  resolution?: string;
  generateAudio?: boolean;
  watermark?: boolean;
  other?: Record<string, unknown>;
};

type ProviderConfig = { apiKey?: string };

type ProviderContext = {
  config: ProviderConfig;
  signal?: AbortSignal;
  tool: { fetch: typeof fetch; errorMessage(value: unknown): string };
  saveTaskData?: (data: Record<string, unknown>) => Promise<void>;
};

const apiBase = "https://token-plan.cn-beijing.maas.aliyuncs.com/api/v1";

const ratioSizes1k: Record<string, string> = {
  "1:1": "1024*1024",
  "16:9": "1280*720",
  "9:16": "720*1280",
  "4:3": "1280*960",
  "3:4": "960*1280",
  "3:2": "1152*768",
  "2:3": "768*1152",
  "21:9": "1344*576",
};

const ratioSizes2k: Record<string, string> = {
  "1:1": "2048*2048",
  "16:9": "2048*1152",
  "9:16": "1152*2048",
  "4:3": "2048*1536",
  "3:4": "1536*2048",
  "3:2": "2048*1365",
  "2:3": "1365*2048",
  "21:9": "2048*880",
};

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
}

function readApiKey(context: ProviderContext): string {
  const value = context.config.apiKey;
  const key = typeof value === "string" ? value.trim().replace(/^Bearer\s+/i, "") : "";
  if (!key) throw new Error("请先在媒体模型设置中填写百炼 Token Plan 的 API Key");
  return key;
}

function abortError(): Error {
  const error = new Error("已取消");
  error.name = "AbortError";
  return error;
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    function onAbort() {
      clearTimeout(timer);
      reject(abortError());
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function requestJson(context: ProviderContext, url: string, init: RequestInit, timeout: number): Promise<Record<string, unknown>> {
  const signal = context.signal ? AbortSignal.any([AbortSignal.timeout(timeout), context.signal]) : AbortSignal.timeout(timeout);
  const response = await context.tool.fetch(url, { ...init, signal });
  const text = await response.text();
  let data: Record<string, unknown> | undefined;
  try {
    data = text ? asRecord(JSON.parse(text)) : {};
  } catch {
    data = undefined;
  }
  if (!response.ok) {
    const detail = data ? context.tool.errorMessage(data) : text.slice(0, 800);
    throw new Error(`百炼接口请求失败（HTTP ${response.status}）${detail ? "：" + detail : ""}`);
  }
  if (!data) throw new Error("百炼接口返回了无法解析的响应");
  const code = typeof data.code === "string" ? data.code : "";
  if (code && !data.output && !data.choices) {
    const detail = context.tool.errorMessage(data);
    throw new Error(`百炼接口返回错误：${detail || code}`);
  }
  return data;
}

async function toInputUrl(input: MediaInput): Promise<string> {
  if (input.type === "url") {
    if (!isHttpUrl(input.url)) throw new Error("参考素材地址必须是 HTTP(S) 链接");
    return input.url;
  }
  if (input.type === "base64") {
    const data = input.data.trim();
    if (data.length > Math.ceil(30 * 1024 * 1024 / 3) * 4) throw new Error("参考素材不能超过 30 MB");
    return data.startsWith("data:") ? data : `data:${input.mimeType};base64,${data}`;
  }
  const bytes = input.data;
  if (bytes.byteLength > 30 * 1024 * 1024) throw new Error("参考素材不能超过 30 MB");
  let binary = "";
  for (let index = 0; index < bytes.length; index += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000));
  }
  return `data:${input.mimeType || "application/octet-stream"};base64,${btoa(binary)}`;
}

function resolveImageSize(size?: string, ratio?: string): string | undefined {
  const value = typeof size === "string" ? size.trim() : "";
  const match = /^(\d{3,4})\s*[xX*×]\s*(\d{3,4})$/.exec(value);
  if (match) return `${match[1]}*${match[2]}`;
  const preset = value.toUpperCase();
  const presetSizes = preset === "2K" || preset === "4K" ? ratioSizes2k : preset === "1K" ? ratioSizes1k : ratioSizes1k;
  if (ratio && presetSizes[ratio]) return presetSizes[ratio];
  return undefined;
}

async function waitForVideo(context: ProviderContext, taskId: string): Promise<MediaAsset[]> {
  const started = Date.now();
  let interval = 5000;
  for (;;) {
    context.signal?.throwIfAborted();
    if (Date.now() - started > 45 * 60 * 1000) throw new Error(`视频生成等待超过 45 分钟，任务 ${taskId} 可能仍在处理，请稍后到百炼控制台查看`);
    await sleep(interval, context.signal);
    const data = await requestJson(context, `${apiBase}/tasks/${encodeURIComponent(taskId)}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${readApiKey(context)}` },
    }, 60000);
    const output = asRecord(data.output);
    const status = typeof output?.task_status === "string" ? output.task_status.toUpperCase() : "";
    if (status === "SUCCEEDED") {
      const url = output?.video_url;
      if (typeof url !== "string" || !isHttpUrl(url)) throw new Error("百炼视频任务已完成，但没有返回有效的视频地址");
      return [{ mediaType: "video", type: "url", url }];
    }
    if (status === "FAILED" || status === "CANCELED" || status === "UNKNOWN") {
      const reason = context.tool.errorMessage(output) || context.tool.errorMessage(data) || status;
      throw Object.assign(new Error(`视频生成失败：${reason}`), { code: "MEDIA_TASK_FAILED" });
    }
    if (status !== "PENDING" && status !== "RUNNING") throw new Error(`百炼返回了未知的视频任务状态：${status || "空"}`);
    interval = Math.min(15000, interval + 1000);
  }
}

export default {
  id: "bailianTokenPlan",
  label: "百炼 Token Plan",
  version: "2.0.0",
  readme: "阿里云百炼 Token Plan 专用供应商，使用 token-plan 业务空间。图片模型 qwen-image-3.0-pro；视频模型 HappyWan（happywan）与 HappyPrime（happywan-prime），支持文生视频、首帧/尾帧/首尾帧、多图与音频参考。API Key 在媒体模型设置中填写。",
  rules: [{
    type: "input",
    field: "apiKey",
    title: "API Key",
    value: "",
    props: { type: "password", showPassword: true, autocomplete: "off" },
    validate: [{ required: true, message: "请填写百炼 Token Plan API Key", trigger: "blur" }],
  }],
  models: [
    {
      id: "qwen-image-3.0-pro",
      label: "Qwen-Image 3.0 Pro",
      type: "image",
      mode: ["text", "singleImage", "multiReference"],
      imageSizes: ["1024x1024", "1280x720", "720x1280", "1280x960", "960x1280", "1152x768", "768x1152", "1344x576", "2048x2048"],
      imageRatios: ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "21:9"],
    },
    {
      id: "happywan",
      label: "HappyWan",
      type: "video",
      mode: ["text", "singleImage", "startEndRequired", ["imageReference:50", "audioReference:10"]],
      audio: "optional",
      durationResolutionMap: [
        {
          duration: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45],
          resolution: ["480P", "720P", "1080P"],
          ratio: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
        },
      ],
    },
    {
      id: "happywan-prime",
      label: "HappyPrime",
      type: "video",
      mode: ["text", "singleImage", "startEndRequired", ["imageReference:50", "audioReference:10"]],
      audio: "optional",
      durationResolutionMap: [
        {
          duration: [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45],
          resolution: ["480P", "720P", "1080P"],
          ratio: ["16:9", "9:16", "1:1", "4:3", "3:4", "21:9"],
        },
      ],
    },
  ],
  async generateImage(this: ProviderContext, request: ImageRequest): Promise<MediaAsset[]> {
    const apiKey = readApiKey(this);
    if (request.model !== "qwen-image-3.0-pro") throw new Error(`不支持的图片模型：${request.model}`);
    if (!request.prompt || !request.prompt.trim()) throw new Error("图片提示词不能为空");
    if (request.mask) throw new Error("qwen-image-3.0-pro 不支持蒙版输入");
    if (request.n !== undefined && request.n !== 1) throw new Error("qwen-image-3.0-pro 每次只生成 1 张图片");
    if (request.quality !== undefined) throw new Error("qwen-image-3.0-pro 不支持画质档位参数");
    if (request.outputFormat !== undefined && request.outputFormat.toLowerCase() !== "png") throw new Error("qwen-image-3.0-pro 仅输出 PNG");
    const images = request.images ?? [];
    if (images.length > 3) throw new Error("qwen-image-3.0-pro 最多支持 3 张参考图");
    const content: Record<string, string>[] = [];
    for (const image of images) content.push({ image: await toInputUrl(image) });
    content.push({ text: request.prompt.trim() });
    const size = resolveImageSize(request.size, request.ratio);
    const parameters: Record<string, unknown> = { prompt_extend: true, watermark: false };
    if (size) parameters.size = size;
    const data = await requestJson(this, `${apiBase}/services/aigc/multimodal-generation/generation`, {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({ model: request.model, input: { messages: [{ role: "user", content }] }, parameters }),
    }, 300000);
    const output = asRecord(data.output);
    const urls: string[] = [];
    for (const choice of asArray(output?.choices)) {
      const message = asRecord(asRecord(choice)?.message);
      for (const part of asArray(message?.content)) {
        const image = asRecord(part)?.image;
        if (typeof image === "string" && isHttpUrl(image)) urls.push(image);
      }
    }
    if (!urls.length) throw new Error("百炼未返回图片地址");
    return urls.map(url => ({ mediaType: "image", type: "url", url }));
  },
  async generateVideo(this: ProviderContext, request: VideoRequest): Promise<MediaAsset[]> {
    const apiKey = readApiKey(this);
    if (request.model !== "happywan" && request.model !== "happywan-prime") throw new Error(`不支持的视频模型：${request.model}`);
    if (!request.prompt || !request.prompt.trim()) throw new Error("视频提示词不能为空");
    const images = request.images ?? [];
    const videos = request.videos ?? [];
    const audios = request.audios ?? [];
    if (request.firstFrame || request.lastFrame) {
      if (images.length || videos.length || audios.length) throw new Error("首尾帧与参考图片、视频、音频不能同时传入");
    }
    if (images.length > 50) throw new Error("HappyWan 最多支持 50 张参考图片");
    if (videos.length) throw new Error("HappyWan 参考视频需要公网 HTTP(S) 链接，请先上传视频获取链接");
    if (audios.length > 10) throw new Error("HappyWan 最多支持 10 段参考音频");
    const media: { type: string; url: string }[] = [];
    if (request.firstFrame) media.push({ type: "first_frame", url: await toInputUrl(request.firstFrame) });
    if (request.lastFrame) media.push({ type: "last_frame", url: await toInputUrl(request.lastFrame) });
    for (const item of images) media.push({ type: "reference_image", url: await toInputUrl(item) });
    for (const item of audios) media.push({ type: "reference_audio", url: await toInputUrl(item) });
    const duration = request.duration === undefined ? 5 : request.duration;
    if (!Number.isInteger(duration) || duration < 2 || duration > 45) throw new Error("HappyWan 视频时长须为 2–45 秒的整数");
    const resolution = request.resolution ?? "1080P";
    if (!["480P", "720P", "1080P"].includes(resolution)) throw new Error(`HappyWan 不支持分辨率：${resolution}`);
    const ratio = request.ratio || "adaptive";
    if (!["adaptive", "21:9", "16:9", "4:3", "1:1", "3:4", "9:16"].includes(ratio)) throw new Error(`HappyWan 不支持宽高比：${ratio}`);
    const parameters: Record<string, unknown> = {
      reference_task_type: request.firstFrame || request.lastFrame || (!images.length && !videos.length && !audios.length) ? "auto" : "reference",
      resolution,
      ratio,
      duration,
      audio: request.generateAudio !== false,
      watermark: request.watermark === true,
      output_format: "mp4",
    };
    const data = await requestJson(this, `${apiBase}/services/aigc/video-generation/video-synthesis`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        "X-DashScope-Async": "enable",
      },
      body: JSON.stringify({
        model: request.model,
        input: { prompt: request.prompt.trim(), ...(media.length ? { media } : {}) },
        parameters,
      }),
    }, 120000);
    const output = asRecord(data.output);
    const taskId = typeof output?.task_id === "string" ? output.task_id : "";
    if (!taskId) throw new Error("百炼未返回视频任务 ID");
    await this.saveTaskData?.({ taskId });
    return waitForVideo(this, taskId);
  },
  async resumeTask(this: ProviderContext, data: Record<string, unknown>): Promise<MediaAsset[]> {
    const taskId = typeof data.taskId === "string" ? data.taskId.trim() : "";
    if (!taskId) throw new Error("任务恢复数据缺少 taskId");
    readApiKey(this);
    return waitForVideo(this, taskId);
  },
};