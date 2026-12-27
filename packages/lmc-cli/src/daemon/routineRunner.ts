import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';
import { readPersistedSessions } from '@/persistence';
import { mergeMachineQuotaSnapshots, type AccountQuotaProvider } from 'lmc-wire';
import { hasAccountQuotaSource, readDashboardQuota } from './accountQuota';
import { postSessionPushEvent } from '@/modules/yulor/pushEvent';
import {
    createHttpKvClient,
    dispatchPromptToLocalSession,
    evaluateRoutineDue,
    inspectLocalSessionExecution,
    isRoutineAlreadyQueuedOnLocalSession,
    mutateRoutinesWithCas,
    QUOTA_KV_KEY,
    readRoutinesFromKv,
    type KvClient,
    type RoutineExecutionProbe,
    type ScheduledRoutine,
} from '@/modules/yulor/routines';
import { AgentMailClient } from '@/modules/agentMail/agentMail';

/**
 * Grace window given to the host that owns a routine's target session before
 * another online host steps in via remote AgentMail fallback. Two 15s local
 * ticks fit cleanly inside 30s while still falling back well within the 5m
 * catch-up window when the owning host is offline.
 */
export const DEFAULT_REMOTE_FALLBACK_DELAY_MS = 30_000;
export const DEFAULT_WAKE_TIMEOUT_MS = 20_000;
export const DEFAULT_WAKE_POLL_MS = 1_000;
export const DEFAULT_FIRST_RESPONSE_TIMEOUT_MS = 120_000;
export const DEFAULT_EXECUTION_TIMEOUT_MS = 600_000;
export const DEFAULT_MAX_ATTEMPTS = 3;
export const DEFAULT_RETRY_BACKOFFS_MS = [60_000, 180_000] as const;

export type RoutineRunState = 'dispatched' | 'running' | 'retrying' | 'verified' | 'failed';

export interface RoutineRunRecord {
    key: string; // `${routineId}::${bucket}`
    routineId: string;
    routineTitle: string;
    sessionId: string;
    bucket: string;
    prompt: string;
    local: boolean;
    state: RoutineRunState;
    attempt: number;
    maxAttempts: number;
    localId: string | null;
    dispatchedAt: number | null;
    startedAt: number | null;
    nextRetryAt: number | null;
    updatedAt: number;
    lastError: string | null;
}

export interface RoutineRunStateStore {
    load(): RoutineRunRecord[];
    save(records: RoutineRunRecord[]): void;
}

const MAX_PERSISTED_RUNS = 100;

export function createFileRoutineRunStateStore(filePath: string): RoutineRunStateStore {
    return {
        load() {
            try {
                if (!fs.existsSync(filePath)) return [];
                const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
                if (!Array.isArray(parsed)) return [];
                return parsed.filter((r): r is RoutineRunRecord => Boolean(r && typeof r === 'object' && typeof r.key === 'string' && typeof r.routineId === 'string'));
            } catch {
                return [];
            }
        },
        save(records: RoutineRunRecord[]) {
            try {
                fs.mkdirSync(path.dirname(filePath), { recursive: true });
                const trimmed = [...records]
                    .sort((a, b) => b.updatedAt - a.updatedAt)
                    .slice(0, MAX_PERSISTED_RUNS);
                const tmp = `${filePath}.${process.pid}.tmp`;
                fs.writeFileSync(tmp, JSON.stringify(trimmed, null, 2), 'utf8');
                fs.renameSync(tmp, filePath);
            } catch (error) {
                logger.debug('[DAEMON ROUTINES] failed to persist routine-runs.json', error);
            }
        },
    };
}

export function createMemoryRoutineRunStateStore(initial: RoutineRunRecord[] = []): RoutineRunStateStore {
    let items = [...initial];
    return {
        load: () => items.map(r => ({ ...r })),
        save: (records) => {
            items = records.slice(0, MAX_PERSISTED_RUNS).map(r => ({ ...r }));
        },
    };
}

