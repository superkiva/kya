import type { AccountQuotaProvider, AccountQuotaSnapshot, AccountQuotaWindow } from 'lmc-wire';
import type { SwitchableEngine } from './engineSwitch';

const QUOTA_SESSION_PREFIX = 'yulor.accountQuota.v1:';
const QUOTA_MAX_AGE_MS = 10 * 60 * 1000;

const snapshotsByMachine = new Map<string, AccountQuotaSnapshot>();

export function recordMachineQuotaSnapshot(machineId: string | null | undefined, snapshot: AccountQuotaSnapshot | null | undefined): void {
    if (!machineId || !snapshot) return;
    snapshotsByMachine.set(machineId, snapshot);
}

export function clearRecordedMachineQuotaSnapshots(): void {
    snapshotsByMachine.clear();
}

function readWebSessionSnapshot(machineId: string, now: number): AccountQuotaSnapshot | null {
    if (typeof sessionStorage === 'undefined') return null;
    try {
        const raw = sessionStorage.getItem(`${QUOTA_SESSION_PREFIX}${machineId}`);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as { savedAt?: unknown; snapshot?: AccountQuotaSnapshot };
        if (typeof parsed.savedAt !== 'number' || now - parsed.savedAt > QUOTA_MAX_AGE_MS) return null;
        return parsed.snapshot ?? null;
    } catch {
        return null;
    }
}

function providerWindows(provider: AccountQuotaProvider): AccountQuotaWindow[] {
    if (provider.engine === 'agy') {
        const gemini = provider.groups?.find((g) => g.id === 'gemini');
        return Array.isArray(gemini?.windows) ? gemini.windows : [];
    }
    return Array.isArray(provider.windows) ? provider.windows : [];
}

/**
 * Returns true only when fresh, reliable quota data confirms the engine has
 * reached 0% remaining on at least one active window. Missing or stale readings
 * return false so normal AI-authored handoffs remain the default.
 */
export function isEngineQuotaExhausted(
    machineId: string | null | undefined,
    engine: SwitchableEngine,
    now = Date.now(),
): boolean {
    if (!machineId) return false;
    const snapshot = snapshotsByMachine.get(machineId) ?? readWebSessionSnapshot(machineId, now);
    if (!snapshot || !Array.isArray(snapshot.providers)) return false;
    const provider = snapshot.providers.find((p) => p.engine === engine);
    if (!provider || provider.stale || provider.refreshFailed) return false;
    if (typeof provider.capturedAt !== 'number' || !Number.isFinite(provider.capturedAt)) return false;
    if (now - provider.capturedAt > QUOTA_MAX_AGE_MS || now - provider.capturedAt < -60_000) return false;
    if (engine === 'agy' && provider.status !== 'ready') return false;
    const windows = providerWindows(provider);
    if (windows.length === 0) return false;
    return windows.some((w) => (
        w
        && !w.pending
        && typeof w.remaining === 'number'
        && Number.isFinite(w.remaining)
        && w.remaining === 0
        && (!w.resetsAt || w.resetsAt > now)
    ));
}
