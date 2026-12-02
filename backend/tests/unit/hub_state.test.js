const hubState = require('../../socket/hub-state');

describe('socket/hub-state', () => {
    afterEach(() => hubState.resetHubState());

    test('starts disconnected with empty guards and request maps', () => {
        const { state, getWaStatus } = hubState;
        expect(getWaStatus()).toEqual({ state: 'disconnected', data: null, error: null });
        expect(state.inboxRequestAt).toBe(0);
        expect(state.lastInboxChats).toEqual([]);
        expect(state.mediaRequests.size).toBe(0);
        expect(state.deleteRequests.size).toBe(0);
        expect(state.dashboardSends.size).toBe(0);
    });

    test('setWaStatus replaces the status seen by getWaStatus and by state', () => {
        hubState.setWaStatus({ state: 'ready', data: null, error: null });
        expect(hubState.getWaStatus().state).toBe('ready');
        expect(hubState.state.waStatus.state).toBe('ready');
    });

    test('the state object is shared, so routes and the hub see the same maps', () => {
        const again = require('../../socket/hub-state');
        hubState.state.mediaRequests.set('r1', () => {});
        expect(again.state.mediaRequests.has('r1')).toBe(true);
    });

    test('resetHubState clears pending dashboard-send timers', () => {
        const fired = jest.fn();
        jest.useFakeTimers();
        hubState.state.dashboardSends.set('c1', setTimeout(fired, 1000));
        hubState.resetHubState();
        jest.advanceTimersByTime(2000);
        jest.useRealTimers();
        expect(fired).not.toHaveBeenCalled();
        expect(hubState.state.dashboardSends.size).toBe(0);
    });
});