export interface RoutineTickDeps {
    kv: KvClient;
    now: () => number;
    hasLocalSession: (sessionId: string) => boolean;
    dispatchLocal: (routine: ScheduledRoutine) => Promise<{ delivered: boolean; localId?: string; error?: string }>;
    dispatchRemote?: (routine: ScheduledRoutine) => Promise<{ delivered: boolean; error?: string }>;
    /** Optional check whether the same routine already has a waiting copy in the target session's queue; when true, advances the bucket without stacking a duplicate or burning maxRuns. */
    isAlreadyQueued?: (routine: ScheduledRoutine) => Promise<boolean> | boolean;
    notifyError?: (routine: ScheduledRoutine, errorMessage: string) => Promise<void>;
    /** Minimum age (ms) after dueAt before a non-owning host may claim via dispatchRemote. */
    remoteFallbackDelayMs?: number;
    /** Optional native session liveness check; paired with wakeSession to auto-wake archived sessions. */
    isSessionLive?: (sessionId: string) => Promise<boolean> | boolean;
    /** Optional native session wakeup hook (e.g. daemon resumeSession). */
    wakeSession?: (sessionId: string) => Promise<{ ok: boolean; error?: string }>;
    /** Optional post-dispatch execution probe to separate real AI execution from raw delivery. */
    inspectExecution?: (sessionId: string, localId: string) => Promise<RoutineExecutionProbe>;
    /** Optional persistent run state store for verification, retries, and restart recovery. */
    stateStore?: RoutineRunStateStore;
    wakeTimeoutMs?: number;
    wakePollMs?: number;
    firstResponseTimeoutMs?: number;
    executionTimeoutMs?: number;
    maxAttempts?: number;
    retryBackoffsMs?: readonly number[];
    sleep?: (ms: number) => Promise<void>;
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
});

async function ensureLocalSessionReady(
    sessionId: string,
    deps: RoutineTickDeps,
): Promise<{ ready: true } | { ready: false; error: string }> {
    if (!deps.isSessionLive || !deps.wakeSession) return { ready: true };
    if (await deps.isSessionLive(sessionId)) return { ready: true };

    const wake = await deps.wakeSession(sessionId);
    if (!wake.ok) {
        return { ready: false, error: wake.error || '目标执行会话唤醒失败' };
    }
    const deadline = deps.now() + Math.max(0, deps.wakeTimeoutMs ?? DEFAULT_WAKE_TIMEOUT_MS);
    const pollMs = Math.max(50, deps.wakePollMs ?? DEFAULT_WAKE_POLL_MS);
    const sleep = deps.sleep ?? defaultSleep;
    while (true) {
        if (await deps.isSessionLive(sessionId)) return { ready: true };
        if (deps.now() >= deadline) break;
        await sleep(pollMs);
    }
    return { ready: false, error: '目标执行会话唤醒超时，未能在限定时间内上线' };
}

async function updateRoutineKvStatus(
    kv: KvClient,
    routineId: string,
    patch: Partial<Pick<ScheduledRoutine, 'lastStatus' | 'lastError' | 'lastStage' | 'lastVerifiedAt' | 'lastAttempts'>>,
): Promise<void> {
    await mutateRoutinesWithCas(kv, (current) => ({
        next: current.map(r => (r.id === routineId ? { ...r, ...patch } : r)),
        result: null,
    })).catch(() => {});
}

function nextBackoffMs(attempt: number, backoffs: readonly number[]): number {
    if (!backoffs.length) return 60_000;
    const idx = Math.max(0, Math.min(backoffs.length - 1, attempt - 1));
    return backoffs[idx];
}

