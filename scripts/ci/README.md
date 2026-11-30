# Arkme signed client CI

`pre-release` → GitHub environment `test`，`master` → `prod`。工作流替换旧 `build-pre-release.yml`；集成到 pre-release 时保留本文件版本，避免并行启动旧无签名构建。

每环境配置：

| 类型 | 名称 |
| --- | --- |
| Secrets | ARKME_CI_SECRET、ARKME_MANIFEST_PRIVATE_KEY（PEM Ed25519）、SIMPLYSIGN_ACCOUNT |
| Variables | ARKME_CI_BACKEND、ARKME_CDN_BASE、ARKME_RUNTIME_SERVICE_BASE_URL |
| Variables | SIMPLYSIGN_CERTIFICATE_SHA1、SIMPLYSIGN_PUBLISHER、SIMPLYSIGN_INSTALLER_SHA256 |
| 现有 Apple secrets | MAC_CSC_LINK、MAC_CSC_KEY_PASSWORD、MAC_INSTALLER_LINK、MAC_INSTALLER_PASSWORD、APPLE_TEAM_ID、APPLE_ID、APPLE_APP_SPECIFIC_PASSWORD |

CI 公钥仅配置于后端 `arkme-client-ci.manifest-public-key`；不旋转既有插件签名 key。CI 无 OSS 长期密钥。生产与测试凭据必须不同，后端 `cdn-host` 应与既有 release 下载 CDN 一致。

SimplySign Desktop 固定9.4.4.92 Windows x64 MSI；下载摘要和 Authenticode 发布者均验证。登录窗口通过原生 Win32 控件句柄定位并校验所属进程，才请求 token；找不到窗口直接失败，不调用未知 CLI 协议，不改用自托管 runner。托管验证 run 41580563251 已通过自动取码登录、真实签名和时间戳校验。

未发布批次重跑时，重新执行的 build job 直接打包。publish 从当前 GitHub run 下载两个平台最后一次成功上传的产物，生成签名清单后按顺序上传。已经写入 OSS 的同名文件仍需字节一致；发布阶段失败时优先只重跑失败的 job，以保留成功的签名产物。安装包/辅助文件 → YAML → manifest；后端最后统一切换指针。

manifest 包含 source/writeback SHA、run/attempt、Electron/ABI、平台签名证据和最终字节摘要。Apple 签名/公证及 Windows Authenticode/时间戳验证先于最终 manifest。Test Windows 不执行 production migration installer hooks。

验收还包括：托管 Windows SimplySign 登录与真实签名、macOS 公证、三个目标下载安装重启、运行时兼容、取消/超时/网络丢包恢复。未完成真实验收前不能宣布全链路可用。

发布接口以 `async: true` 提交持久化校验任务，Action 查询状态直到 `published`。HTTP 请求断开不会终止任务；后端进程重启后，状态查询会恢复已过期的任务租约。`failed` 保留原清单，修复原因后重跑原批次；不重建或覆盖已上传文件。


macOS CI 发布 PKG + ZIP。prod PKG 调用已有 buildMigrationPackage，包含正式旧版迁移助手、preinstall/postinstall、签名校验及事务恢复；test PKG 仅安装 /Applications/arkme Test.app，使用 cc.jiwo.arkme.test.installer，不发现或迁移正式安装。两种包均以 Developer ID Installer 签名、公证并 stapler/spctl 验证；PKG/ZIP 解包后逐文件、权限及符号链接比对。latest-mac.yml 仅引用 ZIP。

MAC_INSTALLER_LINK 是同团队 Developer ID Installer 的 Base64 PKCS#12，MAC_INSTALLER_PASSWORD 是其密码。仅放对应 GitHub Environment Secret；CI 使用临时钥匙串，结束后恢复原搜索列表并删除临时钥匙串。

### 平台构建通知

GitHub Actions 的 `test` / `prod` Environment（或仓库级 Actions Secrets）配置
`ARKME_BUILD_WEBHOOK_TOKEN`，工作流会将其映射为同名环境变量。不要放到普通 Variables。
默认使用已指定的 jotmo Bot Hook；可通过 Actions Variable `ARKME_BUILD_WEBHOOK_URL`
覆盖 HTTPS 地址。协议为 POST JSON `{token, message, external_message_id}`。

macOS、Windows 每个 matrix job 在检出源码后发送开始通知，仅在构建失败或取消时
发送构建结束通知。成功通知统一放到 publish job：全部产物上传 OSS，后端产物与
兼容校验通过且确认批次 published 后，分别发送两端“发布成功”。上传/发布失败或
取消时分别通知两端发布失败/取消，不发送成功消息。成功消息耗时自批次预留起算。
开始消息早于版本文件下载，因此不包含版本。

网络错误、408/429/5xx 最多重试三次，单次超时 10 秒；同一运行尝试、平台、阶段
使用固定去重 ID。凭据缺失或发送失败只产生脱敏 warning，不影响发布。
最终通知覆盖常规失败和取消；源码检出失败、runner 失联、强制终止可能无法发送，
应以 Actions 页面为准。脚本不输出凭据、请求体、响应正文或原始网络错误。

本地协议测试：`pnpm exec vitest run tests/ci-notify.test.mjs`。真实发送需配置上述 Secret，
未配置时不向 Hook 发送请求。

### 首次构建前失败的重跑

