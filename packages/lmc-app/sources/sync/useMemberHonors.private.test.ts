import { expect, it, vi } from 'vitest';
import { getHonorStoreSnapshot, refreshHonorDirectory, refreshMyHonors } from './useMemberHonors';

const accountRequest = vi.hoisted(() => vi.fn());
vi.mock('./apiAccounts', () => ({
    accountRequest,
    getAccountRequestScopeKey: () => 'private-test-account',
}));

it('returns empty honors and disables community surfaces even for a signed-in account', async () => {
    expect(await refreshHonorDirectory(true)).toBeNull();
    expect(await refreshMyHonors()).toBeNull();
    expect(getHonorStoreSnapshot()).toMatchObject({
        supported: false,
        directory: null,
        myHonors: null,
        communityConfig: {
            leaderboardEnabled: false,
            honorsEnabled: false,
            pointsShopEnabled: false,
            holidayFramesEnabled: false,
            feedbackBoardEnabled: false,
            communityPlazaEnabled: false,
        },
    });
    expect(accountRequest).not.toHaveBeenCalled();
});