async function executeAttempt(
    routine: ScheduledRoutine,
    record: RoutineRunRecord,
    deps: RoutineTickDeps,
    nowMs: number,
): Promise<{ dispatched: boolean; error: boolean }> {
    const backoffs = deps.retryBackoffsMs ?? DEFAULT_RETRY_BACKOFFS_MS;
    const hasVerifier = Boolean(record.local && deps.inspectExecution);

    const scheduleRetryOrFail = async (reason: string) => {
        const errText = reason.slice(0, 300);
        record.lastError = errText;
        record.updatedAt = nowMs;
        if (record.attempt < record.maxAttempts) {
            record.state = 'retrying';
            record.nextRetryAt = nowMs + nextBackoffMs(record.attempt, backoffs);
            await updateRoutineKvStatus(deps.kv, routine.id, {
                lastStatus: null,
                lastStage: 'retrying',
                lastAttempts: record.attempt,
                lastError: `第 ${record.attempt}/${record.maxAttempts} 次未就绪，稍后自动重试：${errText}`.slice(0, 300),
            });
            return { dispatched: false, error: true };
        }
        record.state = 'failed';
        record.nextRetryAt = null;
        await updateRoutineKvStatus(deps.kv, routine.id, {
            lastStatus: 'error',
            lastStage: 'error',
            lastAttempts: record.attempt,
            lastError: errText,
        });
        await deps.notifyError?.(routine, errText);
        return { dispatched: false, error: true };
    };

    try {
        if (record.local) {
            await updateRoutineKvStatus(deps.kv, routine.id, {
                lastStage: 'waking',
                lastAttempts: record.attempt,
            });
            const ready = await ensureLocalSessionReady(routine.sessionId, deps);
            if (!ready.ready) {
                return await scheduleRetryOrFail(ready.error);
            }
        }
        const res = record.local
            ? await deps.dispatchLocal(routine)
            : await deps.dispatchRemote!(routine);
        if (!res.delivered) {
            const rawErr = res.error ?? ('reason' in res ? (res as { reason?: string }).reason : undefined);
            return await scheduleRetryOrFail(rawErr || 'Dispatch failed');
        }

        const localId = 'localId' in res && typeof res.localId === 'string' ? res.localId : null;
        record.localId = localId;
        record.dispatchedAt = nowMs;
        record.updatedAt = nowMs;
        record.nextRetryAt = null;
        record.lastError = null;

        if (hasVerifier && localId) {
            record.state = 'dispatched';
            await updateRoutineKvStatus(deps.kv, routine.id, {
                lastStatus: null,
                lastStage: 'dispatched',
                lastAttempts: record.attempt,
                lastError: null,
            });
        } else {
            record.state = 'verified';
            await updateRoutineKvStatus(deps.kv, routine.id, {
                lastStatus: 'ok',
                lastStage: 'verified',
                lastVerifiedAt: nowMs,
                lastAttempts: record.attempt,
                lastError: null,
            });
        }
        return { dispatched: true, error: false };
    } catch (error) {
        const errText = error instanceof Error ? error.message : String(error);
        return await scheduleRetryOrFail(errText);
    }
}

/**
 * Single evaluation pass for 24/7 daemon routine execution.
 * Uses KV CAS to claim due buckets atomically before dispatching so multiple
 * daemons and open browser tabs can never fire the same routine twice.
 * Also auto-wakes archived local sessions, verifies real AI execution, and
 * retries transient wake/delivery failures without double-executing started runs.
 */
