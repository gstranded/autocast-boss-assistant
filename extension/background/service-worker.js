import { MSG } from '../shared/messaging.js';
import {
  appendHistory,
  appendLog,
  bumpDailyStat,
  clearHistory,
  clearLogs,
  exportAll,
  getAllConfig,
  getHistory,
  getIdempotencyMap,
  getTodayStats,
  hasIdempotent,
  importAll,
  markIdempotent,
  saveBindings,
  saveFilters,
  saveLists,
  saveMessageTemplate,
  saveResumes,
  saveSettings,
  saveTask
} from '../shared/storage.js';
import {
  evaluateJob,
  matchActive,
  normalizeActiveWithin,
  summarizePreview,
  looksHunter
} from '../shared/filter-engine.js';
import { checkDedup, checkLimits, jobIdempotencyKey, resumeIdempotencyKey } from '../shared/dedup.js';
import { planMessageSegments } from '../shared/message-planner.js';
import {
  NATIVE_GREETING_STATES,
  resolveNativeGreetingEvidence
} from '../shared/greeting-policy.js';
import { pickResumeProfile } from '../shared/template.js';
import { planResumeSend } from '../shared/resume-policy.js';
import { REASON, reasonText } from '../shared/reason-codes.js';
import {
  TASK_STATUS,
  normalizeTargetNoNewRetryLimit
} from '../shared/constants.js';
import { isBossUrl, isBossTab, bossUrlGuardMessage, BOSS_MATCH_PATTERNS } from '../shared/boss-url.js';
import { didContentDocumentChange, isBossJobListUrl, resolveBossJobListUrl, sameJobListUrl } from '../shared/job-list-navigation.js';
import { normalizeMatchText, normalizeText, randomBetween, sleep, uid } from '../shared/text-utils.js';
import { computeSideBySideBounds, snapshotWindowBounds, windowBoundsMatch } from '../shared/window-layout.js';
import { dedupeResumeImages } from '../shared/resume-images.js';
import { pickNextTestDeliveryJob } from '../shared/test-delivery.js';
import {
  buildConversationWorkerAttempts,
  CONVERSATION_WORKER_MODE,
  isListDocumentPreserved
} from '../shared/conversation-worker.js';
import {
  buildDeliveryQueue,
  collectDoneJobIds,
  jobMergeKey,
  jobsShareMergeIdentity,
  isTargetDeliveryReached,
  mergeTaskResults,
  rebuildDeliveryQueue,
  targetDeliveryRemaining,
  taskCounterSnapshot
} from '../shared/task-model.js';
import {
  JOB_SOURCE_TYPES,
  sameFilterSignature,
  sameJobSourceContext
} from '../shared/job-expect-context.js';
import { resolveTargetSearchContinuation } from '../shared/target-search-scan.js';
import { createOperationRegistry } from './operation-registry.js';
import { createUpdateChecker, startUpdateChecks } from './update-checker.js';
import { attachPageClock } from './page-clock.js';
import { activateBackgroundTab, backgroundWorkspaceProblem, navigateBackgroundTab, prepareBackgroundWorkspace } from './execution-workspace.js';
import {
  appendSessionDebugLog,
  getSessionDebugLogs,
  sanitizeDebugValue
} from '../shared/debug-log.js';
import {
  isScanResultWithinFinalizationWindow,
  OPERATION_TIMEOUTS,
  resolveBridgeTimeoutMs,
  resolvePageOperationTimeoutMs
} from '../shared/operation-timeouts.js';
import {
  normalizePreviewScanTerminalState,
  PREVIEW_SCAN_STOP,
  resolvePreviewScanStop
} from '../shared/preview-scan-policy.js';
import {
  isEnvironmentalFailure,
  isWorkerTriggerRetryable,
  WORKER_TRIGGER_RETRY
} from '../shared/environment-failures.js';
import {
  evaluateDeliverySchedule,
  formatDeliveryScheduleStatus
} from '../shared/delivery-schedule.js';

const SPLIT_ZOOM_FACTOR = 0.8;
const DELIVERY_SCHEDULE_ALARM = 'bht_delivery_schedule';
// 防卡顿：连续投递多少岗后自动刷新一次消息页（BOSS 聊天页在长会话列表下会渲染卡顿）
const MESSAGE_TAB_REFRESH_INTERVAL = 10;
const BHT_RUNTIME_VERSION = String(chrome.runtime.getManifest?.().version || 'unknown');
const updateChecker = createUpdateChecker({ storage: chrome.storage.local, currentVersion: BHT_RUNTIME_VERSION });
startUpdateChecks(chrome, updateChecker);
let backgroundExecution = null;
chrome.runtime.onConnect?.addListener((port) => attachPageClock(port, {
  allowSender: (sender) => sender?.frameId === 0 && isBossTab(sender?.tab)
}));
const VERSION_GUARDED_MESSAGES = new Set([
  MSG.RUN_PREVIEW,
  MSG.CONFIRM_AND_START,
  MSG.RUN_TEST_DELIVERY,
  'BHT_RUN_TEST_DELIVERY',
  MSG.RESUME_TASK,
  MSG.REFRESH_AND_CONTINUE
]);
const JOB_PHASE = Object.freeze({
  CHAT_TRIGGERED: 'CHAT_TRIGGERED',
  CONVERSATION_OPENED: 'CONVERSATION_OPENED',
  CONVERSATION_OPENED_EDITOR_PENDING: 'CONVERSATION_OPENED_EDITOR_PENDING'
});

// A bridge can return an operation receipt with ok=true while carrying a
// transport/window error in its error field. These errors must never be
// treated as a legitimate "HR activity unknown" result.
const ACTIVITY_INFRASTRUCTURE_ERRORS = new Set([
  'BACKGROUND_TAB_MOVED',
  'BACKGROUND_TAB_CLOSED',
  'BACKGROUND_WINDOW_CLOSED',
  'BACKGROUND_WORKSPACE_INVALID',
  'CONTENT_INJECT_FAIL',
  'CONTENT_VERSION_MISMATCH',
  'OP_BRIDGE_TIMEOUT',
  'OP_DEADLINE_EXCEEDED'
]);

function hasChatCheckpoint(item) {
  return [
    JOB_PHASE.CHAT_TRIGGERED,
    JOB_PHASE.CONVERSATION_OPENED,
    JOB_PHASE.CONVERSATION_OPENED_EDITOR_PENDING
  ].includes(item?.phase);
}

let runner = {
  running: false,
  starting: false,
  previewing: false,
  previewRunId: '',
  previewStartedAt: 0,
  previewScanStartedAt: 0,
  previewScanFinishedAt: 0,
  previewPhase: '',
  previewScanned: 0,
  previewPass: 0,
  previewPreviousTask: null,
  abort: false,
  pause: false,
  schedulePauseRequested: false,
  skipCurrent: false,
  pauseLogged: false,
  consecutiveUnknownActive: 0,
  targetLoop: false,
  stopping: false,
  taskRunId: '',
  taskRunTaskId: ''
};
const operations = createOperationRegistry();
let debugLoggingEnabled = false;
let activePreviewRun = null;
let taskWriteChain = Promise.resolve();

function enqueueTaskWrite(work) {
  const run = taskWriteChain.then(work, work);
  taskWriteChain = run.catch(() => {});
  return run;
}

function taskPublishMatchesRunner(taskId, taskRunId) {
  if (!taskRunId || !runner.taskRunId || !runner.taskRunTaskId) return true;
  return String(taskRunId) === String(runner.taskRunId) &&
    String(taskId || '') === String(runner.taskRunTaskId || '');
}

function cloneTaskSnapshot(task) {
  if (!task || typeof task !== 'object') return null;
  try {
    return structuredClone(task);
  } catch (_) {
    try { return JSON.parse(JSON.stringify(task)); } catch (_) { return null; }
  }
}

async function syncDebugLoggingSetting(settings = null) {
  try {
    const next = settings || (await getAllConfig()).settings || {};
    debugLoggingEnabled = next.debugLoggingEnabled === true;
  } catch (_) {
    debugLoggingEnabled = false;
  }
  return debugLoggingEnabled;
}

async function debugLog(scope, event, data = {}, level = 'debug') {
  if (!debugLoggingEnabled) return null;
  return appendSessionDebugLog({
    ts: Date.now(),
    level,
    scope,
    event,
    taskId: data?.taskId || null,
    data: sanitizeDebugValue(data)
  });
}

function serializeError(error) {
  if (!error) return null;
  return {
    name: String(error.name || 'Error'),
    message: String(error.message || error),
    code: error.code || '',
    stack: String(error.stack || '').slice(0, 8000)
  };
}

function summarizeBossOperationResult(result) {
  if (!result || typeof result !== 'object') return result;
  return {
    ok: result.ok === true,
    error: result.error || '',
    message: result.message || '',
    count: Number(result.count || 0),
    contentVersion: result.contentVersion || '',
    scanMeta: result.scanMeta || null,
    receipt: result.receipt ? {
      type: result.receipt.type || '',
      status: result.receipt.status || '',
      receiptId: result.receipt.receiptId || ''
    } : null
  };
}

function runnerIsBusy() {
  return runner.running || runner.starting || runner.previewing || runner.targetLoop || runner.stopping;
}

function isPreviewRunActive(runId = '') {
  return Boolean(runner.previewing && (!runId || runner.previewRunId === runId));
}

function previewCancelledResult() {
  return { ok: false, error: 'OP_CANCELLED', message: '已取消本次扫描预览' };
}

function setPreviewPhase(phase, runId = '') {
  if (!isPreviewRunActive(runId)) return;
  runner.previewPhase = String(phase || '');
}

function setPreviewProgress(scanned = 0, pass = 0, runId = '') {
  if (!isPreviewRunActive(runId)) return;
  runner.previewScanned = Math.max(0, Number(scanned || 0));
  runner.previewPass = Math.max(0, Number(pass || 0));
}

function runnerSnapshot() {
  return {
    running: runner.running && !runner.abort,
    starting: runner.starting,
    previewing: runner.previewing,
    previewStartedAt: runner.previewStartedAt || 0,
    previewScanStartedAt: runner.previewScanStartedAt || 0,
    previewScanFinishedAt: runner.previewScanFinishedAt || 0,
    previewPhase: runner.previewPhase || '',
    previewScanned: runner.previewScanned || 0,
    previewPass: runner.previewPass || 0,
    pause: runner.pause && !runner.abort,
    schedulePauseRequested: runner.schedulePauseRequested === true,
    stopping: runner.stopping === true || (runner.running && runner.abort),
    intervalWaitUntil: Number(runner.intervalWaitUntil || 0),
    intervalWaitMs: Number(runner.intervalWaitMs || 0),
    activeOperations: operations.size,
    targetLoop: runner.targetLoop === true
  };
}

async function waitDeliveryInterval(task, waitMs) {
  const duration = Math.max(0, Number(waitMs) || 0);
  const until = Date.now() + duration;
  runner.intervalWaitUntil = until;
  runner.intervalWaitMs = duration;
  if (task) {
    task.intervalWaitUntil = until;
    task.intervalWaitMs = duration;
    task.updatedAt = Date.now();
    await publishTask(task);
  }
  try {
    while (Date.now() < until) {
      if (runner.abort || runner.pause || runner.schedulePauseRequested) break;
      const remaining = until - Date.now();
      await sleep(Math.min(350, Math.max(0, remaining)));
    }
  } finally {
    runner.intervalWaitUntil = 0;
    runner.intervalWaitMs = 0;
    if (task) {
      delete task.intervalWaitUntil;
      delete task.intervalWaitMs;
      task.updatedAt = Date.now();
      await publishTask(task);
    }
  }
}

async function discardCancelledPreviewTask(previewRunId, previousTask = null) {
  if (!previewRunId) return false;
  return enqueueTaskWrite(async () => {
    let current = null;
    try {
      current = (await getAllConfig()).task;
    } catch (_) {
      return false;
    }
    if (String(current?.previewRunId || '') !== String(previewRunId)) return false;

    const restored = cloneTaskSnapshot(previousTask);
    if (restored) {
      restored.updatedAt = Date.now();
      delete restored.previewRunId;
      await saveTask(restored);
    } else {
      await saveTask(null);
    }
    try {
      chrome.runtime.sendMessage({
        type: MSG.TASK_EVENT,
        payload: restored,
        authoritative: true,
        reason: 'preview_cancel_rollback'
      }).catch(() => {});
    } catch (_) {}
    await debugLog('background.preview', 'discard_cancelled_publish', {
      previewRunId,
      restoredTaskId: restored?.id || null
    }, 'warn');
    return true;
  });
}

async function publishPreviewTask(task, previewRunId, previousTask = null, { deferPublish = false } = {}) {
  if (!isPreviewRunActive(previewRunId)) return false;
  // Mark the candidate so STOP_TASK can distinguish a late preview write from
  // a task that was created before this scan started.
  task.previewRunId = previewRunId;
  // Target refreshes are one logical task. Publishing the fresh candidate here
  // would make the panel accept a new task id, then reject the merged snapshot
  // when refreshAndContinue restores the original task id.
  if (deferPublish) {
    await debugLog('background.preview', 'candidate_deferred_for_target_refresh', {
      previewRunId,
      taskId: task.id || null,
      previousTaskId: previousTask?.id || null
    });
    return true;
  }
  await publishTask(task);
  if (!isPreviewRunActive(previewRunId)) {
    await discardCancelledPreviewTask(previewRunId, previousTask);
    return false;
  }
  return true;
}

async function withRunnerAdmission(kind, action) {
  const isTargetRefreshAdmission = kind === 'previewing' && runner.targetLoop === true &&
    !runner.running && !runner.starting && !runner.previewing;
  if (runner.stopping) {
    await debugLog('background.runner', 'admission_rejected_while_stopping', { requested: kind }, 'warn');
    return { ok: false, error: 'OP_CANCELLED', message: '任务正在停止，请稍后重试' };
  }
  if (isTargetRefreshAdmission && runner.abort) {
    await debugLog('background.runner', 'admission_rejected_after_stop', { requested: kind }, 'warn');
    return { ok: false, error: 'OP_CANCELLED', message: '任务已停止，刷新操作已取消' };
  }
  if (runnerIsBusy() && !isTargetRefreshAdmission) {
    await debugLog('background.runner', 'admission_rejected', {
      requested: kind,
      running: runner.running,
      starting: runner.starting,
      previewing: runner.previewing
    }, 'warn');
    return {
      ok: false,
      error: 'ALREADY_RUNNING',
      message: runner.previewing
        ? '正在扫描预览，请等待扫描完成后再投递'
        : '当前已有任务正在启动或执行，请勿重复点击'
    };
  }
  const admissionId = kind === 'previewing' ? uid('preview') : '';
  runner[kind] = true;
  if (kind === 'starting') {
    // A previous stopped task leaves abort=true until the next run starts.
    // Clear it at the new admission so staging a scheduled/new task is not
    // mistaken for a late write from the previous run.
    runner.abort = false;
    runner.taskRunId = uid('run');
    runner.taskRunTaskId = '';
  }
  if (kind === 'previewing') {
    // runner 已通过空闲门禁；此时的 pause/abort/skip 只能来自上一轮残留。
    runner.pause = false;
    // 目标模式在两个投递批次之间会短暂释放 running，再进入扫描恢复。
    // 此时用户点「停止」写入的 abort 不能被新的 preview admission 清掉。
    if (!runner.targetLoop) runner.abort = false;
    runner.skipCurrent = false;
    runner.previewRunId = admissionId;
    runner.previewStartedAt = Date.now();
    runner.previewScanStartedAt = 0;
    runner.previewScanFinishedAt = 0;
    runner.previewPhase = 'locating_list';
    runner.previewScanned = 0;
    runner.previewPass = 0;
    runner.previewPreviousTask = null;
  }
  await debugLog('background.runner', 'admission_acquired', { kind });
  let actionPromise = null;
  try {
    actionPromise = Promise.resolve().then(() => action(admissionId));
    if (kind === 'previewing') activePreviewRun = { id: admissionId, promise: actionPromise };
    return await actionPromise;
  } finally {
    if (kind === 'previewing' && activePreviewRun?.id === admissionId) activePreviewRun = null;
    const ownsAdmission = kind !== 'previewing' || runner.previewRunId === admissionId;
    if (ownsAdmission) {
      runner[kind] = false;
      if (kind === 'previewing') {
        runner.previewStartedAt = 0;
        runner.previewScanStartedAt = 0;
        runner.previewScanFinishedAt = 0;
        runner.previewPhase = '';
        runner.previewScanned = 0;
        runner.previewPass = 0;
        runner.previewRunId = '';
        runner.previewPreviousTask = null;
      }
    }
    await debugLog('background.runner', 'admission_released', { kind });
  }
}

function cancelledResult() {
  return { ok: false, error: 'OP_CANCELLED', message: '任务已停止，页面操作已取消' };
}

async function cancelActiveOperations(reason = '任务已停止') {
  const active = operations.clear();
  await debugLog('background.operation', 'cancel_all', { reason, active });
  await Promise.all(active.map((operation) => cancelBridgeOperation({ ...operation, reason })));
  return active.length;
}

function scheduleBridgeStorageCleanup(storageKey, delayMs = 60000) {
  if (!storageKey) return;
  setTimeout(() => {
    chrome.storage.local.remove(storageKey).catch(() => {});
  }, Math.max(1000, Number(delayMs) || 60000));
}

// Cancellation must outlive the background poller: the page may still hold the
// operation lock while it unwinds a sleep/DOM wait. Keep a tombstone until the
// content script confirms that its finally block has run.
async function requestBridgeCancellation({ opId, tabId, storageKey, reason = '任务已停止' } = {}) {
  if (!opId && !storageKey) return false;
  const key = storageKey || `bht_op_${opId}`;
  try {
    await chrome.storage.local.set({
      [key]: {
        status: 'cancelled',
        opId: opId || '',
        reason,
        at: Date.now(),
        cancelRequestedAt: Date.now(),
        settled: false
      }
    });
  } catch (_) {}
  try {
    if (tabId != null && opId) {
      await chrome.tabs.sendMessage(tabId, {
        type: MSG.CANCEL_OP,
        payload: { opId, reason }
      });
    }
  } catch (_) {}
  return true;
}

async function waitForBridgeCancellationSettlement({ opId, storageKey, reason = '任务已停止' } = {}) {
  const key = storageKey || (opId ? `bht_op_${opId}` : '');
  if (!key) return false;

  const deadline = Date.now() + OPERATION_TIMEOUTS.BRIDGE_CANCEL_SETTLE_MS;
  let settled = false;
  while (Date.now() < deadline) {
    await sleep(OPERATION_TIMEOUTS.BRIDGE_CANCEL_POLL_MS);
    try {
      const bag = await chrome.storage.local.get(key);
      const row = bag?.[key];
      if (row?.status === 'done' || (row?.status === 'cancelled' && row.settled === true)) {
        settled = true;
        break;
      }
    } catch (_) {}
  }
  if (settled) {
    try { await chrome.storage.local.remove(key); } catch (_) {}
  } else {
    try {
      await chrome.storage.local.set({
        [key]: {
          status: 'cancelled',
          opId: opId || '',
          reason,
          at: Date.now(),
          cancelRequestedAt: Date.now(),
          settled: false,
          expiresAt: Date.now() + 60000
        }
      });
    } catch (_) {}
    scheduleBridgeStorageCleanup(key);
  }
  return settled;
}

async function cancelBridgeOperation(operation = {}) {
  await requestBridgeCancellation(operation);
  return waitForBridgeCancellationSettlement(operation);
}

function clearDeliverySchedulePause(task) {
  if (!task) return;
  if (task.pauseSource === 'schedule') delete task.pauseSource;
  delete task.schedulePaused;
  delete task.schedulePausedAt;
  delete task.schedulePauseRequested;
  delete task.scheduleNextStartAt;
}

function markDeliverySchedulePaused(task, settings, now = new Date()) {
  const schedule = evaluateDeliverySchedule(settings, now);
  task.status = TASK_STATUS.PAUSED;
  task.pauseSource = 'schedule';
  task.schedulePaused = true;
  task.schedulePausedAt = task.schedulePausedAt || now.getTime();
  delete task.schedulePauseRequested;
  task.scheduleNextStartAt = schedule.nextStart?.getTime() || null;
  task.pauseReason = '定时投递：' + formatDeliveryScheduleStatus(settings, now);
  task.updatedAt = Date.now();
  return schedule;
}

function stageTaskForDeliverySchedule(task, settings, now = new Date()) {
  const schedule = evaluateDeliverySchedule(settings, now);
  clearDeliverySchedulePause(task);
  delete task.pauseSource;
  if (schedule.enabled && !schedule.allowed) {
    markDeliverySchedulePaused(task, settings, now);
    return { waiting: true, schedule };
  }
  task.status = TASK_STATUS.RUNNING;
  return { waiting: false, schedule };
}

async function configureDeliveryScheduleAlarm(settings = null) {
  if (!chrome.alarms?.create) return;
  const resolved = settings || (await getAllConfig()).settings || {};
  const schedule = evaluateDeliverySchedule(resolved, new Date());
  await chrome.alarms.clear(DELIVERY_SCHEDULE_ALARM);
  if (!schedule.enabled || !schedule.days.length || !schedule.windows.length) return;
  const when = schedule.allowed
    ? Date.now() + 1000
    : Math.max(Date.now() + 1000, schedule.nextStart?.getTime() || Date.now() + 60000);
  chrome.alarms.create(DELIVERY_SCHEDULE_ALARM, { when, periodInMinutes: 1 });
}

async function hasScheduleResumeTab(task) {
  const listTabId = task?.execution?.listTabId;
  if (listTabId == null) return false;
  try {
    const tab = await chrome.tabs.get(listTabId);
    return isBossTab(tab) && isBossJobListUrl(tab.url || '');
  } catch (_) {
    return false;
  }
}

async function pauseAtDeliveryScheduleBoundary(task, settings, now = new Date()) {
  const schedule = evaluateDeliverySchedule(settings, now);
  if (!schedule.enabled || schedule.allowed) {
    runner.schedulePauseRequested = false;
    if (task) delete task.schedulePauseRequested;
    return false;
  }
  if (task?.status === TASK_STATUS.PAUSED && task.pauseSource !== 'schedule') return false;

  runner.schedulePauseRequested = false;
  runner.pause = true;
  markDeliverySchedulePaused(task, settings, now);
  await publishTask(task);
  await log('warn', task.pauseReason, { taskId: task.id, pauseSource: 'schedule' });
  return true;
}

async function waitForRunnableQueueBoundary(taskId) {
  while (!runner.abort) {
    let all = await getAllConfig();
    let task = all.task;
    if (!task || task.id !== taskId) return { ok: false, error: 'TASK_NOT_FOUND' };

    if (await pauseAtDeliveryScheduleBoundary(task, all.settings || {}, new Date())) {
      return { ok: false, scheduled: true, config: all, task };
    }

    await waitWhilePaused();
    if (runner.abort) return { ok: false, error: 'ABORTED' };

    // 单独收到唤醒信号不足以放行：设置保存或 alarm 可能与队列循环并发。
    // 必须重新读取持久化状态并再次检查时间窗，才允许进入下一岗。
    all = await getAllConfig();
    task = all.task;
    if (!task || task.id !== taskId) return { ok: false, error: 'TASK_NOT_FOUND' };
    if (await pauseAtDeliveryScheduleBoundary(task, all.settings || {}, new Date())) {
      return { ok: false, scheduled: true, config: all, task };
    }

    if (task.status === TASK_STATUS.PAUSED) {
      runner.pause = true;
      continue;
    }
    const workspaceProblem = await backgroundWorkspaceProblem(task);
    if (workspaceProblem) {
      await pauseForWorkspaceProblem(task, workspaceProblem);
      return { ok: false, workspace: true, config: all, task };
    }
    return { ok: true, config: all, task };
  }
  return { ok: false, error: 'ABORTED' };
}

async function enforceDeliverySchedule(source = 'alarm', now = new Date()) {
  if (runner.stopping || runner.abort) {
    await debugLog('background.schedule', 'resume_rejected_after_stop', { source }, 'warn');
    return { ok: false, error: 'OP_CANCELLED', message: '任务正在停止或已停止，定时恢复已取消' };
  }
  const all = await getAllConfig();
  const settings = all.settings || {};
  const schedule = evaluateDeliverySchedule(settings, now);
  const task = all.task;

  if (!schedule.enabled) {
    runner.schedulePauseRequested = false;
    let changed = false;
    if (task?.schedulePaused) {
      clearDeliverySchedulePause(task);
      task.pauseReason = '定时投递已关闭，任务保持暂停；点击「继续」可立即恢复。';
      changed = true;
    } else if (task?.schedulePauseRequested) {
      delete task.schedulePauseRequested;
      delete task.scheduleNextStartAt;
      changed = true;
    }
    if (task && changed) {
      task.updatedAt = Date.now();
      await publishTask(task);
    }
    return { ok: true, action: 'disabled', schedule };
  }
  if (!task || [TASK_STATUS.COMPLETED, TASK_STATUS.STOPPED, TASK_STATUS.FAILED].includes(task.status)) {
    return { ok: true, action: 'idle', schedule };
  }

  if (!schedule.allowed) {
    if (task.status === TASK_STATUS.RUNNING && runner.running) {
      if (!runner.schedulePauseRequested) {
        runner.schedulePauseRequested = true;
        task.schedulePauseRequested = true;
        task.scheduleNextStartAt = schedule.nextStart?.getTime() || null;
        task.updatedAt = Date.now();
        await publishTask(task);
        await log('warn', '定时投递时段已结束，将在当前岗位完成后暂停', {
          taskId: task.id,
          source,
          nextStartAt: task.scheduleNextStartAt
        });
      }
      return { ok: true, action: 'pause_requested', schedule };
    }
    if (task.status === TASK_STATUS.RUNNING || task.pauseSource === 'schedule') {
      markDeliverySchedulePaused(task, settings, now);
      await publishTask(task);
      return { ok: true, action: 'paused', schedule };
    }
    return { ok: true, action: 'unchanged', schedule };
  }

  runner.schedulePauseRequested = false;
  if (task.schedulePauseRequested) {
    delete task.schedulePauseRequested;
    task.updatedAt = Date.now();
    await publishTask(task);
  }
  if (task.status !== TASK_STATUS.PAUSED || task.pauseSource !== 'schedule') {
    return { ok: true, action: 'allowed', schedule };
  }
  if (!(await hasScheduleResumeTab(task))) {
    const reason = '定时投递已进入运行时段，但原职位列表页已关闭或已离开职位列表；请打开 BOSS 职位列表后点「继续」。';
    if (task.pauseReason !== reason) {
      task.pauseReason = reason;
      task.updatedAt = Date.now();
      await publishTask(task);
      await log('warn', reason, { taskId: task.id, source });
    }
    return { ok: false, action: 'waiting_for_tab', schedule };
  }

  clearDeliverySchedulePause(task);
  task.status = TASK_STATUS.RUNNING;
  task.pauseReason = '';
  task.updatedAt = Date.now();
  let split = null;
  let resumedTaskRunId = '';
  if (!runner.running) {
    resumedTaskRunId = uid('run');
    runner.taskRunId = resumedTaskRunId;
    runner.taskRunTaskId = task.id;
    task.execution = { ...(task.execution || {}), taskRunId: resumedTaskRunId };
    split = await prepareDeliveryWorkspace(task, settings);
    if (split.background && !split.ok) {
      await pauseForWorkspaceProblem(task, split);
      return split;
    }
  }
  const published = await publishTask(task);
  if (!published || runner.stopping || runner.abort || task.status === TASK_STATUS.STOPPED ||
      (!runner.running && !isTaskRunCurrent(task.id, resumedTaskRunId))) {
    return { ok: false, error: 'OP_CANCELLED', message: '任务已停止，刷新操作已取消' };
  }
  runner.pause = false;
  await log('info', '已进入定时投递时段，自动恢复任务', { taskId: task.id, source });
  if (!runner.running) {
    if (task.targetMode === true) runTargetDeliveryLoop(task.id, resumedTaskRunId);
    else runTaskLoop(task.id, resumedTaskRunId);
  }
  return { ok: true, action: 'resumed', schedule, splitView: split };
}

async function reconcileStaleRunningTask(reason = '扩展后台已重启') {
  try {
    const all = await getAllConfig();
    const task = all.task;
    if (!task) return;
    if (task.execution?.workerTabId) {
      await closeConversationWorkerTab(task, task.execution.workerTabId, {
        reason: '扩展后台重启，清理遗留沟通执行页'
      });
    }
    const legacyResumeProtocolFailure = /(?:附件简历|BOSS\s*在线简历).*UNKNOWN_TYPE/i.test(
      [task.pauseReason || '', task.lastErrorDetail || '', ...(task.items || []).flatMap((item) => item.reasons || [])].join(' ')
    );
    if (legacyResumeProtocolFailure) {
      const recoveryMessage = '检测到旧版本后台残留的 BOSS 在线简历协议；该协议已移除。请点「重试」，插件会依据已发送回执跳过文字/图片并完成当前岗位';
      task.status = TASK_STATUS.PAUSED;
      task.pauseReason = recoveryMessage;
      task.lastErrorDetail = recoveryMessage;
      task.awaitingUserRetry = true;
      task.uiErrorDismissed = false;
      task.items = (task.items || []).map((item) => {
        const hit = /(?:附件简历|BOSS\s*在线简历).*UNKNOWN_TYPE/i.test((item.reasons || []).join(' '));
        return hit ? { ...item, reasons: [recoveryMessage] } : item;
      });
      task.updatedAt = Date.now();
      await publishTask(task);
      await log('warn', recoveryMessage, { taskId: task.id || null, legacyProtocol: 'BHT_SEND_RESUME' });
      return;
    }
    if (task.status === TASK_STATUS.RUNNING) {
      const schedule = evaluateDeliverySchedule(all.settings || {}, new Date());
      if (schedule.enabled && !schedule.allowed) {
        markDeliverySchedulePaused(task, all.settings || {}, new Date());
      } else {
        task.status = TASK_STATUS.PAUSED;
        task.pauseReason = reason + '，任务已安全暂停。请确认页面后点「继续」恢复队列。';
      }
      task.updatedAt = Date.now();
      await publishTask(task);
      await log('warn', task.pauseReason, { taskId: task.id || null });
    }
  } catch (_) {}
}

async function clearStaleOperationArtifacts() {
  try {
    const all = await chrome.storage.local.get(null);
    const keys = Object.keys(all || {}).filter((key) => key.startsWith('bht_op_'));
    if (keys.length) await chrome.storage.local.remove(keys);
    return keys.length;
  } catch (_) {
    return 0;
  }
}

async function recoverBackgroundState(reason) {
  await syncDebugLoggingSetting();
  await clearStaleOperationArtifacts();
  await configureDeliveryScheduleAlarm();
  await reconcileStaleRunningTask(reason);
  await enforceDeliverySchedule('background_recovery');
}

// MV3 service worker 冷启动时内存 runner 为空；避免 storage 仍显示 running 造成假运行
recoverBackgroundState('扩展后台已重启').catch(() => {});

chrome.runtime.onStartup?.addListener(() => {
  recoverBackgroundState('浏览器启动后扩展后台已重建').catch(() => {});
});

chrome.runtime.onInstalled.addListener(async () => {
  await getAllConfig();
  await recoverBackgroundState('扩展更新/重载后后台已重建');
  // side panel disabled: using floating panel + action popup
  await refreshSidePanelForAllTabs();
});

chrome.alarms?.onAlarm?.addListener((alarm) => {
  if (alarm?.name !== DELIVERY_SCHEDULE_ALARM) return;
  enforceDeliverySchedule('alarm').catch(() => {});
});

async function setSidePanelForTab(tabId, url) {
  if (!chrome.sidePanel?.setOptions || tabId == null) return;
  const enabled = isBossUrl(url || "");
  try {
    await chrome.sidePanel.setOptions({
      tabId,
      path: "sidepanel/index.html",
      enabled
    });
  } catch (_) {}
}

async function refreshSidePanelForAllTabs() {
  if (!chrome.sidePanel?.setOptions) return;
  try {
    const tabs = await chrome.tabs.query({});
    await Promise.all(tabs.map((t) => setSidePanelForTab(t.id, t.url || "")));
  } catch (_) {}
}

chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
  if (changeInfo.url || changeInfo.status === "complete") {
    setSidePanelForTab(tabId, changeInfo.url || tab?.url || "");
  }
});

chrome.tabs.onActivated.addListener(async ({ tabId }) => {
  try {
    const tab = await chrome.tabs.get(tabId);
    await setSidePanelForTab(tabId, tab?.url || "");
  } catch (_) {}
});

chrome.action?.onClicked?.addListener(async (tab) => {
  if (!isBossTab(tab)) {
    try {
      if (tab?.id != null) await setSidePanelForTab(tab.id, tab.url || "");
    } catch (_) {}
    return;
  }
  if (chrome.sidePanel?.open && tab?.windowId != null) {
    await setSidePanelForTab(tab.id, tab.url || "");
    await chrome.sidePanel.open({ windowId: tab.windowId, tabId: tab.id });
  }
});

async function tabFromSender(sender) {
  const raw = sender?.tab;
  if (!raw?.id) return null;
  try {
    const live = await chrome.tabs.get(raw.id);
    return live || raw;
  } catch (_) {
    return raw;
  }
}

async function getActiveBossTab({ allowInactiveBossTab = false, sender = null } = {}) {
  const fromSender = await tabFromSender(sender);
  if (isBossTab(fromSender)) return fromSender;

  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const active = tabs[0];
  if (isBossTab(active)) return active;

  // 严格模式：当前激活页不是 BOSS 时，默认不跨标签操作
  if (!allowInactiveBossTab) return null;

  const all = await chrome.tabs.query({ url: BOSS_MATCH_PATTERNS });
  return all.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0] || null;
}

