import { useSyncExternalStore } from 'react';
import type { AppTab } from '../types';

/**
 * In-app notifications for the header bell (phase 3 of docs/plan/HEADER.md). Kept in this browser
 * (localStorage, per signed-in user, newest 50). Several messages from one chat fold into one entry.
 */
export type NotificationKind = 'message' | 'campaign' | 'stock' | 'connection';

export interface AppNotification {
  id: string;
  kind: NotificationKind;
  title: string;
  body?: string;
  at: number;
  read: boolean;
  /** Messages folded into this entry (chat notifications). */
  count?: number;
  /** Where clicking it goes. */
  target?: { tab?: AppTab; chat?: string };
  /** Entries with the same key replace each other while unread (e.g. one chat). */
  key?: string;
  tone?: 'success' | 'error' | 'warning' | 'info';
}

const MAX_ITEMS = 50;
let ownerKey: string | null = null;
let items: AppNotification[] = [];
const listeners = new Set<() => void>();

const storageKey = () => (ownerKey ? `notifications.v1.${ownerKey}` : null);
const save = () => {
  const k = storageKey();
  if (!k) return;
  try { localStorage.setItem(k, JSON.stringify(items)); } catch { /* private mode */ }
};
const emit = () => { listeners.forEach((l) => l()); };
const set = (next: AppNotification[]) => { items = next.slice(0, MAX_ITEMS); save(); emit(); };

/** Loads the signed-in user's notifications (call when the user changes; null on sign-out). */
export const setNotificationOwner = (userId: string | number | null | undefined) => {
  const next = userId === null || userId === undefined ? null : String(userId);
  if (next === ownerKey) return;
  ownerKey = next;
  items = [];
  const k = storageKey();
  if (k) {
    try {
      const raw = JSON.parse(localStorage.getItem(k) || '[]');
      if (Array.isArray(raw)) items = raw.filter((n) => n && typeof n.id === 'string' && typeof n.title === 'string').slice(0, MAX_ITEMS);
    } catch { items = []; }
  }
  emit();
};

let seq = 0;
/** Adds a notification. With `key`, an unread entry with the same key is updated and moved to the top. */
export const pushNotification = (n: Omit<AppNotification, 'id' | 'at' | 'read'> & { at?: number }) => {
  const at = n.at ?? Date.now();
  if (n.key) {
    const existing = items.find((x) => x.key === n.key && !x.read);
    if (existing) {
      const merged: AppNotification = { ...existing, ...n, at, read: false, count: (existing.count || 1) + (n.count || 1) };
      set([merged, ...items.filter((x) => x !== existing)]);
      return;
    }
  }
  set([{ ...n, id: `${at.toString(36)}-${(seq++).toString(36)}`, at, read: false }, ...items]);
};

export const markNotificationRead = (id: string) => set(items.map((x) => (x.id === id ? { ...x, read: true } : x)));
export const markAllNotificationsRead = () => set(items.map((x) => (x.read ? x : { ...x, read: true })));
export const clearNotifications = () => set([]);

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
const snapshot = () => items;

/** The current notifications (newest first); re-renders on change. */
export const useNotifications = () => useSyncExternalStore(subscribe, snapshot, snapshot);