export async function runRoutineTick(deps: RoutineTickDeps): Promise<{
    claimed: number;
    dispatched: number;
    errors: number;
    verified?: number;
    retried?: number;
}> {
    const nowMs = deps.now();
    const remoteDelayMs = Math.max(0, deps.remoteFallbackDelayMs ?? DEFAULT_REMOTE_FALLBACK_DELAY_MS);
    const maxAttempts = Math.max(1, deps.maxAttempts ?? (deps.stateStore || deps.inspectExecution || deps.wakeSession ? DEFAULT_MAX_ATTEMPTS : 1));
    const firstResponseTimeoutMs = Math.max(1_000, deps.firstResponseTimeoutMs ?? DEFAULT_FIRST_RESPONSE_TIMEOUT_MS);
    const executionTimeoutMs = Math.max(1_000, deps.executionTimeoutMs ?? DEFAULT_EXECUTION_TIMEOUT_MS);
    const backoffs = deps.retryBackoffsMs ?? DEFAULT_RETRY_BACKOFFS_MS;

    const { routines } = await readRoutinesFromKv(deps.kv);
    const routineById = new Map(routines.map(r => [r.id, r]));

    const runs = deps.stateStore ? deps.stateStore.load() : [];
    let runsDirty = false;
    let verifiedCount = 0;
    let retriedCount = 0;
    let dispatched = 0;
    let errors = 0;

    // 1. Reconcile in-flight verification & scheduled retries first (survives daemon restarts).
    for (const run of runs) {
        const routine = routineById.get(run.routineId);
        if (!routine) {
            if (run.state === 'dispatched' || run.state === 'running' || run.state === 'retrying') {
                run.state = 'failed';
                run.lastError = '定时任务已被删除';
                run.updatedAt = nowMs;
                runsDirty = true;
            }
            continue;
        }
        if (run.state === 'dispatched' || run.state === 'running') {
            if (!deps.inspectExecution || !run.localId) continue;
            let probe: RoutineExecutionProbe | null = null;
            try {
                probe = await deps.inspectExecution(run.sessionId, run.localId);
            } catch (error) {
                logger.debug(`[DAEMON ROUTINES] execution probe failed for ${run.key}`, error);
            }
            if (probe?.completed) {
                run.state = 'verified';
                run.updatedAt = nowMs;
                run.lastError = null;
                runsDirty = true;
                verifiedCount++;
                await updateRoutineKvStatus(deps.kv, routine.id, {
                    lastStatus: 'ok',
                    lastStage: 'verified',
                    lastVerifiedAt: nowMs,
                    lastAttempts: run.attempt,
                    lastError: null,
                });
                continue;
            }
            if (probe?.failedReason) {
                run.state = 'failed';
                run.lastError = probe.failedReason.slice(0, 300);
                run.updatedAt = nowMs;
                runsDirty = true;
                errors++;
                await updateRoutineKvStatus(deps.kv, routine.id, {
                    lastStatus: 'error',
                    lastStage: 'error',
                    lastAttempts: run.attempt,
                    lastError: run.lastError,
                });
                await deps.notifyError?.(routine, run.lastError);
                continue;
            }
            if (probe?.started && run.state === 'dispatched') {
                run.state = 'running';
                run.startedAt = nowMs;
                run.updatedAt = nowMs;
                runsDirty = true;
                await updateRoutineKvStatus(deps.kv, routine.id, {
                    lastStage: 'running',
                    lastAttempts: run.attempt,
                });
                continue;
            }
            const dispatchedAge = run.dispatchedAt ? nowMs - run.dispatchedAt : 0;
            if (run.state === 'dispatched') {
                // Only retry if the session showed ZERO sign of picking up the message (never started).
                const sessionAlive = deps.isSessionLive ? await deps.isSessionLive(run.sessionId) : true;
                const noAckExpired = dispatchedAge >= firstResponseTimeoutMs;
                const diedUnacknowledged = !sessionAlive && dispatchedAge >= 15_000;
                if (noAckExpired || diedUnacknowledged) {
                    const reason = diedUnacknowledged
                        ? '目标执行会话在派发后已退出且未产生执行记录'
                        : '派发后超时未收到执行会话响应';
                    run.lastError = reason;
                    run.updatedAt = nowMs;
                    runsDirty = true;
                    errors++;
                    if (run.attempt < run.maxAttempts) {
                        run.state = 'retrying';
                        run.nextRetryAt = nowMs + nextBackoffMs(run.attempt, backoffs);
                        await updateRoutineKvStatus(deps.kv, routine.id, {
                            lastStatus: null,
                            lastStage: 'retrying',
                            lastAttempts: run.attempt,
                            lastError: `第 ${run.attempt}/${run.maxAttempts} 次未响应，稍后自动重试：${reason}`.slice(0, 300),
                        });
                    } else {
                        run.state = 'failed';
                        await updateRoutineKvStatus(deps.kv, routine.id, {
                            lastStatus: 'error',
                            lastStage: 'error',
                            lastAttempts: run.attempt,
                            lastError: reason,
                        });
                        await deps.notifyError?.(routine, reason);
                    }
                }
            } else if (run.state === 'running' && dispatchedAge >= executionTimeoutMs) {
                // Never blindly re-dispatch a run that already started executing!
                const reason = '执行超时（会话已开始处理但在限定时间内未返回最终结果）';
                run.state = 'failed';
                run.lastError = reason;
                run.updatedAt = nowMs;
                runsDirty = true;
                errors++;
                await updateRoutineKvStatus(deps.kv, routine.id, {
                    lastStatus: 'error',
                    lastStage: 'error',
                    lastAttempts: run.attempt,
                    lastError: reason,
                });
                await deps.notifyError?.(routine, reason);
            }
        } else if (run.state === 'retrying' && run.nextRetryAt !== null && nowMs >= run.nextRetryAt) {
            if (!routine.enabled && !(typeof routine.maxRuns === 'number' && routine.maxRuns > 0 && (routine.runCount ?? 0) >= routine.maxRuns)) {
                run.state = 'failed';
                run.nextRetryAt = null;
                run.lastError = '任务已暂停，取消自动重试';
                run.updatedAt = nowMs;
                runsDirty = true;
                continue;
            }
            run.attempt += 1;
            run.nextRetryAt = null;
            run.updatedAt = nowMs;
            retriedCount++;
            runsDirty = true;
            const res = await executeAttempt(routine, run, deps, nowMs);
            if (res.dispatched) dispatched++;
            if (res.error) errors++;
        }
    }

    if (!routines.length) {
        if (runsDirty && deps.stateStore) deps.stateStore.save(runs);
        return { claimed: 0, dispatched, errors, ...(verifiedCount ? { verified: verifiedCount } : {}), ...(retriedCount ? { retried: retriedCount } : {}) };
    }

    // 2. Claim newly due buckets atomically via KV CAS (skip any bucket already tracked in runs).
    const existingKeys = new Set(runs.map(r => r.key));
    const candidates: Array<{ routine: ScheduledRoutine; bucket: string; local: boolean }> = [];
    for (const routine of routines) {
        const due = evaluateRoutineDue(routine, nowMs);
        if (!due) continue;
        if (existingKeys.has(`${routine.id}::${due.bucket}`)) continue;
        const local = deps.hasLocalSession(routine.sessionId);
        if (!local) {
            if (!deps.dispatchRemote) continue;
            if (nowMs - due.dueAtMs < remoteDelayMs) continue;
        }
        candidates.push({ routine, bucket: due.bucket, local });
    }
    if (!candidates.length) {
        if (runsDirty && deps.stateStore) deps.stateStore.save(runs);
        return { claimed: 0, dispatched, errors, ...(verifiedCount ? { verified: verifiedCount } : {}), ...(retriedCount ? { retried: retriedCount } : {}) };
    }

    const alreadyQueuedIds = new Set<string>();
    if (deps.isAlreadyQueued) {
        for (const c of candidates) {
            try {
                if (await deps.isAlreadyQueued(c.routine)) {
                    alreadyQueuedIds.add(c.routine.id);
                }
            } catch {
                // Fail open so a transient queue-check failure never blocks due routines.
            }
        }
    }

    const candidateMap = new Map(candidates.map(c => [c.routine.id, c]));
    const hasVerification = Boolean(deps.inspectExecution);
    const { result: claimedList } = await mutateRoutinesWithCas(deps.kv, (current) => {
        const actuallyClaimed: Array<{ routine: ScheduledRoutine; bucket: string; local: boolean }> = [];
        let changed = false;
        const next = current.map((r) => {
            const candidate = candidateMap.get(r.id);
            if (!candidate) return r;
            // Re-check inside CAS mutator in case another daemon/browser claimed it first.
            const freshDue = evaluateRoutineDue(r, nowMs);
            if (!freshDue || freshDue.bucket !== candidate.bucket) return r;
            if (!candidate.local && nowMs - freshDue.dueAtMs < remoteDelayMs) return r;
            changed = true;
            if (alreadyQueuedIds.has(r.id)) {
                // Advance bucket without dispatching a duplicate or consuming maxRuns while the previous trigger is still waiting in queue.
                return {
                    ...r,
                    lastRunAt: nowMs,
                    lastBucket: freshDue.bucket,
                };
            }
            actuallyClaimed.push({ routine: r, bucket: freshDue.bucket, local: candidate.local });
            const nextRunCount = (r.runCount ?? 0) + 1;
            const exhausted = typeof r.maxRuns === 'number' && r.maxRuns > 0 && nextRunCount >= r.maxRuns;
            return {
                ...r,
                runCount: nextRunCount,
                enabled: exhausted ? false : r.enabled,
                lastRunAt: nowMs,
                lastBucket: freshDue.bucket,
                lastStatus: hasVerification && candidate.local ? null : ('ok' as const),
                lastStage: candidate.local && deps.wakeSession ? ('waking' as const) : ('dispatched' as const),
                lastAttempts: 1,
                lastError: null,
            };
        });
        return { next, result: actuallyClaimed, changed };
    });

    if (!claimedList.length) {
        if (runsDirty && deps.stateStore) deps.stateStore.save(runs);
        return { claimed: 0, dispatched, errors, ...(verifiedCount ? { verified: verifiedCount } : {}), ...(retriedCount ? { retried: retriedCount } : {}) };
    }

    for (const item of claimedList) {
        const record: RoutineRunRecord = {
            key: `${item.routine.id}::${item.bucket}`,
            routineId: item.routine.id,
            routineTitle: item.routine.title,
            sessionId: item.routine.sessionId,
            bucket: item.bucket,
            prompt: item.routine.prompt,
            local: item.local,
            state: 'dispatched',
            attempt: 1,
            maxAttempts,
            localId: null,
            dispatchedAt: null,
            startedAt: null,
            nextRetryAt: null,
            updatedAt: nowMs,
            lastError: null,
        };
        runs.push(record);
        runsDirty = true;
        const res = await executeAttempt(item.routine, record, deps, nowMs);
        if (res.dispatched) dispatched++;
        if (res.error) errors++;
    }

    if (runsDirty && deps.stateStore) deps.stateStore.save(runs);
    return {
        claimed: claimedList.length,
        dispatched,
        errors,
        ...(verifiedCount ? { verified: verifiedCount } : {}),
        ...(retriedCount ? { retried: retriedCount } : {}),
    };
}