function deadlineReached(deadlineAt, now = Date.now()) {
  const deadline = Number(deadlineAt || 0);
  return Number.isFinite(deadline) && deadline > 0 && Number(now) >= deadline;
}

function remainingDeadlineMs(deadlineAt, capMs, now = Date.now()) {
  const cap = Math.max(0, Number(capMs) || 0);
  const deadline = Number(deadlineAt || 0);
  if (!Number.isFinite(deadline) || deadline <= 0) return cap;
  return Math.max(0, Math.min(cap, deadline - Number(now)));
}

async function sleepWithinDeadline(waitMs, deadlineAt = 0) {
  const boundedWaitMs = remainingDeadlineMs(deadlineAt, waitMs);
  if (deadlineAt && boundedWaitMs <= 0) return false;
  await sleep(boundedWaitMs);
  return !deadlineReached(deadlineAt);
}

function previewScanDeadlineResult(extra = {}) {
  return {
    ok: false,
    error: 'OP_DEADLINE_EXCEEDED',
    message: '岗位加载时间已结束，开始筛选已收集岗位',
    ...extra
  };
}

// 渲染进程繁忙/冻结时 executeScript 可能长时间不返回（日志里曾有 60-90s 黑洞）；
// 用竞速限时包一层：超时返回 false，由调用方走失败快路径而不是无限等待。
async function injectWithBudget(executePromise, budgetMs = 25000) {
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(false), budgetMs);
  });
  try {
    return await Promise.race([
      executePromise.then(() => true).catch(() => false),
      timeout
    ]);
  } finally {
    if (timer != null) clearTimeout(timer);
  }
}

async function forceInjectContent(tabId, { deadlineAt = 0 } = {}) {
  if (deadlineReached(deadlineAt)) return false;
  // MAIN 世界钩子失败可容忍（受限页面拒绝时隔离世界仍可走 DOM 兜底），只检查是否超时截止
  await injectWithBudget(chrome.scripting.executeScript({
    target: { tabId },
    files: ["content/page-network-hook.js"],
    world: "MAIN",
    injectImmediately: true
  }), 20000);
  if (deadlineReached(deadlineAt)) return false;
  const isolatedOk = await injectWithBudget(chrome.scripting.executeScript({
    target: { tabId },
    files: [
      "shared/trigger-navigation-recovery.js",
      "shared/conversation-match.js",
      "shared/page-clock.js",
      "shared/operation-dispatch-gate.js",
      "content/content-main.js"
    ],
    injectImmediately: true
  }), 25000);
  if (!isolatedOk) return false;
  return await sleepWithinDeadline(120, deadlineAt);
}



async function waitTabComplete(tabId, timeoutMs = 45000, {
  shouldStop = null,
  requireComplete = false,
  deadlineAt = 0
} = {}) {
  const start = Date.now();
  const timeoutDeadlineAt = start + Math.max(0, Number(timeoutMs) || 0);
  const waitDeadlineAt = Number(deadlineAt) > 0
    ? Math.min(timeoutDeadlineAt, Number(deadlineAt))
    : timeoutDeadlineAt;
  let lastUrl = "";
  let stableSince = 0;
  while (Date.now() < waitDeadlineAt) {
    if (typeof shouldStop === 'function' && shouldStop()) return null;
    try {
      const t = await chrome.tabs.get(tabId);
      const url = t.url || t.pendingUrl || "";
      if (t.status === "complete" && isBossUrl(url)) {
        if (url === lastUrl) {
          if (!stableSince) stableSince = Date.now();
          // URL 稳定 800ms 再返回，避免 SPA 中间态
          if (Date.now() - stableSince >= 800) return t;
        } else {
          lastUrl = url;
          stableSince = Date.now();
        }
      }
    } catch (e) {
      return null;
    }
    const remainingMs = Math.max(0, waitDeadlineAt - Date.now());
    if (remainingMs <= 0) break;
    await sleep(Math.min(200, remainingMs));
  }
  if (requireComplete) return null;
  try { return await chrome.tabs.get(tabId); } catch (_) { return null; }
}

async function getDisplayMetrics(tabId) {
  try {
    const rows = await chrome.scripting.executeScript({
      target: { tabId },
      func: () => ({
        left: window.screen.availLeft,
        top: window.screen.availTop,
        width: window.screen.availWidth,
        height: window.screen.availHeight
      })
    });
    return rows?.[0]?.result || null;
  } catch (_) {
    return null;
  }
}

async function setNormalWindowBounds(windowId, bounds) {
  await chrome.windows.update(windowId, { state: 'normal' });
  return chrome.windows.update(windowId, {
    left: bounds.left,
    top: bounds.top,
    width: bounds.width,
    height: bounds.height
  });
}

async function applySplitWindowBounds(windowId, expected) {
  await setNormalWindowBounds(windowId, expected);
  const live = await chrome.windows.get(windowId).catch(() => null);
  if (!live || !windowBoundsMatch(live, expected)) {
    throw new Error('浏览器未应用分屏窗口尺寸');
  }
  return live;
}

async function restoreWindowSnapshot(windowId, snapshot) {
  if (windowId == null || !snapshot) return false;
  try {
    const state = String(snapshot.state || 'normal');
    if (state && state !== 'normal') {
      await chrome.windows.update(windowId, { state }).catch(() => {});
    } else {
      await setNormalWindowBounds(windowId, snapshot).catch(() => {});
    }
    return true;
  } catch (_) {
    return false;
  }
}

async function setSplitTabZoom(tabId) {
  if (tabId == null || !chrome.tabs?.setZoom) return false;
  try {
    if (chrome.tabs.setZoomSettings) {
      await chrome.tabs.setZoomSettings(tabId, {
        mode: 'automatic',
        scope: 'per-tab'
      });
    }
    await chrome.tabs.setZoom(tabId, SPLIT_ZOOM_FACTOR);
    return true;
  } catch (_) {
    return false;
  }
}

// 分屏窗口可能因创建时未聚焦而被系统隐藏或最小化（坐标更新无效、state 更新有效）。
// 显式恢复 normal 并依次前置：先消息窗后列表窗；两窗不重叠，前置后左右都可见。
async function raiseSplitWindows(listWindowId, messageWindowId) {
  if (messageWindowId != null) {
    await chrome.windows.update(messageWindowId, { state: 'normal' }).catch(() => {});
    await chrome.windows.update(messageWindowId, { focused: true }).catch(() => {});
  }
  if (listWindowId != null) {
    await chrome.windows.update(listWindowId, { state: 'normal' }).catch(() => {});
    await chrome.windows.update(listWindowId, { focused: true }).catch(() => {});
  }
}

async function pauseForWorkspaceProblem(task, problem) {
  runner.pause = true;
  task.status = TASK_STATUS.PAUSED;
  task.pauseSource = 'workspace';
  task.awaitingUserRetry = true;
  task.pauseReason = problem.message;
  await publishTask(task);
  await log('warn', problem.message, { taskId: task.id, error: problem.error });
}

async function prepareDeliveryWorkspace(task, settings = {}) {
  backgroundExecution = null;
  // Delivery always uses the isolated two-window workspace.  The user may
  // leave it visible, switch to another app, or minimize either window; the
  // runner keeps operating without requiring a foreground window.
  if (task.execution?.workerTabId && !task.execution.backgroundDeliveryActive) {
    await closeConversationWorkerTab(task, task.execution.workerTabId);
  }
  const result = await prepareBackgroundWorkspace(task);
  if (result.ok) backgroundExecution = { taskId: task.id, windowId: result.windowId, messageWindowId: task.execution?.messageWindowId || null };
  return { ...result, background: true };
}

async function activateDeliveryTab(task, tabId) {
  if (task?.execution?.backgroundDeliveryActive) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    const windowId = tab?.windowId || task.execution.backgroundWindowId;
    const allowed = [task.execution.backgroundWindowId, task.execution.messageWindowId]
      .filter((id, index, all) => id != null && all.indexOf(id) === index);
    const result = await activateBackgroundTab(windowId, tabId, chrome, allowed);
    if (!result.ok) throw new Error(result.message);
    return;
  }
  await chrome.tabs.update(tabId, { active: true });
}

export async function prepareSplitWorkspace(task, settings = {}) {
  if (!task.execution) task.execution = {};
  if (settings.splitViewEnabled === false) {
    task.execution.splitViewActive = false;
    return { ok: false, skipped: true, reason: 'disabled' };
  }

  const listTab = task.execution.listTabId
    ? await chrome.tabs.get(task.execution.listTabId).catch(() => null)
    : await getActiveBossTab({ allowInactiveBossTab: false });
  if (!listTab?.id || !isBossTab(listTab)) {
    task.execution.splitViewActive = false;
    return { ok: false, error: 'LIST_TAB_NOT_FOUND', message: '未找到当前职位列表页，无法自动分屏' };
  }

  task.execution.listTabId = listTab.id;
  // 职位页优先留在用户原来的窗口（除非原窗口拒绝缩放，才搬进新建的可定位窗口，见下方 relocated 回退）
  const sourceWindowId = listTab.windowId;
  task.execution.listWindowId = sourceWindowId;
  const sourceWindow = await chrome.windows.get(sourceWindowId).catch(() => null);
  const originalListBounds = snapshotWindowBounds(sourceWindow);
  const display = await getDisplayMetrics(listTab.id);
  const bounds = computeSideBySideBounds(display || {}, { minWidth: 520, minHeight: 600 });
  if (!bounds) {
    task.execution.splitViewActive = false;
    return { ok: false, error: 'DISPLAY_TOO_SMALL', message: '当前屏幕空间不足，已回退为普通消息标签页' };
  }

  // 1) 复用上一对分屏窗口：职位窗仍是原窗口，聊天窗在右侧，只重新摆放
  if (task.execution.splitViewActive && task.execution.listWindowId && task.execution.messageWindowId) {
    const prevListWin = await chrome.windows.get(task.execution.listWindowId).catch(() => null);
    const prevMsgWin = await chrome.windows.get(task.execution.messageWindowId).catch(() => null);
    const listTabNow = await chrome.tabs.get(task.execution.listTabId).catch(() => null);
    const msgTabNow = await chrome.tabs.get(task.execution.messageTabId).catch(() => null);
    if (
      prevListWin && prevMsgWin && listTabNow && msgTabNow &&
      prevListWin.id !== prevMsgWin.id &&
      listTabNow.windowId === prevListWin.id && msgTabNow.windowId === prevMsgWin.id
    ) {
      try {
        await applySplitWindowBounds(prevListWin.id, bounds.left);
        await applySplitWindowBounds(prevMsgWin.id, bounds.right);
        task.execution.splitBounds = bounds;
        task.execution.phase = 'SPLIT_WORKSPACE_READY';
        await chrome.tabs.update(listTab.id, { active: true }).catch(() => {});
        await raiseSplitWindows(prevListWin.id, prevMsgWin.id);
        await debugLog('background.split', 'pair_reused', {
          listWindowId: prevListWin.id,
          messageWindowId: prevMsgWin.id,
          bounds
        });
        return {
          ok: true,
          reused: true,
          listTabId: listTab.id,
          messageTabId: msgTabNow.id,
          bounds,
          zoomFactor: SPLIT_ZOOM_FACTOR,
          zoomApplied: false
        };
      } catch (_) {
        await restoreWindowSnapshot(prevListWin.id, snapshotWindowBounds(prevListWin));
        await restoreWindowSnapshot(prevMsgWin.id, snapshotWindowBounds(prevMsgWin));
        // 原窗口坐标未生效时不要假装分屏成功，走下面完整摆放或失败回退
      }
    }
  }

  let listWindowId = sourceWindowId;
  let relocated = false;
  let originalListIndex = listTab.index;
  try {
    // 原窗口拒绝摆放（某些浏览器/ego 固定最大化或最小化）时，把列表页搬进新建的可定位窗口，分屏保持可用
    try {
      await applySplitWindowBounds(sourceWindowId, bounds.left);
    } catch (_) {
      const movedWindow = await chrome.windows.create({
        tabId: listTab.id,
        type: 'normal',
        focused: false,
        ...bounds.left
      });
      listWindowId = movedWindow.id;
      relocated = true;
      task.execution.listWindowId = listWindowId;
      await applySplitWindowBounds(listWindowId, bounds.left);
    }

    const savedMsgTab = task.execution.messageTabId
      ? await chrome.tabs.get(task.execution.messageTabId).catch(() => null)
      : null;
    let messageTab = savedMsgTab && savedMsgTab.id !== listTab.id ? savedMsgTab : null;
    if (!messageTab?.id) {
      const bossTabs = await chrome.tabs.query({ url: BOSS_MATCH_PATTERNS });
      messageTab = bossTabs.find(
        (tab) => tab.id !== listTab.id && /\/chat/i.test(tab.url || tab.pendingUrl || '')
      ) || null;
    }

    let messageWindow;
    if (!relocated && messageTab?.id && messageTab.windowId != null && messageTab.windowId !== listWindowId) {
      await applySplitWindowBounds(messageTab.windowId, bounds.right);
      messageWindow = await chrome.windows.get(messageTab.windowId).catch(() => null)
        || { id: messageTab.windowId };
      messageTab = await chrome.tabs.get(messageTab.id).catch(() => messageTab);
    } else if (messageTab?.id) {
      // 聊天标签和职位页还在同一窗口：只把聊天标签拆到右侧，职位页留下
      messageWindow = await chrome.windows.create({
        tabId: messageTab.id,
        type: 'normal',
        focused: false,
        ...bounds.right
      });
      messageTab = messageWindow.tabs?.[0] || await chrome.tabs.get(messageTab.id);
    } else {
      messageWindow = await chrome.windows.create({
        url: 'https://www.zhipin.com/web/geek/chat',
        type: 'normal',
        focused: false,
        ...bounds.right
      });
      messageTab = messageWindow.tabs?.[0] || (await chrome.tabs.query({ windowId: messageWindow.id }))[0] || null;
    }

    if (!messageTab?.id) throw new Error('消息窗口已创建，但未获得标签页');
    task.execution.messageTabId = messageTab.id;
    task.execution.messageWindowId = messageWindow.id;
    if (!/\/chat/i.test(messageTab.url || messageTab.pendingUrl || '')) {
      messageTab = await chrome.tabs.update(messageTab.id, {
        url: 'https://www.zhipin.com/web/geek/chat',
        active: true
      });
    }
    await waitTabComplete(messageTab.id, 25000);
    const zoomApplied = await Promise.all([
      setSplitTabZoom(listTab.id),
      setSplitTabZoom(messageTab.id)
    ]);
    await forceInjectContent(messageTab.id);

    task.execution.splitViewActive = true;
    task.execution.splitBounds = bounds;
    task.execution.splitZoomFactor = SPLIT_ZOOM_FACTOR;
    task.execution.splitZoomApplied = zoomApplied.every(Boolean);
    task.execution.phase = 'SPLIT_WORKSPACE_READY';

    await chrome.tabs.update(listTab.id, { active: true }).catch(() => {});
    await raiseSplitWindows(listWindowId, messageWindow.id);
    const listWinState = await chrome.windows.get(listWindowId).catch(() => null);
    const msgWinState = await chrome.windows.get(messageWindow.id).catch(() => null);
    await debugLog('background.split', 'windows_state', {
      list: listWinState ? { id: listWinState.id, state: listWinState.state, left: listWinState.left, top: listWinState.top, width: listWinState.width, height: listWinState.height } : null,
      message: msgWinState ? { id: msgWinState.id, state: msgWinState.state, left: msgWinState.left, top: msgWinState.top, width: msgWinState.width, height: msgWinState.height } : null
    });
    return {
      ok: true,
      listTabId: listTab.id,
      messageTabId: messageTab.id,
      bounds,
      zoomFactor: SPLIT_ZOOM_FACTOR,
      zoomApplied: zoomApplied.every(Boolean)
    };
  } catch (error) {
    task.execution.splitViewActive = false;
    task.execution.splitViewError = String(error?.message || error);
    if (relocated) {
      // 列表页已搬进新窗口：先搬回原窗口再关闭临时窗口，避免丢失标签
      await chrome.tabs.move(listTab.id, { windowId: sourceWindowId, index: Math.min(originalListIndex, 1000) }).catch(() => {});
      await chrome.windows.remove(listWindowId).catch(() => {});
      task.execution.listWindowId = sourceWindowId;
    } else {
      await restoreWindowSnapshot(sourceWindowId, originalListBounds);
    }
    await chrome.tabs.update(listTab.id, { active: true }).catch(() => {});
    await chrome.windows.update(task.execution.listWindowId || listTab.windowId, { focused: true }).catch(() => {});
    return {
      ok: false,
      error: 'SPLIT_VIEW_FAILED',
      message: '浏览器未允许自动分屏，已回退为普通消息标签页：' + task.execution.splitViewError
    };
  }
}


async function ensureMessageTab(task) {
  if (runner.running && runner.abort) throw new Error('OP_CANCELLED');
  if (!task.execution) task.execution = {};
  const oldId = task.execution.messageTabId;
  if (oldId) {
    try {
      const t = await chrome.tabs.get(oldId);
      if (t && isBossUrl(t.url || t.pendingUrl || "")) {
        if (task.execution.backgroundDeliveryActive && ![
          task.execution.backgroundWindowId,
          task.execution.messageWindowId
        ].includes(t.windowId)) {
          throw new Error('消息标签已离开后台工作窗口');
        }
        // 确保在消息中心
        if (!/\/chat/i.test(t.url || "")) {
          if (task.execution.backgroundDeliveryActive) {
            const nav = await navigateBackgroundTab(oldId, 'https://www.zhipin.com/web/geek/chat', chrome, [
              task.execution.backgroundWindowId,
              task.execution.messageWindowId
            ].filter((id, index, all) => id != null && all.indexOf(id) === index));
            if (!nav.ok) throw new Error(nav.message);
          } else {
            await chrome.tabs.update(oldId, { url: "https://www.zhipin.com/web/geek/chat", active: true });
          }
          await waitTabComplete(oldId, 25000);
          await forceInjectContent(oldId);
        } else {
          await activateDeliveryTab(task, oldId);
        }
        if (task.execution.splitViewActive) await setSplitTabZoom(oldId);
        // 防卡顿：连续投递 N 岗后自动刷新消息页，避免大会话列表累积导致渲染卡顿
        //（BOSS 聊天页在几十岗复用后出现 73s 等待输入框 + 39s 发送无响应的卡顿）。
        // 刷新只在「每 N 岗」的边界执行一次；分屏状态会在刷新后重新套用窗口尺寸。
        const jobsSinceMsgRefresh = Number(task.execution?.jobsSinceMessageRefresh || 0) + 1;
        task.execution.jobsSinceMessageRefresh = jobsSinceMsgRefresh;
        let refreshed = false;
        if (jobsSinceMsgRefresh >= MESSAGE_TAB_REFRESH_INTERVAL) {
          task.execution.jobsSinceMessageRefresh = 0;
          await log('info', `[消息页] 已连续处理 ${MESSAGE_TAB_REFRESH_INTERVAL} 岗，自动刷新消息页（防止会话列表累积卡顿）`, {
            jobId: String(task?.currentJobId || ""),
            tabId: oldId
          });
          try {
            await chrome.tabs.reload(oldId);
            await waitTabComplete(oldId, 25000);
            await forceInjectContent(oldId);
            if (task.execution.splitViewActive) await setSplitTabZoom(oldId);
            refreshed = true;
          } catch (_) {
            await log('warn', '[消息页] 自动刷新失败，继续基于当前页面发送（等待输入框门禁兜底）', {
              jobId: String(task?.currentJobId || ""),
              tabId: oldId
            });
          }
        }
        await log("info", `[消息页] 复用 tab=${oldId} url=${String(t.url || "").slice(0, 120)}${refreshed ? ' · 已刷新' : ''}`);
        return t;
      }
    } catch (_) {}
  }
  // 新建消息 tab 时重置刷新计数
  task.execution.jobsSinceMessageRefresh = 0;
  let tab;
  if (task.execution.backgroundDeliveryActive) {
    const problem = await backgroundWorkspaceProblem(task);
    if (problem) throw new Error(problem.message);
    const splitRight = task.execution.splitBounds?.right || {};
    const messageWindow = await chrome.windows.create({
      url: 'https://www.zhipin.com/web/geek/chat',
      // A normal Chrome window has a platform minimum width and can overlap
      // the left half on narrow displays. Background workspaces use popup
      // windows so the saved split bounds are honored exactly.
      type: 'popup',
      focused: false,
      ...splitRight
    });
    tab = messageWindow?.tabs?.[0] || (await chrome.tabs.query({ windowId: messageWindow.id }))[0];
    if (!tab?.id) throw new Error('后台消息窗口已创建，但未获得标签页');
    task.execution.messageWindowId = messageWindow.id;
    if (backgroundExecution) backgroundExecution.messageWindowId = messageWindow.id;
    await chrome.tabs.update(tab.id, { autoDiscardable: false });
  } else if (task.execution.splitViewActive && task.execution.splitBounds?.right) {
    const win = await chrome.windows.create({
      url: "https://www.zhipin.com/web/geek/chat",
      type: 'popup',
      focused: true,
      ...task.execution.splitBounds.right
    });
    tab = win.tabs?.[0] || (await chrome.tabs.query({ windowId: win.id }))[0];
    if (!tab?.id) throw new Error('无法在右侧重建消息窗口');
  } else {
    // 消息页建立在职位列表页所在窗口：openerTabId 必须与新建标签同窗口，
    // 否则多窗口（或列表页被移到新建窗口）时会报「Tab opener must be in the same window」
    const listTabForWindow = await chrome.tabs.get(task.execution.listTabId).catch(() => null);
    tab = await chrome.tabs.create({
      url: "https://www.zhipin.com/web/geek/chat",
      active: true,
      windowId: listTabForWindow?.windowId,
      openerTabId: task.execution.listTabId || undefined
    });
  }
  task.execution.messageTabId = tab.id;
  task.execution.messageWindowId = tab.windowId;
  task.execution.phase = "MESSAGE_TAB_READY";
  await publishTask(task);
  await waitTabComplete(tab.id, 30000);
  if (task.execution.splitViewActive) await setSplitTabZoom(tab.id);
  await forceInjectContent(tab.id);
  await sleep(400);
  await log("info", "[消息页] 已创建 tab=" + tab.id);
  return tab;
}

async function refreshMessageTabOnce(task, tabId, { jobId = '', resumed = false } = {}) {
  if (runner.abort) return cancelledResult();
  await debugLog('background.messageTab', 'reload_begin', {
    taskId: task?.id,
    tabId,
    jobId,
    resumed
  });
  try {
    await chrome.tabs.reload(tabId);
    await waitTabComplete(tabId, 30000);
    if (runner.abort) return cancelledResult();
    if (task?.execution?.splitViewActive) await setSplitTabZoom(tabId);
    await forceInjectContent(tabId);
    await sleep(350);
    await log('info', `[消息页] 已刷新会话列表（${resumed ? '从检查点重试' : '触发沟通后'}）`, {
      jobId,
      tabId
    });
    await debugLog('background.messageTab', 'reload_complete', {
      taskId: task?.id,
      tabId,
      jobId,
      resumed
    });
    return { ok: true };
  } catch (error) {
    await log('warn', '[消息页] 刷新失败，将基于当前页面继续安全匹配：' + String(error?.message || error), {
      jobId,
      tabId
    });
    await debugLog('background.messageTab', 'reload_failed', {
      taskId: task?.id,
      tabId,
      jobId,
      resumed,
      error: serializeError(error)
    }, 'error');
    return { ok: false, error: String(error?.message || error) };
  }
}

async function softReturnToList(task) {
  if (runner.abort) return cancelledResult();
  const listTabId = task?.execution?.listTabId || null;
  const payload = {
    listHref: task?.listHref || "",
    expectLabel: task?.listExpectLabel || "",
    listExpectLabel: task?.listExpectLabel || ""
  };
  const opt = listTabId
    ? { tabId: listTabId, forceInject: true }
    : { forceInject: true };
  try {
    const res = await sendToBoss(MSG.RETURN_TO_LIST, payload, opt);
    if (res?.via === "hard-assign-last-resort" || res?.navigating) {
      await log("warn", "列表页只能硬跳转恢复（可能短暂丢失 SPA 筛选），将尝试点回求职期望", {
        via: res?.via,
        href: String(res?.href || payload.listHref || "").slice(0, 160),
        expectLabel: payload.expectLabel || ""
      });
    } else if (res?.ok) {
      await log("info", "列表页软恢复完成 via=" + (res.via || "ok"), {
        count: res.count,
        href: String(res.href || "").slice(0, 140),
        expect: res.expectRestored?.after || res.expectRestored?.label || payload.expectLabel || ""
      });
    }
    return res;
  } catch (e) {
    return { ok: false, error: String(e?.message || e) };
  }
}

async function ensureListTab(task) {
  if (!task.execution) task.execution = {};
  if (task.execution.listTabId) {
    try {
      const t = await chrome.tabs.get(task.execution.listTabId);
      if (t && isBossUrl(t.url || t.pendingUrl || '') && isBossJobListUrl(t.url || t.pendingUrl || '')) return t;
    } catch (_) {}
  }
  // Never adopt the currently active BOSS tab as a replacement. During
  // background delivery that tab can be the chat window, and taking it over
  // turns a transient navigation/failure into a destructive window switch.
  if (task.execution.backgroundDeliveryActive) return null;
  const t = await getActiveBossTab({ allowInactiveBossTab: true });
  if (t?.id && isBossJobListUrl(t.url || t.pendingUrl || '')) {
    task.execution.listTabId = t.id;
    task.execution.listWindowId = t.windowId;
    await publishTask(task);
    return t;
  }
  return null;
}

async function getListTabFingerprint(tabId) {
  if (!tabId) return { tabId: null, url: '', contentInstanceId: '' };
  let tab = null;
  try { tab = await chrome.tabs.get(tabId); } catch (_) {}
  let contentInstanceId = '';
  try {
    const pong = await chrome.tabs.sendMessage(tabId, { type: MSG.PING, payload: {} });
    contentInstanceId = String(pong?.contentInstanceId || '');
  } catch (_) {}
  return {
    tabId,
    url: String(tab?.url || tab?.pendingUrl || ''),
    windowId: tab?.windowId || null,
    contentInstanceId
  };
}

async function closeConversationWorkerTab(task, tabId, { reason = '', publish = true } = {}) {
  const workerTabId = tabId || task?.execution?.workerTabId || null;
  // Chromium/macOS may ignore tabs.create({windowId}) for popup windows and
  // place the new tab in the last focused normal window. In background mode
  // we then reuse the right-side chat tab as the temporary detail tab. That
  // tab belongs to the message workspace and must never be removed while
  // retrying or cleaning up a worker attempt.
  const sharedMessageTab = Boolean(
    task?.execution?.workerTabShared &&
    workerTabId != null &&
    workerTabId === task?.execution?.messageTabId
  );
  if (workerTabId && !sharedMessageTab) {
    try { await chrome.tabs.remove(workerTabId); } catch (_) {}
  }
  if (task?.execution && (!workerTabId || task.execution.workerTabId === workerTabId)) {
    delete task.execution.workerTabId;
    delete task.execution.workerMode;
    delete task.execution.workerUrl;
    delete task.execution.workerTabShared;
    task.updatedAt = Date.now();
    if (publish) await publishTask(task);
  }
  if (reason && typeof debugLog === 'function') {
    await debugLog('background.workerTab', 'closed', {
      taskId: task?.id || null,
      tabId: workerTabId,
      reason
    });
  }
  return { ok: true, tabId: workerTabId, closed: Boolean(workerTabId) };
}

