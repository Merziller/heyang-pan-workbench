/**
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信：Merziller | QQ：1411574209 | 邮箱：k26789228@gmail.com
 *
 * 【禾杨云盘工坊独立守护进程入口 (server/index.mjs)】
 * 监听 PAN_PORT / PORT（默认 43120），托管 web/ 与 /api/* + /api/pan-workbench/* 双前缀接口。
 */
import { createPanWorkbenchServer } from './http-server.mjs';
import { applyBundledBinaryEnv, resolveBundledPaths } from '../scripts/bootstrap-deps.mjs';

export async function startPanWorkbenchServer(options = {}) {
  const envApplied = applyBundledBinaryEnv({
    rootDir: options.repoRoot,
    dataDir: options.dataDir,
  });
  const bundled = resolveBundledPaths(options.repoRoot, options.dataDir);
  const instance = createPanWorkbenchServer({
    seedOfficialSource: options.seedOfficialSource ?? true,
    ...options,
  });
  const info = await instance.listen();
  const deployMode = instance.runtime.db.getPreference('deployMode') || 'local';
  const runtimeTag =
    process.execPath.toLowerCase() === bundled.node.toLowerCase() ? 'bundled-node' : 'system-node';
  const depsSummary = [
    envApplied.ffmpeg ? 'ffmpeg=bundled' : '',
    envApplied.rclone ? 'rclone=bundled' : '',
  ]
    .filter(Boolean)
    .join(', ');
  console.log(
    `[heyang-pan-workbench] 服务已启动: ${info.url} (mode=${deployMode}, runtime=${runtimeTag}${depsSummary ? `, ${depsSummary}` : ''})`
  );

  const shutdown = async () => {
    await instance.close();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  return { ...instance, ...info };
}

const isDirectRun =
  process.argv[1] &&
  import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/').split('/').pop());

if (isDirectRun && process.argv[1].toLowerCase().includes('index.mjs')) {
  startPanWorkbenchServer().catch((err) => {
    console.error('[heyang-pan-workbench] 启动失败:', err?.message || err);
    process.exit(1);
  });
}
