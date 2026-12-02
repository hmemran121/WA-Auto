import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../../services/apiClient';

/** Browser push for staff (PWA): turn notifications on/off on this device. */

export type PushState = 'unsupported' | 'denied' | 'off' | 'on' | 'busy';

const supported = () => typeof window !== 'undefined' && window.isSecureContext
    && 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

const urlBase64ToUint8Array = (base64: string) => {
    const padding = '='.repeat((4 - (base64.length % 4)) % 4);
    const raw = atob((base64 + padding).replace(/-/g, '+').replace(/_/g, '/'));
    const out = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i += 1) out[i] = raw.charCodeAt(i);
    return out;
};

const registration = async () => (await navigator.serviceWorker.getRegistration('/')) || navigator.serviceWorker.register('/sw.js', { scope: '/' });

export const usePushNotifications = () => {
    const [state, setState] = useState<PushState>(() => (supported() ? 'off' : 'unsupported'));
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        if (!supported()) return;
        if (Notification.permission === 'denied') { setState('denied'); return; }
        navigator.serviceWorker.getRegistration('/')
            .then(reg => reg ? reg.pushManager.getSubscription() : null)
            .then(sub => setState(sub ? 'on' : 'off'))
            .catch(() => setState('off'));
    }, []);

    const enable = useCallback(async () => {
        if (!supported()) return;
        setState('busy'); setError(null);
        try {
            const permission = await Notification.requestPermission();
            if (permission !== 'granted') { setState(permission === 'denied' ? 'denied' : 'off'); return; }
            const reg = await registration();
            await navigator.serviceWorker.ready;
            const keyRes = await apiFetch('/api/push/public-key');
            const keyData = await keyRes.json();
            if (!keyData.success) throw new Error(keyData.error || 'No push key');
            const sub = (await reg.pushManager.getSubscription())
                || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlBase64ToUint8Array(keyData.publicKey) });
            const res = await apiFetch('/api/push/subscribe', { method: 'POST', body: JSON.stringify({ subscription: sub.toJSON() }) });
            const d = await res.json();
            if (!d.success) throw new Error(d.error || 'Subscribe failed');
            setState('on');
        } catch (e: any) {
            setError(e?.message || 'Notification could not be turned on');
            setState('off');
        }
    }, []);

    const disable = useCallback(async () => {
        if (!supported()) return;
        setState('busy'); setError(null);
        try {
            const reg = await navigator.serviceWorker.getRegistration('/');
            const sub = reg ? await reg.pushManager.getSubscription() : null;
            if (sub) {
                await apiFetch('/api/push/unsubscribe', { method: 'POST', body: JSON.stringify({ endpoint: sub.endpoint }) }).catch(() => {});
                await sub.unsubscribe();
            }
            setState('off');
        } catch (e: any) {
            setError(e?.message || 'Failed');
            setState('on');
        }
    }, []);

    return { state, error, enable, disable };
};
