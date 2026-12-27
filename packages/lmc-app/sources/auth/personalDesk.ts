const desk = 'https://desk.example.com';
const key = 'lmc:personal-desk:login:v1';
const request = (name: string) => fetch(desk + '/sso/' + name, {
    method: 'POST', cache: 'no-store', credentials: 'include', headers: { 'X-Yulor-Desk': '1' },
});
const here = () => typeof window !== 'undefined' && location.origin === 'https://yulor.example.com';
let running = false;
let warmedUntil = 0;
let warmingPromise: Promise<boolean> | null = null;

async function performDeskSso(token: string): Promise<boolean> {
    const headers = { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' };
    const first = await request('start');
    if (!first.ok) return false;
    const { nonce } = await first.json();
    if (!/^[a-f0-9]{64}$/.test(nonce)) return false;
    const prev = await fetch('/v1/kv/' + encodeURIComponent(key), { headers, cache: 'no-store' });
    if (!prev.ok && prev.status !== 404) return false;
    const version = prev.ok ? (await prev.json()).version : -1;
    let res = await fetch('/v1/kv', { method: 'POST', headers, body: JSON.stringify({ mutations: [{ key, value: btoa(nonce), version }] }) });
    if (res.status === 409) {
        const err = await res.json().catch(() => null) as { errors?: Array<{ key?: string; version?: number }> } | null;
        const retryVersion = err?.errors?.find(e => e.key === key)?.version;
        if (typeof retryVersion === 'number') {
            res = await fetch('/v1/kv', { method: 'POST', headers, body: JSON.stringify({ mutations: [{ key, value: btoa(nonce), version: retryVersion }] }) });
        }
    }
    if (!res.ok) return false;
    const ok = (await request('finish')).ok;
    if (ok) warmedUntil = Date.now() + 50 * 60 * 1000;
    return ok;
}

async function warmPersonalDesk(token: string): Promise<boolean> {
    if (!here() || !token) return false;
    if (Date.now() < warmedUntil) return true;
    if (warmingPromise) return warmingPromise;
    warmingPromise = (async () => {
        try {
            const check = await request('check');
            if (check.ok) {
                const body = await check.json().catch(() => null) as { ok?: boolean } | null;
                if (body?.ok) {
                    warmedUntil = Date.now() + 50 * 60 * 1000;
                    return true;
                }
            }
            return await performDeskSso(token);
        } catch {
            return false;
        } finally {
            warmingPromise = null;
        }
    })();
    return warmingPromise;
}

export function personalDeskUrl(): string {
    return typeof window !== 'undefined' && window.location.hostname === 'yulor.example.com'
        ? desk + '/'
        : 'http://127.0.0.1:17826/';
}

/**
 * Opens Kiva Nowledge in a new tab WITHOUT ever navigating or refreshing the
 * current KivaYulor tab. When SSO has been pre-warmed on page load, opens
 * directly in one hop with zero blank page and zero latency.
 */
export async function openPersonalDesk(token?: string): Promise<void> {
    if (typeof window === 'undefined') return;
    const url = personalDeskUrl();
    if (!here() || !token) {
        window.open(url, '_blank', 'noopener,noreferrer');
        return;
    }
    if (Date.now() < warmedUntil) {
        window.open(url, '_blank', 'noopener,noreferrer');
        return;
    }
    const win = window.open('about:blank', '_blank');
    if (win) {
        try {
            win.opener = null;
            win.document.open();
            win.document.write(
                '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>正在进入 Kiva Nowledge…</title>'
                + '<style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#F7F8FC;font:15px/1.6 system-ui,-apple-system,sans-serif;color:#111827}'
                + '.box{display:flex;align-items:center;gap:14px;padding:18px 26px;background:#fff;border:1px solid #E5E7EB;border-radius:16px;box-shadow:0 8px 28px rgba(79,70,229,.08)}'
                + '.logo{width:36px;height:36px;border-radius:10px;background:linear-gradient(135deg,#4F46E5,#7C3AED);color:#fff;font-weight:800;display:grid;place-items:center;font-size:17px}'
                + '.sub{font-size:12px;color:#6B7280}</style></head>'
                + '<body><div class="box"><div class="logo">K</div><div><strong>Kiva Nowledge</strong><div class="sub">正在建立安全会话…</div></div></div></body></html>'
            );
            win.document.close();
        } catch {}
    }
    try {
        await warmPersonalDesk(token);
    } catch {}
    if (win && !win.closed) {
        win.location.replace(url);
    } else {
        window.open(url, '_blank', 'noopener,noreferrer');
    }
}

export function endPersonalDesk() {
    warmedUntil = 0;
    if (here()) return request('out').catch(() => undefined);
}

export async function continuePersonalDesk(token?: string) {
    if (!here() || running) return;
    if (new URLSearchParams(location.search).get('desk_login') === '1') sessionStorage.setItem('personal-desk-enter', String(Date.now()));
    const started = Number(sessionStorage.getItem('personal-desk-enter'));
    if (!token) return;
    if (!started || Date.now() - started > 600000) {
        // Silently pre-warm the Kiva Nowledge SSO cookie in the background so
        // clicking "Kiva Nowledge" opens instantaneously with zero blank flash.
        void warmPersonalDesk(token);
        return;
    }
    running = true;
    sessionStorage.removeItem('personal-desk-enter');
    try {
        if (!(await performDeskSso(token))) throw Error();
        location.replace(desk + '/');
    } catch {
        await endPersonalDesk();
        history.replaceState(null, '', '/');
        window.alert('未能打开工作台。请确认已登录主机所有者账号，并检查工作台服务是否在线。');
    } finally { running = false; }
}
