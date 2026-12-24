#!/usr/bin/env node
/**
 * 根据仓库地址生成发布用的 plugin.json URL 与插件市场订阅源 registry.json。
 *
 * 用法：
 *   npm run sync-repo                       # 自动读取 git remote origin
 *   npm run sync-repo -- owner/repo         # 或显式指定
 *   npm run sync-repo -- --branch main
 *   npm run sync-repo -- --download-url https://.../play-autosave.jsplugin.zip
 *
 * 会改写：
 *   plugin.json   → updateUrl / download_url
 *   registry.json → 新建或合并当前插件（用于提交到 Songloft 插件市场）
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_JSON = join(ROOT, 'plugin.json');
const REGISTRY_JSON = join(ROOT, 'registry.json');

function fail(message) {
  console.error(`✖ ${message}`);
  process.exit(1);
}

function parseArgs(argv) {
  const options = { repo: '', branch: 'main', downloadUrl: '' };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--branch') options.branch = argv[++i] || options.branch;
    else if (arg === '--download-url') options.downloadUrl = argv[++i] || '';
    else if (!arg.startsWith('-') && !options.repo) options.repo = arg;
  }
  return options;
}

function detectRepo() {
  try {
    return execFileSync('git', ['remote', 'get-url', 'origin'], {
      cwd: ROOT,
      encoding: 'utf8',
    }).trim();
  } catch {
    return '';
  }
}

function parseRepoUrl(raw) {
  const value = raw.trim().replace(/\.git$/, '');
  const sshMatch = /^git@([^:]+):(.+)$/.exec(value);
  const httpMatch = /^https?:\/\/([^/]+)\/(.+)$/.exec(value);
  const match = sshMatch || httpMatch;
  if (!match) fail(`无法识别的仓库地址: ${raw}`);
  const [, host, path] = match;
  const parts = path.split('/').filter(Boolean);
  if (parts.length < 2) fail(`仓库地址缺少 owner/repo: ${raw}`);
  return { host, owner: parts[0], repo: parts[1] };
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const repoUrl = options.repo || detectRepo();
  if (!repoUrl) {
    fail('没有找到仓库地址：先 git remote add origin <url>，或 npm run sync-repo -- owner/repo');
  }

  const { host, owner, repo } = parseRepoUrl(repoUrl);
  const plugin = JSON.parse(readFileSync(PLUGIN_JSON, 'utf8'));
  const entryPath = plugin.entryPath;
  const zipName = `${entryPath}.jsplugin.zip`;

  let rawBase;
  if (host === 'github.com') {
    rawBase = `https://raw.githubusercontent.com/${owner}/${repo}/${options.branch}`;
  } else if (host === 'gitee.com') {
    rawBase = `https://gitee.com/${owner}/${repo}/raw/${options.branch}`;
  } else {
    fail(`暂不支持自动推导 ${host} 的 raw 地址，请手动填写 plugin.json 后再提交`);
  }

  const updateUrl = `${rawBase}/plugin.json`;
  let downloadUrl = options.downloadUrl;
  if (!downloadUrl) {
    if (host === 'github.com') {
      downloadUrl = `https://github.com/${owner}/${repo}/releases/latest/download/${zipName}`;
    } else {
      fail('Gitee 无法推导「最新 Release」直链，请用 --download-url 指定发布包地址');
    }
  }

  plugin.updateUrl = updateUrl;
  plugin.download_url = downloadUrl;
  writeFileSync(PLUGIN_JSON, `${JSON.stringify(plugin, null, 2)}\n`);
  console.log(`✔ plugin.json 已更新`);
  console.log(`  updateUrl   : ${updateUrl}`);
  console.log(`  download_url: ${downloadUrl}`);

  let registry = {
    name: `${plugin.author || owner} 的 Songloft 插件源`,
    plugins: [],
  };
  if (existsSync(REGISTRY_JSON)) {
    try {
      const existing = JSON.parse(readFileSync(REGISTRY_JSON, 'utf8'));
      if (existing && typeof existing === 'object') {
        registry = {
          name: existing.name || registry.name,
          ...(Array.isArray(existing.includes) && existing.includes.length > 0
            ? { includes: existing.includes }
            : {}),
          plugins: Array.isArray(existing.plugins) ? existing.plugins : [],
        };
      }
    } catch {
      // 已有文件损坏时直接覆盖
    }
  }
  registry.plugins = [...new Set([...registry.plugins, updateUrl])];
  writeFileSync(REGISTRY_JSON, `${JSON.stringify(registry, null, 2)}\n`);
  console.log(`✔ registry.json 已写入（${registry.plugins.length} 个插件源）`);
  console.log(`  提交插件市场时填写: ${rawBase}/registry.json`);
}

main();
