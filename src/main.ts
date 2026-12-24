/// <reference types="@songloft/plugin-sdk" />
import { jsonResponse, type HTTPRequest, type HTTPResponse } from '@songloft/plugin-sdk';

/**
 * 播放自动入库
 *
 * 打开宿主的自动下载开关后，所有插件来源（洛雪音源、网易云插件、音乐桥等）的
 * 网络歌曲在播放/缓存完成后都会被 Songloft 自动转存进本地音乐库
 * （type: remote → local，写入 ID3 标签），下次播放直接读本地文件。
 *
 * 本插件只做两件事：
 * 1. onInit 时向宿主下发 AutoDownloadConfig（setAutoDownload）；
 * 2. 提供 /status、/config 两个 HTTP 接口，供 static/index.html 管理页面读写配置。
 */

interface AutoSaveConfig {
  /** 是否开启自动下载 */
  enabled: boolean;
  /** 目标路径模板，相对宿主 music 目录 */
  pathTemplate: string;
  /** 是否把元数据写入下载文件 */
  embedMetadata: boolean;
}

const STORAGE_KEY = 'play_autosave';

const DEFAULT_CONFIG: AutoSaveConfig = {
  enabled: true,
  pathTemplate: 'downloads/{artist}-{album}/{title}',
  embedMetadata: true,
};

function logInfo(message: string): void {
  songloft.log.info(`[play-autosave] ${message}`);
}

function logError(message: string): void {
  songloft.log.error(`[play-autosave] ${message}`);
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  return error ? String(error) : 'unknown error';
}

function normalizeConfig(saved: unknown): AutoSaveConfig {
  const config: AutoSaveConfig = { ...DEFAULT_CONFIG };
  if (saved && typeof saved === 'object') {
    const raw = saved as Partial<AutoSaveConfig>;
    if (typeof raw.enabled === 'boolean') config.enabled = raw.enabled;
    if (typeof raw.embedMetadata === 'boolean') config.embedMetadata = raw.embedMetadata;
    if (typeof raw.pathTemplate === 'string' && raw.pathTemplate.trim() !== '') {
      config.pathTemplate = raw.pathTemplate.trim();
    }
  }
  return config;
}

async function loadConfig(): Promise<AutoSaveConfig> {
  try {
    return normalizeConfig(await songloft.storage.get(STORAGE_KEY));
  } catch (error) {
    logError(`read config failed: ${errorText(error)}`);
    return { ...DEFAULT_CONFIG };
  }
}

async function saveConfig(config: AutoSaveConfig): Promise<void> {
  await songloft.storage.set(STORAGE_KEY, config);
}

async function applyConfig(config: AutoSaveConfig): Promise<void> {
  await songloft.songs.setAutoDownload({
    enabled: config.enabled,
    path_template: config.pathTemplate,
    embed_metadata: config.embedMetadata,
    convert_rules: [],
  });
}

function parseBody(raw: unknown): Record<string, unknown> {
  if (!raw) return {};
  if (typeof raw === 'object') return raw as Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(String(raw));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function handleStatus(config: AutoSaveConfig): HTTPResponse {
  return jsonResponse({
    ok: true,
    enabled: config.enabled,
    pathTemplate: config.pathTemplate,
    embedMetadata: config.embedMetadata,
    note: '开启后，插件来源的网络歌曲在缓存完成后自动下载进本地音乐库',
  });
}

async function handleConfig(req: HTTPRequest): Promise<HTTPResponse> {
  const patch = parseBody(req.body);
  const config = await loadConfig();

  if (typeof patch.enabled === 'boolean') config.enabled = patch.enabled;
  if (typeof patch.embedMetadata === 'boolean') config.embedMetadata = patch.embedMetadata;
  if (typeof patch.pathTemplate === 'string') {
    const template = patch.pathTemplate.trim();
    if (template === '') {
      return jsonResponse({ ok: false, error: 'pathTemplate 不能为空' }, 400);
    }
    config.pathTemplate = template;
  }

  await saveConfig(config);
  try {
    await applyConfig(config);
  } catch (error) {
    logError(`apply config failed: ${errorText(error)}`);
    return jsonResponse(
      { ok: false, error: `保存成功但应用失败: ${errorText(error)}`, config },
      500,
    );
  }

  logInfo(`config updated: enabled=${config.enabled} template=${config.pathTemplate}`);
  return jsonResponse({ ok: true, config });
}

async function onInit(): Promise<void> {
  const config = await loadConfig();
  try {
    await applyConfig(config);
    logInfo(
      `auto-download ${config.enabled ? 'ENABLED' : 'DISABLED'}` +
        ` (template=${config.pathTemplate}, embedMetadata=${config.embedMetadata})`,
    );
  } catch (error) {
    logError(`apply config on init failed: ${errorText(error)}`);
  }
}

function onDeinit(): void {
  // 不在这里关闭自动下载：空闲驱逐也会触发 onDeinit，
  // 关闭会导致播放过程中的自动化被静默停掉。
  // 停用请调用 POST /config {"enabled":false}。
}

async function onHTTPRequest(req: HTTPRequest): Promise<HTTPResponse> {
  const path = req.path || '/';
  const method = (req.method || 'GET').toUpperCase();

  try {
    if (path === '/' || path === '/status') {
      if (method !== 'GET') return jsonResponse({ ok: false, error: 'method not allowed' }, 405);
      return handleStatus(await loadConfig());
    }
    if (path === '/config') {
      if (method !== 'POST' && method !== 'PUT') {
        return jsonResponse({ ok: false, error: 'method not allowed' }, 405);
      }
      return await handleConfig(req);
    }
    return jsonResponse({ ok: false, error: 'not found' }, 404);
  } catch (error) {
    logError(`http handler failed: ${errorText(error)}`);
    return jsonResponse({ ok: false, error: errorText(error) }, 500);
  }
}

const runtime = globalThis as unknown as Record<string, unknown>;
runtime.onInit = onInit;
runtime.onDeinit = onDeinit;
runtime.onHTTPRequest = onHTTPRequest;
