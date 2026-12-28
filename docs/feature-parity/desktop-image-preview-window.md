# 桌面端图片独立预览窗口自适应与多模态交互契约 v1

> 最新编辑时间：2026-12-28 08:32 (UTC-08:00)

本契约约束即我桌面端宿主（`arkme-dsh-client`）与插件（`arkme-dsh-plugin`）在图片独立预览窗口（`arkme-attachment-preview`）中的窗口几何自适应、缩放/旋转交互、发送者与附言呈现、以及定位原消息行为。

## 1. DO NOTs（红线）
- **[DO NOT]** 严禁修改 `window.arkmeAttachmentPreview.version`（必须保持 `1`），防止旧插件 `bridge()?.version === 1` 判定失效；新增宿主能力一律挂可选方法（`fit`、`revealOpener`）并由插件按 `typeof bridge?.fit === 'function'` 探测降级。
- **[DO NOT]** 严禁将图片自适应窗口尺寸写回全局共享 `savedBounds` 或文档/视频分桶；窄长竖图（`320px` 宽）切换为 PDF/视频时必须恢复 `>= 560×400` 的阅读尺寸与文档分桶记忆。
- **[DO NOT]** 严禁在 `setMinimumSize` / `setBounds` 期间把程序化 resize 误记为用户手动缩放（`userResizedForSession`），窗口增大时必须先 `setBounds` 后 `setMinimumSize`，缩小时先 `setMinimumSize` 后 `setBounds`，并过滤 `maximize`/`unmaximize` 过渡。
- **[DO NOT]** 严禁在 Team 媒体访问校验未通过（`checking`/`unavailable`）或被撤权（`revoked`）时展示或保留发送者、附言和定位入口。
- **[DO NOT]** 严禁在非独立搜索弹层（`ArkmeConversationSearchPanel` 内联模态）混入搜索详情页文案；定位与完整附言/发送者头只在独立预览窗与消息预览中按入口契约启用。

## 2. 窗口几何与四象限兼容契约
- **两级贴合通道**：
  1. **首开零闪跳**：插件通过 `window.open('about:blank', 'arkme-attachment-preview', 'width=W,height=H,arkmeKind=image|video|document')` 传入初始尺寸与媒体类别；旧插件省略 `arkmeKind` 时宿主严格走原 `document` 路径（默认 `800×600`、最小 `560×400`）。
  2. **运行期重排**：通过受限 IPC `arkme-attachment-preview` 的 `fit` 动作（严格校验 `event.sender === main.webContents && event.senderFrame === mainFrame`、有限数值范围与单调 `generation`）调整图片加载后、切图及 90° 旋转后的窗口尺寸。
- **最小尺寸分桶**：`image` 最小 `320×260`（受当前显示器 `workArea` 钳制）；`document` / `video` 最小 `560×400`。
- **用户意图锁**：同一预览会话内用户手动拖拽缩放后停止自动贴图，直到切换媒体类别、显式 `force: true` 或重开窗口。
- **唤醒宿主窗口**：受限 IPC `reveal-opener` 仅作用于关联 `main`（主窗或独立会话子窗），负责从最小化恢复并置前聚焦，同时保持预览窗非模态打开。

## 3. 核心源码锚点
- `arkme-dsh-client`: `src/attachment-preview-window.ts`, `src/attachment-preview-native.ts`, `src/preload.cts`
- `arkme-dsh-plugin`: `src/client/image-preview-transform.ts`, `src/client/ArkmeMediaPreviewChrome.tsx`, `src/client/ArkmeRichContent.tsx`, `src/client/attachment-preview-window.tsx`, `src/client/attachment-preview-navigation.tsx`

## 4. 关键验收项
- [x] 窄长竖图（如 `360×1280`）首开宽度紧贴包裹（`320×734`），顶部/附言/双行紧凑工具栏全部完整可见。
- [x] 连续缩放支持对数拖拉条、鼠标滚轮、macOS 触摸板双指捏合（`ctrlKey + wheel` / `gesture*`）、`+`/`-`/`0` 快捷键与缩放后 2D 拖拽平移。
- [x] 顺/逆时针 90° 旋转仅作用于预览态，窗口自动按旋转后宽高比适配且图片保持像素级居中（`cxDiff < 1px, cyDiff < 1px`）。
- [x] 跨消息切图同步刷新发送者/来源/时间/页码/附言（3 行折叠、`展开` 后 `36vh` 内滚、`复制附言`）与「定位原消息」目标；点击定位唤起并恢复最小化的 opener 窗口。
- [x] 从窄竖图切回 PDF/文档时恢复 `>= 560×400` 阅读尺寸且不污染已保存文档尺寸。