// 从岗位详情 href 提取 jobId（/job_detail/<id>.html）；非详情页返回 ''
function detailJobIdFromHref(href) {
  try {
    const path = String(href || '').split('#')[0];
    const match = /\/job_detail\/([^/?#]+)/i.exec(path);
    return match ? String(match[1]) : '';
  } catch (_) {
    return '';
  }
}

async function restoreTabsAfterWorker(messageTab, listTabId, workerTab, task = null) {
  if (task?.execution?.backgroundDeliveryActive) return;
  const workerId = workerTab?.id || null;
  if (messageTab?.id && messageTab.id !== workerId) {
    try { await chrome.tabs.update(messageTab.id, { active: true }); } catch (_) {}
  }
  if (!listTabId) return;
  try {
    const listTab = await chrome.tabs.get(listTabId);
    if (!listTab?.id || listTab.id === workerId) return;
    const messageWindowId = messageTab?.windowId ?? task?.execution?.messageWindowId ?? null;
    const listWindowId = listTab.windowId ?? task?.execution?.listWindowId ?? null;
    if (task?.execution?.splitViewActive && listWindowId != null && messageWindowId != null && listWindowId !== messageWindowId) {
      await chrome.tabs.update(listTab.id, { active: true }).catch(() => {});
      await raiseSplitWindows(listWindowId, messageWindowId);
      return;
    }
    // 同窗口时保持消息页，避免把用户从聊天切走。
    if (messageWindowId != null && listTab.windowId === messageWindowId) return;
    await chrome.tabs.update(listTab.id, { active: true });
  } catch (_) {}
}

async function restoreSharedWorkerMessageTab(task, messageTab, workerTab) {
  if (!task?.execution?.backgroundDeliveryActive ||
      !task?.execution?.workerTabShared ||
      !messageTab?.id ||
      !workerTab?.id ||
      messageTab.id !== workerTab.id) return;
  const allowed = [task.execution.backgroundWindowId, task.execution.messageWindowId]
    .filter((id, index, all) => id != null && all.indexOf(id) === index);
  const live = await chrome.tabs.get(messageTab.id).catch(() => null);
  if (!live || !allowed.includes(live.windowId)) return;
  if (/\/chat(?:\/|$)/i.test(String(live.url || live.pendingUrl || ''))) {
    return;
  }
  const nav = await navigateBackgroundTab(
    messageTab.id,
    'https://www.zhipin.com/web/geek/chat',
    chrome,
    allowed
  );
  if (!nav.ok) return;
  await waitTabComplete(messageTab.id, 25000).catch(() => {});
  await forceInjectContent(messageTab.id).catch(() => {});
}

async function openConversationWorkerTab(task, attempt, messageTab, job, { forceNew = false } = {}) {
  if (!task.execution) task.execution = {};
  if (forceNew && task.execution.workerTabId && !task.execution.workerTabShared) {
    await closeConversationWorkerTab(task, task.execution.workerTabId, {
      reason: '重试立即沟通，关闭旧执行页后重新打开',
      publish: true
    });
  }
  // 复用上一岗的执行页：直接导航新岗位，避免每岗新建冷加载标签页
  // （减少 BOSS 限流触发、后台标签页冻结/慢加载，也避免用户看到新标签页反复弹出）。
  let tab = null;
  const previousTabId = task.execution.workerTabId || null;
  if (previousTabId != null) {
    try { tab = await chrome.tabs.get(previousTabId); } catch (_) { tab = null; }
  }
  if (task.execution.backgroundDeliveryActive && ![
    task.execution.backgroundWindowId,
    task.execution.messageWindowId
  ].includes(tab?.windowId)) tab = null;
  let reused = Boolean(tab?.id);
  if (reused) {
    try {
      // Keep a minimized workspace minimized. A normal background window may
      // activate its worker tab to avoid Chromium throttling, while a
      // minimized window must be navigated without restoring or raising it.
      if (task.execution.backgroundDeliveryActive) {
        const nav = await navigateBackgroundTab(tab.id, attempt.url, chrome, [
          task.execution.backgroundWindowId,
          task.execution.messageWindowId
        ].filter((id, index, all) => id != null && all.indexOf(id) === index));
        if (!nav.ok) throw new Error(nav.message);
      } else {
        await chrome.tabs.update(tab.id, { url: attempt.url, active: true });
      }
    } catch (_) {
      tab = null;
      reused = false;
    }
  }
  if (!reused) {
    // In Chromium/macOS, tabs.create({windowId}) can occasionally place a
    // background tab in the last focused normal window when the destination
    // is an unfocused popup. Pin the worker to the delivery-owned message
    // window and verify/move it immediately, otherwise the next bridge call
    // is rejected as BACKGROUND_TAB_MOVED and the job is falsely classified
    // as an HR-activity miss.
    const targetWindowId = task.execution.backgroundDeliveryActive
      ? (task.execution.messageWindowId || messageTab?.windowId || task.execution.backgroundWindowId || null)
      : (messageTab?.windowId || task.execution.messageWindowId || null);
    const createOptions = {
      url: attempt.url,
      active: task.execution.backgroundDeliveryActive ? false : true
    };
    if (targetWindowId != null) createOptions.windowId = targetWindowId;
    if (messageTab?.id) createOptions.openerTabId = messageTab.id;
    tab = await chrome.tabs.create(createOptions);
    if (!tab?.id) throw new Error('临时沟通执行页创建失败');
    if (task.execution.backgroundDeliveryActive && targetWindowId != null && tab.windowId !== targetWindowId) {
      try {
        await chrome.tabs.move(tab.id, { windowId: targetWindowId, index: -1 });
        tab = await chrome.tabs.get(tab.id);
      } catch (_) {}
    }
    if (task.execution.backgroundDeliveryActive && targetWindowId != null && tab.windowId !== targetWindowId) {
      await chrome.tabs.remove(tab.id).catch(() => {});
      // `tabs.create({windowId})` is ignored for popup windows by the
      // Chromium build used by ego/macOS. Reuse the right-side chat tab as a
      // temporary detail tab instead of leaking work into the user's normal
      // window or failing every background delivery.
      const shared = messageTab?.id != null
        ? await chrome.tabs.get(messageTab.id).catch(() => null)
        : null;
      if (!shared || shared.windowId !== targetWindowId) {
        throw new Error('临时沟通执行页未能进入后台消息窗口，已跳过该岗位');
      }
      tab = shared;
      reused = true;
      task.execution.workerTabShared = true;
      const nav = await navigateBackgroundTab(tab.id, attempt.url, chrome, [targetWindowId]);
      if (!nav.ok) throw new Error(nav.message);
    }
  }
  // The shared-tab marker describes the current attempt only. Clear it when
  // a later navigation successfully gets a distinct worker tab; retaining a
  // stale true value makes cleanup/restoration reason about the wrong tab.
  if (tab?.id === messageTab?.id) task.execution.workerTabShared = true;
  else delete task.execution.workerTabShared;
  // autoDiscardable 仅支持 tabs.update：创建后统一设置为不可被内存优化回收
  try { await chrome.tabs.update(tab.id, { autoDiscardable: false }); } catch (_) {}
  task.execution.workerTabId = tab.id;
  task.execution.workerMode = attempt.mode;
  task.execution.workerUrl = attempt.url;
  task.updatedAt = Date.now();
  await publishTask(task);
  if (typeof debugLog === 'function') {
    await debugLog('background.workerTab', 'wait_complete', {
      tabId: tab.id,
      reused,
      url: String(attempt.url || '').slice(0, 180)
    });
  }
  // 复用导航给更长预算：SPA 冷加载在后台标签页可能超过 30s
  const ready = await waitTabComplete(tab.id, reused ? 45000 : 30000, { requireComplete: true });
  const readyUrl = ready?.url || ready?.pendingUrl || '';
  if (!ready?.id || !isBossUrl(readyUrl)) {
    throw new Error('临时沟通执行页未能加载 BOSS 岗位：' + String(readyUrl || attempt.url));
  }
  // 复用安全护栏：若导航未提交、waitTabComplete 把「上一岗位详情页」判为就绪，
  // 后续会误点上一岗位的「立即沟通」。两页都是岗位详情且 jobId 不同 → 立即失败跳过。
  if (reused) {
    const expectJobId = detailJobIdFromHref(attempt.url);
    const readyJobId = detailJobIdFromHref(readyUrl);
    if (expectJobId && readyJobId && expectJobId !== readyJobId) {
      throw new Error('临时沟通执行页导航未生效（仍停留在上一岗位详情），已跳过该岗位以防误点');
    }
  }
  if (typeof debugLog === 'function') {
    await debugLog('background.workerTab', 'inject', { tabId: tab.id, url: String(readyUrl).slice(0, 180) });
  }
  const injected = await forceInjectContent(tab.id);
  if (!injected) {
    throw new Error('临时沟通执行页内容脚本注入超时（页面可能繁忙或被冻结），已跳过该岗位');
  }
  await sleep(250);
  let pingOk = false;
  const pingType = (typeof MSG !== 'undefined' && MSG.PING) || 'BHT_PING';
  for (let pingTry = 0; pingTry < 3 && !pingOk; pingTry++) {
    if (pingTry) await sleep(200);
    try {
      const pong = await chrome.tabs.sendMessage(tab.id, { type: pingType, payload: {} });
      pingOk = Boolean(pong?.ok);
    } catch (_) {}
  }
  if (!pingOk) {
    throw new Error('临时沟通执行页内容脚本注入超时（页面可能繁忙或被冻结），已跳过该岗位');
  }
  return ready;
}

async function triggerConversationInWorker(task, job, messageTab, listTabId, activeWithin = []) {
  const listBefore = await getListTabFingerprint(listTabId);
  const selectedActiveBuckets = normalizeActiveWithin(activeWithin);
  // 正式投递只能在临时详情页执行。列表页 fallback 会点击左侧岗位卡片，
  // BOSS 可能因此重建职位列表，导致预览队列与当前页面脱节。
  const attempts = buildConversationWorkerAttempts({
    job,
    listHref: task?.listHref || job?.listHref || ''
  }).filter((attempt) => attempt.mode === CONVERSATION_WORKER_MODE.DETAIL);
  if (!attempts.length) {
    return {
      ok: false,
      error: 'WORKER_TARGET_MISSING',
      message: '岗位缺少可用详情链接；为保护左侧筛选，已跳过本次操作',
      listBefore
    };
  }

  let result = null;
  const attemptResults = [];
  let activityInspection = null;
  let activityAccepted = null;

  for (let index = 0; index < attempts.length; index++) {
    if (result?.ok || result?.filtered || result?.error === 'NON_CHAT_JOB' ||
      isEnvironmentalFailure(result) || operationAborted(result)) break;
    const attempt = attempts[index];
    const maxTries = Math.max(1, Number(WORKER_TRIGGER_RETRY.maxTries || 3));
    const retryDelayMs = Math.max(0, Number(WORKER_TRIGGER_RETRY.delayMs || 0));
    for (let tryIndex = 0; tryIndex < maxTries; tryIndex++) {
      if (runner.abort) {
        result = { ok: false, error: 'OP_CANCELLED', message: '已取消' };
        break;
      }
      result = null;
      let workerTab = null;
      let triggerStarted = false;
      const forceNew = tryIndex > 0;
      const modeLabel = attempt.mode === CONVERSATION_WORKER_MODE.DETAIL ? '详情页' : '列表页';
      try {
        activityInspection = null;
        activityAccepted = null;
        await log('info', tryIndex === 0
          ? `[执行页] 正在打开岗位详情并触发沟通（${modeLabel}）`
          : `[执行页] 第 ${tryIndex + 1}/${maxTries} 次尝试：关闭旧标签后重新打开并点击立即沟通（${modeLabel}）`, {
          jobId: job.jobId,
          mode: attempt.mode,
          tryIndex: tryIndex + 1,
          maxTries,
          url: String(attempt.url || '').slice(0, 180)
        });
        workerTab = await openConversationWorkerTab(task, attempt, messageTab, job, { forceNew });
        await log('info', '[执行页] 已打开岗位详情，不会操作左侧职位列表', {
          jobId: job.jobId,
          workerTabId: workerTab.id,
          mode: attempt.mode,
          tryIndex: tryIndex + 1,
          url: String(attempt.url || '').slice(0, 180)
        });

        if (selectedActiveBuckets.length) {
          // 活跃度核对也必须留在临时详情页；绝不能在左侧列表点卡片。
          // 详情页读取失败与 HR 活跃度未知分开处理：前者允许按环境错误重试，
          // 后者按用户筛选安全跳过，不使用预览阶段的旧值兜底。
          activityInspection = await sendToBoss(
            MSG.INSPECT_JOB_DETAIL || 'BHT_INSPECT_JOB_DETAIL',
            { job },
            { tabId: workerTab.id, forceInject: true }
          );
          if (operationAborted(activityInspection)) {
            result = activityInspection;
          } else if (activityInspection?.error === 'NON_CHAT_JOB') {
            result = activityInspection;
          } else if (isEnvironmentalFailure(activityInspection)) {
            result = activityInspection;
          } else {
            const activeText = String(activityInspection?.activeText || '').trim();
            const activityError = String(activityInspection?.error || '').trim();
            if (ACTIVITY_INFRASTRUCTURE_ERRORS.has(activityError)) {
              result = {
                ok: false,
                error: activityError,
                environmental: true,
                message: activityInspection?.message || '临时详情页未能保持在后台投递窗口'
              };
              await log('warn', `[执行页] 后台详情页环境异常：${activityError}，跳过当前岗位并继续`, {
                jobId: job.jobId,
                workerTabId: workerTab.id,
                activityError
              });
            }
            job.activeText = activeText;
            activityAccepted = Boolean(
              activityInspection?.ok &&
              activeText &&
              matchActive(activeText, selectedActiveBuckets)
            );
            await log('info', `[执行页] 已在临时详情页核对 HR 活跃度：${activeText || '未知'}（${activityAccepted ? '满足' : '不满足'}）`, {
              jobId: job.jobId,
              workerTabId: workerTab.id,
              activeText,
              activityAccepted,
              inspectError: activityInspection?.error || ''
            });
            if (!result && !activityAccepted) {
              result = {
                ok: false,
                error: REASON.FILTER_ACTIVE,
                filtered: true,
                activeText,
                activityInspection,
                message: reasonText(REASON.FILTER_ACTIVE, activeText || '未知')
              };
            }
          }
        }

        if (!(result?.ok || result?.filtered || result?.error === 'NON_CHAT_JOB' ||
          isEnvironmentalFailure(result) || operationAborted(result))) {
          triggerStarted = true;
          result = await sendToBoss(
            MSG.TRIGGER_CONVERSATION || 'BHT_TRIGGER_CONVERSATION',
            {
              job: { ...job, listHref: task?.listHref || job?.listHref || '' },
              workerDetail: attempt.mode === CONVERSATION_WORKER_MODE.DETAIL
            },
            { tabId: workerTab.id, forceInject: true }
          );
          // 点击后可能整页跳到消息页；在新的文档里核验同 HR 换岗弹窗，
          // 避免把旧岗位会话当成当前岗位已成功建聊。
          if (result?.ok && (result.already || result.navigated)) {
            const switchCheck = await sendToBoss(
              MSG.CHECK_JOB_SWITCH,
              { timeoutMs: 1000 },
              { tabId: workerTab.id, forceInject: true }
            );
            if (switchCheck?.error === 'BOSS_JOB_SWITCH_REQUIRED' || operationAborted(switchCheck)) {
              result = switchCheck;
            }
          }
        }
      } catch (error) {
        result = {
          ok: false,
          error: triggerStarted ? 'WORKER_TRIGGER_EXCEPTION' : 'WORKER_TAB_FAILED',
          message: '临时沟通执行页失败：' + String(error?.message || error)
        };
      } finally {
        if (typeof restoreSharedWorkerMessageTab === 'function') {
          await restoreSharedWorkerMessageTab(task, messageTab, workerTab);
        }
        await restoreTabsAfterWorker(messageTab, listTabId, workerTab, task);
      }

      attemptResults.push({
        mode: attempt.mode,
        url: attempt.url,
        tryIndex: tryIndex + 1,
        ok: Boolean(result?.ok),
        error: result?.error || '',
        activityError: activityInspection?.error || '',
        activeText: activityInspection?.activeText || '',
        activityAccepted,
        navigated: Boolean(result?.navigated)
      });

      // Retry known pre-click worker failures before applying the broader
      // environment auto-skip classification. These failures are
      // recoverable by replacing the stale detail tab.
      const retryable = isWorkerTriggerRetryable(result);
      const canRetry = retryable && tryIndex < maxTries - 1 && !runner.abort;
      const failedTabId = workerTab?.id || task?.execution?.workerTabId;
      if (failedTabId && retryable) {
        await closeConversationWorkerTab(task, failedTabId, {
          reason: canRetry
            ? '立即沟通未成功，关闭执行页后重试'
            : '执行页加载或注入失败，丢弃冻结标签后再试',
          publish: true
        });
      }
      if (canRetry) {
        await log('warn', `[执行页] 打开岗位或未找到立即沟通（${result?.message || result?.error || '未知'}），将重新打开标签重试（${tryIndex + 1}/${maxTries}）`, {
          jobId: job.jobId,
          error: result?.error || '',
          tryIndex: tryIndex + 1,
          maxTries
        });
        if (retryDelayMs) await sleep(retryDelayMs);
        continue;
      }
      if (result?.ok || result?.filtered || result?.error === 'NON_CHAT_JOB' ||
        isEnvironmentalFailure(result) || operationAborted(result)) break;
      // Non-environmental failures retain the existing stop-and-protect
      // behavior; only the explicit retryable set can continue the loop.
      break;
    }

    if (result?.ok || result?.filtered || result?.error === 'NON_CHAT_JOB' ||
      isEnvironmentalFailure(result) || operationAborted(result)) break;
  }

  const listAfter = await getListTabFingerprint(listTabId);
  const listPreserved = isListDocumentPreserved(listBefore, listAfter);
  await debugLog('background.list', 'fingerprint_compare', {
    jobId: job.jobId,
    preserved: listPreserved,
    before: { url: String(listBefore.url || '').slice(0, 160), contentInstanceId: String(listBefore.contentInstanceId || '').slice(0, 24) },
    after: { url: String(listAfter.url || '').slice(0, 160), contentInstanceId: String(listAfter.contentInstanceId || '').slice(0, 24) },
    urlChanged: String(listBefore.url || '') !== String(listAfter.url || ''),
    instanceChanged: String(listBefore.contentInstanceId || '') !== String(listAfter.contentInstanceId || '')
  }, listPreserved ? 'debug' : 'warn');
  await log(listPreserved ? 'success' : 'warn', listPreserved
    ? '[列表页] 左侧职位页保持原样：筛选、滚动位置和页面实例均未变化'
    : '[列表页] 检测到左侧页面发生外部变化；插件未在左侧触发沟通', {
    jobId: job.jobId,
    listBefore,
    listAfter,
    attempts: attemptResults
  });
  return {
    ...(result || { ok: false, error: 'WORKER_TRIGGER_EMPTY', message: '临时沟通执行页没有返回结果' }),
    workerMode: attemptResults[attemptResults.length - 1]?.mode || '',
    workerTabClosed: false,
    activityError: attemptResults[attemptResults.length - 1]?.activityError || '',
    // 环境类异常（页面未就绪/点击无效果/执行页失败/超时）：队列自动继续，不阻塞等待用户
    environmental: isEnvironmentalFailure(result),
    listPreserved,
    listBefore,
    listAfter,
    workerAttempts: attemptResults
  };
}

async function sendToBoss(type, payload = {}, { retries = 2, forceInject = false, tabId = null, previewRunId = '' } = {}) {
  // A preview generation remains authoritative even after STOP invalidates the
  // runner flags. Otherwise a stale caller created just after STOP could lose
  // its preview identity and start a new page operation on the hidden worker.
  const runKind = previewRunId ? 'preview' : runner.running ? 'task' : runner.previewing ? 'preview' : '';
  const taskBound = Boolean(runKind);
  const isCancelled = () => runKind === 'task'
    ? runner.abort
    : runKind === 'preview'
      ? !isPreviewRunActive(previewRunId)
      : false;
  const scanDeadlineAt = type === MSG.SCAN_JOBS
    ? Math.max(0, Number(payload?.deadlineAt || 0))
    : 0;
  const scanDeadlineResult = () => previewScanDeadlineResult();
  await debugLog('background.sendToBoss', 'begin', {
    type, tabId, retries, forceInject, taskBound,
    job: payload?.job ? {
      jobId: payload.job.jobId || '',
      title: payload.job.title || '',
      company: payload.job.company || '',
      hrName: payload.job.hrName || payload.job.bossName || ''
    } : null
  });
  if (isCancelled()) return cancelledResult();
  if (scanDeadlineAt && Date.now() >= scanDeadlineAt) return scanDeadlineResult();
  let tab = null;
  if (tabId != null) {
    try {
      tab = await chrome.tabs.get(tabId);
    } catch (_) {
      return { ok: false, error: "TARGET_TAB_CLOSED", message: "目标标签页已关闭，请重新开始任务" };
    }
  } else {
    tab = await getActiveBossTab({ allowInactiveBossTab: false });
  }
  if (!tab?.id) {
    const active = (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
    return {
      ok: false,
      error: "NO_BOSS_TAB",
      message: bossUrlGuardMessage(active?.url || "")
    };
  }
  if (!isBossUrl(tab.url || "")) {
    return {
      ok: false,
      error: "NOT_BOSS_URL",
      message: bossUrlGuardMessage(tab.url || "")
    };
  }
  // Select only tabs owned by the current background workspace. Never activate the user's other window.
  if (backgroundExecution && (runKind === 'task' || runner.targetLoop)) {
    const activation = await activateBackgroundTab(
      tab.windowId || backgroundExecution.windowId,
      tab.id,
      chrome,
      [backgroundExecution.windowId, backgroundExecution.messageWindowId].filter((id, index, all) => id != null && all.indexOf(id) === index)
    );
    if (!activation.ok) return activation;
    if (isCancelled()) return cancelledResult();
  }

  const critical = [
    MSG.INSPECT_JOB_DETAIL,
    MSG.ENRICH_JOB_ACTIVITY,
    MSG.TRIGGER_CONVERSATION,
    MSG.WAIT_OPEN_CONVERSATION,
    MSG.WAIT_CHAT_EDITOR,
    MSG.SEND_TEXT,
    MSG.SEND_IMAGE,
    MSG.GET_BOSS_GREETING,
    MSG.SET_BOSS_GREETING,
    MSG.SAVE_BOSS_GREETING_TEXT,
    MSG.SCAN_JOBS,
    MSG.RETURN_TO_LIST,
    MSG.CLOSE_CHAT,
    MSG.ENSURE_JOB_LIST
  ];
  const longOps = [
    MSG.TRIGGER_CONVERSATION,
    MSG.WAIT_OPEN_CONVERSATION,
    MSG.WAIT_CHAT_EDITOR,
    MSG.SEND_TEXT,
    MSG.SEND_IMAGE,
    MSG.ENRICH_JOB_ACTIVITY,
    MSG.SCAN_JOBS,
    MSG.RETURN_TO_LIST
  ];

  let needInject = forceInject;
  let contentInstanceId = '';
  if (!needInject && critical.includes(type)) {
    try {
      const pong = await chrome.tabs.sendMessage(tab.id, { type: MSG.PING, payload: {} });
      contentInstanceId = String(pong?.contentInstanceId || '');
      const contentVersion = String(pong?.contentVersion || '');
      if (!pong?.ok || (BHT_RUNTIME_VERSION !== 'unknown' && contentVersion !== BHT_RUNTIME_VERSION)) {
        needInject = true;
        await debugLog('background.sendToBoss', 'content_version_reinject', {
          type,
          tabId: tab.id,
          runtimeVersion: BHT_RUNTIME_VERSION,
          contentVersion: contentVersion || 'unknown'
        }, 'warn');
      }
    } catch (_) {
      needInject = true;
    }
  }
  if (needInject) {
    if (isCancelled()) return cancelledResult();
    if (scanDeadlineAt && Date.now() >= scanDeadlineAt) return scanDeadlineResult();
    const injectedOk = await forceInjectContent(tab.id, { deadlineAt: scanDeadlineAt });
    if (scanDeadlineAt && deadlineReached(scanDeadlineAt)) return scanDeadlineResult();
    if (isCancelled()) return cancelledResult();
    if (!injectedOk) {
      // 注入超时/失败：立即走环境失败快路径，不等 ping 再绕一轮
      return {
        ok: false,
        error: 'CONTENT_INJECT_FAIL',
        message: 'BOSS 页面脚本注入失败或超时（页面可能繁忙/被冻结），已自动跳过该岗位',
        tabId: tab.id
      };
    }
    if (!await sleepWithinDeadline(180, scanDeadlineAt)) return scanDeadlineResult();
    if (isCancelled()) return cancelledResult();
    if (scanDeadlineAt && Date.now() >= scanDeadlineAt) return scanDeadlineResult();
    try {
      const pong = await chrome.tabs.sendMessage(tab.id, { type: MSG.PING, payload: {} });
      contentInstanceId = String(pong?.contentInstanceId || '');
      const contentVersion = String(pong?.contentVersion || '');
      if (BHT_RUNTIME_VERSION !== 'unknown' && contentVersion !== BHT_RUNTIME_VERSION) {
        return {
          ok: false,
          error: 'CONTENT_VERSION_MISMATCH',
          message: `BOSS 页面脚本仍是旧版本（页面 ${contentVersion || '未知'} / 后台 ${BHT_RUNTIME_VERSION}）。请按 F5 刷新 BOSS 页面后重试`,
          contentVersion,
          runtimeVersion: BHT_RUNTIME_VERSION
        };
      }
    } catch (_) {}
  }

  // 长操作优先 storage 桥（立即 ACK + 轮询结果），避免 SPA 销毁 channel
  let bridgeOpId = '';
  if (longOps.includes(type)) {
    try {
      const opId = 'op_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 8);
      bridgeOpId = opId;
      const storageKey = 'bht_op_' + opId;
      const pageOperationTimeoutMs = resolvePageOperationTimeoutMs(type, payload);
      const bridgeTimeoutMs = scanDeadlineAt
        ? Math.max(0, scanDeadlineAt - Date.now())
        : resolveBridgeTimeoutMs(pageOperationTimeoutMs);
      if (scanDeadlineAt && bridgeTimeoutMs <= 0) return scanDeadlineResult();
      operations.add({ opId, tabId: tab.id, type, storageKey });
      const finishBridge = async (result, { removeStorage = true } = {}) => {
        operations.delete(opId);
        // Leave a cancellation tombstone until the page operation's finally
        // block releases its lock; cancelBridgeOperation cleans it up.
        if (removeStorage && result?.error !== 'OP_CANCELLED') {
          try { await chrome.storage.local.remove(storageKey); } catch (_) {}
        }
        return result;
      };
      await chrome.storage.local.remove(storageKey).catch(() => {});
      await chrome.storage.local.set({ [storageKey]: { status: 'pending', opType: type, at: Date.now() } });
      if (scanDeadlineAt && deadlineReached(scanDeadlineAt)) {
        return await finishBridge(scanDeadlineResult());
      }
      const fireOp = async () => {
        if (isCancelled()) return false;
        if (scanDeadlineAt && Date.now() >= scanDeadlineAt) return false;
        await debugLog('background.sendToBoss', 'bridge_fire', { type, opId, tabId: tab.id });
        const ack = await chrome.tabs.sendMessage(tab.id, {
          type: 'BHT_RUN_OP',
          payload: {
            opId,
            opType: type,
            opPayload: {
              ...payload,
              __bhtDebugEnabled: debugLoggingEnabled,
              __bhtOperationTimeoutMs: pageOperationTimeoutMs
            }
          }
        });
        await debugLog('background.sendToBoss', 'bridge_ack', { type, opId, ack });
        if (ack && ack.accepted) return true;
        if (ack && ack.error === 'UNKNOWN_TYPE') return false;
        // 旧 content 无 RUN_OP 时走失败，触发注入重试
        return Boolean(ack && ack.ok !== false);
      };
      let fired = false;
      try {
        fired = await fireOp();
      } catch (eAck) {
        fired = false;
      }
      if (!fired) {
        if (isCancelled()) return await finishBridge(cancelledResult());
        if (scanDeadlineAt && Date.now() >= scanDeadlineAt) {
          return await finishBridge(scanDeadlineResult());
        }
        await forceInjectContent(tab.id, { deadlineAt: scanDeadlineAt });
        if (!await sleepWithinDeadline(220, scanDeadlineAt)) {
          return await finishBridge(scanDeadlineResult());
        }
        if (isCancelled()) return await finishBridge(cancelledResult());
        if (scanDeadlineAt && Date.now() >= scanDeadlineAt) {
          return await finishBridge(scanDeadlineResult());
        }
        fired = await fireOp();
      }
      if (!fired) throw new Error('RUN_OP_NOT_SUPPORTED');
      const started = Date.now();
      // Collection itself still ends at deadlineAt. Keep only the dedicated
      // result-finalization window so a large delta can finish writing without
      // extending collection or being discarded as a late transport row.
      const bridgeDeadlineAt = scanDeadlineAt
        ? scanDeadlineAt + OPERATION_TIMEOUTS.PREVIEW_RESULT_GRACE_MS
        : (started + bridgeTimeoutMs);
      const bridgeStartedUrl = tab.url || '';
      let navigationProbeAt = started + 700;
      let reinjectAt = started + 8000;
      while (Date.now() < bridgeDeadlineAt) {
        await sleep(Math.min(350, Math.max(0, bridgeDeadlineAt - Date.now())));
        if (isCancelled()) return await finishBridge(cancelledResult());
        const bag = await chrome.storage.local.get(storageKey);
        const row = bag && bag[storageKey];
        if (row?.status === 'cancelled') return await finishBridge(cancelledResult());
        if (row && row.status === 'done') {
          const result = row.result || { ok: false, error: 'EMPTY_OP_RESULT' };
          const completedAt = Number(row.at || Date.now());
          if (!isScanResultWithinFinalizationWindow(result, {
            collectionDeadlineAt: scanDeadlineAt,
            bridgeDeadlineAt,
            storageCompletedAt: completedAt
          })) continue;
          await debugLog('background.sendToBoss', 'bridge_done', {
            type,
            opId,
            elapsedMs: Date.now() - started,
            result: summarizeBossOperationResult(result)
          });
          if (result && result.error === 'OP_BUSY') {
            if (scanDeadlineAt && deadlineReached(scanDeadlineAt)) break;
            try {
              await chrome.storage.local.set({
                [storageKey]: { status: 'pending', opType: type, at: Date.now(), note: 'ignore-op-busy' }
              });
            } catch (_) {}
            continue;
          }
          // 页面跳转中断：对发消息/开聊自动重试一次
          if (result && result.error === 'NAVIGATED' && type === MSG.SEND_TEXT && !payload.__navRetried) {
            if (isCancelled()) return await finishBridge(cancelledResult());
            await finishBridge(result);
            await forceInjectContent(tab.id);
            await sleep(350);
            if (isCancelled()) return cancelledResult();
            return await sendToBoss(type, { ...payload, __navRetried: true }, {
              retries,
              forceInject: true,
              tabId: tab.id,
              previewRunId
            });
          }
          return await finishBridge(result);
        }
        // Once collection time is over, only poll for a result that was
        // computed before the deadline.  Do not probe navigation or reinject
        // content during the transport grace window.
        if (scanDeadlineAt && deadlineReached(scanDeadlineAt)) continue;
        if (type === MSG.SCAN_JOBS && Date.now() >= navigationProbeAt) {
          navigationProbeAt = Date.now() + 700;
          try {
            const latest = await chrome.tabs.get(tab.id);
            if (scanDeadlineAt && deadlineReached(scanDeadlineAt)) break;
            const latestUrl = latest?.url || latest?.pendingUrl || '';
            let latestInstanceId = '';
            try {
              const pong = await chrome.tabs.sendMessage(tab.id, { type: MSG.PING, payload: {} });
              latestInstanceId = String(pong?.contentInstanceId || '');
            } catch (_) {}
            if (scanDeadlineAt && deadlineReached(scanDeadlineAt)) break;
            const instanceChanged = didContentDocumentChange({
              previousInstanceId: contentInstanceId,
              currentInstanceId: latestInstanceId,
              previousUrl: bridgeStartedUrl,
              currentUrl: latestUrl
            });
            if (instanceChanged) {
              const navigated = {
                ok: false,
                error: 'NAVIGATED',
                message: '页面已跳转，正在新页面继续扫描',
                fromHref: bridgeStartedUrl,
                href: latestUrl
              };
              await debugLog('background.sendToBoss', 'scan_navigation_detected', {
                type,
                opId,
                fromHref: bridgeStartedUrl,
                href: latestUrl,
                previousContentInstanceId: contentInstanceId,
                contentInstanceId: latestInstanceId
              }, 'info');
              return await finishBridge(navigated);
            }
          } catch (_) {}
        }
        // 超时前若仍 pending：content 被导航销毁时重注入并重发
        if (Date.now() > reinjectAt && longOps.includes(type)) {
          if (isCancelled()) return await finishBridge(cancelledResult());
          if (scanDeadlineAt && deadlineReached(scanDeadlineAt)) break;
          reinjectAt = Date.now() + 12000;
          try {
            const latest = await chrome.tabs.get(tab.id);
            if (scanDeadlineAt && deadlineReached(scanDeadlineAt)) break;
            if (!isBossUrl(latest?.url || '')) continue;

            let alive = false;
            let pong = null;
            try {
              pong = await chrome.tabs.sendMessage(tab.id, { type: MSG.PING, payload: {} });
              alive = Boolean(
                pong?.ok &&
                (BHT_RUNTIME_VERSION === 'unknown' || String(pong?.contentVersion || '') === BHT_RUNTIME_VERSION)
              );
            } catch (_) { alive = false; }
            if (scanDeadlineAt && deadlineReached(scanDeadlineAt)) break;

            // 其它长操作：仅当 content 已死时重注入并重发一次（content 侧 opId 幂等）
            if (!alive) {
              await debugLog('background.sendToBoss', 'content_missing_reinject', {
                type, opId, tabId: tab.id, url: latest?.url || ''
              }, 'warn');
              if (isCancelled()) return await finishBridge(cancelledResult());
              if (scanDeadlineAt && deadlineReached(scanDeadlineAt)) break;
              await forceInjectContent(tab.id, { deadlineAt: scanDeadlineAt });
              if (!await sleepWithinDeadline(280, scanDeadlineAt)) break;
              if (scanDeadlineAt && deadlineReached(scanDeadlineAt)) break;
              await fireOp();
            }
          } catch (_) {}
        }
      }
      if (scanDeadlineAt) {
        // SCAN_JOBS 的页面内计时器会在结果收尾预算结束时取消工作；此处不再
        // 用同一个 storage key 写 cancelled，避免覆盖刚写入的 done 结果。
        operations.delete(opId);
        scheduleBridgeStorageCleanup(storageKey);
        await debugLog('background.sendToBoss', 'scan_deadline', {
          type,
          opId,
          pageOperationTimeoutMs,
          bridgeTimeoutMs,
          elapsedMs: Date.now() - started
        });
        return await finishBridge(scanDeadlineResult(), { removeStorage: false });
      }
      const bridgeSettled = await cancelBridgeOperation({
        opId,
        tabId: tab.id,
        storageKey,
        reason: '操作结果通道超过统一预算，取消页面内旧操作'
      });
      await debugLog('background.sendToBoss', 'bridge_timeout', {
        type,
        opId,
        pageOperationTimeoutMs,
        bridgeTimeoutMs,
        elapsedMs: Date.now() - started
      }, 'error');
      return await finishBridge({
        ok: false,
        error: 'OP_BRIDGE_TIMEOUT',
        message: type === MSG.SCAN_JOBS
          ? '扫描页长时间没有返回结果，已停止该页操作并使用此前已收集的岗位'
          : '页面操作长时间没有返回结果，已安全停止；请确认页面状态后重试'
      }, { removeStorage: bridgeSettled });
    } catch (bridgeErr) {
      await debugLog('background.sendToBoss', 'bridge_failed', {
        type, opId: bridgeOpId, error: serializeError(bridgeErr)
      }, 'error');
      if (bridgeOpId) {
        const failedOperation = {
          opId: bridgeOpId,
          tabId: tab.id,
          storageKey: 'bht_op_' + bridgeOpId,
          reason: '存储桥失败，取消旧操作后切换备用通道'
        };
        if (type === MSG.SCAN_JOBS) {
          await requestBridgeCancellation(failedOperation);
          scheduleBridgeStorageCleanup(failedOperation.storageKey);
        } else {
          await cancelBridgeOperation(failedOperation);
        }
        operations.delete(bridgeOpId);
      }
      if (isCancelled()) return cancelledResult();
      if (scanDeadlineAt && deadlineReached(scanDeadlineAt)) return scanDeadlineResult();
      console.warn('storage bridge fail', bridgeErr);
      return {
        ok: false,
        error: 'OP_BRIDGE_FAIL',
        message: '页面操作通道不可用，已安全停止本次操作：' + String(bridgeErr?.message || bridgeErr)
      };
    }
  }

  try {
    if (isCancelled()) return cancelledResult();
    try {
      return await chrome.tabs.sendMessage(tab.id, { type, payload });
    } catch (err0) {
      const msg0 = String(err0?.message || err0 || "");
      if (retries > 0 && /message channel closed|Receiving end does not exist|asynchronous response|Could not establish|PORT_/i.test(msg0)) {
        await forceInjectContent(tab.id);
        await sleep(450);
        return sendToBoss(type, payload, {
          retries: retries - 1,
          forceInject: true,
          tabId: tab.id,
          previewRunId
        });
      }
      await forceInjectContent(tab.id);
      await sleep(200);
      return await chrome.tabs.sendMessage(tab.id, { type, payload });
    }
  } catch (err) {
    await debugLog('background.sendToBoss', 'direct_channel_exception', {
      type,
      tabId: tab?.id || null,
      error: serializeError(err)
    }, 'error');
    try {
      const latest = await chrome.tabs.get(tab.id);
      if (!isBossUrl(latest?.url || "")) {
        return {
          ok: false,
          error: "NOT_BOSS_URL",
          message: bossUrlGuardMessage(latest?.url || "")
        };
      }
      await forceInjectContent(tab.id);
      await sleep(250);
      return await chrome.tabs.sendMessage(tab.id, { type, payload });
    } catch (e2) {
      await debugLog('background.sendToBoss', 'content_inject_failed', {
        type,
        tabId: tab?.id || null,
        firstError: serializeError(err),
        retryError: serializeError(e2)
      }, 'error');
      return {
        ok: false,
        error: "CONTENT_INJECT_FAIL",
        message: String(e2?.message || err?.message || e2)
      };
    }
  }
}

async function assertBossContext(sender = null) {
  const tab = await getActiveBossTab({ allowInactiveBossTab: false, sender });
  if (!tab) {
    const senderTab = await tabFromSender(sender);
    const active = (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
    const fallback = senderTab || active;
    return {
      ok: false,
      error: "NO_BOSS_TAB",
      message: bossUrlGuardMessage(fallback?.url || ""),
      activeTab: fallback ? { id: fallback.id, url: fallback.url, title: fallback.title } : null
    };
  }
  return { ok: true, tab };
}

async function log(level, message, extra = {}) {
  const entry = await appendLog({ level, message, ...extra });
  await debugLog('background.log', 'runtime_log', { message, ...extra }, level);
  try {
    chrome.runtime.sendMessage({ type: MSG.LOG_EVENT, payload: entry }).catch(() => {});
  } catch (_) {}
  return entry;
}

async function publishTask(task) {
  const taskRunId = String(task?.execution?.taskRunId || '');
  const taskId = String(task?.id || '');
  if (!taskPublishMatchesRunner(taskId, taskRunId)) {
    await debugLog('background.task', 'stale_task_publish_rejected', {
      taskId: taskId || null,
      taskRunId,
      activeTaskRunId: runner.taskRunId,
      activeTaskId: runner.taskRunTaskId || null
    }, 'warn');
    return false;
  }
  return enqueueTaskWrite(async () => {
    // STOP 或新任务启动可能发生在排队期间；旧代次到这里必须完全失效。
    if (!taskPublishMatchesRunner(taskId, taskRunId)) {
      await debugLog('background.task', 'stale_task_publish_rejected_after_queue', {
        taskId: taskId || null,
        taskRunId,
        activeTaskRunId: runner.taskRunId,
        activeTaskId: runner.taskRunTaskId || null
      }, 'warn');
      return false;
    }
    // STOP 是不可逆终态：旧异步分支即使稍后返回，也不能把 storage 写回 running/paused。
    if (runner.abort && task?.status !== TASK_STATUS.STOPPED) {
      task.status = TASK_STATUS.STOPPED;
      task.updatedAt = Date.now();
      setTaskTerminalSignal(task, TASK_STATUS.STOPPED);
    }
    task.revision = Number(task.revision || 0) + 1;
    await saveTask(task);
    // saveTask 可能跨过 STOP_TASK 的异步边界；若停止在写入期间到达，
    // 再写一次终态，避免较慢的旧快照覆盖停止结果。
    if (runner.abort && task?.status !== TASK_STATUS.STOPPED) {
      task.status = TASK_STATUS.STOPPED;
      task.updatedAt = Date.now();
      setTaskTerminalSignal(task, TASK_STATUS.STOPPED);
      task.revision = Number(task.revision || 0) + 1;
      await saveTask(task);
    }
    // 新代次可能已被接纳；不再向面板广播旧快照，但后续写入仍按同一队列落盘。
    if (!taskPublishMatchesRunner(taskId, taskRunId)) {
      await debugLog('background.task', 'stale_task_publish_rejected_after_write', {
        taskId: taskId || null,
        taskRunId,
        activeTaskRunId: runner.taskRunId,
        activeTaskId: runner.taskRunTaskId || null
      }, 'warn');
      return false;
    }
    try {
      chrome.runtime.sendMessage({ type: MSG.TASK_EVENT, payload: task }).catch(() => {});
    } catch (_) {}
    return true;
  });
}

function operationAborted(result) {
  return runner.abort || result?.error === 'OP_CANCELLED';
}

function taskSummaryText(task, status) {
  const counters = taskCounterSnapshot(task);
  const action = status === TASK_STATUS.STOPPED ? '任务已停止' : '投递任务已完成';
  return `${action}：成功投递 ${counters.success} 份，跳过 ${counters.skipped}，失败 ${counters.failed}，共处理 ${counters.processed}`;
}

function setTaskTerminalSignal(task, status) {
  const type = status === TASK_STATUS.STOPPED ? 'TASK_STOPPED' : 'TASK_COMPLETED';
  const previous = task?.completionSignal?.type === type ? task.completionSignal : null;
  task.completionSignal = {
    type,
    status: 'confirmed',
    receiptId: previous?.receiptId || uid(status === TASK_STATUS.STOPPED ? 'task_stopped' : 'task_done'),
    taskId: task.id,
    counters: taskCounterSnapshot(task),
    completedAt: previous?.completedAt || Date.now()
  };
  return task.completionSignal;
}

function ensureItem(task, job) {
  let item = task.items.find((x) => x.jobId === job.jobId) ||
    task.items.find((x) => jobsShareMergeIdentity(x, job));
  if (item) {
    const itemId = String(item.jobId || '');
    const jobId = String(job.jobId || '');
    if ((!itemId || itemId.startsWith('name_') || itemId.startsWith('dom_')) &&
        jobId && !jobId.startsWith('name_') && !jobId.startsWith('dom_')) {
      item.jobId = job.jobId;
    }
    item.bossId = item.bossId || job.bossId;
    item.company = item.company || job.company;
    item.title = item.title || job.title;
    item.location = item.location || job.location || '';
    item.lid = item.lid || job.lid || '';
    item.securityId = item.securityId || job.securityId || '';
  }
  if (!item) {
    item = {
      jobId: job.jobId,
      bossId: job.bossId,
      company: job.company,
      title: job.title,
      location: job.location || '',
      lid: job.lid || '',
      securityId: job.securityId || '',
      state: 'NOT_STARTED',
      reasons: [],
      selected: true
    };
    task.items.push(item);
  }
  return item;
}

async function navigatePreviewToJobList(previewTab, scan = {}, previewRunId = '', deadlineAt = 0) {
  if (deadlineReached(deadlineAt)) return previewScanDeadlineResult();
  const targetHref = resolveBossJobListUrl({
    candidate: scan?.targetHref || scan?.listHref || '',
    currentUrl: previewTab?.url || ''
  });

  setPreviewPhase('navigating', previewRunId);
  await log('info', '当前不在职位列表页，正在自动跳转到职位列表…', {
    from: previewTab?.url || '',
    targetHref
  });
  if (deadlineReached(deadlineAt)) return previewScanDeadlineResult({ targetHref });

  try {
    await chrome.tabs.update(previewTab.id, { url: targetHref });
    if (deadlineReached(deadlineAt)) return previewScanDeadlineResult({ targetHref });
    const navigationWaitMs = remainingDeadlineMs(deadlineAt, OPERATION_TIMEOUTS.PREVIEW_LIST_NAV_MS);
    if (deadlineAt && navigationWaitMs <= 0) return previewScanDeadlineResult({ targetHref });
    const readyTab = await waitTabComplete(previewTab.id, navigationWaitMs, {
      shouldStop: () => !isPreviewRunActive(previewRunId) || deadlineReached(deadlineAt),
      requireComplete: true,
      deadlineAt
    });
    if (deadlineReached(deadlineAt)) return previewScanDeadlineResult({ targetHref });
    if (!readyTab || !isBossUrl(readyTab.url || readyTab.pendingUrl || '')) {
      return {
        ok: false,
        error: 'LIST_NAV_FAILED',
        message: '自动跳转职位列表失败，请手动打开 BOSS 职位推荐/搜索列表页后重试',
        targetHref
      };
    }
    await forceInjectContent(previewTab.id, { deadlineAt });
    if (!await sleepWithinDeadline(300, deadlineAt)) {
      return previewScanDeadlineResult({ targetHref });
    }
    if (deadlineReached(deadlineAt)) return previewScanDeadlineResult({ targetHref });
    return {
      ok: true,
      targetHref,
      tab: readyTab,
      navigation: {
        automatic: true,
        from: previewTab?.url || '',
        to: readyTab.url || targetHref,
        reason: 'NON_LIST_PAGE'
      }
    };
  } catch (error) {
    if (deadlineReached(deadlineAt)) return previewScanDeadlineResult({ targetHref });
    await debugLog('background.preview', 'list_navigation_failed', {
      tabId: previewTab?.id || null,
      targetHref,
      error: serializeError(error)
    }, 'error');
    return {
      ok: false,
      error: 'LIST_NAV_FAILED',
      message: '自动跳转职位列表失败，请手动打开 BOSS 职位推荐/搜索列表页后重试',
      targetHref
    };
  }
}

function isTaskRunCurrent(taskId, taskRunId) {
  return String(runner.taskRunId || '') === String(taskRunId || '') &&
    String(runner.taskRunTaskId || '') === String(taskId || '');
}

function taskMatchesStopRequest(task, taskId, taskRunId) {
  if (!task) return false;
  if (!taskId) return true;
  if (String(task.id || '') !== String(taskId)) return false;
  const storedRunId = String(task.execution?.taskRunId || '');
  return !taskRunId || !storedRunId || storedRunId === String(taskRunId);
}

async function restoreListTabAfterTriggerNavigation(task, tabId) {
  if (!tabId) return { ok: false, error: 'LIST_TAB_MISSING', message: '列表标签页不存在' };
  let before = null;
  try { before = await chrome.tabs.get(tabId); } catch (_) {}
  const fromHref = before?.url || before?.pendingUrl || '';
  if (isBossJobListUrl(fromHref)) return { ok: true, restored: false, href: fromHref };
  const targetHref = resolveBossJobListUrl({
    candidate: task?.listHref || '',
    currentUrl: fromHref
  });
  await log('warn', '[列表页] BOSS 在沟通成功后跳到聊天页，正在自动恢复职位列表…', {
    tabId,
    fromHref,
    targetHref
  });
  try {
    await chrome.tabs.update(tabId, { url: targetHref });
    const ready = await waitTabComplete(tabId, 45000);
    const href = ready?.url || ready?.pendingUrl || targetHref;
    if (!ready || !isBossJobListUrl(href)) {
      return {
        ok: false,
        error: 'LIST_RESTORE_FAILED',
        message: '沟通已创建，但职位列表自动恢复失败。请手动打开职位列表后继续',
        fromHref,
        targetHref,
        href
      };
    }
    await forceInjectContent(tabId);
    await sleep(300);
    await log('success', '[列表页] 职位列表已自动恢复，可继续处理下一岗位', {
      tabId,
      fromHref,
      href
    });
    return { ok: true, restored: true, fromHref, href };
  } catch (error) {
    return {
      ok: false,
      error: 'LIST_RESTORE_FAILED',
      message: '沟通已创建，但职位列表自动恢复失败：' + String(error?.message || error),
      fromHref,
      targetHref
    };
  }
}

async function scanPreviewJobs(payload, previewTab, previewRunId = '') {
  const scanPayload = {
    scroll: payload.scroll !== false,
    // 每批短暂滚动并返回 delta，后台持续合并；页面异常时最多只损失最后一批。
    continuous: payload.continuous === true,
    maxRounds: payload.maxRounds || 24,
    scrollWaitMs: payload.scrollWaitMs ?? 100,
    scanSessionId: payload.scanSessionId || uid('scan'),
    resetSession: payload.resetSession !== false,
    deltaOnly: true,
    deadlineAt: Math.max(0, Number(payload.deadlineAt || 0))
  };
  let navigation = null;
  setPreviewPhase('collecting', previewRunId);
  let scan = await sendToBoss(MSG.SCAN_JOBS, scanPayload, {
    tabId: previewTab?.id || null,
    previewRunId
  });

  if (!scan?.ok && scan?.error === 'NAVIGATED') {
    if (deadlineReached(scanPayload.deadlineAt)) {
      return { scan: previewScanDeadlineResult(), navigation, previewTab };
    }
    setPreviewPhase('waiting_navigation', previewRunId);
    await log('info', '页面正在返回职位列表，等待加载完成后继续扫描…');
    const navigationWaitMs = remainingDeadlineMs(
      scanPayload.deadlineAt,
      OPERATION_TIMEOUTS.PREVIEW_LIST_NAV_MS
    );
    if (scanPayload.deadlineAt && navigationWaitMs <= 0) {
      return { scan: previewScanDeadlineResult(), navigation, previewTab };
    }
    const readyTab = await waitTabComplete(previewTab.id, navigationWaitMs, {
      shouldStop: () => !isPreviewRunActive(previewRunId) || deadlineReached(scanPayload.deadlineAt),
      requireComplete: true,
      deadlineAt: scanPayload.deadlineAt
    });
    if (deadlineReached(scanPayload.deadlineAt)) {
      return { scan: previewScanDeadlineResult(), navigation, previewTab };
    }
    if (readyTab) {
      previewTab = readyTab;
      await forceInjectContent(previewTab.id, { deadlineAt: scanPayload.deadlineAt });
      if (!await sleepWithinDeadline(300, scanPayload.deadlineAt)) {
        return { scan: previewScanDeadlineResult(), navigation, previewTab };
      }
      if (deadlineReached(scanPayload.deadlineAt)) {
        return { scan: previewScanDeadlineResult(), navigation, previewTab };
      }
      setPreviewPhase('scanning_cards', previewRunId);
      scan = await sendToBoss(MSG.SCAN_JOBS, scanPayload, {
        tabId: previewTab.id,
        previewRunId
      });
      navigation = {
        automatic: true,
        from: '',
        to: readyTab.url || '',
        reason: 'SOFT_RETURN_RELOADED'
      };
    }
  }

  if (!scan?.ok && scan?.shouldNavigate === true) {
    if (deadlineReached(scanPayload.deadlineAt)) {
      return { scan: previewScanDeadlineResult(), navigation, previewTab };
    }
    const nav = await navigatePreviewToJobList(
      previewTab,
      scan,
      previewRunId,
      scanPayload.deadlineAt
    );
    if (!nav.ok) return { scan: nav, navigation };
    previewTab = nav.tab || previewTab;
    navigation = nav.navigation;
    if (deadlineReached(scanPayload.deadlineAt)) {
      return { scan: previewScanDeadlineResult(), navigation, previewTab };
    }
    setPreviewPhase('scanning_cards', previewRunId);
    scan = await sendToBoss(MSG.SCAN_JOBS, scanPayload, {
      tabId: previewTab.id,
      previewRunId
    });
  }

  if (!scan?.ok && navigation) {
    const currentHref = scan?.page?.href || previewTab?.url || '';
    if (scan?.shouldNavigate === true && /\/web\/user\/?(?:[?#]|$)|passport|\/login/i.test(currentHref)) {
      scan = {
        ...scan,
        error: 'LOGIN_REQUIRED',
        message: '已自动打开职位列表，但 BOSS 跳转到了登录页。请先登录后再扫描预览',
        shouldNavigate: false
      };
    } else if (scan?.error === 'LIST_NOT_FOUND' || scan?.shouldNavigate === true) {
      scan = {
        ...scan,
        error: 'LIST_NOT_FOUND',
        message: '已自动进入 BOSS 职位列表，但仍未找到岗位卡片。请确认已登录、当前筛选下有岗位，或刷新页面后重试',
        shouldNavigate: false
      };
    }
  }

  return { scan, navigation, previewTab };
}

function needsPreviewJD(rules) {
  return ['or', 'not'].some(key => rules?.enabled?.[key] !== false && rules?.[key]?.length > 0);
}

// 仅用同一 jobId 的详情正文判断 JD。正文不写入任务快照。
function applyPreviewJD(results, rules, enrichment) {
  const descriptions = new Map((enrichment?.descriptions || [])
    .filter(item => item.jobId && typeof item.description === 'string')
    .map(item => [item.jobId, item.description.trim()]));
  const attempted = new Set(enrichment?.attempted || []);
  let missing = 0;
  for (const row of results) {
    if (row.decision !== 'pass') continue;
    const { jobId, securityId, lid } = row.job;
    const jd = descriptions.get(jobId);
    if (!jd) {
      const unchecked = securityId && lid && enrichment?.halted && !attempted.has(jobId);
      const reason = unchecked ? REASON.FILTER_JD_UNCHECKED : REASON.FILTER_JD_UNAVAILABLE;
      row.reasonCodes = [reason];
      row.reasonTexts = [reasonText(reason)];
      missing++;
    } else {
      const match = evaluateJob({ jobId, jd }, { jd: rules });
      if (match.decision === 'pass') {
        row.passReasons.push('职位描述已核对');
        continue;
      }
      row.reasonCodes = match.reasonCodes;
      row.reasonTexts = match.reasonTexts;
    }
    row.decision = 'reject';
    row.selected = false;
    row.requiresActiveCheck = false;
    row.passReasons = [];
  }
  return missing;
}

function evaluatePreviewResults(jobs = [], config = {}, todayStats = {}) {
  const history = config.history || [];
  const idempotency = config.idempotency || {};
  const results = [];
  // 先做本地筛选与去重，再为候选岗位核对详情。
  const filters = { ...config.filters, jd: undefined };
  for (const job of jobs) {
    const filterRes = evaluateJob(
      job,
      filters,
      config.lists,
      config.settings,
      { deferUnknownActive: true }
    );
    let decision = filterRes.decision;
    let reasonCodes = filterRes.reasonCodes || [];
    let reasonTexts = filterRes.reasonTexts || [];
    let passReasons = filterRes.passReasons || [];
    let requiresActiveCheck = filterRes.requiresActiveCheck === true;
    if (decision === 'pass') {
      const dedup = checkDedup(job, {
        settings: config.settings,
        history,
        todayStats,
        taskItemKeys: new Set(),
        idempotency
      });
      if (!dedup.ok) {
        decision = 'reject';
        reasonCodes = dedup.reasonCodes;
        reasonTexts = dedup.reasonTexts;
        passReasons = [];
        requiresActiveCheck = false;
      }
    }
    results.push({
      job,
      decision,
      reasonCodes,
      reasonTexts,
      passReasons,
      requiresActiveCheck: decision === 'pass' && requiresActiveCheck,
      selected: decision === 'pass'
    });
  }
  return results;
}

function applyPreviewActivityEnrichment(results = [], activities = [], activeWithin = [], excludeHunter = true) {
  const byJobId = new Map(
    (activities || [])
      .filter((item) => item?.jobId)
      .map((item) => [String(item.jobId), item])
  );
  let resolved = 0;
  let rejected = 0;
  for (const row of results || []) {
    if (row?.decision !== 'pass' || row?.requiresActiveCheck !== true) continue;
    const activity = byJobId.get(String(row.job?.jobId || ''));
    const activeText = String(activity?.activeText || '').trim();
    const goldHunter = activity?.goldHunter === true || row.job?.goldHunter === true;
    const hrTitle = activity?.hrTitle || row.job?.hrTitle || '';
    if (!activeText && !goldHunter) continue;
    row.job = {
      ...(row.job || {}),
      activeText,
      online: activity?.bossOnline === true,
      goldHunter: activity?.goldHunter === true || row.job?.goldHunter === true,
      hrTitle: activity?.hrTitle || row.job?.hrTitle || '',
      bossId: activity?.bossId || row.job?.bossId || '',
      hrName: activity?.bossName || row.job?.hrName || ''
    };
    row.requiresActiveCheck = false;
    resolved += 1;
    if (excludeHunter && looksHunter(row.job)) {
      row.decision = 'reject';
      row.selected = false;
      row.reasonCodes = [REASON.FILTER_HUNTER];
      row.reasonTexts = [reasonText(REASON.FILTER_HUNTER)];
      rejected += 1;
    } else if (matchActive(activeText, activeWithin)) {
      row.passReasons = [...(row.passReasons || []), `HR 活跃：${activeText}`];
    } else {
      row.decision = 'reject';
      row.selected = false;
      row.reasonCodes = [REASON.FILTER_ACTIVE];
      row.reasonTexts = [reasonText(REASON.FILTER_ACTIVE, activeText)];
      rejected += 1;
    }
  }
  return { resolved, rejected };
}

function finalizePreviewActivityDecisions(results = [], activeWithin = [], logFn = null) {
  // 预览用「列表接口网络元数据」核对 HR 活跃度：不点卡片、不拉详情，
  // 与「左侧职位页保持原样」原则一致（列表 API 已被 page-network-hook 捕获，
  // activeText/在线状态已存在于 job 上）。
  // 无网络证据的岗位保留 defer（requiresActiveCheck），投递时还会核对一次。
  const selected = normalizeActiveWithin(activeWithin);
  let resolved = 0;
  let rejected = 0;
  let unknown = 0;
  for (const row of results || []) {
    if (row?.decision !== 'pass' || row?.requiresActiveCheck !== true) continue;
    const activeText = String(row.job?.activeText || '').trim();
    if (!activeText) {
      unknown += 1;
      continue;
    }
    row.job = { ...(row.job || {}), activeText };
    row.requiresActiveCheck = false;
    if (selected.length && !matchActive(activeText, selected)) {
      row.decision = 'reject';
      row.selected = false;
      row.reasonCodes = [REASON.FILTER_ACTIVE];
      row.reasonTexts = [reasonText(REASON.FILTER_ACTIVE, activeText)];
      rejected += 1;
    } else {
      row.passReasons = [...(row.passReasons || []), `HR 活跃：${activeText}`];
      resolved += 1;
    }
  }
  if (logFn && (resolved || rejected || unknown)) {
    logFn(`[预览] HR 活跃度核对（列表接口元数据，不点卡片）：通过 ${resolved} · 不满足 ${rejected} · 未知保留 ${unknown}（投递时再核对）`);
  }
  return { resolved, rejected, unknown };
}

function mergePreviewJobBatch(target, jobs = []) {
  for (const job of jobs || []) {
    const key = String(job?.jobId || `${normalizeMatchText(job?.title || '')}|${normalizeMatchText(job?.company || '')}`);
    if (!key) continue;
    const previous = target.get(key);
    target.set(key, { ...(previous || {}), ...(job || {}) });
  }
  return target.size;
}


async function runPreview(payload = {}, previewTab = null, previewRunId = runner.previewRunId) {
  const isActive = () => isPreviewRunActive(previewRunId);
  const cancelled = () => previewCancelledResult();
  if (!isActive()) return cancelled();
  await log('info', '开始扫描预览…');
  if (!isActive()) return cancelled();
  const config = await getAllConfig();
  if (!isActive()) return cancelled();
  runner.previewPreviousTask = cloneTaskSnapshot(config.task);
  const continuingScan = Boolean(payload.continueScanSessionId);
  const scanSessionId = String(payload.continueScanSessionId || uid('scan'));
  const requestedMaxScanMs = Number(payload.maxScanMs);
  const maxElapsedMs = Number.isFinite(requestedMaxScanMs) && requestedMaxScanMs > 0
    ? Math.max(1000, Math.min(OPERATION_TIMEOUTS.PREVIEW_SCROLL_MS, requestedMaxScanMs))
    : OPERATION_TIMEOUTS.PREVIEW_SCROLL_MS;
  const previewStartedAt = runner.previewStartedAt || Date.now();
  const sourcePreviewTab = previewTab || await getActiveBossTab({ allowInactiveBossTab: false });
  if (!sourcePreviewTab?.id) {
    return { ok: false, error: 'LIST_TAB_NOT_FOUND', message: '请先打开当前要扫描的 BOSS 职位列表页' };
  }
  previewTab = sourcePreviewTab;
  let initialSourceContext = null;
  if (payload.captureSourceContext !== false) {
    const sourceCapture = await sendToBoss(
      MSG.GET_JOB_SOURCE_CONTEXT,
      { refreshExpectations: true },
      { tabId: sourcePreviewTab.id, forceInject: true, previewRunId }
    ).catch(() => null);
    if (sourceCapture?.ok && sourceCapture.context) {
      initialSourceContext = sourceCapture.context;
      await debugLog('background.preview', 'source_context_captured', {
        sourceType: initialSourceContext.sourceType,
        expectationKey: initialSourceContext.expectationKey || '',
        expectationLabel: initialSourceContext.expectationLabel || '',
        filterSignature: initialSourceContext.filterSignature || null
      });
    } else {
      await log('warn', '[扫描] 未能完整记录 BOSS 求职期望来源；本轮仍可预览，但刷新并继续不可用');
    }
  }
  {
    // BOSS 的求职期望和部分筛选只存在当前 SPA 状态中。
    // 直接滚动当前职位页，才能保证扫描的就是用户看到的这批岗位。
    const scanStartedAt = Date.now();
    runner.previewScanStartedAt = scanStartedAt;
    runner.previewScanFinishedAt = 0;
    setPreviewPhase('collecting', previewRunId);
    const previewDeadlineAt = scanStartedAt + maxElapsedMs;
    // 预留固定结果收尾预算；采集到点即停，整个扫描结果通道仍受 60 秒上限约束。
    const deadlineAt = Math.max(
      scanStartedAt + 1000,
      previewDeadlineAt - OPERATION_TIMEOUTS.PREVIEW_RESULT_GRACE_MS
    );
    await log('info', '[扫描] 正在当前职位页向下加载岗位，现有求职期望和筛选保持不变', {
      tabId: sourcePreviewTab.id,
      url: sourcePreviewTab.url || sourcePreviewTab.pendingUrl || ''
    });
    if (!isActive()) return cancelled();
    const scanResult = await scanPreviewJobs({
      ...payload,
      scanSessionId,
      resetSession: !continuingScan,
      deltaOnly: continuingScan,
      deadlineAt,
      continuous: true,
      maxRounds: Math.max(64, Math.min(512, Number(payload.maxRounds || 512))),
      scrollWaitMs: payload.scrollWaitMs ?? 100
    }, previewTab, previewRunId);
    if (!isActive()) return cancelled();
    let scan = scanResult.scan;
    previewTab = scanResult.previewTab || previewTab;
    const previewNavigation = scanResult.navigation || null;
    let continuationError = '';
    let scanBatches = 1;
    const collectedJobs = new Map();
    mergePreviewJobBatch(collectedJobs, scan?.jobs || []);
    const scanDeadlinePartial = Boolean(
      scan?.error === 'OP_DEADLINE_EXCEEDED' ||
      scan?.scanMeta?.timedOut === true
    );
    if (!scan?.ok && !(scanDeadlinePartial && collectedJobs.size)) {
      await log('error', scan?.message || '扫描失败', { error: scan?.error });
      return { ok: false, ...scan, navigation: previewNavigation };
    }
    if (scanDeadlinePartial) {
      scan = {
        ...(scan || {}),
        scanMeta: { ...(scan?.scanMeta || {}), timedOut: true }
      };
    }
    setPreviewProgress(collectedJobs.size, 0, previewRunId);

    // 滚动阶段只采集和去重；确认到底或到达统一截止时间后，才执行一次筛选。
    while (scan?.scanMeta?.reachedEnd !== true && scan?.scanMeta?.timedOut !== true && Date.now() < deadlineAt) {
      if (!isActive()) {
        return cancelled();
      }
      setPreviewPhase('collecting', previewRunId);
      await debugLog('background.preview', 'collection_progress', {
        collected: collectedJobs.size,
        scanSessionId,
        elapsedMs: Date.now() - scanStartedAt,
        scanBatches,
        scanMeta: scan.scanMeta || null
      });
      const more = await sendToBoss(MSG.SCAN_JOBS, {
        scroll: true,
        continuous: true,
        maxRounds: Math.max(64, Math.min(512, Number(payload.batchRounds || 512))),
        scrollWaitMs: payload.scrollWaitMs ?? 100,
        scanSessionId,
        resetSession: false,
        deltaOnly: true,
        deadlineAt
      }, { tabId: previewTab?.id || null, previewRunId });
      if (!isActive()) return cancelled();
      if (operationAborted(more)) {
        mergePreviewJobBatch(collectedJobs, more?.jobs || []);
        if (collectedJobs.size) {
          scan = {
            ...scan,
            ...(more || {}),
            scanMeta: { ...(scan.scanMeta || {}), ...(more?.scanMeta || {}), timedOut: true }
          };
          break;
        }
        return { ok: false, error: 'OP_CANCELLED', message: '已取消本次扫描预览' };
      }
      mergePreviewJobBatch(collectedJobs, more?.jobs || []);
      if (!more?.ok) {
        const deadlineReached = Date.now() >= deadlineAt || more?.error === 'OP_DEADLINE_EXCEEDED';
        if (deadlineReached) {
          scan = {
            ...scan,
            ...(more || {}),
            scanMeta: { ...(scan.scanMeta || {}), ...(more?.scanMeta || {}), timedOut: true }
          };
        } else {
          continuationError = more?.message || more?.error || '继续滚动扫描失败';
          await log('warn', '继续滚动扫描未完成，将使用当前已加载岗位：' + continuationError, {
            error: more?.error || '',
            scanSessionId
          });
        }
        break;
      }
      scanBatches += 1;
      scan = {
        ...scan,
        ...more,
        listHref: more.listHref || scan.listHref,
        listExpectLabel: more.listExpectLabel || scan.listExpectLabel
      };
      setPreviewProgress(collectedJobs.size, 0, previewRunId);
    }

    if (!isActive()) return cancelled();
    let finalSourceContext = initialSourceContext;
    if (payload.captureSourceContext !== false) {
      const sourceAfterScan = await sendToBoss(
        MSG.GET_JOB_SOURCE_CONTEXT,
        { refreshExpectations: false },
        { tabId: sourcePreviewTab?.id || previewTab?.id || null, forceInject: true, previewRunId }
      ).catch(() => null);
      if (sourceAfterScan?.ok && sourceAfterScan.context) {
        finalSourceContext = sourceAfterScan.context;
        if (isRefreshableJobSourceContext(initialSourceContext) && !sameJobSourceContext(initialSourceContext, finalSourceContext)) {
          await log('warn', '[扫描] 扫描期间求职期望发生变化，已取消本轮结果，避免混入不同来源岗位', {
            before: initialSourceContext,
            after: finalSourceContext
          });
          return { ok: false, error: 'JOB_SOURCE_CHANGED_DURING_SCAN', message: '扫描期间求职期望发生变化，请恢复后重新扫描' };
        }
      }
    }
    const collectionResultReceivedAt = Date.now();
    const collectionFinishedAt = Number(scan.scanMeta?.collectionFinishedAt || 0) ||
      Math.min(collectionResultReceivedAt, deadlineAt);
    // 扫描结束回顶：投递从队列开头开始，把职位列表滚回顶部方便用户直接核对队首岗位
    await sendToBoss(MSG.SCROLL_LIST_TOP, {}, {
      tabId: sourcePreviewTab?.id || previewTab?.id || null,
      previewRunId
    }).catch(() => {});
    setPreviewPhase('filtering', previewRunId);
    const todayStats = await getTodayStats();
    if (!isActive()) return cancelled();
    const results = evaluatePreviewResults(Array.from(collectedJobs.values()), config, todayStats);
    let missingJD = 0;
    const includeJD = needsPreviewJD(config.filters?.jd);
    // JD 与 HR 活跃度共用一次详情请求和限频额度，不点卡片、不离开列表页。
    // 让「预览通过」≈「投递会投」，避免队列尾部混入大量的「投递时才被判跳过」岗位。
    // 网络元数据（job.activeText）直接过滤；缺失的逐岗抓取 detail API（限时，熔断 429/403）。
    {
      const pending = results.filter(row => row.decision === 'pass' && (includeJD || row.requiresActiveCheck));
      if (pending.length && isActive()) {
        const enrich = await sendToBoss(
          MSG.ENRICH_JOB_ACTIVITY,
          {
            includeJD,
            jobs: includeJD ? pending.map(({ job, requiresActiveCheck }) => ({
              jobId: job.jobId, securityId: job.securityId, lid: job.lid, bossId: job.bossId, requiresActiveCheck
            })) : pending.slice(0, 80).map((r) => r.job),
            deadlineAt: Date.now() + 60000
          },
          { tabId: sourcePreviewTab?.id || previewTab?.id || null, previewRunId }
        ).catch(() => null);
        if (!isActive()) return cancelled();
        if (includeJD) missingJD = applyPreviewJD(results, config.filters.jd, enrich);
        const activities = Array.isArray(enrich?.activities) ? enrich.activities : [];
        if (activities.length) {
          applyPreviewActivityEnrichment(results, activities, config.filters?.activeWithin || []);
          await log('info', `[预览] 岗位详情核对（列表接口 detail API，不点卡片）：本次接口返回 ${activities.length} 岗，候选 ${pending.length} 岗`, { previewRunId });
        }
        if (enrich?.halted) {
          await log('warn', `[预览] 岗位详情核对提前停止（${enrich.haltError || '未知原因'}），未核对的 JD 不入队，未知 HR 活跃度留待投递时核对`, { previewRunId });
        }
      }
    }
    const activityMeta = {
      requested: 0,
      eligible: 0,
      checked: 0,
      resolved: 0,
      rejected: 0,
      halted: false,
      haltError: '',
      deferredToDelivery: 0
    };
    finalizePreviewActivityDecisions(results, config.filters?.activeWithin || [], (msg) =>
      log('info', msg).catch(() => {})
    );
    activityMeta.deferredToDelivery = results.filter((row) => row.decision === 'pass' && row.requiresActiveCheck === true).length;
    const summary = summarizePreview(results);
    setPreviewProgress(summary.scanned, summary.pass, previewRunId);
    const previewListHref = scan.listHref || '';
    const previewListExpect = scan.listExpectLabel || scan.expectLabel || '';
    const passRate = summary.scanned ? summary.pass / summary.scanned : 0;
    const warnings = [];
    if (summary.scanned >= 10 && passRate > 0.8) warnings.push('通过率超过 80%，请检查筛选是否过宽');
    if (missingJD) warnings.push(`${missingJD} 岗未取得完整职位描述，未入队。每次最多新查 12 岗，可在当前页面再次预览复用近期详情`);
    if (!missingJD && summary.scanned >= 10 && passRate < 0.05) warnings.push('通过率低于 5%，请检查筛选是否过严');
    const { reachedEnd, timedOut } = normalizePreviewScanTerminalState({
      reachedEnd: scan.scanMeta?.reachedEnd === true,
      timedOut: scan.scanMeta?.timedOut === true,
      deadlineAt
    });
    const stop = resolvePreviewScanStop({
      reachedEnd,
      timedOut,
      deadlineAt,
      batchError: continuationError,
      maxElapsedMs
    });
    if (stop.reason === PREVIEW_SCAN_STOP.TIMEOUT) {
      await debugLog('background.preview', 'collection_deadline', {
        scanSessionId,
        collected: collectedJobs.size,
        elapsedMs: collectionFinishedAt - scanStartedAt,
        maxElapsedMs
      });
    }
    if (stop.reason === PREVIEW_SCAN_STOP.BATCH_ERROR) warnings.push('继续加载异常：' + continuationError);
    // 面板上的扫描计时覆盖完整流程：滚动采集、筛选以及 HR 活跃度核对。
    // collectionFinishedAt / scrollElapsedMs 只用于诊断滚动阶段，不应让 UI
    // 在进入 filtering 后提前停止计时。
    const previewFinishedAt = Date.now();
    runner.previewScanFinishedAt = previewFinishedAt;
    const scanMeta = {
      ...(scan.scanMeta || {}),
      uniqueCount: collectedJobs.size,
      reachedEnd,
      timedOut,
      sourceContextPreserved: true,
      sourceContext: finalSourceContext,
      scanTabId: sourcePreviewTab.id,
      stopReason: stop.reason,
      stopMessage: stop.message,
      elapsedMs: previewFinishedAt - previewStartedAt,
      scrollElapsedMs: collectionFinishedAt - scanStartedAt,
      collectionFinishedAt,
      collectionResultReceivedAt,
      previewDeadlineAt,
      maxElapsedMs,
      scanBatches,
      activity: activityMeta,
      passRate
    };

    const task = {
    id: uid('task'),
    status: TASK_STATUS.AWAITING_CONFIRM,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    summary,
    warnings,
    results,
    items: results.map((r) => ({
      jobId: r.job.jobId,
      bossId: r.job.bossId,
      company: r.job.company,
      title: r.job.title,
      location: r.job.location || '',
      lid: r.job.lid || '',
      securityId: r.job.securityId || '',
      state: r.decision === 'pass' ? 'NOT_STARTED' : 'SKIPPED',
      reasons: r.reasonTexts,
      selected: r.selected,
      decision: r.decision
    })),
    testedJobIds: [],
    counters: { processed: 0, success: 0, skipped: 0, failed: 0 },
    currentJobId: null,
    consecutiveFails: 0,
    execution: {
      listTabId: sourcePreviewTab?.id || previewTab?.id || null,
      listWindowId: sourcePreviewTab?.windowId || previewTab?.windowId || null
    },
    previewNavigation,
    scanMeta
  };

  
    // Keep the complete source URL when it is available.  On search pages BOSS
    // may expose a shortened SPA URL (city + keyword) even though the active
    // experience/degree filters are carried by the request and source context.
    // The source context is the stronger snapshot for later list validation.
    task.listHref = finalSourceContext?.listHref || previewListHref || '';
  if (previewListExpect) {
    task.listExpectLabel = previewListExpect;
  }
  task.sourceContext = finalSourceContext;
  task.queue = (task.results || [])
    .filter((r) => r.selected !== false && r.decision === 'pass')
    .map((r, idx) => ({
      index: idx,
      jobId: r.job?.jobId,
      title: r.job?.title,
      company: r.job?.company,
      location: r.job?.location || '',
      lid: r.job?.lid || '',
      href: r.job?.href || '',
      securityId: r.job?.securityId || '',
      status: 'pending'
    }));
  task.queueCursor = 0;
  await log('info', '预览队列已建立：' + task.queue.length + ' 个待投');
    if (!isActive()) return cancelled();
    const published = await publishPreviewTask(task, previewRunId, runner.previewPreviousTask, {
      deferPublish: payload.deferPublish === true ||
        (payload.targetMode === true && runner.targetLoop === true)
    });
    if (!published) return cancelled();

  // highlight
  if (!isActive()) return cancelled();
  const map = {};
  for (const r of results) map[r.job.jobId] = { decision: r.decision };
  await sendToBoss(MSG.HIGHLIGHT_JOBS, { map }, {
    tabId: sourcePreviewTab?.id || previewTab?.id || null,
    previewRunId
  });
  if (!isActive()) return cancelled();

  await log('success', `预览完成：扫描 ${summary.scanned}，通过 ${summary.pass}，排除 ${summary.reject}`, {
    scanMeta
  });
  return { ok: true, task, summary, warnings, scanMeta, navigation: previewNavigation };
  }
}

function isRefreshableJobSourceContext(context = {}) {
  return context?.sourceType === JOB_SOURCE_TYPES.RECOMMEND ||
    (context?.sourceType === JOB_SOURCE_TYPES.EXPECTATION && Boolean(String(context?.expectationKey || '').trim())) ||
    (context?.sourceType === JOB_SOURCE_TYPES.SEARCH && Boolean(String(context?.searchKey || '').trim()));
}

function normalizeSearchSourceIdentity(href = '') {
  try {
    const parsed = new URL(String(href || ''), 'https://www.zhipin.com');
    const ignored = new Set([
      '_', '_security_check', 'ka', 'page', 'pageSize', 'from', 'timestamp', 't',
      'jobType', 'salary', 'experience', 'degree', 'industry', 'scale'
    ]);
    const params = [];
    for (const [key, value] of parsed.searchParams) {
      if (ignored.has(key)) continue;
      params.push(`${key}=${value}`);
    }
    return `${parsed.pathname}?${params.sort().join('&')}`;
  } catch (_) {
    return String(href || '').split('#')[0];
  }
}

// A terminal target run is historical. When the user clicks “批量投递” again
// in target mode, start a fresh run with a new task id and zeroed counters.
// Keep per-job terminal states and the saved source so the next run starts at
// the remaining jobs. Global idempotency remains the final duplicate guard.
function createFreshTargetTask(previousTask) {
  const snapshot = cloneTaskSnapshot(previousTask) || {};
  const now = Date.now();
  const doneIds = collectDoneJobIds(snapshot.items, snapshot.queue, snapshot.testedJobIds);
  const results = (snapshot.results || []).map((row) => ({
    ...row,
    selected: row?.decision === 'pass' && !doneIds.has(String(row?.job?.jobId || ''))
  }));
  const previousQueue = new Map((snapshot.queue || []).map((entry) => [String(entry?.jobId || ''), entry]));
  const queue = buildDeliveryQueue(results, { selectedOnly: false }).map((entry, index) => {
    const old = previousQueue.get(String(entry.jobId || ''));
    if (old && ['done', 'skipped', 'failed'].includes(old.status)) {
      return { ...entry, index, status: old.status, outcome: old.outcome, finishedAt: old.finishedAt };
    }
    if (doneIds.has(String(entry.jobId || ''))) return { ...entry, index, status: 'done' };
    return { ...entry, index, status: 'pending' };
  });
  const execution = { ...(snapshot.execution || {}), taskRunId: '' };
  delete execution.workerTabId;
  delete execution.phase;
  delete execution.jobsSinceMessageRefresh;
  return {
    ...snapshot,
    listHref: snapshot.sourceContext?.listHref || snapshot.listHref || '',
    id: uid('task'),
    status: TASK_STATUS.AWAITING_CONFIRM,
    createdAt: now,
    updatedAt: now,
    revision: 0,
    counters: { processed: 0, success: 0, skipped: 0, failed: 0 },
    results,
    items: Array.isArray(snapshot.items) ? snapshot.items : [],
    queue,
    queueCursor: 0,
    currentJobId: null,
    nextJobId: null,
    completionSignal: null,
    pauseReason: '',
    pauseSource: '',
    awaitingUserRetry: false,
    uiErrorDismissed: true,
    retryCurrent: false,
    errorKey: '',
    lastErrorDetail: '',
    consecutiveFails: 0,
    testDelivery: false,
    testJobId: null,
    targetMode: false,
    targetCount: 0,
    targetNoNewRetryLimit: 0,
    targetNoNewRounds: 0,
    targetRefreshCount: 0,
    targetLastError: '',
    targetStartedAt: 0,
    refreshHistory: [],
    refreshCount: 0,
    testedJobIds: [],
    execution
  };
}

function mergeRefreshedTask(previousTask, freshTask, refreshMeta = {}) {
  const previousResults = Array.isArray(previousTask?.results) ? previousTask.results : [];
  const freshResults = Array.isArray(freshTask?.results) ? freshTask.results : [];
  const freshNewResults = freshResults.filter((row) => !previousResults.some((previous) =>
    jobsShareMergeIdentity(previous?.job || previous || {}, row?.job || row || {})
  ));
  const mergedResults = mergeTaskResults(previousResults, freshResults);
  const previousItems = Array.isArray(previousTask?.items) ? previousTask.items : [];
  const allFreshItems = Array.isArray(freshTask?.items) ? freshTask.items : [];
  const freshItems = allFreshItems
    .filter((item) => !previousItems.some((previous) => jobsShareMergeIdentity(previous, item)));
  const items = previousItems.map((previous) => {
    const fresh = allFreshItems.find((item) => jobsShareMergeIdentity(previous, item));
    if (!fresh) return previous;
    return {
      ...previous,
      ...fresh,
      jobId: !previous.jobId || String(previous.jobId || '').startsWith('name_') || String(previous.jobId || '').startsWith('dom_')
        ? (fresh.jobId || previous.jobId)
        : previous.jobId,
      state: previous.state || fresh.state,
      reasons: previous.reasons || fresh.reasons,
      receipts: previous.receipts || fresh.receipts
    };
  });
  const doneIds = collectDoneJobIds(
    previousItems,
    previousTask?.queue || [],
    previousTask?.testedJobIds || []
  );
  const rebuiltQueue = rebuildDeliveryQueue(
    mergedResults.results,
    previousTask?.queue || [],
    Array.from(doneIds)
  );
  // results/items 保留完整历史，用于去重、累计成功数和展示统计；但刷新后的
  // 当前投递队列只保留可运行岗位。这样上一批已经 done/skipped/failed 的岗位
  // 不会再次占据新批次的队列序号，新的批次从第 1 个待投岗位开始。
  const queue = rebuiltQueue
    .filter((item) => item.status === 'pending')
    .map((item, index) => ({ ...item, index }));
  const queueCursor = 0;
  const previousRefreshes = Array.isArray(previousTask?.refreshHistory)
    ? previousTask.refreshHistory
    : [];
  const refreshRecord = {
    at: Date.now(),
    sourceType: refreshMeta.sourceType || freshTask?.sourceContext?.sourceType || '',
    expectationLabel: refreshMeta.expectationLabel || freshTask?.sourceContext?.expectationLabel || '',
    scanned: Number(freshTask?.summary?.scanned || 0),
    added: freshNewResults.length,
    duplicates: Math.max(0, freshResults.length - freshNewResults.length),
    total: mergedResults.results.length
  };
  const previousExecution = previousTask?.execution || {};
  const freshExecution = freshTask?.execution || {};
  const task = {
    ...freshTask,
    ...previousTask,
    status: TASK_STATUS.AWAITING_CONFIRM,
    updatedAt: Date.now(),
    summary: summarizePreview(mergedResults.results),
    warnings: Array.from(new Set([
      ...(previousTask?.warnings || []),
      ...(freshTask?.warnings || [])
    ].filter(Boolean))),
    results: mergedResults.results,
    items: [...items, ...freshItems.filter((item) =>
      !previousItems.some((previous) => jobsShareMergeIdentity(previous, item))
    )],
    queue,
    queueCursor,
    sourceContext: freshTask?.sourceContext || previousTask?.sourceContext || null,
    listHref: freshTask?.listHref || previousTask?.listHref || '',
    listExpectLabel: freshTask?.listExpectLabel || previousTask?.listExpectLabel || '',
    execution: {
      // A refresh candidate only knows about the list tab. Keep the existing
      // message/split workspace so a checkpoint retry reuses the same chat
      // tab instead of silently creating a second one.
      ...previousExecution,
      ...freshExecution,
      ...(previousExecution.messageTabId
        ? { messageTabId: previousExecution.messageTabId }
        : {}),
      ...(previousExecution.messageWindowId
        ? { messageWindowId: previousExecution.messageWindowId }
        : {}),
      ...(previousTask?.execution?.taskRunId
        ? { taskRunId: previousTask.execution.taskRunId }
        : {})
    },
    previewNavigation: freshTask?.previewNavigation || null,
    scanMeta: {
      ...(freshTask?.scanMeta || {}),
      refreshCount: previousRefreshes.length + 1,
      previousUniqueCount: previousResults.length,
      newUniqueCount: freshNewResults.length,
      totalUniqueCount: mergedResults.results.length,
      duplicateCount: Math.max(0, freshResults.length - freshNewResults.length),
      sourceContextPreserved: true
    },
    refreshHistory: [...previousRefreshes, refreshRecord].slice(-30),
    testedJobIds: Array.from(new Set([
      ...(previousTask?.testedJobIds || []).map(String),
      ...(freshTask?.testedJobIds || []).map(String)
    ])),
    counters: { ...(previousTask?.counters || freshTask?.counters || {}) },
    currentJobId: null,
    nextJobId: null,
    completionSignal: null,
    pauseReason: '',
    pauseSource: '',
    awaitingUserRetry: false,
    uiErrorDismissed: true,
    retryCurrent: false,
    errorKey: '',
    lastErrorDetail: '',
    consecutiveFails: 0,
    testDelivery: false,
    testJobId: null,
    refreshCount: previousRefreshes.length + 1
  };
  return { task, added: freshNewResults.length, duplicates: refreshRecord.duplicates };
}

async function refreshAndContinue(payload = {}, sourceTab, previewRunId = '') {
  if (!sourceTab?.id) return { ok: false, error: 'LIST_TAB_NOT_FOUND', message: '未找到当前 BOSS 职位列表页' };
  const all = await getAllConfig();
  const previousTask = cloneTaskSnapshot(all.task);
  if (!previousTask) return { ok: false, error: 'NO_TASK', message: '请先完成一次扫描预览' };
  if (![TASK_STATUS.COMPLETED, TASK_STATUS.STOPPED].includes(previousTask.status)) {
    return { ok: false, error: 'TASK_NOT_FINISHED', message: '请先完成或停止当前投递任务，再刷新并继续' };
  }
  if (!isRefreshableJobSourceContext(previousTask.sourceContext)) {
    return { ok: false, error: 'JOB_SOURCE_NOT_RESTORABLE', message: '这批预览没有记录可恢复的岗位列表来源（推荐、求职期望或搜索列表），请重新扫描后再使用' };
  }
  const tabOpt = { tabId: sourceTab.id, forceInject: true, previewRunId };
  // “刷新并继续”恢复的是已完成任务的快照。BOSS 刷新时可能先把当前页
  // 临时切回“推荐”，因此刷新前的页面状态只能用于诊断，不能作为拦截条件。
  const before = await sendToBoss(MSG.GET_JOB_SOURCE_CONTEXT, { refreshExpectations: true }, tabOpt).catch(() => null);
  const continuation = payload.targetMode === true && before?.ok
    ? resolveTargetSearchContinuation(previousTask, before.context, sourceTab.id)
    : null;
  const sourceChangedBeforeRefresh = Boolean(
    before?.context && !sameJobSourceContext(previousTask.sourceContext, before.context)
  );
  const filtersChangedBeforeRefresh = Boolean(
    before?.context && !sameFilterSignature(previousTask.sourceContext.filterSignature, before.context.filterSignature)
  );
  await log('info', '[刷新并继续] 将以已保存任务快照恢复求职期望和普通筛选', {
    before: before?.context || null,
    sourceChangedBeforeRefresh,
    filtersChangedBeforeRefresh
  });

  setPreviewPhase('restoring_source', previewRunId);
  await log('info', '[刷新并继续] 正在刷新职位列表并恢复原求职期望', {
    tabId: sourceTab.id,
    sourceType: previousTask.sourceContext.sourceType,
    expectationLabel: previousTask.sourceContext.expectationLabel || '推荐'
  });
  try {
    let readyTab = sourceTab;
    if (continuation) {
      await log('info', '[目标模式] 搜索列表尚未扫描到底，继续加载未扫描岗位', {
        tabId: sourceTab.id,
        scrollTop: continuation.scrollTop,
        scanSessionId: continuation.scanSessionId
      });
    } else {
      // 搜索页的关键词、城市等来自原 URL；外部切换来源后也必须先恢复该 URL。
      const expectedHref = previousTask.sourceContext?.listHref || previousTask.listHref;
      if (previousTask.sourceContext.sourceType === JOB_SOURCE_TYPES.SEARCH &&
          !sameJobListUrl(sourceTab.url || sourceTab.pendingUrl || '', expectedHref)) {
        await chrome.tabs.update(sourceTab.id, { url: expectedHref });
      } else {
        await chrome.tabs.reload(sourceTab.id);
      }
      readyTab = await waitTabComplete(sourceTab.id, 45000, { requireComplete: true });
    }
    if (!readyTab || !isBossJobListUrl(readyTab.url || readyTab.pendingUrl || '')) {
      return { ok: false, error: 'LIST_RELOAD_FAILED', message: '职位列表刷新失败，旧任务已保留' };
    }
    if (!continuation) {
      await forceInjectContent(sourceTab.id);
      await sleep(650);
    }
    const restored = await sendToBoss(
      MSG.RESTORE_JOB_SOURCE_CONTEXT,
      { sourceContext: previousTask.sourceContext, timeoutMs: 15000 },
      { tabId: sourceTab.id, forceInject: true, previewRunId }
    );
    if (!restored?.ok || !restored.context) {
      await log('warn', '[刷新并继续] 求职期望恢复失败，未开始扫描', {
        error: restored?.error || '',
        message: restored?.message || '',
        filters: restored?.filters || null,
        expectedFilterSignature: previousTask.sourceContext.filterSignature || null
      });
      return {
        ok: false,
        error: restored?.error || 'JOB_SOURCE_RESTORE_FAILED',
        message: restored?.message || '求职期望恢复失败，旧任务已保留',
        filters: restored?.filters || null
      };
    }
    if (!sameJobSourceContext(previousTask.sourceContext, restored.context)) {
      return { ok: false, error: 'JOB_SOURCE_RESTORE_VERIFY_FAILED', message: '恢复后的求职期望与原任务不一致，已停止扫描' };
    }
    if (!sameFilterSignature(previousTask.sourceContext.filterSignature, restored.context.filterSignature)) {
      await log('warn', '[刷新并继续] 刷新后普通筛选未恢复，未开始扫描', {
        expected: previousTask.sourceContext.filterSignature,
        current: restored.context.filterSignature
      });
      return { ok: false, error: 'FILTER_RESTORE_VERIFY_FAILED', message: '刷新后普通筛选未恢复，已停止扫描；旧任务已保留' };
    }
    await log('success', '[刷新并继续] 求职期望和普通筛选恢复验证通过', {
      sourceType: restored.context.sourceType,
      expectationKey: restored.context.expectationKey || '',
      expectationLabel: restored.context.expectationLabel || '推荐',
      domActiveCount: restored.context.selectionEvidence?.domActiveCount || 0,
      requestEncryptExpectId: restored.context.selectionEvidence?.requestEncryptExpectId || '',
      requestMatches: restored.context.selectionEvidence?.requestMatches === true,
      filterSignature: restored.context.filterSignature || null
    });
    setPreviewPhase('collecting', previewRunId);
    const fresh = await runPreview({
      ...payload,
      ...(continuation ? {
        continueScanSessionId: continuation.scanSessionId,
        resumeScrollTop: continuation.scrollTop
      } : {}),
      captureSourceContext: true,
      // A refresh is one logical task. Keep the temporary scan out of
      // storage/events until it has been merged back into the original task.
      deferPublish: true
    }, readyTab, previewRunId);
    if (!fresh?.ok || !fresh.task) return fresh;
    // STOP_TASK can invalidate the preview after runPreview's final check but
    // before this refresh merges and publishes the candidate task.
    if (!isPreviewRunActive(previewRunId)) return previewCancelledResult();
    const merged = mergeRefreshedTask(previousTask, fresh.task, previousTask.sourceContext);
    if (!isPreviewRunActive(previewRunId)) return previewCancelledResult();
    await publishTask(merged.task);
    await log('success', `[刷新并继续] 扫描完成：新增 ${merged.added} 个岗位，重复 ${merged.duplicates} 个，累计 ${merged.task.results.length} 个`, {
      taskId: merged.task.id,
      sourceType: merged.task.sourceContext?.sourceType || '',
      expectationLabel: merged.task.sourceContext?.expectationLabel || ''
    });
    return {
      ...fresh,
      task: merged.task,
      summary: merged.task.summary,
      refresh: { added: merged.added, duplicates: merged.duplicates, total: merged.task.results.length }
    };
  } catch (error) {
    await log('error', '[刷新并继续] 页面刷新或恢复异常，旧任务已保留：' + String(error?.message || error));
    return { ok: false, error: 'REFRESH_CONTINUE_FAILED', message: '刷新并继续失败，旧任务已保留：' + String(error?.message || error) };
  }
}

async function recordTargetModeHalt(task, message, level = 'warn') {
  if (!task) return;
  task.targetLastError = String(message || '目标模式已停止');
  task.status = TASK_STATUS.STOPPED;
  task.pauseReason = task.targetLastError;
  task.awaitingUserRetry = false;
  task.uiErrorDismissed = false;
  setTaskTerminalSignal(task, TASK_STATUS.STOPPED);
  task.updatedAt = Date.now();
  await publishTask(task);
  await log(level, `[目标模式] ${task.targetLastError}`, {
    taskId: task.id,
    targetCount: Number(task.targetCount || 0),
    success: Number(task.counters?.success || 0),
    refreshCount: Number(task.targetRefreshCount || 0),
    noNewRounds: Number(task.targetNoNewRounds || 0),
    noNewRetryLimit: Number(task.targetNoNewRetryLimit || 0)
  });
}

async function runTargetDeliveryLoop(taskId, taskRunId = uid('run')) {
  if (runner.targetLoop) return { ok: false, error: 'TARGET_LOOP_RUNNING' };
  if (runner.stopping || runner.abort) return { ok: false, error: 'OP_CANCELLED' };
  if (runner.taskRunTaskId && !isTaskRunCurrent(taskId, taskRunId)) {
    return { ok: false, error: 'STALE_TASK_RUN' };
  }
  runner.targetLoop = true;
  runner.taskRunId = taskRunId;
  runner.taskRunTaskId = taskId;
  runner.abort = false;
  try {
    while (!runner.abort) {
      let all = await getAllConfig();
      let task = all.task;
      if (!task || task.id !== taskId || task.targetMode !== true) {
        return { ok: false, error: 'TARGET_TASK_NOT_FOUND' };
      }
      if (isTargetDeliveryReached(task)) {
        task.status = TASK_STATUS.COMPLETED;
        task.targetLastError = '';
        task.pauseReason = '';
        task.awaitingUserRetry = false;
        task.updatedAt = Date.now();
        setTaskTerminalSignal(task, TASK_STATUS.COMPLETED);
        await publishTask(task);
        await log('success', `[目标模式] 已达到目标：成功 ${task.counters?.success || 0}/${task.targetCount}`, { taskId });
        return { ok: true, task };
      }
      if (task.status === TASK_STATUS.PAUSED || task.status === TASK_STATUS.STOPPED || task.status === TASK_STATUS.FAILED) {
        return { ok: false, error: 'TARGET_TASK_PAUSED', task };
      }

      const deliveryResult = await runTaskLoop(taskId, taskRunId);
      if (runner.abort) return { ok: false, error: 'ABORTED' };
      if (deliveryResult?.ok === false) return deliveryResult;

      all = await getAllConfig();
      task = all.task;
      if (!task || task.id !== taskId) return { ok: false, error: 'TARGET_TASK_NOT_FOUND' };
      if (isTargetDeliveryReached(task)) {
        await log('success', `[目标模式] 已达到目标：成功 ${task.counters?.success || 0}/${task.targetCount}`, { taskId });
        return { ok: true, task };
      }
      if (task.status !== TASK_STATUS.COMPLETED) return { ok: false, error: 'TARGET_TASK_NOT_COMPLETED', task };

      const refreshCount = Number(task.targetRefreshCount || 0) + 1;
      task.targetRefreshCount = refreshCount;
      if (refreshCount > 50) {
        await recordTargetModeHalt(task, `已刷新 ${refreshCount - 1} 轮仍未达到目标，为避免无限重复已停止；成功 ${task.counters?.success || 0}/${task.targetCount}`);
        return { ok: false, error: 'TARGET_REFRESH_LIMIT', task };
      }
      const listTabId = task.execution?.listTabId;
      let sourceTab = null;
      try { sourceTab = listTabId != null ? await chrome.tabs.get(listTabId) : null; } catch (_) {}
      if (!sourceTab?.id || !isBossJobListUrl(sourceTab.url || sourceTab.pendingUrl || '')) {
        await recordTargetModeHalt(task, '目标未达成，无法找到原 BOSS 职位列表页，已暂停自动刷新');
        return { ok: false, error: 'TARGET_LIST_TAB_NOT_FOUND', task };
      }

      await publishTask(task);
      await log('info', `[目标模式] 当前批次已结束，成功 ${task.counters?.success || 0}/${task.targetCount}；开始第 ${refreshCount} 轮刷新、恢复筛选并扫描`, {
        taskId,
        listTabId,
        targetRemaining: targetDeliveryRemaining(task)
      });
      const refreshed = await withRunnerAdmission('previewing', (previewRunId) => refreshAndContinue({
        scroll: true,
        maxScanMs: 60000,
        forceRestore: true,
        captureSourceContext: true,
        targetMode: true
      }, sourceTab, previewRunId));
      if (runner.abort) return { ok: false, error: 'ABORTED' };
      if (!refreshed?.ok || !refreshed.task) {
        all = await getAllConfig();
        task = all.task || task;
        await recordTargetModeHalt(task, refreshed?.message || '目标未达成，刷新恢复失败；旧任务已保留');
        return { ok: false, error: refreshed?.error || 'TARGET_REFRESH_FAILED', task };
      }
      const pending = (refreshed.task.queue || []).some((item) => item.status === 'pending');
      if (!pending) {
        const noNewRounds = Number(refreshed.task.targetNoNewRounds || 0) + 1;
        const noNewRetryLimit = normalizeTargetNoNewRetryLimit(
          refreshed.task.targetNoNewRetryLimit,
          all.settings?.targetNoNewRetryLimit
        );
        refreshed.task.targetNoNewRounds = noNewRounds;
        refreshed.task.targetNoNewRetryLimit = noNewRetryLimit;
        await publishTask(refreshed.task);
        await log('warn', `[目标模式] 第 ${refreshCount} 轮扫描没有新增可投递岗位；连续无新增重试 ${noNewRounds}/${noNewRetryLimit}，成功 ${refreshed.task.counters?.success || 0}/${refreshed.task.targetCount}`, {
          taskId,
          noNewRounds,
          noNewRetryLimit,
          refreshCount
        });
        if (noNewRounds >= noNewRetryLimit) {
          await recordTargetModeHalt(refreshed.task, `连续 ${noNewRounds} 轮扫描没有新增可投递岗位，目标未达成；已达到无新增重试上限 ${noNewRetryLimit} 轮，自动停止。成功 ${refreshed.task.counters?.success || 0}/${refreshed.task.targetCount}`);
          return { ok: false, error: 'TARGET_NO_NEW_JOBS_LIMIT', task: refreshed.task };
        }
        // 没有新岗位时继续刷新；下一轮仍会从持久化任务恢复，不需要用户再次点击。
        continue;
      }
      if (Number(refreshed.task.targetNoNewRounds || 0) > 0) {
        refreshed.task.targetNoNewRounds = 0;
        refreshed.task.targetLastError = '';
        await publishTask(refreshed.task);
      }
      // refreshAndContinue leaves the merged task in awaiting_confirm. The next
      // loop consumes its pending queue without requiring another button click.
    }
    return { ok: false, error: 'ABORTED' };
  } finally {
    runner.targetLoop = false;
  }
}

function itemErrorHint(task, row) {
  const item = (task.items || []).find((x) => x.jobId === row?.job?.jobId);
  const reason = (item?.reasons || []).filter(Boolean).join('；');
  return reason || task.pauseReason || '';
}

async function waitWhilePaused() {
  // 不在此处重复 publish，避免弹窗被 TASK_EVENT 反复触发
  while (runner.pause && !runner.abort) {
    await sleep(350);
  }
}

async function syncTaskBossGreeting(task, tabOpt, { force = false } = {}) {
  const cached = task?.bossGreetingSnapshot;
  if (!force && cached?.ok && Date.now() - Number(cached.syncedAt || 0) < 3 * 60 * 1000) {
    return cached;
  }
  const result = await sendToBoss(MSG.GET_BOSS_GREETING, {}, tabOpt);
  if (result?.ok) {
    task.bossGreetingSnapshot = {
      ok: true,
      enabled: result.enabled === true,
      status: result.enabled === true ? 'on' : 'off',
      templateId: result.templateId || '',
      text: result.text || '',
      syncedAt: result.syncedAt || Date.now(),
      source: result.source || 'boss-api'
    };
    task.bossGreetingError = '';
  } else {
    task.bossGreetingError = result?.message || result?.error || '无法读取 BOSS 自动招呼状态';
  }
  task.updatedAt = Date.now();
  await publishTask(task);
  return result;
}

async function waitForFreshSelfMessages(tabOpt, baselineMessages = [], timeoutMs = 2600) {
  const started = Date.now();
  const baseline = (baselineMessages || []).map((message) => String(message || '').trim()).filter(Boolean);
  const baselineKey = JSON.stringify(baseline);
  let latest = baseline;
  while (Date.now() - started < timeoutMs) {
    const result = await sendToBoss(MSG.GET_CHAT_SELF_MESSAGES, { limit: 8 }, tabOpt);
    if (operationAborted(result)) return [];
    latest = (result?.messages || []).map((message) => String(message || '').trim()).filter(Boolean);
    if (JSON.stringify(latest) !== baselineKey) {
      const baselineCount = new Map();
      baseline.forEach((message) => baselineCount.set(message, (baselineCount.get(message) || 0) + 1));
      const fresh = latest.filter((message) => {
        const remaining = baselineCount.get(message) || 0;
        if (remaining > 0) {
          baselineCount.set(message, remaining - 1);
          return false;
        }
        return true;
      });
      return fresh.length ? fresh : latest.slice(-1);
    }
    await sleep(250);
  }
  return [];
}

async function processOneJob(task, resultRow, config) {
  if (runner.abort) return 'aborted';
  const job = { ...resultRow.job };
  if (!job.listHref && task.listHref) job.listHref = task.listHref;
  const item = ensureItem(task, job);
  const skipExistingBossJob = async (result) => {
    item.state = 'SKIPPED';
    item.phase = '';
    item.reasons = [result.message || '已与该 BOSS 沟通过其他岗位，已跳过'];
    task.counters.skipped += 1;
    runner.consecutiveUnknownActive = 0;
    await bumpDailyStat('skip');
    await appendHistory({
      jobId: job.jobId, bossId: job.bossId, title: job.title, company: job.company,
      status: 'skipped_list', reason: 'BOSS_JOB_SWITCH_REQUIRED', taskId: task.id
    });
    await log('info', '[任务] ' + item.reasons[0], { jobId: job.jobId, cancelled: result.cancelled });
    return 'skipped';
  };
  const resumedFromChat = hasChatCheckpoint(item);
  if (resumedFromChat && item.triggerIdentity) Object.assign(job, item.triggerIdentity);
  resultRow.job = job;
  task.currentJobId = job.jobId;
  task.updatedAt = Date.now();
  await publishTask(task);

  if (runner.skipCurrent) {
    runner.skipCurrent = false;
    item.state = 'SKIPPED';
    item.reasons = [reasonText(REASON.EXEC_USER_SKIP)];
    task.counters.skipped += 1;
    await bumpDailyStat('skip');
    await log('warn', `跳过：${job.title}`, { jobId: job.jobId, reason: REASON.EXEC_USER_SKIP });
    return 'skipped';
  }

  // limits
  const todayStats = await getTodayStats();
  const limit = checkLimits({
    settings: config.settings,
    taskSuccessCount: task.counters.success,
    todayStats
  });
  if (!limit.ok) {
    await log('warn', limit.reasonTexts[0], { reason: limit.reasonCodes[0] });
    runner.pause = true;
    task.status = TASK_STATUS.PAUSED;
    task.pauseReason = limit.reasonTexts[0];
    await publishTask(task);
    return 'limited';
  }

  // 已创建沟通的重试必须从检查点继续；此时再做岗位去重会把当前岗位误判为已投。
  const history = await getHistory();
  const idempotency = await getIdempotencyMap();
  if (!resumedFromChat) {
    const dedup = checkDedup(job, {
      settings: config.settings,
      history,
      todayStats,
      taskItemKeys: new Set(
        task.items.filter((x) => x.state === 'COMPLETED' || x.state === 'SKIPPED').map((x) => x.jobId)
      ),
      idempotency
    });
    if (!dedup.ok) {
      item.state = 'SKIPPED';
      item.reasons = dedup.reasonTexts;
      task.counters.skipped += 1;
      await bumpDailyStat('skip');
      await log('info', `${job.title} - ${dedup.reasonTexts[0]}`, { jobId: job.jobId });
      return 'skipped';
    }
  } else {
    await log('info', `[任务] 从沟通检查点恢复：${item.phase}，不会再次点击「立即沟通」`, {
      jobId: job.jobId,
      triggeredAt: item.triggeredAt || null
    });
    await debugLog('background.task', 'chat_checkpoint_resume', {
      taskId: task.id,
      jobId: job.jobId,
      phase: item.phase,
      triggeredAt: item.triggeredAt || null,
      beforeKeyCount: item.beforeConversationKeys?.length || 0,
      triggerIdentity: item.triggerIdentity || null
    });
  }

  await log('info', `开始沟通：${job.title} @ ${job.company || ''}`, {
    jobId: job.jobId,
    href: String(job.href || '').slice(0, 180),
    securityId: job.securityId || '',
    listHref: String(job.listHref || task.listHref || '').slice(0, 120)
  });
  // version stamp for support
  // (content reports its version in START_CHAT response)



// 双页主路径直接在列表页触发沟通，避免预先 CLOSE/ENSURE 打乱虚拟列表。
    // 工作页直达岗位 href（列表页不动；正常路径不再 RETURN_TO_LIST 找下一岗）
  if (task.listHref && !job.listHref) job.listHref = task.listHref;
  await log('info', `[任务] 开始处理：${job.title} @ ${job.company || ''}`, {
    jobId: job.jobId,
    href: String(job.href || '').slice(0, 160),
    securityId: job.securityId || '',
    listHref: String(job.listHref || task.listHref || '').slice(0, 140)
  });

  // 三页主路径：左侧列表只读 + 临时执行页建会话 + 右侧消息页发送
  let listTabId = task.execution?.listTabId || null;
  if (!resumedFromChat) {
    let listTab = await ensureListTab(task);
    listTabId = listTab?.id || task.execution?.listTabId || null;
    if (!listTabId) {
      item.state = 'FAILED';
      item.reasons = ['未绑定列表页，请在职位列表页重新扫描预览'];
      task.counters.failed += 1;
      await log('error', '[列表页] 未找到列表标签页', { jobId: job.jobId });
      return 'failed';
    }
    if (!isBossJobListUrl(listTab?.url || listTab?.pendingUrl || '')) {
      const restored = await restoreListTabAfterTriggerNavigation(task, listTabId);
      if (!restored.ok) {
        item.state = 'FAILED';
        item.reasons = [restored.message || '未能恢复职位列表'];
        task.counters.failed += 1;
        task.pauseReason = item.reasons[0];
        await log('error', '[列表页] ' + item.reasons[0], { jobId: job.jobId, restored });
        return 'failed';
      }
      try { listTab = await chrome.tabs.get(listTabId); } catch (_) {}
    }
  }

  let messageTab;
  try {
    messageTab = await ensureMessageTab(task);
  } catch (e) {
    if (runner.abort || String(e?.message || e) === 'OP_CANCELLED') return 'aborted';
    item.state = 'FAILED';
    item.reasons = ['无法打开消息页：' + String(e?.message || e)];
    task.counters.failed += 1;
    await log('error', '[消息页] 创建失败：' + String(e?.message || e), { jobId: job.jobId });
    return 'failed';
  }
  if (runner.abort) return 'aborted';
  const msgTabId = messageTab.id;
  const msgOpt = { tabId: msgTabId, forceInject: true };
  // 每个岗位都校验缓存；从安全暂停恢复时也会在消息页重新读取，避免因旧失败快照反复暂停。
  await syncTaskBossGreeting(task, msgOpt);

  let beforeSnap = resumedFromChat
    ? { ok: true, keys: item.beforeConversationKeys || [], count: item.beforeConversationCount || 0 }
    : await sendToBoss(MSG.GET_CONVERSATION_SNAPSHOT || 'BHT_GET_CONVERSATION_SNAPSHOT', {}, msgOpt);
  if (operationAborted(beforeSnap)) return 'aborted';
  await log('info', `[消息页] ${resumedFromChat ? '恢复' : '沟通前'}会话快照 count=${beforeSnap?.count || 0}`, {
    href: beforeSnap?.href,
    beforeKeyCount: beforeSnap?.keys?.length || 0,
    sample: (beforeSnap?.items || []).slice(0, 3).map((x) => x.text)
  });

  let trig = item.triggerReceipt || { ok: true, already: true, contentVersion: '' };
  if (!resumedFromChat) {
    // 在临时后台执行页触发沟通；左侧真实列表不点击、不导航，完整保留 SPA 筛选和滚动位置。
    await log('info', '[执行页] 正在后台定位并触发沟通（左侧职位页保持不动）', {
      jobId: job.jobId,
      title: job.title,
      listTabId
    });
    trig = await triggerConversationInWorker(
      task,
      job,
      messageTab,
      listTabId,
      config.filters?.activeWithin || []
    );
    if (operationAborted(trig)) return 'aborted';
    await log(
      trig?.ok ? 'success' : (trig?.filtered || trig?.skipped || trig?.error === 'NON_CHAT_JOB' ? 'info' : 'error'),
      trig?.ok
        ? ('[执行页] 已触发沟通 btn=' + (trig.buttonText || '') +
          (trig.navigated ? ' · BOSS 跳转在临时页完成' : (trig.stayed ? ' · 已点留在此页' : ' · 无需留在此页弹窗')) +
          (trig.listPreserved ? ' · 左侧筛选保持' : ' · 左侧页面需检查') +
          (trig.already ? ' · 继续沟通' : ''))
        : (trig?.filtered || trig?.skipped || trig?.error === 'NON_CHAT_JOB'
          ? ('已跳过：' + (trig?.message || 'HR 活跃时间不满足'))
          : ('[执行页] 触发沟通失败：' + (trig?.message || trig?.error || ''))),
      {
        jobId: job.jobId,
        detailTitle: trig?.detailTitle,
        samples: trig?.samples,
        workerMode: trig?.workerMode,
        listPreserved: trig?.listPreserved,
        workerAttempts: trig?.workerAttempts
      }
    );
    if (trig?.ok || trig?.error === 'NON_CHAT_JOB') runner.consecutiveUnknownActive = 0;
    if (!trig?.ok) {
      if (trig?.error === 'BOSS_JOB_SWITCH_REQUIRED') return await skipExistingBossJob(trig);
      if (trig?.filtered === true && trig?.error === REASON.FILTER_ACTIVE) {
        job.activeText = String(trig.activeText || '');
        // 预览行同步为「投递跳过」：该岗位在投递时因 HR 活跃不匹配被跳过，不被计入投递
        const skipReason = `投递跳过：HR活跃度为「${job.activeText || '未知'}」不匹配`;
        resultRow.job = job;
        const previewRow = (task.results || []).find((r) => r.job?.jobId === job.jobId);
        if (previewRow) {
          previewRow.job = { ...previewRow.job, ...job };
          previewRow.passReasons = [skipReason];
        }
        // 防级联①：本次尝试中左侧列表页发生了外部变化（URL/内容脚本实例变化：
        // 页面被刷新/导航/风控改动），岗位与页面可能对不上 —— 恢复列表后立即暂停，
        // 让用户确认列表状态，绝不静默跳过整批。
        if (trig.listPreserved === false) {
          try { await softReturnToList(task); } catch (_) {}
          runner.pause = true;
          task.status = TASK_STATUS.PAUSED;
          task.awaitingUserRetry = true;
          task.pauseReason = `左侧职位列表页面发生变化（可能被刷新/导航或风控改动），岗位与页面可能对不上；请检查左侧列表后继续`;
          await log('warn', '[列表页] ' + task.pauseReason + '：' + (job.title || ''), {
            jobId: job.jobId,
            activeText: job.activeText || '',
            listPreserved: trig.listPreserved
          });
          await publishTask(task);
          return 'limited';
        }
        // 详情页已确认是目标岗位、但 BOSS 没有返回 HR 活跃标签时，
        // 这是一个正常的“未知”业务结果，应安全跳过该岗并继续队列。
        // 只有详情页身份本身无法确认（或左侧列表指纹已变化）才说明
        // 页面状态可能失效，连续出现时暂停保护，避免把错岗当成未知活跃度。
        const activityError = String(
          trig.activityInspection?.error ||
          trig.activityError ||
          trig.workerAttempts?.[trig.workerAttempts.length - 1]?.error ||
          ''
        );
        const detailIdentityUnknown = activityError === 'DETAIL_IDENTITY_MISMATCH';
        if (job.activeText || !detailIdentityUnknown) {
          runner.consecutiveUnknownActive = 0;
          if (!job.activeText) {
            await log('info', '[列表页] 详情页身份已确认，但 HR 活跃度未公开；安全跳过并继续队列', {
              jobId: job.jobId,
              activityError: activityError || 'DETAIL_ACTIVE_UNKNOWN'
            });
          }
        } else {
          runner.consecutiveUnknownActive = (runner.consecutiveUnknownActive || 0) + 1;
          if (runner.consecutiveUnknownActive >= 3) {
            try { await softReturnToList(task); } catch (_) {}
            runner.pause = true;
            task.status = TASK_STATUS.PAUSED;
            task.awaitingUserRetry = true;
            task.pauseReason = `连续 ${runner.consecutiveUnknownActive} 岗无法读取 HR 活跃度且无法确认详情页身份，左侧列表可能已失效（刷新/筛选变化）；请检查左侧列表后继续`;
            await log('warn', task.pauseReason, { jobId: job.jobId, activeText: job.activeText || '', activityError });
            await publishTask(task);
            return 'limited';
          }
          await log('warn', `[列表页] 详情页身份未确认（${runner.consecutiveUnknownActive}/3），将先回列表恢复状态再核对下一岗`, {
            jobId: job.jobId,
            activityError
          });
        }
        item.state = 'SKIPPED';
        item.reasons = [skipReason];
        task.counters.skipped += 1;
        await bumpDailyStat('skip');
        await log('info', `${job.title} - ${item.reasons[0]}`, {
          jobId: job.jobId,
          activeText: job.activeText || '',
          activityCheckedBeforeClick: true
        });
        return 'skipped';
      }
      // BOSS 平台级每日沟通上限：直接停止任务（不是暂停），避免反复点击空转
      if (trig?.error === 'BOSS_DAILY_LIMIT') {
        item.state = 'FAILED';
        item.reasons = [trig?.message || 'BOSS 今日沟通上限已达'];
        task.counters.failed += 1;
        task.status = TASK_STATUS.STOPPED;
        task.pauseReason = item.reasons[0];
        task.awaitingUserRetry = false;
        setTaskTerminalSignal(task, TASK_STATUS.STOPPED);
        await log('warn', '[任务] ' + task.pauseReason + '（BOSS 每日沟通上限，已停止任务）', { jobId: job.jobId });
        await publishTask(task);
        return 'aborted';
      }
      item.state = /LIST_JOB_NOT_FOUND|LIST_JOB_IDENTITY_MISMATCH|NON_CHAT_JOB|找不到|不支持站内沟通/.test(String(trig?.error || '')) ? 'SKIPPED' : 'FAILED';
      item.reasons = [trig?.message || trig?.error || '列表页触发沟通失败'];
      if (item.state === 'SKIPPED') {
        task.counters.skipped += 1;
        if (trig?.error === 'NON_CHAT_JOB') await bumpDailyStat('skip');
        await appendHistory({ jobId: job.jobId, title: job.title, company: job.company, status: 'skipped_list', taskId: task.id });
        return 'skipped';
      }
      // 环境类失败（岗位页未就绪/点击无效果/执行页异常等）：队列自动继续，不阻塞等待用户
      if (trig?.environmental === true || isEnvironmentalFailure(trig)) {
        resultRow.envAutoSkip = true;
        item.reasons = [trig?.message || trig?.error || '岗位页面环境异常'];
      }
      task.counters.failed += 1;
      task.consecutiveFails += 1;
      task.pauseReason = item.reasons[0];
      return 'failed';
    }

    // 列表详情拿到的 HR/公司/岗位，合并进 job，供消息页「公司+HR+岗位」匹配
    if (trig.hrName || trig.bossName) {
      job.hrName = trig.hrName || trig.bossName;
      job.bossName = trig.hrName || trig.bossName;
    }
    if (trig.company) job.company = job.company || trig.company;
    if (trig.title || trig.detailTitle) job.title = job.title || trig.title || trig.detailTitle;
    await log('info', '[列表页] 沟通对象身份：HR=' + (job.hrName || '未知') + ' · 公司=' + (job.company || '') + ' · 岗位=' + String(job.title || '').slice(0, 40), {
      jobId: job.jobId,
      hrName: job.hrName || '',
      company: job.company || '',
      title: job.title || ''
    });

    item.phase = JOB_PHASE.CHAT_TRIGGERED;
    item.triggeredAt = Date.now();
    item.beforeConversationKeys = [...new Set(beforeSnap?.keys || [])].slice(0, 160);
    item.beforeConversationCount = Number(beforeSnap?.count || item.beforeConversationKeys.length || 0);
    item.triggerIdentity = {
      hrName: job.hrName || '',
      bossName: job.bossName || job.hrName || '',
      company: job.company || '',
      title: job.title || ''
    };
    item.triggerReceipt = {
      ok: true,
      already: Boolean(trig.already),
      buttonText: trig.buttonText || '',
      stayed: Boolean(trig.stayed),
      nativeGreeting: trig.nativeGreeting || null,
      workerMode: trig.workerMode || '',
      listPreserved: trig.listPreserved === true,
      contentVersion: trig.contentVersion || ''
    };
    // 防重复：沟通一旦发起（含「继续沟通」已有会话），立即在幂等簿记录 job:<id>；
    // 此后任何新任务/新预览都不会再投该岗（当前任务内的重试走检查点不受影响）。
    // securityId 一并记录：开启 allowRepublishedJob 时，同一岗位换 securityId 视为重新发布可再投。
    try {
      await markIdempotent(jobIdempotencyKey(job), {
        jobId: job.jobId || '',
        bossId: job.bossId || '',
        securityId: job.securityId || '',
        phase: 'triggered',
        trust: 'trigger-success'
      });
    } catch (_) {}
    resultRow.job = job;
    task.updatedAt = Date.now();
    await publishTask(task);
    await debugLog('background.task', 'chat_checkpoint_saved', {
      taskId: task.id,
      jobId: job.jobId,
      phase: item.phase,
      beforeKeyCount: item.beforeConversationKeys.length,
      triggerIdentity: item.triggerIdentity
    });

  }

  // 创建会话成功回执到消息列表可见之间存在短暂传播延迟；稍等后再刷新，避免刷新得比新会话入库更早。
  if (!resumedFromChat) await sleep(700);
  const refreshResult = await refreshMessageTabOnce(task, msgTabId, {
    jobId: job.jobId,
    resumed: resumedFromChat
  });
  if (operationAborted(refreshResult)) return 'aborted';

  // 消息页阶段一：解析并打开会话（不含输入框门禁）
  if (runner.abort) return 'aborted';
  try { await activateDeliveryTab(task, msgTabId); } catch (_) {}
  await sleep(400);
  if (runner.abort) return 'aborted';
  await log('info', '[消息页] 等待并匹配会话…', { jobId: job.jobId, company: job.company, title: job.title });
  let conv = await sendToBoss(
    MSG.WAIT_OPEN_CONVERSATION || 'BHT_WAIT_OPEN_CONVERSATION',
    { job, beforeKeys: beforeSnap?.keys || [], timeoutMs: 9000 },
    msgOpt
  );
  if (operationAborted(conv)) return 'aborted';
  if (conv?.error === 'BOSS_JOB_SWITCH_REQUIRED') return await skipExistingBossJob(conv);
  if (!conv?.ok && conv?.error === 'CONVERSATION_NOT_FOUND') {
    await log('info', '[消息页] 首次刷新后暂未出现新会话，正在执行第二次刷新…', {
      jobId: job.jobId,
      company: job.company,
      title: job.title
    });
    await sleep(700);
    if (runner.abort) return 'aborted';
    const secondRefresh = await refreshMessageTabOnce(task, msgTabId, {
      jobId: job.jobId,
      resumed: false
    });
    if (operationAborted(secondRefresh)) return 'aborted';
    try { await activateDeliveryTab(task, msgTabId); } catch (_) {}
    conv = await sendToBoss(
      MSG.WAIT_OPEN_CONVERSATION || 'BHT_WAIT_OPEN_CONVERSATION',
      { job, beforeKeys: beforeSnap?.keys || [], timeoutMs: 14000 },
      msgOpt
    );
    if (operationAborted(conv)) return 'aborted';
    if (conv?.error === 'BOSS_JOB_SWITCH_REQUIRED') return await skipExistingBossJob(conv);
  }
  await log(
    conv?.ok ? 'success' : 'error',
    conv?.ok
      ? ('[消息页] 会话打开确认 via=' + (conv.matchedVia || '') + ' · ' + String(conv.conversationText || conv.active?.text || '').slice(0, 60))
      : ('[消息页] 会话打开失败：' + (conv?.error || '') + ' · ' + (conv?.message || '')),
    { jobId: job.jobId, sample: conv?.sample, head: conv?.active?.head || conv?.head, before: conv?.before, after: conv?.after }
  );

  if (!conv?.ok) {
    const convErr = String(conv?.error || '');
    const convMsg = String(conv?.message || '');
    const unsafe =
      /AMBIGUOUS|IDENTITY_MISMATCH|OPEN_NOT_CONFIRMED|ELEMENT_NOT_FOUND/i.test(convErr) ||
      /未确认切换|不匹配|多个相似会话/.test(convMsg);
    if (unsafe) {
      item.state = 'FAILED';
      item.reasons = [conv.message || conv.error || '会话打开未确认'];
      task.counters.failed += 1;
      task.pauseReason = item.reasons[0];
      task.awaitingUserRetry = true;
      runner.pause = true;
      task.status = TASK_STATUS.PAUSED;
      await publishTask(task);
      await log('error', '[消息页] 会话未可靠打开，已暂停（不会当未找到会话跳过）：' + (conv.error || conv.message || ''), {
        jobId: job.jobId,
        top: conv.top,
        diagnostic: conv.diagnostic
      });
      return 'failed';
    }
    // 真没找到会话才 skip
    item.state = 'SKIPPED';
    item.reasons = [conv?.message || '未找到会话'];
    task.counters.skipped += 1;
    await appendHistory({ jobId: job.jobId, title: job.title, company: job.company, status: 'conversation_not_found', taskId: task.id, phase: 'CHAT_TRIGGERED' });
    await log('warn', '[任务] 跳过：' + (conv?.error || 'CONVERSATION_NOT_FOUND') + ' · ' + (job.title || '') + '（列表侧可能已点过沟通）', { jobId: job.jobId });
    return 'skipped';
  }

  item.phase = JOB_PHASE.CONVERSATION_OPENED;
  task.updatedAt = Date.now();
  await publishTask(task);

  // 消息页阶段二：等待输入框（失败=暂停，绝不当成未找到会话）
  await log('info', '[消息页] 等待聊天输入框…', { jobId: job.jobId });
  try { await activateDeliveryTab(task, msgTabId); } catch (_) {}
  let editor = await sendToBoss(
    MSG.WAIT_CHAT_EDITOR || 'BHT_WAIT_CHAT_EDITOR',
    { timeoutMs: 30000 },
    msgOpt
  );
  if (operationAborted(editor)) return 'aborted';
  if (editor?.error === 'BOSS_JOB_SWITCH_REQUIRED') return await skipExistingBossJob(editor);
  await log(
    editor?.ok ? 'success' : 'error',
    editor?.ok
      ? '[消息页] 输入框已就绪'
      : ('[消息页] 编辑器未就绪：' + (editor?.message || editor?.error || '')),
    { jobId: job.jobId, diagnostic: editor?.diagnostic }
  );
  if (!editor?.ok) {
    item.state = 'FAILED';
    item.reasons = [editor?.message || 'CHAT_EDITOR_NOT_READY'];
    item.phase = JOB_PHASE.CONVERSATION_OPENED_EDITOR_PENDING;
    task.counters.failed += 1;
    // 编辑器仍在加载、被 BOSS 订阅弹层遮挡或处于 disabled 状态时，尚未发生发送副作用：
    // 标记为环境失败，让队列顺延；只有已点击发送后仍缺少自己的消息回执才进入人工暂停。
    const editorEnvironmentFailure = editor?.error === 'CHAT_EDITOR_NOT_READY' ||
      editor?.nativeDialog === 'subscribe' || editor?.diagnostic?.nativeDialog === 'subscribe';
    if (editorEnvironmentFailure) {
      resultRow.envAutoSkip = true;
      task.consecutiveFails += 1;
      task.lastErrorDetail = JSON.stringify(editor?.diagnostic || {}, null, 0).slice(0, 800);
      await bumpDailyStat('fail');
      await log('warn', '[消息页] 编辑器未就绪，跳过当前岗位并顺延队列', {
        jobId: job.jobId,
        diagnostic: editor?.diagnostic,
        nativeDialog: editor?.nativeDialog || editor?.diagnostic?.nativeDialog || ''
      });
      return 'failed';
    }
    task.pauseReason = '会话已打开，但消息输入框未识别，请检查消息页后点重试';
    task.awaitingUserRetry = true;
    task.lastErrorDetail = JSON.stringify(editor?.diagnostic || {}, null, 0).slice(0, 800);
    runner.pause = true;
    task.status = TASK_STATUS.PAUSED;
    await publishTask(task);
    await log('error', '[消息页] 会话已打开但编辑器未就绪，任务已暂停（不会跳过该岗位）', {
      jobId: job.jobId,
      diagnostic: editor?.diagnostic
    });
    return 'failed';
  }

  const chatRes = {
    ok: true,
    already: Boolean(trig.already),
    matchedVia: 'list-trigger+' + (conv.matchedVia || 'msg'),
    contentVersion: conv.contentVersion || editor.contentVersion || trig.contentVersion,
    job
  };
  const tabOpt = msgOpt;
  // 下面继续原有发消息/简历逻辑（使用消息页 tabOpt）

  if (!chatRes?.ok) {
    item.state = 'FAILED';
    let code = REASON.EXEC_CLICK_FAIL;
    if (chatRes?.error === 'CHAT_TIMEOUT') code = REASON.EXEC_CHAT_TIMEOUT;
    if (chatRes?.error === 'LOGIN_REQUIRED') code = REASON.LIMIT_PLATFORM;
    item.reasons = [reasonText(code, chatRes?.message || chatRes?.error || '')];
    task.pauseReason = item.reasons[0];
    task.lastErrorDetail = '岗位：' + (job.title || '') + ' @ ' + (job.company || '');
    task.counters.failed += 1;
    task.consecutiveFails += 1;
    await bumpDailyStat('fail');
    await log('error', `沟通失败：${item.reasons[0]}`, {
      jobId: job.jobId,
      error: chatRes?.error,
      samples: chatRes?.samples,
      listCount: chatRes?.listCount,
      page: chatRes?.href
    });
    if (chatRes?.error === 'LOGIN_REQUIRED') {
      runner.pause = true;
      task.awaitingUserRetry = true;
      task.status = TASK_STATUS.PAUSED;
      task.pauseReason = chatRes.message || '请先登录 BOSS 直聘后再投递';
      await publishTask(task);
      // LOGIN_REQUIRED_USER_HINT
      await log('error', task.pauseReason + '（任务已停止）', { jobId: job.jobId });
      return 'limited';
    }
    // RETURN_TO_LIST after fail
    await softReturnToList(task);
    if (/找不到该岗位|列表中找不到|JOB_NOT_FOUND|LIST_NOT_READY/i.test(String(chatRes?.error || '') + String(chatRes?.message || ''))) {
      item.state = 'SKIPPED';
      item.reasons = [chatRes?.message || '列表中找不到该岗位，已跳过并继续下一岗'];
      task.counters.skipped += 1;
      task.consecutiveFails = Math.min(Number(task.consecutiveFails || 0), 1);
      await appendHistory({
        jobId: job.jobId,
        company: job.company,
        title: job.title,
        status: 'skipped_missing',
        taskId: task.id,
        message: chatRes?.message || ''
      });
      await log('warn', '跳过无法定位的岗位，继续队列下一岗：' + (job.title || ''), { jobId: job.jobId });
      return 'skipped';
    }
    return 'failed';
  }
  if (chatRes.job) {
    Object.assign(job, chatRes.job);
    resultRow.job = job;
  }
  if (chatRes.securityId) job.securityId = chatRes.securityId;
  if (chatRes.detailSalary && !job.salary) job.salary = chatRes.detailSalary;

  item.state = 'COMMUNICATION_CREATED';
  await bumpDailyStat('communicate', 1, normalizeMatchText(job.company || ''));
  await log('success', '已进入沟通，开始发送消息', {
    jobId: job.jobId,
    matchedVia: chatRes?.matchedVia,
    conversation: conv?.conversationText || conv?.active?.text || '',
    head: conv?.active?.head || ''
  });

  // messages
  const selfRes = await sendToBoss(MSG.GET_CHAT_SELF_MESSAGES, { limit: 8 }, tabOpt);
  if (operationAborted(selfRes)) return 'aborted';
  let recentSelfMessages = selfRes?.messages || [];
  const platformReceipt = trig?.nativeGreeting || item.triggerReceipt?.nativeGreeting || null;
  const settingSnapshot = task.bossGreetingSnapshot?.ok ? task.bossGreetingSnapshot : null;
  let nativeEvidence = resolveNativeGreetingEvidence({
    platformReceipt,
    settingSnapshot,
    alreadyContacted: Boolean(trig?.already),
    freshSelfMessages: []
  });
  if (
    nativeEvidence.state === NATIVE_GREETING_STATES.UNKNOWN &&
    config.settings.pluginTextEnabled !== false &&
    !trig?.already
  ) {
    recentSelfMessages = await waitForFreshSelfMessages(
      tabOpt,
      recentSelfMessages,
      Number(config.settings.nativeGreetingWaitMs || 2600)
    );
    nativeEvidence = resolveNativeGreetingEvidence({
      platformReceipt,
      settingSnapshot,
      alreadyContacted: false,
      freshSelfMessages: recentSelfMessages
    });
  }
  item.nativeGreetingEvidence = nativeEvidence;
  task.nativeGreetingEvidence = nativeEvidence;
  await log(
    nativeEvidence.state === NATIVE_GREETING_STATES.UNKNOWN ? 'warn' : 'info',
    '原生招呼判断：' + nativeEvidence.state + ' via=' + nativeEvidence.source +
      (nativeEvidence.text ? (' · ' + nativeEvidence.text.slice(0, 60)) : ''),
    { jobId: job.jobId, nativeEvidence, platformReceipt, settingSnapshot }
  );
  const plan = planMessageSegments({
    mode: config.settings.messageMode,
    template: config.messageTemplate,
    job: {
      ...job,
      hrName: job.hrName || 'HR',
      city: job.location
    },
    recentSelfMessages,
    threshold: config.settings.similarityThreshold,
    idempotency,
    nativeGreetingState: nativeEvidence.state,
    strictUnknown: config.settings.strictGreetingGuard !== false,
    pluginTextEnabled: config.settings.pluginTextEnabled !== false
  });

  if (plan.blocked) {
    item.state = 'PAUSED';
    item.reasons = ['无法确认 BOSS 是否已发送自动招呼，已暂停以避免重复。请同步 BOSS 招呼状态后重试'];
    runner.pause = true;
    task.status = TASK_STATUS.PAUSED;
    task.awaitingUserRetry = true;
    task.pauseReason = item.reasons[0];
    task.lastErrorDetail = '岗位：' + (job.title || '') + ' @ ' + (job.company || '') + '\n判断来源：' + nativeEvidence.source;
    await publishTask(task);
    await log('warn', item.reasons[0], { jobId: job.jobId, nativeEvidence });
    return 'limited';
  }
  if (plan.nativeDetected) {
    item.state = 'NATIVE_GREETING_DETECTED';
    await log('info', '检测到 BOSS 已发送招呼，跳过插件招呼段，仅发送补充段', { jobId: job.jobId, nativeEvidence });
  }
  if (!plan.plan?.length) {
    await log('warn', '没有待发送的消息段（可能都被跳过或模板为空），将继续尝试简历发送', { jobId: job.jobId });
  } else {
    await log('info', '准备发送 ' + plan.plan.length + ' 段消息', { jobId: job.jobId });
  }

  for (const step of plan.plan) {
    await waitWhilePaused();
    if (runner.abort) return 'aborted';
    if (runner.skipCurrent) break;

    if (!step.render.ok) {
      item.state = 'FAILED';
      item.reasons = step.render.reasonTexts;
      task.counters.failed += 1;
      task.consecutiveFails += 1;
      await bumpDailyStat('fail');
      await log('error', step.render.reasonTexts[0], { jobId: job.jobId });
      return 'failed';
    }

    if (await hasIdempotent(step.key)) continue;

    await log('info', '准备发送第 ' + (step.index + 1) + ' 段（' + String(step.text || '').slice(0, 40) + '…）', { jobId: job.jobId, tabId: tabOpt?.tabId });
    const sendResult = await sendToBoss(MSG.SEND_TEXT, {
      text: step.text,
      jobId: job.jobId,
      segmentIndex: step.index,
      conversationKey: conv?.active?.key || ''
    }, tabOpt);
    if (operationAborted(sendResult)) return 'aborted';
    const receiptConfirmed =
      sendResult?.ok === true &&
      sendResult?.confirmed === true &&
      sendResult?.receipt?.type === 'TEXT_SENT' &&
      sendResult?.receipt?.status === 'confirmed';
    const sendRes = receiptConfirmed
      ? sendResult
      : {
          ...(sendResult || {}),
          ok: false,
          error: sendResult?.error || 'SEND_NOT_CONFIRMED',
          message: sendResult?.message || '页面没有返回可验证的发送回执'
        };
    await log(sendRes?.ok ? 'success' : 'error',
      sendRes?.ok ? ('第 ' + (step.index + 1) + ' 段发送确认') : ('第 ' + (step.index + 1) + ' 段失败：' + (sendRes?.message || sendRes?.error || '')),
      { jobId: job.jobId, receiptId: sendRes?.receipt?.receiptId || '' });
    if (!sendRes?.ok) {
      item.state = 'FAILED';
      let sendCode = REASON.EXEC_SEND_TEXT_FAIL;
      if (sendRes?.error === 'LOGIN_REQUIRED') sendCode = REASON.LIMIT_PLATFORM;
      if (sendRes?.error === 'CHAT_TIMEOUT' || sendRes?.error === 'INPUT_NOT_FOUND') sendCode = REASON.EXEC_CHAT_TIMEOUT;
      if (sendRes?.error === 'CHAT_EDITOR_NOT_READY') sendCode = REASON.EXEC_CHAT_TIMEOUT;
      item.reasons = [reasonText(sendCode, sendRes?.message || sendRes?.error || '')];
      task.pauseReason = item.reasons[0];
      task.lastErrorDetail = '岗位：' + (job.title || '') + ' @ ' + (job.company || '') + '\n发送内容：' + String(step.text || '').slice(0, 80);
      task.counters.failed += 1;
      task.consecutiveFails += 1;
      const sendEnvironmentFailure = sendRes?.error === 'CHAT_EDITOR_NOT_READY' ||
        sendRes?.nativeDialog === 'subscribe' || sendRes?.diagnostic?.nativeDialog === 'subscribe';
      if (sendEnvironmentFailure) {
        resultRow.envAutoSkip = true;
      }
      await bumpDailyStat('fail');
      await log('error', '发送失败：' + (job.title || '') + ' - ' + item.reasons[0], { jobId: job.jobId });
      if (sendRes?.error === 'LOGIN_REQUIRED') {
        runner.pause = true;
        task.awaitingUserRetry = true;
        task.status = TASK_STATUS.PAUSED;
        await publishTask(task);
        await log('error', task.pauseReason + '（任务已停止）', { jobId: job.jobId });
        return 'limited';
      }
      // RETURN_TO_LIST after send fail
      await softReturnToList(task);
      return 'failed';
    }

    await markIdempotent(step.key, { jobId: job.jobId, segment: step.index });
    item.receipts = Array.isArray(item.receipts) ? item.receipts : [];
    item.receipts.push(sendRes.receipt);
    item.receipts = item.receipts.slice(-20);
    item.lastReceipt = sendRes.receipt;
    task.lastReceipt = sendRes.receipt;
    item.state = step.stateName;
    task.updatedAt = Date.now();
    await publishTask(task);
    await log('success', `已发送第 ${step.index + 1} 段消息`, {
      jobId: job.jobId,
      receiptId: sendRes.receipt.receiptId
    });
    await sleep(randomBetween(config.settings.segmentIntervalMs));
  }

  // resume: re-check controls after last text segment
  await waitWhilePaused();
  if (runner.abort) return 'aborted';
  if (runner.skipCurrent) {
    runner.skipCurrent = false;
    item.state = 'SKIPPED';
    item.reasons = [reasonText(REASON.EXEC_USER_SKIP)];
    task.counters.skipped += 1;
    await bumpDailyStat('skip');
    await log('warn', `跳过：${job.title}`, { jobId: job.jobId, reason: REASON.EXEC_USER_SKIP });
    return 'skipped';
  }

  // resume
  const profile = pickResumeProfile(job, config.resumes, config.bindings);
  const resumeImages = dedupeResumeImages(profile?.images);
  const hasImages = resumeImages.length > 0;
  const {
    timing,
    flagImage,
    wantAutoImage,
    doResume
  } = planResumeSend({ settings: config.settings, hasImages });
  if (!doResume) {
    let why = '';
    if (timing !== 'after_text') why = '发送时机不是「文本发送完成后立即发送」';
    else if (!flagImage) why = '未启用图片简历';
    else if (!hasImages) why = '已启用图片简历，但当前方案中无图片';
    else why = '当前配置不满足自动发简历条件';
    await log('info', '本次不自动发送简历：' + why, {
      jobId: job.jobId,
      timing,
      flagImage,
      hasImages,
      profileId: profile?.id || null
    });
  } else {
    await log('info', '将自动发送图片简历：' + resumeImages.length + '张', {
      jobId: job.jobId,
      profileId: profile?.id || null
    });
  }

  if (doResume) {
    if (wantAutoImage) {
      for (let i = 0; i < resumeImages.length; i++) {
        const img = resumeImages[i];
        const key = resumeIdempotencyKey(job, `image_${i}`, profile.id);
        if (await hasIdempotent(key)) continue;
        const imgRes = await sendToBoss(MSG.SEND_IMAGE, {
          dataUrl: img.dataUrl,
          fileName: img.name || `resume_${i + 1}.png`
        }, tabOpt);
        if (operationAborted(imgRes)) return 'aborted';
        const imageConfirmed =
          imgRes?.ok === true &&
          imgRes?.confirmed === true &&
          imgRes?.receipt?.type === 'IMAGE_SENT' &&
          imgRes?.receipt?.status === 'confirmed';
        if (!imageConfirmed) {
          item.state = 'FAILED';
          item.reasons = [reasonText(REASON.EXEC_SEND_IMAGE_FAIL, imgRes?.message || imgRes?.error || '图片发送未确认')];
          task.pauseReason = item.reasons[0];
          task.lastErrorDetail = '岗位：' + (job.title || '') + ' @ ' + (job.company || '') + '\n图片简历发送未确认';
          // 图片发送失败属环境类异常（上传慢/未确认）：标记失败并自动继续下一岗，不暂停整批
          resultRow.envAutoSkip = true;
          task.counters.failed += 1;
          task.consecutiveFails += 1;
          await bumpDailyStat('fail');
          await log('error', `图片简历发送失败：${imgRes?.message || imgRes?.error || '未确认'}`, { jobId: job.jobId });
          return 'failed';
        }
        await markIdempotent(key, { jobId: job.jobId });
        item.state = 'IMAGE_RESUME_SENT';
        item.receipts = Array.isArray(item.receipts) ? item.receipts : [];
        item.receipts.push(imgRes.receipt);
        item.lastReceipt = imgRes.receipt;
        task.lastReceipt = imgRes.receipt;
        await log('success', `图片简历已发送 ${i + 1}/${resumeImages.length}`, {
          jobId: job.jobId,
          receiptId: imgRes.receipt.receiptId,
          confirmedVia: imgRes.receipt.confirmedVia
        });
        await sleep(randomBetween(config.settings.segmentIntervalMs));
      }
    }
  }

  if (runner.skipCurrent) {
    runner.skipCurrent = false;
    item.state = 'SKIPPED';
    item.reasons = [reasonText(REASON.EXEC_USER_SKIP)];
    task.counters.skipped += 1;
    await bumpDailyStat('skip');
    return 'skipped';
  }

  // 返回列表统一由 runTaskLoop 负责（避免双重 RETURN 打乱列表）
  item.state = 'COMPLETED';
  item.reasons = [reasonText(REASON.OK_ITEM_COMPLETED)];
  item.completionSignal = {
    type: 'JOB_COMPLETED',
    status: 'confirmed',
    receiptId: uid('job_done'),
    jobId: job.jobId,
    conversationKey: item.lastReceipt?.conversationKey || conv?.active?.key || '',
    textReceipts: (item.receipts || []).map((receipt) => receipt.receiptId),
    completedAt: Date.now()
  };
  task.counters.success += 1;
  task.consecutiveFails = 0;
  await bumpDailyStat('success');
  await markIdempotent(jobIdempotencyKey(job), { jobId: job.jobId, securityId: job.securityId || '' });
  await appendHistory({
    jobId: job.jobId,
    bossId: job.bossId,
    company: job.company,
    title: job.title,
    securityId: job.securityId,
    status: 'success',
    taskId: task.id
  });
  await log('success', `完成：${job.title}`, { jobId: job.jobId });
  return 'success';
}

async function runTaskLoop(taskId, taskRunId = uid('run')) {
  if (runner.running) return { ok: false, error: 'ALREADY_RUNNING' };
  if (runner.stopping || runner.abort) return { ok: false, error: 'OP_CANCELLED' };
  if (runner.taskRunTaskId && !isTaskRunCurrent(taskId, taskRunId)) {
    return { ok: false, error: 'STALE_TASK_RUN' };
  }
  runner.running = true;
  runner.taskRunId = taskRunId;
  runner.taskRunTaskId = taskId;
  runner.abort = false;
  runner.pause = false;
  runner.schedulePauseRequested = false;
  runner.skipCurrent = false;
  runner.pauseLogged = false;
  runner.pausePublished = false;

  try {
    let config = await getAllConfig();
    let task = config.task;
    if (!task || task.id !== taskId) {
      return { ok: false, error: 'TASK_NOT_FOUND' };
    }

    if (!isTaskRunCurrent(taskId, taskRunId)) return { ok: false, error: 'STALE_TASK_RUN' };
    task.execution = { ...(task.execution || {}), taskRunId };
    if (await pauseAtDeliveryScheduleBoundary(task, config.settings || {}, new Date())) {
      return { ok: true, task, scheduled: true };
    }

    task.status = TASK_STATUS.RUNNING;
    task.updatedAt = Date.now();
    await publishTask(task);

    // 队列以预览快照为准（不是回页后再猜）。确认启动时已经按当前
    // 选择构建了队列；刷新并继续时更要保留“当前刷新批次”，不能从
    // 合并后的历史 results 重新把上一批岗位放回队列。
    {
      const persistedQueue = Array.isArray(task.queue) ? task.queue : null;
      const rebuilt = persistedQueue
        ? persistedQueue.map((q, index) => ({
            ...q,
            index,
            status: ['pending', 'done', 'skipped', 'failed'].includes(q.status)
              ? q.status
              : 'pending'
          }))
        : buildDeliveryQueue(task.results || [], { selectedOnly: true });
      task.queue = rebuilt;
      if (task.queueCursor == null) task.queueCursor = 0;
      await publishTask(task);
    }
    const queue = task.queue.map((q) => {
      const row = (task.results || []).find((r) => r.job?.jobId === q.jobId);
      return row || {
        decision: 'pass',
        selected: true,
        job: {
          jobId: q.jobId,
          title: q.title,
          company: q.company,
          href: q.href,
          securityId: q.securityId,
          location: q.location || '',
          lid: q.lid || '',
          listHref: task.listHref
        }
      };
    });
    await log('info', '开始队列投递：共 ' + queue.length + ' 岗；锚点 ' + String(task.listHref || '无').slice(0, 120) + (task.listExpectLabel ? ('；求职期望 ' + String(task.listExpectLabel).slice(0, 40)) : ''));
    if (task.listHref && /web\/geek\/jobs/.test(String(task.listHref)) && !/city=/.test(String(task.listHref))) {
      await log('warn', '[列表页] 锚点 URL 缺少 city 参数，返回列表时可能丢失城市/筛选，投递中将持续核对左侧列表状态', {
        href: String(task.listHref).slice(0, 160)
      });
    }
    // 连续「活跃度未知」计数从本次批次开始
    runner.consecutiveUnknownActive = 0;

    // 投递前锚点一致性预检：预览时保存的列表锚点（task.listHref）必须与当前列表页一致。
    // 若不一致（用户切了搜索词/筛选、页面被替换或刷新成新列表），岗位集合已变化，
    // 逐岗点卡片会读不到活跃度、连续 3 岗「未知」后被动暂停——不如在投递前就停下来，
    // 明确提示用户「岗位列表已变化，请重新预览」。
    if (task.listHref && task.execution?.listTabId) {
      try {
        const fp = await getListTabFingerprint(task.execution.listTabId);
        const sourceContext = task.sourceContext || {};
        const currentUrl = String(fp.url || '');
        const isSearchSource = sourceContext.sourceType === JOB_SOURCE_TYPES.SEARCH;
        const anchor = resolveBossJobListUrl({ candidate: task.listHref });
        let currentSourceContext = null;
        if (isSearchSource) {
          // Search filters can live in the SPA request/DOM rather than the URL.
          // Read the source context from the saved list tab before comparing the
          // anchor so a changed degree/experience filter cannot silently reuse
          // the old preview queue.
          const sourceRead = await sendToBoss(
            MSG.GET_JOB_SOURCE_CONTEXT,
            { refreshExpectations: false },
            { tabId: task.execution.listTabId, forceInject: false }
          ).catch(() => null);
          if (sourceRead?.ok && sourceRead.context) currentSourceContext = sourceRead.context;
        }
        const sourceMatches = !currentSourceContext || (
          sameJobSourceContext(sourceContext, currentSourceContext) &&
          sameFilterSignature(sourceContext.filterSignature, currentSourceContext.filterSignature)
        );
        // Search filters are represented in the saved filter signature and can
        // be absent from BOSS's shortened SPA URL. Prefer the live source
        // context when available; the stable URL identity remains a fallback
        // for older content scripts that cannot report it.
        const same = isSearchSource
          ? (currentSourceContext
            ? sourceMatches
            : normalizeSearchSourceIdentity(anchor) === normalizeSearchSourceIdentity(currentUrl))
          : sameJobListUrl(anchor, currentUrl);
        if (same === false) {
          try { await softReturnToList(task); } catch (_) {}
          runner.pause = true;
          task.status = TASK_STATUS.PAUSED;
          task.awaitingUserRetry = true;
          task.pauseReason = `岗位列表已变化（当前列表与预览时不一致，可能切换了搜索/筛选），请重新扫描预览后再投递`;
          await log('warn', '[列表页] ' + task.pauseReason, {
            anchor: String(anchor).slice(0, 160),
            currentUrl: currentUrl.slice(0, 160),
            sourceType: sourceContext.sourceType || '',
            currentSourceContext,
            sourceMatches
          });
          await publishTask(task);
          return 'limited';
        }
        await log('info', '[列表页] 投递前锚点核对：当前列表与预览一致（岗位集合未变化）', {
          anchor: String(anchor).slice(0, 120),
          currentUrl: currentUrl.slice(0, 120),
          sourceType: sourceContext.sourceType || '',
          same: String(same),
          sourceMatches
        });
      } catch (_) {
        // 预检失败不阻塞：逐岗核对与防级联保护仍兜底
      }
    }

    // 列表页内容脚本版本一次性同步：扩展升级/重载后，未刷新的 BOSS 页仍运行旧版
    // 内容脚本，投递首个关键操作会触发 sendToBoss 的「版本热更重注入」——
    // contentInstanceId 变化会被指纹误判为「左侧页面外部变化」而偶发暂停
    // （用户观察到的「无缘无故刷新」）。批次开始先对准版本，之后指纹全程稳定。
    if (task.execution?.listTabId) {
      try {
        const pong = await chrome.tabs
          .sendMessage(task.execution.listTabId, { type: MSG.PING, payload: {} })
          .catch(() => null);
        const contentVersion = String(pong?.contentVersion || '');
        if (!pong?.ok || (BHT_RUNTIME_VERSION !== 'unknown' && contentVersion !== BHT_RUNTIME_VERSION)) {
          await forceInjectContent(task.execution.listTabId);
          await log('info', `[列表页] 内容脚本版本已同步（v${contentVersion || '未知'} → v${BHT_RUNTIME_VERSION}），本批次页面实例保持稳定`, {});
        }
      } catch (_) {
        // 同步失败不阻塞：后续关键操作仍会按需注入，防级联保护兜底
      }
    }

    for (let qi = 0; qi < queue.length && isTaskRunCurrent(taskId, taskRunId); qi++) {
      const row = queue[qi];
      const boundary = await waitForRunnableQueueBoundary(taskId);
      if (!boundary.ok) break;
      if (!isTaskRunCurrent(taskId, taskRunId)) return { ok: false, error: 'STALE_TASK_RUN' };
      config = boundary.config;
      task = boundary.task;

      // 持久化游标：queue 状态优先（SW 重启后仍能续跑）
      const qMeta = (task.queue || [])[qi] || (task.queue || []).find((x) =>
        jobsShareMergeIdentity(x, row.job || {})
      );
      // "继续" means move past a failed job. The explicit retry action resets
      // its queue entry to pending, so only that action may run it again.
      if (qMeta && (
        qMeta.status === 'done' ||
        qMeta.status === 'skipped' ||
        qMeta.status === 'failed'
      )) {
        continue;
      }
      const item = task.items.find((x) => jobsShareMergeIdentity(x, row.job || {}));
      if (item && (item.state === 'COMPLETED' || item.state === 'SKIPPED')) {
        if (qMeta && qMeta.status === 'pending') {
          qMeta.status = item.state === 'COMPLETED' ? 'done' : 'skipped';
          await publishTask(task);
        }
        continue;
      }
      // 写入 nextJobId 便于恢复
      task.nextJobId = row.job?.jobId || null;
      task.currentJobId = row.job?.jobId || null;

      task.queueCursor = qi;
      await publishTask(task);
      await log('info', '队列进度 ' + (qi + 1) + '/' + queue.length + '：' + (row.job?.title || '') + ' @ ' + (row.job?.company || ''), {
        jobId: row.job?.jobId
      });
      // 回列表改在 processOneJob 之后统一做一次

      // assertBossContext before process
      {
        let guard = await assertBossContext();
        if (!guard.ok && task.execution?.listTabId) {
          try {
            const listTab = await chrome.tabs.get(task.execution.listTabId);
            if (isBossTab(listTab)) guard = { ok: true, tab: listTab };
          } catch (_) {}
        }
        if (!guard.ok) {
          runner.pause = true;
          task.status = TASK_STATUS.PAUSED;
          task.pauseReason = guard.message;
          await publishTask(task);
          await log("warn", guard.message);
          break;
        }
      }

      // 页面检查可能跨过时间窗边界；在当前岗位产生副作用前再检查一次。
      config = await getAllConfig();
      task = config.task;
      if (!task || await pauseAtDeliveryScheduleBoundary(task, config.settings || {}, new Date())) break;
      let outcome = await processOneJob(task, row, config);
      // processOneJob 会更新 item/reasons/counters；必须先持久化再重新读取配置，
      // 否则失败计数和具体原因会被旧 storage 快照覆盖成 0/空。
      task.updatedAt = Date.now();
      await publishTask(task);
      await debugLog('background.task', 'job_process_returned', {
        taskId: task.id,
        jobId: row.job?.jobId || '',
        outcome,
        counters: task.counters,
        item: task.items?.find((entry) => entry.jobId === row.job?.jobId) || null,
        pauseReason: task.pauseReason || ''
      }, outcome === 'failed' ? 'error' : 'debug');
      try {
        config = await getAllConfig();
        task = config.task || task;
        if (task?.queue) {
          const q = task.queue.find((x) => x.jobId === row.job?.jobId);
          if (q) {
            q.status = outcome === 'success'
              ? 'done'
              : outcome === 'skipped'
                ? 'skipped'
                : outcome === 'limited' || outcome === 'aborted'
                  ? 'pending'
                  : 'failed';
            if (q.status === 'pending') delete q.finishedAt;
            else q.finishedAt = Date.now();
            q.outcome = outcome;
          }
          // 一份一份投：成功/跳过/失败都记入已投，避免下一轮又点回同一岗
          if (row.job?.jobId && (outcome === 'success' || outcome === 'skipped' || outcome === 'failed')) {
            const id = String(row.job.jobId);
            const prev = Array.isArray(task.testedJobIds) ? task.testedJobIds.map(String) : [];
            if (!prev.includes(id)) task.testedJobIds = [...prev, id];
          }
          // 跳过（HR 活跃不满足等）证明队列健康：打断连续失败计数，失败与跳过穿插时不再误熔断
          if (outcome === 'skipped') task.consecutiveFails = 0;
          await publishTask(task);
        }
        await log('info', '队列项结果：' + (row.job?.title || '') + ' → ' + outcome + '（' + (qi + 1) + '/' + queue.length + '）', { jobId: row.job?.jobId });
      } catch (_) {}

      // 投递一份：跳过（含 HR 活跃不满足）不算投递，自动顺延下一个待投；遇到满足的投递成功即停
      if (task.testDelivery && outcome === 'skipped') {
        const nextPick = pickNextTestDeliveryJob({
          results: task.results || [],
          items: task.items || [],
          queue: task.queue || [],
          extraDoneIds: task.testedJobIds || []
        });
        if (nextPick.ok && nextPick.pick?.job?.jobId) {
          const nextId = String(nextPick.pick.job.jobId);
          task.queue = [...(task.queue || [])];
          if (!task.queue.some((x) => String(x.jobId || '') === nextId)) {
            task.queue.push({
              index: task.queue.length,
              jobId: nextId,
              title: nextPick.pick.job.title || '',
              company: nextPick.pick.job.company || '',
              location: nextPick.pick.job.location || '',
              lid: nextPick.pick.job.lid || '',
              href: nextPick.pick.job.href || '',
              securityId: nextPick.pick.job.securityId || '',
              status: 'pending'
            });
          }
          queue.push({
            decision: 'pass',
            selected: true,
            job: {
              jobId: nextId,
              title: nextPick.pick.job.title || '',
              company: nextPick.pick.job.company || '',
              location: nextPick.pick.job.location || '',
              lid: nextPick.pick.job.lid || '',
              href: nextPick.pick.job.href || '',
              securityId: nextPick.pick.job.securityId || '',
              listHref: task.listHref
            }
          });
          await publishTask(task);
          await log('info', `[投递一份] 已跳过（不计入投递），顺延下一岗「${nextPick.pick.job.title || ''}」@ ${nextPick.pick.job.company || ''}`, { jobId: nextId });
          continue;
        }
      }
      if (task.testDelivery && outcome === 'success') {
        // A single-delivery run exits before the normal batch accounting path;
        // count the completed job before breaking so success and processed stay consistent.
        task.counters.processed += 1;
        task.updatedAt = Date.now();
        await publishTask(task);
        break;
      }

      // 失败后等待用户：关闭=保持暂停不自动继续；重试=重置当前岗位后再跑一次
      while (outcome === 'failed') {
        if (runner.abort) {
          outcome = 'aborted';
          break;
        }
        // 环境类失败（页面加载/触发/图片/首段发送等基础设施问题）：自动继续下一岗，
        // 只连续达到阈值才暂停，避免单个慢页面卡住整批并反复暂停等待用户。
        if (row?.envAutoSkip === true) {
          delete row.envAutoSkip;
          // 图片/首段发送类环境失败可能仍在会话页：先回列表再继续，避免下一岗状态错乱
          try { await softReturnToList(task); } catch (_) {}
          const threshold = Math.max(1, Number(config?.settings?.consecutiveFailPause || 3));
          if (task.consecutiveFails >= threshold) {
            task.status = TASK_STATUS.PAUSED;
            task.pauseReason = reasonText(REASON.EXEC_CONSECUTIVE_FAIL);
            task.awaitingUserRetry = true;
            task.uiErrorDismissed = false;
            task.retryCurrent = false;
            task.errorKey = [task.id || '', row.job?.jobId || '', task.pauseReason || ''].join('|');
            task.lastErrorDetail = ['岗位：' + (row.job?.title || ''), '公司：' + (row.job?.company || ''), '原因：' + ((task.items.find((x) => x.jobId === row.job.jobId) || {}).reasons || []).join('；')].filter(Boolean).join('\n');
            runner.pause = true;
            await publishTask(task);
            if (!runner.pauseLogged) { runner.pauseLogged = true; await log('error', task.pauseReason); }
            await waitWhilePaused();
            if (runner.abort) {
              outcome = 'aborted';
              break;
            }
            config = await getAllConfig();
            task = config.task;
            if (!task) break;
            task.status = TASK_STATUS.RUNNING;
            task.pauseReason = '';
            task.awaitingUserRetry = false;
            task.consecutiveFails = 0;
            task.retryCurrent = false;
            await publishTask(task);
            break;
          }
          task.awaitingUserRetry = false;
          task.status = TASK_STATUS.RUNNING;
          task.pauseReason = '';
          await log('warn', `[自动跳过] 岗位页面环境异常，已自动继续（连续失败 ${task.consecutiveFails}/${threshold} 次，达到 ${threshold} 次将暂停）：` + (itemErrorHint(task, row) || '页面未就绪'), {
            jobId: row.job?.jobId || ''
          });
          await publishTask(task);
          break;
        }
        // 回列表，避免卡在会话页
        try { await softReturnToList(task); } catch (_) {}
        await sleep(400);

        config = await getAllConfig();
        task = config.task;
        if (!task) break;

        task.status = TASK_STATUS.PAUSED;
        task.awaitingUserRetry = true;
        task.uiErrorDismissed = false;
        task.retryCurrent = false;
        task.pauseReason = task.pauseReason || itemErrorHint(task, row) || '岗位处理失败，请查看原因后重试';
        task.errorKey = [task.id || '', row.job?.jobId || '', task.pauseReason || ''].join('|');
        task.lastErrorDetail = ['岗位：' + (row.job?.title || ''), '公司：' + (row.job?.company || ''), '原因：' + ((task.items.find((x) => x.jobId === row.job.jobId) || {}).reasons || []).join('；')].filter(Boolean).join('\n');
        runner.pause = true;
        await publishTask(task);
        await waitWhilePaused();
        if (runner.abort) {
          outcome = 'aborted';
          break;
        }

        config = await getAllConfig();
        task = config.task;
        if (!task) break;
        // 唤醒即恢复运行状态：RESUME_TASK 的 RUNNING 写入可能与循环的旧快照发布竞态，
        // 若循环带着 paused 状态继续发布，面板会一直显示「已暂停」（后台实际仍在投递）。
        task.status = TASK_STATUS.RUNNING;
        task.pauseReason = '';
        const it = task.items?.find((x) => x.jobId === row.job.jobId);
        if (it && it.state === 'NOT_STARTED' && task.retryCurrent === true) {
          // 用户点了重试：再试当前岗位
          task.retryCurrent = false;
          await publishTask(task);
          outcome = await processOneJob(task, row, config);
          task.updatedAt = Date.now();
          await publishTask(task);
          await debugLog('background.task', 'job_retry_returned', {
            taskId: task.id,
            jobId: row.job?.jobId || '',
            outcome,
            counters: task.counters,
            item: task.items?.find((entry) => entry.jobId === row.job?.jobId) || null
          }, outcome === 'failed' ? 'error' : 'debug');
          continue;
        }
        // 用户关闭后点继续：不重试当前失败项，进入下一岗
        task.retryCurrent = false;
        task.awaitingUserRetry = false;
        // 手动继续时不把历史失败累计成自动熔断
        task.consecutiveFails = 0;
        await publishTask(task);
        break;
      }

      if (task.targetMode === true && isTargetDeliveryReached(task)) {
        task.counters.processed += 1;
        task.updatedAt = Date.now();
        await publishTask(task);
        await log('success', `[目标模式] 本岗位完成后已达到目标：成功 ${task.counters?.success || 0}/${task.targetCount}`, {
          taskId: task.id,
          jobId: row.job?.jobId || ''
        });
        break;
      }
      if (outcome === 'limited') break;
      if (outcome === 'aborted') break;

      // 双页模式：工作页直接打开下一岗 href，正常路径不再 RETURN_TO_LIST
      // （失败暂停时 while 里仍会尝试回列表，便于用户操作）
      task.counters.processed += 1;
      task.updatedAt = Date.now();
      await publishTask(task);

      if (task.consecutiveFails >= (config.settings.consecutiveFailPause || 3)) {
        task.status = TASK_STATUS.PAUSED;
        task.pauseReason = reasonText(REASON.EXEC_CONSECUTIVE_FAIL);
        runner.pause = true;
        await publishTask(task);
        if (!runner.pauseLogged) { runner.pauseLogged = true; await log('error', task.pauseReason); }
        break;
      }

      // 当前岗位已处理完；若期间越过时间窗，立即暂停，不再等待普通投递间隔。
      config = await getAllConfig();
      task = config.task || task;
      if (await pauseAtDeliveryScheduleBoundary(task, config.settings || {}, new Date())) break;

      // minJobInterval guard：未触发沟通的跳过（HR活跃/去重/环境异常等）不算投递，
      // 不等待投递间隔直接继续；已触发「立即沟通」的跳过（如会话未确认
      // conversation_not_found）仍保留间隔，避免对 BOSS 连续触发；
      // 等待前把间隔写入日志；批次最后一岗不再等待。
      if (qi >= queue.length - 1) {
        // 最后一项：批次结束
      } else if (outcome === 'skipped' && !hasChatCheckpoint(item)) {
        await log('info', '[队列] 跳过（未投递），无需等待投递间隔，继续下一岗…');
      } else {
        let iv = config.settings.jobIntervalMs || [29000, 31000];
        if (Array.isArray(iv) && iv[0] < 1000) iv = [29000, 31000];
        const waitMs = randomBetween(iv);
        await log('info', `[队列] 等待投递间隔 ${Math.max(1, Math.round(waitMs / 1000))} 秒后继续下一岗…`);
        await waitDeliveryInterval(task, waitMs);
      }
    }

    if (!isTaskRunCurrent(taskId, taskRunId)) return { ok: false, error: 'STALE_TASK_RUN' };
    config = await getAllConfig();
    task = config.task;
    if (task) {
      if (runner.abort || task.status === TASK_STATUS.STOPPED) {
        task.status = TASK_STATUS.STOPPED;
        setTaskTerminalSignal(task, TASK_STATUS.STOPPED);
        await log('warn', taskSummaryText(task, TASK_STATUS.STOPPED));
      } else if (task.status === TASK_STATUS.PAUSED || runner.pause) {
        task.status = TASK_STATUS.PAUSED;
        await log('warn', task.pauseReason || '任务已暂停');
      } else {
        task.status = TASK_STATUS.COMPLETED;
        setTaskTerminalSignal(task, TASK_STATUS.COMPLETED);
        await log('success', taskSummaryText(task, TASK_STATUS.COMPLETED));
      }
      // 单份投完后：自动勾选剩余未投通过岗，便于立刻「批量投递」
      if (task.testDelivery || task.testJobId) {
        const done = collectDoneJobIds(task.items, task.queue, task.testedJobIds);
        task.results = (task.results || []).map((r) => ({
          ...r,
          selected: r?.decision === 'pass' && r?.job?.jobId && !done.has(String(r.job.jobId))
        }));
        const remain = new Set(
          (task.results || [])
            .filter((r) => r?.selected && r?.job?.jobId)
            .map((r) => String(r.job.jobId))
        );
        task.items = (task.items || []).map((it) => ({
          ...it,
          selected: remain.has(String(it.jobId || ''))
        }));
        // 结束单份标记，但保留 testedJobIds 供后续去重
        task.testDelivery = false;
        task.testJobId = null;
      }
      task.updatedAt = Date.now();
      task.currentJobId = null;
      await publishTask(task);
    }
    return { ok: true, task };
  } catch (err) {
    await debugLog('background.task', 'runner_exception', { taskId, error: serializeError(err) }, 'error');
    await log('error', `任务异常：${err?.message || err}`, { error: serializeError(err) });
    const config = await getAllConfig();
    if (config.task?.id === taskId && config.task?.execution?.taskRunId === taskRunId && isTaskRunCurrent(taskId, taskRunId)) {
      config.task.status = TASK_STATUS.FAILED;
      config.task.updatedAt = Date.now();
      await publishTask(config.task);
    }
    return { ok: false, error: String(err?.message || err) };
  } finally {
    try {
      const all = await getAllConfig();
      if (all.task?.id === taskId && all.task?.execution?.taskRunId === taskRunId && all.task?.execution?.workerTabId) {
        await closeConversationWorkerTab(all.task, all.task.execution.workerTabId, {
          reason: '任务循环结束，清理遗留沟通执行页'
        });
      }
    } catch (_) {}
    if (isTaskRunCurrent(taskId, taskRunId)) {
      runner.running = false;
      runner.schedulePauseRequested = false;
    }
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const { type } = message || {};
  const clientVersion = String(message?.clientVersion || '');
  let { payload } = message || {};
  (async () => {
    if (VERSION_GUARDED_MESSAGES.has(type) && clientVersion !== BHT_RUNTIME_VERSION) {
      return {
        ok: false,
        error: 'EXTENSION_VERSION_MISMATCH',
        message: `扩展界面与后台版本不一致（界面 ${clientVersion || '未知'} / 后台 ${BHT_RUNTIME_VERSION}）。请在扩展管理页重新加载扩展，再刷新 BOSS 页面`,
        runtimeVersion: BHT_RUNTIME_VERSION,
        clientVersion
      };
    }
    switch (type) {
      case MSG.CHECK_UPDATE:
        return await updateChecker.check({ force: payload?.force === true });
      case MSG.CLAIM_UPDATE_REMINDER:
        return await updateChecker.claimReminder(payload?.version);
      case MSG.CONFIRM_UPDATE_REMINDER:
        return await updateChecker.confirmReminder(payload?.claimId);
      case MSG.CANCEL_UPDATE_REMINDER:
        return await updateChecker.cancelReminder(payload?.claimId);
      case MSG.GET_BOSS_GREETING: {
        const guard = await assertBossContext(sender);
        if (!guard.ok) return guard;
        return await sendToBoss(MSG.GET_BOSS_GREETING, {}, { tabId: guard.tab.id });
      }
      case MSG.SET_BOSS_GREETING: {
        const guard = await assertBossContext(sender);
        if (!guard.ok) return guard;
        const result = await sendToBoss(MSG.SET_BOSS_GREETING, payload || {}, { tabId: guard.tab.id });
        await log(result?.ok ? 'success' : 'error', result?.ok
          ? ('BOSS 自动招呼已' + (result.enabled ? '开启' : '关闭') + '并完成回验')
          : (result?.message || '修改 BOSS 自动招呼失败'));
        if (result?.ok) {
          const all = await getAllConfig();
          if (all.task) {
            all.task.bossGreetingSnapshot = {
              ok: true,
              enabled: result.enabled === true,
              status: result.enabled ? 'on' : 'off',
              templateId: result.templateId || '',
              text: result.text || '',
              syncedAt: result.syncedAt || Date.now(),
              source: result.source || 'boss-api'
            };
            await publishTask(all.task);
          }
        }
        return result;
      }
      case MSG.SAVE_BOSS_GREETING_TEXT: {
        const guard = await assertBossContext(sender);
        if (!guard.ok) return guard;
        const result = await sendToBoss(MSG.SAVE_BOSS_GREETING_TEXT, payload || {}, { tabId: guard.tab.id });
        await log(result?.ok ? 'success' : 'error', result?.ok
          ? 'BOSS 自动招呼话术已保存并完成回验'
          : (result?.message || '保存 BOSS 自动招呼话术失败'));
        if (result?.ok) {
          const all = await getAllConfig();
          if (all.task) {
            all.task.bossGreetingSnapshot = {
              ok: true,
              enabled: result.enabled === true,
              status: result.enabled ? 'on' : 'off',
              templateId: result.templateId || '',
              text: result.text || '',
              syncedAt: result.syncedAt || Date.now(),
              source: result.source || 'boss-api'
            };
            await publishTask(all.task);
          }
        }
        return result;
      }
      case MSG.OPEN_BOSS_GREETING_SETTINGS: {
        const contextTab = await getActiveBossTab({ allowInactiveBossTab: true, sender });
        const tab = await chrome.tabs.create({
          url: 'https://www.zhipin.com/web/geek/notify-set?type=greetSet',
          active: true,
          ...(contextTab?.windowId != null ? { windowId: contextTab.windowId } : {})
        });
        return { ok: true, tabId: tab?.id || null, url: tab?.url || '' };
      }
      case MSG.GET_STATE: {
        const all = await getAllConfig();
        const tab = await getActiveBossTab({ sender });
        return {
          ok: true,
          ...all,
          activeTab: tab ? { id: tab.id, url: tab.url, title: tab.title } : null,
          activeIsBoss: Boolean(tab),
          senderTab: sender?.tab ? { id: sender.tab.id, url: sender.tab.url || '' } : null,
          bossOnly: true,
          runtimeVersion: BHT_RUNTIME_VERSION,
          runner: runnerSnapshot()
        };
      }
      case MSG.GET_RUNNER_STATE:
        return {
          ok: true,
          runtimeVersion: BHT_RUNTIME_VERSION,
          now: Date.now(),
          runner: runnerSnapshot()
        };
      case MSG.SAVE_SETTINGS: {
        await saveSettings(payload);
        // SAVE_SETTINGS accepts a partial patch. Resolve the persisted full
        // settings before updating in-memory diagnostics and the schedule
        // alarm, otherwise saving an unrelated field clears the alarm.
        const savedSettings = (await getAllConfig()).settings || {};
        await syncDebugLoggingSetting(savedSettings);
        await configureDeliveryScheduleAlarm(savedSettings);
        await enforceDeliverySchedule('settings_changed');
        await debugLog('background.settings', 'saved', {
          debugLoggingEnabled,
          splitViewEnabled: true,
          backgroundDeliveryEnabled: true,
          scheduledDeliveryEnabled: savedSettings.scheduledDeliveryEnabled === true
        });
        return { ok: true };
      }
      case MSG.SAVE_FILTERS:
        await saveFilters(payload);
        return { ok: true };
      case MSG.SAVE_TEMPLATE:
        await saveMessageTemplate(payload);
        return { ok: true };
      case MSG.SAVE_LISTS:
        await saveLists(payload);
        return { ok: true };
      case MSG.SAVE_RESUMES:
        await saveResumes(payload);
        return { ok: true };
      case MSG.SAVE_BINDINGS:
        await saveBindings(payload);
        return { ok: true };
      case MSG.RUN_PREVIEW: {
      return await withRunnerAdmission('previewing', async (previewRunId) => {
          const guard = await assertBossContext(sender);
          if (!guard.ok) {
            await log("warn", guard.message);
            return guard;
          }
          return await runPreview(payload || {}, guard.tab, previewRunId);
        });
      }
      case MSG.REFRESH_AND_CONTINUE: {
        return await withRunnerAdmission('previewing', async (previewRunId) => {
          const guard = await assertBossContext(sender);
          if (!guard.ok) {
            await log('warn', guard.message);
            return guard;
          }
          return await refreshAndContinue(payload || {}, guard.tab, previewRunId);
        });
      }
      case MSG.CONFIRM_AND_START: {
        return await withRunnerAdmission('starting', async () => {
        // CONFIRM_AND_START guard
        {
          const guard = await assertBossContext(sender);
          if (!guard.ok) {
            await log("warn", guard.message);
            return guard;
          }
        }
        const all = await getAllConfig();
        let task = all.task;
        if (!task) return { ok: false, error: 'NO_TASK' };
        if (!(task.results || []).length) {
          return { ok: false, error: 'NO_PREVIEW', message: '请先扫描预览，再批量投递' };
        }

        const targetMode = payload?.targetMode === true;
        const requestedTargetCount = Number(payload?.targetCount);
        const targetCount = Number.isFinite(requestedTargetCount)
          ? Math.max(1, Math.min(500, Math.floor(requestedTargetCount)))
          : 0;
        const targetNoNewRetryLimit = normalizeTargetNoNewRetryLimit(
          payload?.targetNoNewRetryLimit,
          all.settings?.targetNoNewRetryLimit
        );
        if (targetMode && !targetCount) {
          return { ok: false, error: 'TARGET_COUNT_INVALID', message: '目标模式需要设置 1-500 份成功投递目标' };
        }
        if (targetMode && !isRefreshableJobSourceContext(task.sourceContext)) {
          return { ok: false, error: 'JOB_SOURCE_NOT_RESTORABLE', message: '目标模式需要先扫描一批带可恢复来源的岗位列表（推荐、求职期望或搜索列表）' };
        }
        const previousTaskId = task.id;
        const freshTargetRun = targetMode &&
          [TASK_STATUS.COMPLETED, TASK_STATUS.STOPPED, TASK_STATUS.FAILED].includes(task.status);
        if (freshTargetRun) {
          task = createFreshTargetTask(task);
          await log('info', `[目标模式] 已结束任务 ${previousTaskId}，创建新一轮目标任务`, {
            previousTaskId,
            taskId: task.id,
            requestedTargetCount: targetCount
          });
        }
        task.targetMode = targetMode;
        task.targetCount = targetMode ? targetCount : 0;
        task.targetNoNewRetryLimit = targetMode ? targetNoNewRetryLimit : 0;
        task.targetNoNewRounds = 0;
        task.targetLastError = '';
        if (targetMode && isTargetDeliveryReached(task)) {
          task.status = TASK_STATUS.COMPLETED;
          task.pauseReason = '';
          task.awaitingUserRetry = false;
          task.updatedAt = Date.now();
          setTaskTerminalSignal(task, TASK_STATUS.COMPLETED);
          await publishTask(task);
          await log('info', `[目标模式] 目标已达到，忽略重复启动：成功 ${task.counters?.success || 0}/${targetCount}`, {
            taskId: task.id,
            targetCount
          });
          return {
            ok: true,
            alreadyCompleted: true,
            taskId: task.id,
            task,
            targetMode: true,
            targetCount
          };
        }
        if (targetMode && !task.targetStartedAt) task.targetStartedAt = Date.now();
        if (!targetMode) {
          delete task.targetStartedAt;
          delete task.targetRefreshCount;
          delete task.targetNoNewRetryLimit;
          delete task.targetNoNewRounds;
        }

        // 单份投完后 status 可能是 completed/stopped：允许直接进入批量
        const doneIds = collectDoneJobIds(task.items, task.queue, task.testedJobIds);

        let selectedIds = Array.isArray(payload?.selectedJobIds)
          ? payload.selectedJobIds.map(String).filter(Boolean)
          : [];
        // 去掉已投完的勾选
        selectedIds = selectedIds.filter((id) => !doneIds.has(id));
        if (!selectedIds.length) {
          // 自动勾选剩余未投通过岗（解决：投递一份后 results 只剩 1 个 selected）
          selectedIds = (task.results || [])
            .filter((r) => r?.decision === 'pass' && r?.job?.jobId && !doneIds.has(String(r.job.jobId)))
            .map((r) => String(r.job.jobId));
        }
        if (!selectedIds.length && !targetMode) {
          return {
            ok: false,
            error: 'NO_PENDING',
            message: '没有可批量投递的岗位。请重新扫描预览，或先用「投递一份」未投完的岗位'
          };
        }
        const setIds = new Set(selectedIds);
        task.results = (task.results || []).map((r) => ({
          ...r,
          selected: setIds.has(String(r.job?.jobId || ''))
        }));
        task.items = (task.items || []).map((it) => {
          const id = String(it.jobId || '');
          const selected = setIds.has(id);
          // 已完成的保留状态；待投的重置为可跑
          if (selected && !doneIds.has(id)) {
            return {
              ...it,
              selected: true,
              state: 'NOT_STARTED',
              reasons: [],
              lastError: '',
              completedAt: null
            };
          }
          return { ...it, selected };
        });
        // 补齐 items 里缺失的待投岗
        for (const id of selectedIds) {
          if ((task.items || []).some((it) => String(it.jobId) === id)) continue;
          const row = (task.results || []).find((r) => String(r.job?.jobId) === id);
          task.items = [
            ...(task.items || []),
            {
              jobId: id,
              company: row?.job?.company || '',
              title: row?.job?.title || '',
              location: row?.job?.location || '',
              lid: row?.job?.lid || '',
              securityId: row?.job?.securityId || '',
              state: 'NOT_STARTED',
              reasons: [],
              selected: true
            }
          ];
        }

        // 重建批量队列（保留已完成标记，供 loop 跳过）
        const rebuilt = buildDeliveryQueue(task.results || [], { selectedOnly: true });
        const prevQ = new Map((task.queue || []).map((q) => [String(q.jobId || ''), q]));
        task.queue = rebuilt.map((q, idx) => {
          const old = prevQ.get(String(q.jobId || ''));
          if (old && (old.status === 'done' || old.status === 'skipped' || old.status === 'failed')) {
            return { ...q, index: idx, status: old.status, outcome: old.outcome, finishedAt: old.finishedAt };
          }
          if (doneIds.has(String(q.jobId || ''))) {
            return { ...q, index: idx, status: 'done' };
          }
          return { ...q, index: idx, status: 'pending' };
        });
        task.queueCursor = Math.max(
          0,
          task.queue.findIndex((q) => q.status === 'pending')
        );
        if (task.queueCursor < 0) task.queueCursor = 0;

        // 退出单份测试模式
        task.testDelivery = false;
        task.testJobId = null;
        task.completionSignal = null;
        task.pauseReason = '';
        task.awaitingUserRetry = false;
        task.uiErrorDismissed = false;
        task.retryCurrent = false;
        task.consecutiveFails = 0;
        runner.taskRunTaskId = task.id;
        task.execution = { ...(task.execution || {}), taskRunId: runner.taskRunId };
        const scheduledStart = stageTaskForDeliverySchedule(task, all.settings || {}, new Date());
        const split = scheduledStart.waiting
          ? { ok: false, skipped: true, reason: 'waiting_for_schedule' }
          : await prepareDeliveryWorkspace(task, all.settings || {});
        if (split.background && !split.ok) {
          await pauseForWorkspaceProblem(task, split);
          return split;
        }
        await publishTask(task);
        if (runner.abort || task.status === TASK_STATUS.STOPPED) {
          return { ok: false, error: 'OP_CANCELLED', message: '任务已停止，未开始投递' };
        }
        if (split.ok) {
          await log('success', '[投递工作区] 职位列表在左侧，消息中心在右侧；可切换应用或最小化窗口，投递继续运行', {
            listTabId: split.listTabId,
            messageTabId: split.messageTabId
          });
        } else if (!split.skipped) {
          await log('warn', '[分屏] ' + (split.message || '自动分屏不可用，已回退为普通标签页'));
        }
        if (scheduledStart.waiting) {
          await log('info', task.pauseReason + '；待投 ' + selectedIds.length + ' 岗', {
            taskId: task.id,
            nextStartAt: task.scheduleNextStartAt
          });
        } else {
          await log('info', '批量投递启动：待投 ' + selectedIds.length + ' 岗（已跳过已完成 ' + doneIds.size + '）');
          // async loop
          if (runner.abort || task.status === TASK_STATUS.STOPPED) {
            return { ok: false, error: 'OP_CANCELLED', message: '任务已停止，未开始投递' };
          }
          if (targetMode) runTargetDeliveryLoop(task.id, runner.taskRunId);
          else runTaskLoop(task.id, runner.taskRunId);
        }
        return {
          ok: true,
          taskId: task.id,
          freshTargetRun,
          previousTaskId: freshTargetRun ? previousTaskId : null,
          splitView: split,
          pending: selectedIds.length,
          scheduled: scheduledStart.waiting,
          nextStartAt: task.scheduleNextStartAt || null,
          targetMode,
          targetCount: targetMode ? targetCount : 0,
          targetNoNewRetryLimit: targetMode ? targetNoNewRetryLimit : 0
        };
        });
      }
      case MSG.RUN_TEST_DELIVERY:
      case 'BHT_RUN_TEST_DELIVERY': {
        return await withRunnerAdmission('starting', async () => {
        let guard = null;
        {
          await log('info', '[投递一份] 收到启动请求', {
            senderTab: sender?.tab ? { id: sender.tab.id, url: sender.tab.url || '' } : null
          });
          guard = await assertBossContext(sender);
          if (!guard.ok) {
            await log('warn', guard.message);
            return guard;
          }
        }
        const all = await getAllConfig();
        let task = all.task;
        if (!task || !(task.results || []).length) {
          return { ok: false, error: 'NO_PREVIEW', message: '请先扫描预览，再使用「投递一份」' };
        }

        // The floating panel can remain open on an older/duplicate BOSS list
        // tab after a previous delivery created its isolated workspace. Do not
        // replace the saved delivery list with that sender tab: doing so makes
        // the next workspace check report BACKGROUND_LIST_MOVED and pauses
        // before any job is attempted. Prefer the task's still-valid list tab;
        // use the sender tab only when the task has no usable saved source.
        const savedListTab = task.execution?.listTabId != null
          ? await chrome.tabs.get(task.execution.listTabId).catch(() => null)
          : null;
        const savedListUrl = savedListTab?.url || savedListTab?.pendingUrl || '';
        const senderListUrl = guard.tab?.url || guard.tab?.pendingUrl || '';
        const workspaceActive = task.execution?.backgroundDeliveryActive === true;
        const savedIsList = Boolean(savedListTab && isBossJobListUrl(savedListUrl));
        const senderIsList = Boolean(guard.tab && isBossJobListUrl(senderListUrl));
        // When a delivery workspace is active, only a saved tab that is
        // already inside that workspace is authoritative. A duplicate tab in
        // the user's normal window must be left alone; prepareBackgroundWorkspace
        // will recover the live list tab from the popup. For a fresh task with
        // no active workspace, the tab that owns the panel is the natural
        // source, while an old saved list is only a fallback.
        const preferredListTab = workspaceActive
          ? (savedIsList && savedListTab.windowId === task.execution.backgroundWindowId ? savedListTab : null)
          : (senderIsList ? guard.tab : (savedIsList ? savedListTab : null));
        if (preferredListTab?.id) {
          payload = {
            ...(payload || {}),
            listTabId: preferredListTab.id,
            listWindowId: preferredListTab.windowId
          };
          if (savedListTab?.id === preferredListTab.id && guard.tab?.id !== preferredListTab.id) {
            await log('info', '[投递一份] 面板所在页不是当前后台工作页，沿用任务保存的职位列表 tab', {
              senderTabId: guard.tab?.id || null,
              savedListTabId: preferredListTab.id,
              savedListWindowId: preferredListTab.windowId
            });
          }
        }
        const wantId = payload?.jobId || (payload?.selectedJobIds && payload.selectedJobIds[0]) || null;
        // 单岗队列每次重建会丢掉旧 queue done，靠 testedJobIds / items 推进到下一岗
        const extraForPick = [...new Set((task.testedJobIds || []).map(String).filter(Boolean))];
        const picked = pickNextTestDeliveryJob({
          results: task.results || [],
          items: task.items || [],
          queue: task.queue || [],
          wantId,
          extraDoneIds: extraForPick
        });
        if (!picked.ok) {
          if (picked.error === 'ALL_TESTED') {
            await log('warn', '投递一份：通过岗位都已投过，请重新扫描预览或换一批岗位');
          }
          return picked;
        }
        const pick = picked.pick;
        const onlyId = pick.job.jobId;
        const remain = picked.remain;

        task.results = (task.results || []).map((r) => ({
          ...r,
          selected: r.job?.jobId === onlyId && r.decision === 'pass'
        }));

        // 只投这一岗：目标岗强制可跑；其它岗位取消 selected，已投状态保留
        {
          const hasItem = (task.items || []).some((it) => it.jobId === onlyId);
          if (hasItem) {
            task.items = (task.items || []).map((it) => {
              if (it.jobId !== onlyId) return { ...it, selected: false };
              return {
                ...it,
                selected: true,
                state: 'NOT_STARTED',
                reasons: [],
                lastError: '',
                completedAt: null
              };
            });
          } else {
            task.items = [
              ...(task.items || []).map((it) => ({ ...it, selected: false })),
              {
                jobId: onlyId,
                company: pick.job?.company || '',
                title: pick.job?.title || '',
                location: pick.job?.location || '',
                lid: pick.job?.lid || '',
                securityId: pick.job?.securityId || '',
                state: 'NOT_STARTED',
                reasons: [],
                selected: true
              }
            ];
          }

          task.queue = [
            {
              index: 0,
              jobId: pick.job.jobId,
              title: pick.job.title,
              company: pick.job.company,
              location: pick.job.location || '',
              lid: pick.job.lid || '',
              href: pick.job.href || '',
              securityId: pick.job.securityId || '',
              status: 'pending'
            }
          ];
          task.queueCursor = 0;
          task.currentJobId = onlyId;
          task.nextJobId = onlyId;
          task.consecutiveFails = 0;
          task.completionSignal = null;
        }

        if (payload?.listTabId) {
          task.execution = {
            ...(task.execution || {}),
            listTabId: payload.listTabId,
            listWindowId: payload.listWindowId || task.execution?.listWindowId || null
          };
        }
        task.testDelivery = true;
        task.testJobId = onlyId;
        task.testedJobIds = Array.from(new Set([...(task.testedJobIds || []).map(String), ...extraForPick]));
        task.pauseReason = '';
        task.awaitingUserRetry = false;
        runner.taskRunTaskId = task.id;
        task.execution = { ...(task.execution || {}), taskRunId: runner.taskRunId };
        const scheduledStart = stageTaskForDeliverySchedule(task, all.settings || {}, new Date());
        const split = scheduledStart.waiting
          ? { ok: false, skipped: true, reason: 'waiting_for_schedule' }
          : await prepareDeliveryWorkspace(task, all.settings || {});
        if (split.background && !split.ok) {
          await pauseForWorkspaceProblem(task, split);
          return split;
        }
        await publishTask(task);
        if (runner.abort || task.status === TASK_STATUS.STOPPED) {
          return { ok: false, error: 'OP_CANCELLED', message: '任务已停止，未开始投递' };
        }
        if (split.ok) {
          await log('success', '[投递工作区] 已打开左右窗口；可切换应用或最小化窗口，投递继续运行', {
            listTabId: split.listTabId,
            messageTabId: split.messageTabId
          });
        } else if (!split.skipped) {
          await log('warn', '[分屏] ' + (split.message || '自动分屏不可用，已回退为普通标签页'));
        }
        await log('info', scheduledStart.waiting
          ? task.pauseReason + '；已排队「' + (pick.job?.title || '') + '」'
          : '投递一份启动：本轮只投 1 岗「' +
              (pick.job?.title || '') +
              '」@ ' +
              (pick.job?.company || '') +
              '；剩余未投 ' +
              remain +
              ' 岗（活跃度不满足将自动顺延，投成功 1 岗后停止）',
        { jobId: onlyId, remain, nextStartAt: task.scheduleNextStartAt || null });
        if (!scheduledStart.waiting) {
          if (runner.abort || task.status === TASK_STATUS.STOPPED) {
            return { ok: false, error: 'OP_CANCELLED', message: '任务已停止，未开始投递' };
          }
          runTaskLoop(task.id, runner.taskRunId);
        }
        return {
          ok: true,
          testJobId: onlyId,
          job: pick.job,
          remain,
          splitView: split,
          scheduled: scheduledStart.waiting,
          nextStartAt: task.scheduleNextStartAt || null
        };
        });
      }

      case MSG.PAUSE_TASK:
        runner.pause = true;
        runner.schedulePauseRequested = false;
        {
          const all = await getAllConfig();
          if (all.task) {
            clearDeliverySchedulePause(all.task);
            all.task.pauseSource = 'user';
            all.task.status = TASK_STATUS.PAUSED;
            all.task.pauseReason = reasonText(REASON.EXEC_USER_PAUSE);
            await publishTask(all.task);
          }
        }
        await log('warn', '用户暂停任务');
        return { ok: true };
      case MSG.RESUME_TASK: {
        if (runner.stopping || runner.abort) {
          return { ok: false, error: 'OP_CANCELLED', message: '任务正在停止，请稍后重试' };
        }
        {
          const all0 = await getAllConfig();
          if (all0.task && all0.task.status !== TASK_STATUS.STOPPED) {
            all0.task.awaitingUserRetry = false;
            // payload.retry === true 表示弹窗「重试」：只重置当前失败岗位
            const wantRetry = Boolean(payload?.retry);
            if (wantRetry) {
              let curId = all0.task.currentJobId;
              if (!curId) {
                curId = [...(all0.task.items || [])].reverse().find((it) => it.state === 'FAILED')?.jobId || null;
                if (curId) all0.task.currentJobId = curId;
              }
              let resetFailedItem = false;
              all0.task.items = (all0.task.items || []).map((it) => {
                if (curId && it.jobId === curId && it.state === 'FAILED') {
                  resetFailedItem = true;
                  const legacyChatFailure = !hasChatCheckpoint(it) &&
                    /多个相似会话|会话未可靠打开|会话已打开|CONVERSATION_|CHAT_EDITOR/i.test(
                      [...(it.reasons || []), all0.task.pauseReason || ''].join(' ')
                    );
                  return {
                    ...it,
                    state: 'NOT_STARTED',
                    reasons: [],
                    ...(legacyChatFailure ? {
                      phase: JOB_PHASE.CHAT_TRIGGERED,
                      triggeredAt: it.triggeredAt || Date.now(),
                      beforeConversationKeys: it.beforeConversationKeys || []
                    } : {})
                  };
                }
                return it;
              });
              if (resetFailedItem) {
                all0.task.counters = all0.task.counters || { success: 0, skipped: 0, failed: 0, processed: 0 };
                all0.task.counters.failed = Math.max(0, Number(all0.task.counters.failed || 0) - 1);
                const queueItem = (all0.task.queue || []).find((entry) => entry.jobId === curId);
                if (queueItem) {
                  queueItem.status = 'pending';
                  delete queueItem.finishedAt;
                  delete queueItem.outcome;
                }
                all0.task.testedJobIds = (all0.task.testedJobIds || []).filter((jobId) => String(jobId) !== String(curId));
                await debugLog('background.task', 'retry_item_reset', {
                  taskId: all0.task.id,
                  jobId: curId,
                  counters: all0.task.counters,
                  checkpointPhase: all0.task.items.find((it) => it.jobId === curId)?.phase || ''
                });
              }
              all0.task.retryCurrent = true;
              all0.task.uiErrorDismissed = false;
              all0.task.consecutiveFails = 0;
              all0.task.pauseReason = '';
              all0.task.lastErrorDetail = '';
              all0.task.errorKey = '';
            } else {
              // 工具栏「继续」：不自动重置失败项，跳过它们往下跑
              all0.task.retryCurrent = false;
              all0.task.uiErrorDismissed = true;
              all0.task.pauseReason = '';
              all0.task.lastErrorDetail = '';
              all0.task.errorKey = '';
            }
            await publishTask(all0.task);
          }
          runner.pauseLogged = false;
          runner.pausePublished = false;
        }
        {
          const guard = await assertBossContext(sender);
          if (!guard.ok) {
            await log("warn", guard.message);
            return guard;
          }
        }
        const all = await getAllConfig();
        if (!all.task) return { ok: false, error: 'NO_TASK' };
        if (all.task.status === TASK_STATUS.STOPPED) {
          return { ok: false, error: 'TASK_STOPPED', message: '任务已停止，请重新扫描或重新启动投递' };
        }
        const resumeOwnsLoop = !runner.running;
        const resumeTaskRunId = resumeOwnsLoop
          ? uid('run')
          : String(all.task.execution?.taskRunId || runner.taskRunId || '');
        // 先把状态写回 RUNNING 再释放暂停：循环唤醒后读到的才是新状态，
        // 避免循环用旧 paused 快照发布导致面板一直显示「已暂停」。
        const scheduledResume = stageTaskForDeliverySchedule(all.task, all.settings || {}, new Date());
        if (scheduledResume.waiting) {
          runner.pause = true;
          const published = await publishTask(all.task);
          if (!published || runner.stopping || runner.abort || all.task.status === TASK_STATUS.STOPPED) {
            return { ok: false, error: 'OP_CANCELLED', message: '任务已停止，恢复操作已取消' };
          }
          await log('info', all.task.pauseReason, {
            taskId: all.task.id,
            nextStartAt: all.task.scheduleNextStartAt
          });
          return {
            ok: true,
            scheduled: true,
            nextStartAt: all.task.scheduleNextStartAt || null,
            message: all.task.pauseReason
          };
        }
        if (runner.stopping || runner.abort) {
          return { ok: false, error: 'OP_CANCELLED', message: '任务正在停止，恢复操作已取消' };
        }
        if (resumeOwnsLoop) {
          runner.taskRunId = resumeTaskRunId;
          runner.taskRunTaskId = all.task.id;
          all.task.execution = { ...(all.task.execution || {}), taskRunId: resumeTaskRunId };
          const workspace = await prepareDeliveryWorkspace(all.task, all.settings || {});
          if (workspace.background && !workspace.ok) {
            await pauseForWorkspaceProblem(all.task, workspace);
            return workspace;
          }
        }
        all.task.status = TASK_STATUS.RUNNING;
        all.task.pauseReason = '';
        // Clear the old pause generation before the write. A STOP_TASK arriving
        // during publish must be able to set abort=true and keep it set; doing
        // this after the await would let a late RESUME undo the stop request.
        runner.abort = false;
        const published = await publishTask(all.task);
        if (!published || runner.stopping || runner.abort || all.task.status === TASK_STATUS.STOPPED) {
          return { ok: false, error: 'OP_CANCELLED', message: '任务已停止，恢复操作已取消' };
        }
        runner.pause = false;
        if (resumeOwnsLoop) {
          if (all.task.targetMode === true) runTargetDeliveryLoop(all.task.id, resumeTaskRunId);
          else runTaskLoop(all.task.id, resumeTaskRunId);
        }
        await log('info', payload?.retry ? '重试当前岗位' : '继续任务');
        return { ok: true };
      }
      case MSG.STOP_TASK: {
        runner.stopping = true;
        const stopTaskId = String(runner.taskRunTaskId || '');
        const stopTaskRunId = String(runner.taskRunId || '');
        try {
        if (runner.previewing && !runner.running && !runner.targetLoop) {
          const cancelledPreviewRunId = runner.previewRunId;
          const previousPreviewTask = runner.previewPreviousTask;
          const previewRunPromise = activePreviewRun?.id === cancelledPreviewRunId
            ? activePreviewRun.promise
            : null;
          // 先使本轮 generation 失效，但在清理完成前保持门禁占用，
          // 防止新扫描读取到尚未回滚的预览任务快照。
          runner.previewRunId = '';
          runner.previewPhase = 'cancelling';
          await cancelActiveOperations('用户取消扫描预览');
          // Wait for the invalidated run to finish its publish/rollback and
          // close its worker before releasing admission to a new preview.
          if (previewRunPromise) {
            try { await previewRunPromise; } catch (_) {}
          }
          await discardCancelledPreviewTask(cancelledPreviewRunId, previousPreviewTask);
          runner.previewing = false;
          runner.previewStartedAt = 0;
          runner.previewScanStartedAt = 0;
          runner.previewScanFinishedAt = 0;
          runner.previewPhase = '';
          runner.previewScanned = 0;
          runner.previewPass = 0;
          runner.previewPreviousTask = null;
          const all = await getAllConfig();
          await log('warn', '用户已取消扫描预览');
          return { ok: true, previewCancelled: true, task: all.task || null };
        }
        if (runner.previewing && !runner.running && runner.targetLoop) {
          const cancelledPreviewRunId = runner.previewRunId;
          const previousPreviewTask = runner.previewPreviousTask;
          const previewRunPromise = activePreviewRun?.id === cancelledPreviewRunId
            ? activePreviewRun.promise
            : null;
          runner.abort = true;
          runner.pause = false;
          runner.previewRunId = '';
          runner.previewPhase = 'cancelling';
          await cancelActiveOperations('用户停止目标模式刷新');
          if (previewRunPromise) {
            try { await previewRunPromise; } catch (_) {}
          }
          await discardCancelledPreviewTask(cancelledPreviewRunId, previousPreviewTask);
          runner.previewing = false;
          runner.previewStartedAt = 0;
          runner.previewScanStartedAt = 0;
          runner.previewScanFinishedAt = 0;
          runner.previewPhase = '';
          runner.previewScanned = 0;
          runner.previewPass = 0;
          runner.previewPreviousTask = null;
          const all = await getAllConfig();
          if (all.task && !taskMatchesStopRequest(all.task, stopTaskId, stopTaskRunId)) {
            await debugLog('background.task', 'stale_stop_ignored', {
              taskId: all.task.id || null,
              taskRunId: all.task.execution?.taskRunId || '',
              requestedTaskId: stopTaskId || null,
              requestedTaskRunId: stopTaskRunId || null
            }, 'warn');
            return { ok: true, task: all.task, ignored: true };
          }
          if (all.task) {
            all.task.status = TASK_STATUS.STOPPED;
            all.task.pauseReason = all.task.targetLastError || '用户停止目标模式';
            all.task.awaitingUserRetry = false;
            all.task.updatedAt = Date.now();
            setTaskTerminalSignal(all.task, TASK_STATUS.STOPPED);
            await publishTask(all.task);
            await log('warn', taskSummaryText(all.task, TASK_STATUS.STOPPED));
            return { ok: true, task: all.task };
          }
          return { ok: true, task: null };
        }
        runner.abort = true;
        runner.pause = false;
        runner.schedulePauseRequested = false;
        await cancelActiveOperations('用户停止任务');
        {
          const all = await getAllConfig();
          if (all.task) {
            if (!taskMatchesStopRequest(all.task, stopTaskId, stopTaskRunId)) {
              await debugLog('background.task', 'stale_stop_ignored', {
                taskId: all.task.id || null,
                taskRunId: all.task.execution?.taskRunId || '',
                requestedTaskId: stopTaskId || null,
                requestedTaskRunId: stopTaskRunId || null
              }, 'warn');
              return { ok: true, task: all.task, ignored: true };
            }
            if (all.task.execution?.workerTabId) {
              await closeConversationWorkerTab(all.task, all.task.execution.workerTabId, {
                reason: '用户停止任务，关闭临时沟通执行页',
                publish: false
              });
            }
            all.task.status = TASK_STATUS.STOPPED;
            all.task.updatedAt = Date.now();
            setTaskTerminalSignal(all.task, TASK_STATUS.STOPPED);
            await publishTask(all.task);
            await log('warn', taskSummaryText(all.task, TASK_STATUS.STOPPED));
            return { ok: true, task: all.task };
          }
        }
        await log('warn', '用户停止任务：当前没有可汇报的任务');
        return { ok: true, task: null };
        } finally {
          runner.stopping = false;
        }
      }
      case MSG.SKIP_CURRENT: {
        // 若在等待用户重试的暂停中：直接标记当前岗位跳过，并清掉 skip 标志，避免下一岗被连带跳过
        if (runner.pause) {
          const all = await getAllConfig();
          if (all.task) {
            all.task.awaitingUserRetry = false;
            if (all.task.currentJobId && all.task.items) {
              all.task.items = all.task.items.map((it) =>
                it.jobId === all.task.currentJobId && (it.state === 'FAILED' || it.state === 'NOT_STARTED' || it.state === 'COMMUNICATION_CREATED' || it.state === 'PAUSED')
                  ? { ...it, state: 'SKIPPED', reasons: ['用户跳过'] }
                  : it
              );
              const q = (all.task.queue || []).find((x) => x.jobId === all.task.currentJobId);
              if (q) {
                q.status = 'skipped';
                q.finishedAt = Date.now();
                q.outcome = 'skipped';
              }
              all.task.counters = all.task.counters || {};
              all.task.counters.skipped = (all.task.counters.skipped || 0) + 1;
            }
            await publishTask(all.task);
          }
          runner.skipCurrent = false;
          runner.pause = false;
          await bumpDailyStat('skip');
          await log('warn', '已跳过当前岗位，继续下一岗');
          return { ok: true };
        }
        runner.skipCurrent = true;
        await log('warn', '将跳过当前岗位');
        return { ok: true };
      }
      case MSG.DISMISS_ERROR_MODAL:
      case 'BHT_DISMISS_ERROR_MODAL': {
        // 用户关闭错误弹窗：保持暂停，不自动重试、不进入下一岗
        runner.pause = true;
        runner.abort = false;
        const all = await getAllConfig();
        if (all.task) {
          all.task.awaitingUserRetry = false;
          all.task.uiErrorDismissed = true;
          all.task.retryCurrent = false;
          all.task.status = TASK_STATUS.PAUSED;
          all.task.updatedAt = Date.now();
          await publishTask(all.task);
        }
        await log('warn', '用户关闭错误提示，任务保持暂停（不会自动重试）');
        return { ok: true };
      }
      case MSG.EXPORT_CONFIG:
        return { ok: true, data: await exportAll() };
      case MSG.IMPORT_CONFIG:
        {
          const imported = await importAll(payload?.data || payload);
          await syncDebugLoggingSetting(imported.settings || {});
          await configureDeliveryScheduleAlarm(imported.settings || {});
          await enforceDeliverySchedule('config_imported');
        }
        return { ok: true };
      case MSG.GET_DEBUG_LOGS:
        {
          const config = await getAllConfig();
          const bossTabs = await chrome.tabs.query({ url: BOSS_MATCH_PATTERNS }).catch(() => []);
          return {
            ok: true,
            enabled: debugLoggingEnabled,
            meta: {
              version: chrome.runtime.getManifest().version,
              extensionId: chrome.runtime.id,
              exportedAt: new Date().toISOString(),
              sessionOnly: true,
              userAgent: globalThis.navigator?.userAgent || '',
              platform: globalThis.navigator?.platform || '',
              language: globalThis.navigator?.language || '',
              runner: sanitizeDebugValue({ ...runner, activeOperations: operations.size }),
              settings: sanitizeDebugValue({
                debugLoggingEnabled: config.settings?.debugLoggingEnabled === true,
                splitViewEnabled: true,
                backgroundDeliveryEnabled: true,
                messageMode: config.settings?.messageMode || '',
                consecutiveFailPause: config.settings?.consecutiveFailPause
              }),
              task: sanitizeDebugValue(config.task ? {
                id: config.task.id,
                status: config.task.status,
                revision: config.task.revision,
                counters: config.task.counters,
                currentJobId: config.task.currentJobId,
                nextJobId: config.task.nextJobId,
                pauseReason: config.task.pauseReason,
                lastErrorDetail: config.task.lastErrorDetail,
                awaitingUserRetry: config.task.awaitingUserRetry,
                queueCursor: config.task.queueCursor,
                queue: config.task.queue,
                items: config.task.items
              } : null),
              bossTabs: sanitizeDebugValue(bossTabs.map((tab) => ({
                id: tab.id,
                windowId: tab.windowId,
                active: tab.active,
                status: tab.status,
                title: tab.title,
                url: tab.url
              })))
            },
            logs: await getSessionDebugLogs()
          };
        }
      case MSG.SCAN_PROGRESS: {
        const count = Math.max(0, Number(payload?.count || 0));
        if (!runner.previewing || !count) return { ok: true, ignored: true };
        setPreviewPhase('collecting');
        setPreviewProgress(count, runner.previewPass || 0);
        return { ok: true };
      }
      case MSG.DEBUG_EVENT:
        if (!debugLoggingEnabled) return { ok: true, recorded: false };
        await appendSessionDebugLog({
          ts: Number(payload?.ts) || Date.now(),
          level: payload?.level || 'debug',
          scope: payload?.scope || 'content',
          event: payload?.event || 'event',
          taskId: payload?.taskId || null,
          data: sanitizeDebugValue(payload?.data || {})
        });
        return { ok: true, recorded: true };
      case MSG.CLEAR_LOGS:
        await clearLogs();
        return { ok: true };
      case MSG.CLEAR_HISTORY:
        await clearHistory();
        return { ok: true };
      case MSG.DIAGNOSE:
        return await sendToBoss(MSG.DIAGNOSE, payload || {});
      case MSG.PING:
        return { ok: true, from: 'background' };
      default:
        // content/log events ignored here
        if (type === MSG.LOG_EVENT || type === MSG.TASK_EVENT) return { ok: true };
        return { ok: false, error: 'UNKNOWN_TYPE', type };
    }
  })()
    .then(sendResponse)
    .catch(async (err) => {
      await debugLog('background.message', 'handler_exception', {
        type,
        sender: { tabId: sender?.tab?.id || null, url: sender?.url || sender?.tab?.url || '' },
        error: serializeError(err)
      }, 'error');
      sendResponse({ ok: false, error: String(err?.message || err), diagnostic: { error: serializeError(err) } });
    });
  return true;
});

// 供调试
globalThis.__BHT_BG__ = { runner, runPreview };
