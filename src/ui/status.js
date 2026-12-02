const params = new URLSearchParams(window.location.search);
const kind = params.get("kind") ?? "starting";
const environment = params.get("environment") === "test" ? "test" : "prod";
const isTestEnvironment = environment === "test";
const workspace = params.get("workspace") ?? "";
const message = params.get("message") ?? "";
const displayTitle = params.get("title") ?? "";
const suggestion = params.get("suggestion") ?? "";
const technicalDetails = params.get("technicalDetails") ?? "";
const presentation = params.get("presentation") ?? "";
const showWorkspaceAction = params.get("showWorkspaceAction") !== "0";
const showReloadRuntimeAction = params.get("showReloadRuntimeAction") === "1";

const title = document.querySelector("#title");
const brandName = document.querySelector("#brand-name");
const environmentBadge = document.querySelector("#environment-badge");
const messageElement = document.querySelector("#message");
const workspaceElement = document.querySelector("#workspace");
const workspaceRow = document.querySelector("#workspace-row");
const spinner = document.querySelector("#spinner");
const failureIcon = document.querySelector("#failure-icon");
const actions = document.querySelector("#actions");
const runtimeProgress = document.querySelector("#runtime-progress");
const harnessProgress = document.querySelector("#harness-progress");
const harnessProgressRow = document.querySelector("#harness-progress-row");
const pluginProgress = document.querySelector("#plugin-progress");
const pluginProgressName = document.querySelector("#plugin-progress-name");
const harnessProgressLabel = document.querySelector("#harness-progress-label");
const pluginProgressLabel = document.querySelector("#plugin-progress-label");
const failureSuggestion = document.querySelector("#failure-suggestion");
const technicalDetailsElement = document.querySelector("#technical-details");
const chooseWorkspaceAction = document.querySelector("#choose-workspace-action");
const retryAction = document.querySelector("#retry-action");
const reloadRuntimeAction = document.querySelector("#reload-runtime-action");
const downloadStage = document.querySelector("#download-stage");
const verifyStage = document.querySelector("#verify-stage");
const installStage = document.querySelector("#install-stage");
const networkWaitingFooter = document.querySelector("#network-waiting-footer");
const copyLogsAction = document.querySelector("#copy-logs-action");
let copyFeedbackTimer;

copyLogsAction.addEventListener("click", async () => {
  const text = [title, messageElement, failureSuggestion, technicalDetailsElement, workspaceRow, networkWaitingFooter]
    .filter(element => !element.hidden)
    .map(element => element.textContent)
    .filter(Boolean)
    .join("\n\n");
  copyLogsAction.disabled = true;
  clearTimeout(copyFeedbackTimer);
  try {
    await navigator.clipboard.writeText(text);
    copyLogsAction.textContent = "已复制";
  } catch {
    copyLogsAction.textContent = "复制失败，请重试";
  } finally {
    copyLogsAction.disabled = false;
    copyFeedbackTimer = setTimeout(() => { copyLogsAction.textContent = "复制日志"; }, 2000);
  }
});

document.body.dataset.environment = environment;
const brand = window.arkmeDesktop?.branding?.current;
document.title = brand?.name ?? (isTestEnvironment ? "arkme Test" : "即我");
brandName.textContent = document.title;
if (brand?.icon === "jiwo.png" || brand?.icon === "arkme.png") {
  document.querySelector("#brand-logo").src = `./branding/${brand.icon}`;
}
document.querySelector("#brand").setAttribute("aria-label", document.title);
environmentBadge.textContent = "测试环境";
environmentBadge.hidden = !isTestEnvironment;

workspaceElement.textContent = workspace;
workspaceRow.hidden = workspace.length === 0;

