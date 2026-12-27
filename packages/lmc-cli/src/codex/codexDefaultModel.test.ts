import { describe, expect, it, vi } from 'vitest';
import { accountDefaultModel, assertAccountModel, resolveLaunchModel } from './accountModelGuard';
import { CodexRemoteModeState } from './remoteModeState';

const rows = [
    { model: 'gpt-reserve' },
    { model: 'gpt-6-luna', isDefault: true },
    { model: 'gpt-5.6-terra' },
    { model: 'gpt-5.6-luna' },
    { model: 'codex-auto-review' },
];
function account(models: unknown[] = rows, type = 'chatgpt') {
    return {
        standardChatGptRoute: true,
        readAccount: vi.fn(async () => ({ account: { type } })),
        listModels: vi.fn(async () => models),
    };
}

describe('Codex launch on the connected account', () => {
    it('aligns an unconfigured first message with the live default, not the first row or Astra', async () => {
        const port = account();
        const state = new CodexRemoteModeState({ permissionMode: 'auto' });
        const model = await resolveLaunchModel({ resuming: false, selected: () => state.currentModel, discover: () => accountDefaultModel(port) });
        state.resolve({ model });
        const first = state.resolve({});
        expect(first).toMatchObject({ model: 'gpt-6-luna', effort: undefined });
        await expect(assertAccountModel(first.model, first.effort, port)).resolves.toBeUndefined();
        await expect(assertAccountModel('gpt-6.3-astra', null, port)).rejects.toThrow('gpt-6.3-astra');
    });

    it('does not query or replace an explicit model or a resumed thread', async () => {
        const discover = vi.fn(async () => 'gpt-6-luna');
        for (const [resuming, model] of [[true, undefined], [false, 'gpt-6.3-astra']] as const) {
            expect(await resolveLaunchModel({ resuming, selected: () => model, discover })).toBeUndefined();
        }
        expect(discover).not.toHaveBeenCalled();
    });

    it('preserves a selection made during discovery', async () => {
        let selected: string | undefined;
        const pending = resolveLaunchModel({ resuming: false, selected: () => selected, discover: async () => 'gpt-6-luna' });
        selected = 'gpt-5.6-terra';
        expect(await pending).toBeUndefined();
    });

    it('leaves missing, ambiguous, hidden or unavailable defaults to thread/start', async () => {
        for (const models of [[], [rows[0]], [rows[1], { model: 'other', isDefault: true }],
            [{ ...rows[1], hidden: true }], [{ model: 'claude-x', isDefault: true }]]) {
            expect(await accountDefaultModel(account(models))).toBeUndefined();
        }
        expect(await resolveLaunchModel({ resuming: false, selected: () => undefined,
            discover: async () => { throw new Error('offline'); } })).toBeUndefined();
    });

    it('keeps custom and API-key routes native', async () => {
        for (const port of [account(rows, 'apiKey'), { ...account(), standardChatGptRoute: false }]) {
            expect(await accountDefaultModel(port)).toBeUndefined();
            expect(port.listModels).not.toHaveBeenCalled();
        }
    });
});