export function startDaemonRoutineRunner(opts: {
    token: string;
    getLiveSessionIds: () => string[];
    isSessionLive?: (sessionId: string) => Promise<boolean> | boolean;
    wakeSession?: (sessionId: string) => Promise<{ ok: boolean; error?: string }>;
    stateFilePath?: string;
    serverUrl?: string;
}): () => void {
    const base = (opts.serverUrl ?? configuration.serverUrl).replace(/\/$/, '');
    const kv = createHttpKvClient(opts.token, base);
    const stateStore = createFileRoutineRunStateStore(
        opts.stateFilePath ?? path.join(configuration.lmcHomeDir, 'routine-runs.json'),
    );
    let stopped = false;
    let running = false;

    const tick = async () => {
        if (stopped || running) return;
        running = true;
        try {
            const persisted = readPersistedSessions();
            const liveIds = opts.getLiveSessionIds();
            const senderSessionId = liveIds[0] ?? null;

            const result = await runRoutineTick({
                kv,
                now: () => Date.now(),
                hasLocalSession: (sessionId) => Boolean(persisted[sessionId]?.encryptionKey),
                isSessionLive: opts.isSessionLive ?? ((sessionId) => opts.getLiveSessionIds().includes(sessionId)),
                wakeSession: opts.wakeSession,
                inspectExecution: (sessionId, localId) => inspectLocalSessionExecution(opts.token, sessionId, localId, base),
                stateStore,
                isAlreadyQueued: async (routine) => {
                    if (!persisted[routine.sessionId]?.encryptionKey) return false;
                    return await isRoutineAlreadyQueuedOnLocalSession(opts.token, routine.sessionId, routine, base);
                },
                dispatchLocal: (routine) =>
                    dispatchPromptToLocalSession(opts.token, routine.sessionId, routine.prompt, routine.title, base, { routineId: routine.id }),
                dispatchRemote: senderSessionId
                    ? async (routine) => {
                        if (routine.sessionId === senderSessionId) {
                            return { delivered: false, error: 'Target session key unavailable locally' };
                        }
                        const mail = new AgentMailClient(opts.token, senderSessionId);
                        const peers = await mail.list();
                        if (!peers.some(p => p.sessionId === routine.sessionId)) {
                            return { delivered: false, error: 'Target session is offline or on an unreachable machine' };
                        }
                        const sent = await mail.send(
                            routine.sessionId,
                            `[定时巡检 · ${routine.title}]\n${routine.prompt}`,
                            1,
                            { kind: 'routine', routineTitle: routine.title, routineId: routine.id },
                        );
                        return sent.ok ? { delivered: true } : { delivered: false, error: sent.error };
                    }
                    : undefined,
                notifyError: async (routine, errorMessage) => {
                    await postSessionPushEvent({
                        token: opts.token,
                        sessionId: routine.sessionId,
                        payload: {
                            kind: 'question',
                            title: `定时巡检异常：${routine.title}`,
                            body: errorMessage.slice(0, 480),
                            data: { source: 'daemon-routine-runner', routineId: routine.id },
                        },
                        serverUrl: base,
                        timeoutMs: 10_000,
                    }).catch(() => {});
                },
            });
            if (result.claimed > 0 || result.verified || result.retried || result.errors > 0) {
                logger.debug(
                    `[DAEMON ROUTINES] tick claimed=${result.claimed} dispatched=${result.dispatched} verified=${result.verified ?? 0} retried=${result.retried ?? 0} errors=${result.errors}`,
                );
            }
        } catch (error) {
            logger.debug('[DAEMON ROUTINES] tick failed', error);
        } finally {
            running = false;
        }
    };

    const initialTimer = setTimeout(() => { void tick(); }, 8_000);
    initialTimer.unref?.();
    const interval = setInterval(() => { void tick(); }, 15_000);
    interval.unref?.();

    return () => {
        stopped = true;
        clearTimeout(initialTimer);
        clearInterval(interval);
    };
}

