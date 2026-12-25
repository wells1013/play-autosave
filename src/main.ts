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

/** 一条自动下载记录（由管理页面从宿主日志解析后回传持久化） */
interface HistoryEntry {
  ok: boolean;
  /** RFC3339 时间字符串，原样保留日志里的值 */
  time: string;
  songId: number;
  title: string;
  /** 成功：相对 music 目录的落盘路径 */
  path?: string;
  /** 失败：宿主日志里的原因 */
  error?: string;
}

const STORAGE_KEY = 'play_autosave';
const HISTORY_KEY = 'play_autosave_history';

/** 持久化历史上限，超出按时间丢弃最旧的记录 */
const HISTORY_LIMIT = 1000;
/** 单次摄入上限，防止异常请求撑爆存储 */
const HISTORY_INGEST_LIMIT = 300;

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

function normalizeEntry(raw: unknown): HistoryEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  const songId = Number(item.songId);
  if (!Number.isFinite(songId) || songId <= 0) return null;
  const time = typeof item.time === 'string' ? item.time.trim() : '';
  if (time === '') return null;
  const title = typeof item.title === 'string' ? item.title : '';
  const entry: HistoryEntry = {
    ok: item.ok === true,
    time,
    songId,
    title,
  };
  if (entry.ok) {
    entry.path = typeof item.path === 'string' ? item.path : '';
  } else {
    entry.error = typeof item.error === 'string' ? item.error : '未知错误';
  }
  return entry;
}

function entryKey(entry: HistoryEntry): string {
  return `${entry.time}|${entry.songId}|${entry.ok ? 'ok' : 'fail'}`;
}

function sortByTimeDesc(entries: HistoryEntry[]): HistoryEntry[] {
  return entries.sort((a, b) => {
    const ta = Date.parse(a.time);
    const tb = Date.parse(b.time);
    return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
  });
}

async function loadHistory(): Promise<HistoryEntry[]> {
  try {
    const saved = await songloft.storage.get(HISTORY_KEY);
    if (!Array.isArray(saved)) return [];
    const entries: HistoryEntry[] = [];
    for (const raw of saved) {
      const entry = normalizeEntry(raw);
      if (entry) entries.push(entry);
    }
    return sortByTimeDesc(entries);
  } catch (error) {
    logError(`read history failed: ${errorText(error)}`);
    return [];
  }
}

async function saveHistory(entries: HistoryEntry[]): Promise<void> {
  await songloft.storage.set(HISTORY_KEY, entries);
}

function historyPayload(entries: HistoryEntry[]): Record<string, unknown> {
  let okCount = 0;
  let failCount = 0;
  for (const entry of entries) {
    if (entry.ok) okCount++;
    else failCount++;
  }
  return { ok: true, items: entries, total: entries.length, okCount, failCount };
}

/** 把页面从日志解析出的记录并入持久化历史，按 time+songId+结果 去重 */
async function handleHistoryIngest(req: HTTPRequest): Promise<HTTPResponse> {
  const patch = parseBody(req.body);
  const rawItems = Array.isArray(patch.items) ? patch.items : [];
  if (rawItems.length > HISTORY_INGEST_LIMIT) {
    return jsonResponse({ ok: false, error: `单次最多 ${HISTORY_INGEST_LIMIT} 条` }, 400);
  }

  const incoming: HistoryEntry[] = [];
  for (const raw of rawItems) {
    const entry = normalizeEntry(raw);
    if (entry) incoming.push(entry);
  }

  const stored = await loadHistory();
  const seen = new Set<string>(stored.map(entryKey));
  const merged = stored.slice();
  let added = 0;
  for (const entry of incoming) {
    const key = entryKey(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
    added++;
  }

  const sorted = sortByTimeDesc(merged).slice(0, HISTORY_LIMIT);
  if (added > 0) {
    await saveHistory(sorted);
    logInfo(`history ingested: +${added} (total=${sorted.length})`);
  }
  return jsonResponse({ ...historyPayload(sorted), added });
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
    if (path === '/history') {
      if (method === 'GET') {
        return jsonResponse(historyPayload(await loadHistory()));
      }
      if (method === 'POST') {
        return await handleHistoryIngest(req);
      }
      return jsonResponse({ ok: false, error: 'method not allowed' }, 405);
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
