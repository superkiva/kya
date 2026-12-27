/** The model registry belongs to the active account/provider, not to LMC's model-name guesses. */
export class AccountModelSelectionError extends Error {
    constructor(message: string) { super(message); this.name = 'AccountModelSelectionError'; }
}

type AccountModelPort = {
    standardChatGptRoute: boolean;
    readAccount: () => Promise<unknown>;
    listModels: () => Promise<unknown[]>;
};

async function isChatGptAccount(port: AccountModelPort) {
    if (!port.standardChatGptRoute) return false;
    const account = await port.readAccount() as { account?: { type?: string } | null };
    return account?.account?.type === 'chatgpt';
}

/** No global cache or ordering assumption: a shared session can use a different account. */
export async function accountDefaultModel(port: AccountModelPort): Promise<string | undefined> {
    if (!await isChatGptAccount(port)) return undefined;
    const defaults = (await port.listModels()).filter((row): row is { model: string } => {
        const candidate = row as { model?: unknown; isDefault?: unknown; hidden?: unknown } | null;
        return candidate?.isDefault === true && candidate.hidden !== true
            && typeof candidate.model === 'string' && !!candidate.model.trim()
            && !candidate.model.startsWith('claude-');
    });
    return defaults.length === 1 ? defaults[0].model : undefined;
}

/** Discovery is optional. Re-check after the RPC so a concurrent picker change wins. */
export async function resolveLaunchModel(options: {
    resuming: boolean;
    selected: () => string | null | undefined;
    discover: () => Promise<string | undefined>;
}): Promise<string | undefined> {
    if (options.resuming || options.selected()) return undefined;
    const model = await options.discover().catch(() => undefined);
    return options.selected() ? undefined : model;
}

export async function assertAccountModel(model: string | null | undefined, effort: string | null | undefined, port: AccountModelPort): Promise<void> {
    if (!model || !await isChatGptAccount(port)) return;
    const rows = (await port.listModels()).filter((row): row is { model: string; supportedReasoningEfforts?: { reasoningEffort: string }[] } =>
        !!row && typeof row === 'object' && typeof (row as any).model === 'string');
    if (!rows.length) throw new AccountModelSelectionError('暂时无法取得当前 Codex 账号的模型目录，请稍后重新检查；配置未应用。');
    const selected = rows.find(row => row.model === model);
    if (!selected) throw new AccountModelSelectionError(`当前 ChatGPT 账号不支持 Codex 模型 ${model}。可用模型：${rows.map(row => row.model).join(', ')}。请使用目录中的完整名称；未自动替换模型。`);
    const efforts = selected.supportedReasoningEfforts?.map(row => row.reasoningEffort);
    if (effort && efforts?.length && !efforts.includes(effort)) {
        throw new AccountModelSelectionError(`Codex 模型 ${model} 不支持 ${effort}；当前账号支持：${efforts.join(', ')}。`);
    }
}