/**
 * On the designated quota-source machine (e.g. MacMini), publishes the
 * non-secret AccountQuotaSnapshot periodically into account KV so Agents on
 * other machines (MacBook, Windows) can read live quota headroom too.
 */
export function startQuotaSnapshotPublisher(opts: {
    token: string;
    machineId: string;
    serverUrl?: string;
}): () => void {
    if (!hasAccountQuotaSource()) return () => {};
    const base = (opts.serverUrl ?? configuration.serverUrl).replace(/\/$/, '');
    const kv = createHttpKvClient(opts.token, base);
    let stopped = false;
    let publishing = false;

    const publish = async () => {
        if (stopped || publishing) return;
        publishing = true;
        try {
            const snapshot = await readDashboardQuota(false);
            const now = Date.now();
            const host = os.hostname();
            let existing = await kv.get(QUOTA_KV_KEY);
            for (let attempt = 0; attempt < 3; attempt++) {
                const machines: Record<string, { host: string; publishedAt: number; providers: AccountQuotaProvider[] }> = {};
                if (existing?.value) {
                    try {
                        const prev = JSON.parse(existing.value);
                        if (prev && typeof prev === 'object' && prev.machines && typeof prev.machines === 'object') {
                            for (const [mId, mEntry] of Object.entries(prev.machines as Record<string, any>)) {
                                if (
                                    mEntry && typeof mEntry === 'object'
                                    && Array.isArray(mEntry.providers)
                                    && typeof mEntry.publishedAt === 'number'
                                    && now - mEntry.publishedAt < 24 * 3_600_000
                                ) {
                                    machines[mId] = {
                                        host: typeof mEntry.host === 'string' ? mEntry.host : mId,
                                        publishedAt: mEntry.publishedAt,
                                        providers: mEntry.providers,
                                    };
                                }
                            }
                        } else if (
                            prev && typeof prev === 'object'
                            && typeof prev.sourceMachineId === 'string'
                            && Array.isArray(prev.providers)
                            && typeof prev.publishedAt === 'number'
                            && now - prev.publishedAt < 24 * 3_600_000
                        ) {
                            machines[prev.sourceMachineId] = {
                                host: typeof prev.sourceHost === 'string' ? prev.sourceHost : prev.sourceMachineId,
                                publishedAt: prev.publishedAt,
                                providers: prev.providers,
                            };
                        }
                    } catch {
                        // Ignore malformed legacy KV entry and rebuild cleanly.
                    }
                }
                machines[opts.machineId] = { host, publishedAt: now, providers: snapshot.providers };
                const merged = mergeMachineQuotaSnapshots(
                    Object.entries(machines).map(([machineId, entry]) => ({
                        machineId,
                        machineName: entry.host,
                        snapshot: { providers: entry.providers },
                    })),
                );
                const payload = JSON.stringify({
                    ...merged,
                    machines,
                    sourceMachineId: opts.machineId,
                    sourceHost: host,
                    publishedAt: now,
                });
                const write = await kv.set(QUOTA_KV_KEY, payload, existing?.version ?? -1);
                if (write.ok) break;
                existing = { value: write.currentValue ?? '', version: write.currentVersion };
            }
        } catch (error) {
            logger.debug('[DAEMON QUOTA-KV] snapshot publish skipped', error);
        } finally {
            publishing = false;
        }
    };

    const initialTimer = setTimeout(() => { void publish(); }, 12_000);
    initialTimer.unref?.();
    const interval = setInterval(() => { void publish(); }, 120_000);
    interval.unref?.();

    return () => {
        stopped = true;
        clearTimeout(initialTimer);
        clearInterval(interval);
    };
}

