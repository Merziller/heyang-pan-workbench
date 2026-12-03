/**
 * 禾杨云盘工坊 (Heyang CloudDrive Studio / `heyang-pan-workbench`)
 * 壳 1 入口：DeepSeek Harness (DSH) Cordis 原生插件
 *
 * Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）
 * 微信: Merziller | QQ: 1411574209 | 邮箱: k26789228@gmail.com
 * MIT License — https://github.com/Merziller/heyang-pan-workbench
 */

import DshPanWorkbenchPlugin, {
  AUTHOR_INFO,
  DSH_TOOL_NAMES,
  apply as applyDshPlugin,
  handleDshFetchRequest,
} from './hosts/dsh/index.js'

export const name = 'heyang-pan-workbench'

export function apply(ctx, config) {
  return applyDshPlugin(ctx, config)
}

export { AUTHOR_INFO, DSH_TOOL_NAMES, handleDshFetchRequest, DshPanWorkbenchPlugin }
export default { name, apply, AUTHOR_INFO }