if (kind === "runtime-installing") {
  const scope = params.get("scope") ?? undefined;
  renderRuntimeInstalling({
    kind: "runtime-installing",
    phase: params.get("phase") ?? "download",
    harnessPercent: boundedPercent(params.get("harnessPercent")),
    pluginPercent: boundedPercent(params.get("pluginPercent")),
    ...(scope ? { scope } : {})
  });
  window.arkmeRuntimeStatus?.onProgress(progress => {
    if (progress?.kind === "runtime-installing") renderRuntimeInstalling(progress);
  });
} else if (kind === "failed") {
  const networkWaiting = presentation === "runtime-network-waiting";
  document.body.dataset.state = "failed";
  document.body.dataset.presentation = presentation;
  title.textContent = networkWaiting ? "需要联网完成运行环境升级" : displayTitle || "DeepSeek Harness 启动失败";
  messageElement.textContent = networkWaiting ? "已下载进度和本地数据会保留。" : message || "本地 Harness 服务未能启动";
  failureSuggestion.textContent = networkWaiting ? "" : suggestion;
  failureSuggestion.hidden = networkWaiting || suggestion.length === 0;
  networkWaitingFooter.textContent = networkWaiting ? "网络恢复后，请点击“重试”继续。" : "";
  networkWaitingFooter.hidden = !networkWaiting;
  technicalDetailsElement.textContent = technicalDetails.length === 0 ? "" : `技术信息：${technicalDetails}`;
  technicalDetailsElement.hidden = technicalDetails.length === 0;
  chooseWorkspaceAction.hidden = networkWaiting || !showWorkspaceAction;
  retryAction.hidden = networkWaiting ? false : showReloadRuntimeAction;
  reloadRuntimeAction.hidden = !(params.get("canResetRuntime") === "1" || (!networkWaiting && showReloadRuntimeAction));
  const resetHint = document.querySelector("#runtime-reset-hint");
  resetHint.hidden = reloadRuntimeAction.hidden;
  resetHint.textContent = "重置环境将重新下载运行组件，保留会话、附件、设置和工作区。";
  spinner.hidden = true;
  failureIcon.hidden = false;
  actions.hidden = false;
  runtimeProgress.hidden = true;
} else if (kind === "stopping") {
  title.textContent = "正在停止…";
  messageElement.textContent = "正在安全关闭本地 Harness 服务";
  spinner.hidden = false;
  failureIcon.hidden = true;
  actions.hidden = true;
  runtimeProgress.hidden = true;
} else {
  title.textContent = "正在启动…";
  messageElement.textContent = isTestEnvironment
    ? "正在准备测试环境运行服务"
    : "正在启动本地 Harness 服务";
  spinner.hidden = false;
  failureIcon.hidden = true;
  actions.hidden = true;
  runtimeProgress.hidden = true;
}

function renderRuntimeInstalling(progress) {
  const phase = ["download", "verify", "install"].includes(progress.phase)
    ? progress.phase
    : "download";
  const pluginOnly = progress.scope === "plugin-only";
  const harnessPercent = boundedPercent(progress.harnessPercent);
  const pluginPercent = boundedPercent(progress.pluginPercent);
  title.textContent = "正在准备运行环境";
  messageElement.textContent = pluginOnly
    ? (phase === "verify"
      ? "正在校验下载的核心组件"
      : phase === "install" ? "正在安装即我核心组件" : "正在下载即我核心组件")
    : (phase === "verify"
      ? "正在校验下载的运行环境"
      : phase === "install" ? "正在安装 Harness 和 Arkme 插件" : "正在下载 Harness 和 Arkme 插件");
  spinner.hidden = false;
  failureIcon.hidden = true;
  actions.hidden = true;
  runtimeProgress.hidden = false;
  setRuntimeStageStates(phase);
  if (harnessProgressRow) harnessProgressRow.hidden = pluginOnly;
  if (pluginProgressName) pluginProgressName.textContent = pluginOnly ? "即我核心组件" : "Arkme 插件";
  harnessProgress.value = harnessPercent;
  pluginProgress.value = pluginPercent;
  harnessProgressLabel.textContent = `${harnessPercent}%`;
  pluginProgressLabel.textContent = pluginPercent === 0 ? "等待下载" : `${pluginPercent}%`;
}

function boundedPercent(value) {
  const parsed = Number(value ?? 0);
  return Number.isFinite(parsed) ? Math.max(0, Math.min(100, Math.floor(parsed))) : 0;
}

function setRuntimeStageStates(phase) {
  const order = ["download", "verify", "install"];
  const current = Math.max(0, order.indexOf(phase));
  for (const [index, element] of [downloadStage, verifyStage, installStage].entries()) {
    element.dataset.status = index < current ? "complete" : index === current ? "current" : "pending";
  }
}