reserve 失败或恢复步骤自身失败、此前从未开始产物生成的同一 run，可重试首次构建。
恢复脚本检查全部历史 attempt 的对应平台 job：只有跳过的 job，或恢复步骤未成功且
后续产物生成步骤全部跳过，才允许继续。记录缺失、API 查询失败、已有过期 artifact、
已提交清单或不同 run 均拒绝重建；已有产物仍优先按摘要恢复。
更新工作流代码后，旧 run 重跑仍使用旧提交，应从修复合入后的 master 触发新发布。

### 版本来源

签名有效期使用 Unix UTC 秒数，电脑、取码设备、服务器可使用不同显示时区。构建日志的 `Signing clock diagnostic` 对比本机 UTC 与公共接口 HTTP Date，仅用于粗略排查时钟偏差；HTTP Date 可能由网关生成。Windows 取码失败仅输出白名单阶段、错误码、创建时间偏差与剩余秒数，不记录令牌、密文、账号或设备标识。Apple 探测向 codesign 使用的时间戳地址发送无凭据查询，区分有效响应与 HTTP/网络错误；探测失败不替代实际签名结果，最终签名、公证和时间戳验证仍必须全部通过。

新 Action 仅按源提交的 package.json 将 SemVer patch 和 versionCode 各加一（3.0.25 / 303 → 3.0.26 / 304），以 target_version 提交后端。后端验证并记录，不参考历史失败预留来抬高版本；同 SHA 重试复用原批次，目标不一致返回冲突。已发布版本不低于目标时拒绝发布，需要显式提高源码版本，不自动改号。

先部署支持 target_version 的后端，再合入新 Action。旧 Action 不带该字段时保留旧分配规则；新 Action 校验返回版本，不接受旧后端静默升版。构建成功后继续回写源码。新提交若仍使用同一源码版本会算出相同目标；已上传 OSS 对象禁止不同内容覆盖，此时需要显式提高 package.json 版本或恢复原批次。

Windows CI 只生成并上传签名 NSIS EXE、EXE blockmap、latest.yml 和发布清单，不再生成或上传 ZIP。macOS ZIP 仍用于应用内更新。后端需先部署允许 Windows 无 ZIP 的校验变更，再合入客户端工作流；历史 ZIP 不删除，旧清单仍兼容。

### 正式发布后同步 dev

后端确认 master 批次已发布后，sync-dev 用普通 merge PR 将该批次的版本回写提交合回 dev；pre-release 不参与。同步不会覆盖 dev 在构建期间新增的提交，也不会带入 master 上尚未发布的后续改动。仓库须允许 Actions 创建 PR、使用 merge commit。遇到冲突或保护规则时查看同步 PR，保留双方历史解决后用 merge commit 合并，勿 squash。可重跑原工作流，已包含该发布提交则跳过。

### OSS 分片与诊断

大于等于 8 MiB 的文件使用 8 MiB 分片、2 片并发；小文件继续 PUT。每个请求超时 5 分钟，最多 3 次尝试，每次刷新对象范围 STS；同一进程内保存 checkpoint 并续传已完成分片，跨 Action 重跑不保存 checkpoint。完成响应丢失导致 NoSuchUpload 时重新初始化，仍禁止覆盖；仅 FileAlreadyExists 进入原有 CDN 全量摘要校验，其他 409 不视为成功。

JSON 日志包含平台/文件名、size_bytes、elapsed_ms、attempt、进度以及脱敏错误码；不输出 STS、uploadId、checkpoint 或 SDK 原始错误。上传完成日志不代表发布成功，仍须通过 CDN 摘要和后端校验。沿用限定对象的 PutObject 权限，不添加删除权限；失败任务的未完成分片不由本脚本主动删除，应由 OSS 既有分片生命周期清理。
# macOS 3.0.35 独立上传补救

`recover-macos-313.yml` 仅允许在 `master` 手动执行，沿用 `prod` 环境的审批和凭据。它固定读取 run `44147416141` 中成功签名、公证的 Mac artifact `14360210722`，核对来源、完整归档 SHA-256、原始平台元数据及全部文件 SHA-512，复用现有逐对象 STS、禁止覆盖的上传和 CDN 全量校验。任务不申请新版本，不重建包，不上传 Windows，不修改 stable 或 Runtime 兼容规则。产出 `macos-313-upload-receipt.json` 仅表示上传验证成功。

激活前在现有管理页补录并验证 shell Code 313 的 macOS 双架构 Runtime 兼容范围，保留原版本和 stable ID 作为回滚依据；上传回执不代表已经上线。单独激活 Mac 313 后，原来的三平台 CI 批次不能假定可以继续原样发布：其版本比较可能拒绝已发布的同构建号，Windows 负责人应先核对线上版本，再确定后续版本和批次。本脚本固定为本次恢复，不接受任意来源或目标参数，完成后可删除。

### 发布成功后清理 GitHub Artifacts

`cleanup-artifacts` 在 OSS 上传、CDN 校验及后端发布全部成功后，删除当前 workflow run 内本批次的 macOS、Windows 构建包、publication 清单及各次尝试的 reservation 元数据。仅调用 GitHub Artifacts API，不删除 OSS、GitHub Releases、其他 run 或构建日志。已发布批次重跑时，即使跳过构建和发布，也会再次清理；404 视为已清理。

失败或取消的发布保留 artifacts，继续按 30 天保留期支持恢复。清理失败输出警告，不影响已完成的发布或同步 dev；可重跑清理 job。历史 run 不由此自动清理。日志记录文件名、字节数和清理汇总；GitHub 存储配额显示可能延迟更新。

清理逻辑本地测试：`node --test tests/ci-cleanup-artifacts.node-test.cjs`。