/**
 * Lightweight session-scoped 24/7 routine scheduler for shared-member sessions.
 * Uses the same KV CAS claim mechanism as the host daemon runner so multiple
 * live member sessions and open browsers never double-fire a routine.
 */
export function startSessionRoutineRunner(opts: {
    token: string;
    sessionId: string;
    deliverSelf: (prompt: string, title: string, routineId?: string) => Promise<boolean> | boolean;
    isAlreadyQueued?: (routine: ScheduledRoutine) => Promise<boolean> | boolean;
    mail?: AgentMailClient | null;
    serverUrl?: string;
}): () => void {
    const base = (opts.serverUrl ?? configuration.serverUrl).replace(/\/$/, '');
    const kv = createHttpKvClient(opts.token, base);
    let stopped = false;
    let running = false;

    const tick = async () => {
        if (stopped || running) return;
        running = true;
        try {
            const result = await runRoutineTick({
                kv,
                now: () => Date.now(),
                hasLocalSession: (sid) => sid === opts.sessionId,
                isAlreadyQueued: opts.isAlreadyQueued
                    ? (routine) => routine.sessionId === opts.sessionId ? opts.isAlreadyQueued!(routine) : false
                    : undefined,
                dispatchLocal: async (routine) => {
                    const delivered = await opts.deliverSelf(
                        `[定时巡检 · ${routine.title}]\n${routine.prompt}`,
                        routine.title,
                        routine.id,
                    );
                    return delivered
                        ? { delivered: true }
                        : { delivered: false, error: 'Failed to deliver scheduled routine to current session' };
                },
                dispatchRemote: opts.mail
                    ? async (routine) => {
                        const peers = await opts.mail!.list();
                        if (!peers.some((p) => p.sessionId === routine.sessionId)) {
                            return { delivered: false, error: 'Target member session is offline' };
                        }
                        const sent = await opts.mail!.send(
                            routine.sessionId,
                            `[定时巡检 · ${routine.title}]\n${routine.prompt}`,
                            1,
                            { kind: 'routine', routineTitle: routine.title, routineId: routine.id },
                        );
                        return sent.ok ? { delivered: true } : { delivered: false, error: sent.error };
                    }
                    : undefined,
                remoteFallbackDelayMs: 45_000,
                notifyError: async (routine, errorMessage) => {
                    await postSessionPushEvent({
                        token: opts.token,
                        sessionId: opts.sessionId,
                        payload: {
                            kind: 'question',
                            title: `定时巡检未触发：${routine.title}`,
                            body: errorMessage.slice(0, 480),
                            data: { source: 'session-routine-runner', routineId: routine.id },
                        },
                        serverUrl: base,
                        timeoutMs: 10_000,
                    }).catch(() => {});
                },
            });
            if (result.claimed > 0) {
                logger.debug(`[SESSION ROUTINES] sessionId=${opts.sessionId} claimed=${result.claimed} dispatched=${result.dispatched} errors=${result.errors}`);
            }
        } catch (error) {
            const resp = (error as { response?: { status?: number; data?: { error?: unknown } }; status?: number } | null | undefined)?.response;
            const status = resp?.status ?? (error as { status?: number } | null | undefined)?.status;
            const errCode = typeof resp?.data?.error === 'string' ? resp.data.error : '';
            // Only permanently disable on deterministic credential scope refusal (403)
            // or explicit token revocation (401 Invalid token) — never on transient DB
            // hiccups (`401 Authentication failed`) or 5xx/network errors.
            if (status === 403 || (status === 401 && errCode === 'Invalid token')) {
                stopped = true;
                clearTimeout(initialTimer);
                clearInterval(interval);
                logger.debug(`[SESSION ROUTINES] Routines KV denied (HTTP ${status}${errCode ? `: ${errCode}` : ''}) for session ${opts.sessionId}; disabling session routine polling`);
            } else {
                logger.debug('[SESSION ROUTINES] tick failed', error);
            }
        } finally {
            running = false;
        }
    };

    const initialTimer = setTimeout(() => { void tick(); }, 12_000);
    initialTimer.unref?.();
    const interval = setInterval(() => { void tick(); }, 30_000);
    interval.unref?.();

    return () => {
        stopped = true;
        clearTimeout(initialTimer);
        clearInterval(interval);
    };
}
