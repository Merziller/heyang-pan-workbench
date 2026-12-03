# 第三方开源组件与合规致谢声明 (NOTICE)

本项目（**《禾杨云盘工坊》 / `heyang-pan-workbench`**，由**绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）**出品）遵循零第三方运行时 npm 依赖原则，核心服务与多宿主适配层全部基于原生 Node.js ESM (`>=22.13`) 与现代浏览器原生标准构建。

- 开源协议：MIT License
- 版权所有：`Copyright (c) 2026 绍兴市柯桥区禾杨智绘软件开发工作室（禾杨智绘） & Merziller（子墨）`
- 联系方式：微信 `Merziller` | QQ `1411574209` | 邮箱 `k26789228@gmail.com`

---

## 一、开源项目致谢与协议参考

### `ucmao/pan-relay` (MIT License)

- 项目地址：`https://github.com/ucmao/pan-relay`
- 许可协议：MIT License
- 参考范围：
  1. 多账号池平滑加权轮询（SWRR）调度、容量水位熔断与临时转存目录定时清理架构思路；
  2. 聚合搜盘源协议兼容规范（支持用户自行配置 Pan-Relay 标准 `/api/v1/search` 与 `/api/v1/search/stream` 接口）；
  3. 夸克、百度、UC、迅雷、阿里、中国移动等多网盘纯 HTTP 交互与免登录链接测活协议参考。

---

## 二、禾杨智绘原创洁净室重构与安全合规红线声明

1. **纯原生洁净室重写**：本项目所有后端引擎、三套动态前端皮肤、多宿主插件三壳（DSH Cordis / Antigravity SEP-1865 MCP Apps / 通用 Stdio-HTTP MCP & CLI）与部署体系均由禾杨智绘以纯原生 Node.js ESM 从零原创实现，未直接拷贝上游 Python 运行时代码。
2. **彻底剔除静默广告植入**：本项目明确**剔除**一切转存/上传时静默向用户文件夹塞入引流或广告文件的行为，全面贯彻禾杨「纯净去广告洗白」标准，反而内置可配置的本地垃圾广告文件自动清洗机制。
3. **严禁内置涉黄与盗版爬虫**：本项目**绝不内置**任何涉黄、低俗或盗版影视抓取爬虫，也**不硬编码**任何第三方搜盘站点地址；所有搜索源均由用户在本地设置页自主配置，且默认启用商用合规关键词守门员。
4. **凭据保险箱与四重私密隔离**：网盘凭据使用本机生成的 AES-256-GCM 密钥加密存盘，API 输出永久脱敏；个人私密收藏舱物理隔离于独立数据库且仅限本机 loopback 访问，严禁生成公开分享链或进入商业推广号池。
5. **自动化发布门禁**：仓库内置 `scripts/release-guard.mjs`，在提交与发版前自动拦截敏感凭据、硬编码本机路径、广告植入逻辑与违规站点引用。

---

## 三、上游 MIT License 保留文本

```text
MIT License (Attribution for ucmao/pan-relay architectural & protocol inspiration)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```
