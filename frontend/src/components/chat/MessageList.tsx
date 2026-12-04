import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Virtuoso, VirtuosoHandle } from 'react-virtuoso';
import { MessageLog } from '../../types';
import { ChatNote } from './useChatWorkspace';

/**
 * Virtualized chat timeline (message-section Phase 4). Only the visible part is in the DOM, so a
 * chat with thousands of messages scrolls like a short one.
 *  - older messages prepended by history loading keep the scroll position (firstItemIndex)
 *  - new messages follow the bottom only when the reader is at the bottom; our own send always does
 *  - a floating date pill shows the day of the topmost visible message while scrolling
 */

export type TimelineRow =
    | { kind: 'date'; key: string; label: string }
    | { kind: 'note'; key: string; note: ChatNote; at: number }
    | { kind: 'msg'; key: string; msg: MessageLog; at: number; dayLabel: string };

const START_INDEX = 1_000_000;

const dayKey = (ts: number) => {
    const d = new Date(ts);
    return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
};

/** Messages + internal notes in time order, with one date row per day. */
export const buildTimeline = (messages: MessageLog[], notes: ChatNote[], dateLabel: (ts: number) => string): TimelineRow[] => {
    const items: TimelineRow[] = [];
    messages.forEach((m, i) => {
        const at = new Date(m.timestamp).getTime();
        items.push({ kind: 'msg', key: m.whatsappId ? `m-${m.whatsappId}` : `id-${m.id}-${i}`, msg: m, at: Number.isFinite(at) ? at : 0, dayLabel: '' });
    });
    notes.forEach(n => items.push({ kind: 'note', key: `note-${n.id}`, note: n, at: new Date(n.created_at).getTime() }));
    items.sort((a, b) => (a as any).at - (b as any).at);
    const rows: TimelineRow[] = [];
    let lastDay = '';
    items.forEach(it => {
        const at = (it as any).at as number;
        const dk = dayKey(at);
        const label = dateLabel(at);
        if (dk !== lastDay) {
            rows.push({ kind: 'date', key: `date-${dk}`, label });
            lastDay = dk;
        }
        if (it.kind === 'msg') it.dayLabel = label;
        rows.push(it);
    });
    return rows;
};

interface Props {
    chatKey: string;
    rows: TimelineRow[];
    header: React.ReactNode;
    onReachTop: () => void;
    renderRow: (row: TimelineRow) => React.ReactNode;
}

interface Ctx { header: React.ReactNode }
const Header: React.FC<{ context?: Ctx }> = ({ context }) => <div className="px-3 md:pl-6 md:pr-10 pt-4">{context?.header}</div>;
const Footer: React.FC = () => <div className="h-4" />;

export const MessageList: React.FC<Props> = ({ chatKey, rows, header, onReachTop, renderRow }) => {
    const ref = useRef<VirtuosoHandle>(null);
    // Stable start index per chat; lowered by the number of rows put in front (older history).
    // The anchor is the first MESSAGE/NOTE row, not the first row: older messages of the same day
    // go in below that day's date row, so the first row would not change.
    const firstItemRow = (list: TimelineRow[]) => {
        const i = list.findIndex(r => r.kind !== 'date');
        return i === -1 ? { key: '', index: -1 } : { key: list[i].key, index: i };
    };
    const pos = useRef({ chatKey: '', anchorKey: '', anchorIndex: -1, first: START_INDEX });
    if (pos.current.chatKey !== chatKey) {
        const a = firstItemRow(rows);
        pos.current = { chatKey, anchorKey: a.key, anchorIndex: a.index, first: START_INDEX - rows.length };
    } else {
        const a = firstItemRow(rows);
        if (a.key && a.key !== pos.current.anchorKey) {
            const movedTo = pos.current.anchorKey ? rows.findIndex(r => r.key === pos.current.anchorKey) : -1;
            if (movedTo > pos.current.anchorIndex && pos.current.anchorIndex >= 0) pos.current.first -= movedTo - pos.current.anchorIndex;
            else if (!pos.current.anchorKey) pos.current.first = START_INDEX - rows.length; // first rows of an empty chat
            pos.current.anchorKey = a.key;
            pos.current.anchorIndex = a.index;
        } else if (a.key && a.index !== pos.current.anchorIndex) {
            // a date row appeared/disappeared in front of the same first message
            pos.current.first -= a.index - pos.current.anchorIndex;
            pos.current.anchorIndex = a.index;
        }
    }
    const firstItemIndex = pos.current.first;

    // The first rows of a freshly opened chat may arrive after mount: go to the bottom once
    const hadRows = useRef(rows.length > 0);
    useEffect(() => { hadRows.current = rows.length > 0; }, [chatKey]); // eslint-disable-line react-hooks/exhaustive-deps
    useEffect(() => {
        if (!hadRows.current && rows.length > 0) {
            hadRows.current = true;
            requestAnimationFrame(() => ref.current?.scrollToIndex({ index: 'LAST', align: 'end' }));
        }
    }, [rows.length]);

    // Our own new message: always show it, even when scrolled up
    const last = rows[rows.length - 1];
    const lastKey = last?.key;
    const prevLast = useRef(lastKey);
    useEffect(() => {
        if (lastKey && lastKey !== prevLast.current && last && last.kind === 'msg' && last.msg.type === 'sent' && last.msg.status === 'pending') {
            ref.current?.scrollToIndex({ index: 'LAST', align: 'end', behavior: 'smooth' });
        }
        prevLast.current = lastKey;
    }, [lastKey]); // eslint-disable-line react-hooks/exhaustive-deps

    // The last bubble can grow (❌ + retry, ticks, a loaded photo): stay at the bottom if we were there
    const atBottom = useRef(true);
    const lastShape = last && last.kind === 'msg' ? `${last.key}|${last.msg.status}|${last.msg.sendError || ''}|${last.msg.mediaPath || ''}|${last.msg.reaction || ''}` : lastKey;
    useEffect(() => {
        // our own message that was just sent may still be mid-scroll: follow it too
        const ownFresh = !!last && last.kind === 'msg' && last.msg.type === 'sent' && Date.now() - last.at < 15000;
        if (atBottom.current || ownFresh) {
            const t = window.setTimeout(() => ref.current?.scrollToIndex({ index: 'LAST', align: 'end' }), 80);
            return () => window.clearTimeout(t);
        }
        return undefined;
    }, [lastShape]); // eslint-disable-line react-hooks/exhaustive-deps

    // Floating date of the topmost visible row
    const [topDate, setTopDate] = useState<string | null>(null);
    const hideTimer = useRef<number | null>(null);
    const onRange = ({ startIndex }: { startIndex: number }) => {
        const idx = startIndex - firstItemIndex;
        for (let i = Math.min(idx, rows.length - 1); i >= 0; i -= 1) {
            const r = rows[i];
            if (r && r.kind === 'date') { setTopDate(r.label); break; }
            if (r && r.kind === 'msg' && r.dayLabel) { setTopDate(r.dayLabel); break; }
        }
        if (hideTimer.current) window.clearTimeout(hideTimer.current);
        hideTimer.current = window.setTimeout(() => setTopDate(null), 1200);
    };
    useEffect(() => () => { if (hideTimer.current) window.clearTimeout(hideTimer.current); }, []);

    const context = useMemo<Ctx>(() => ({ header }), [header]);

    return (
        <div className="relative flex-1 min-h-0">
            {topDate && (
                <div className="pointer-events-none absolute top-2 left-1/2 -translate-x-1/2 z-30 bg-surface-2/90 backdrop-blur-md shadow-sm border border-black/5 text-ink/80 text-[11px] font-bold px-4 py-1.5 rounded-full uppercase tracking-widest">
                    {topDate}
                </div>
            )}
            <Virtuoso
                key={chatKey}
                ref={ref}
                className="custom-scrollbar"
                style={{ height: '100%' }}
                data={rows}
                context={context}
                firstItemIndex={firstItemIndex}
                initialTopMostItemIndex={{ index: 'LAST', align: 'end' }}
                computeItemKey={(_, row) => row.key}
                followOutput={(atBottom) => (atBottom ? 'smooth' : false)}
                atBottomThreshold={150}
                startReached={onReachTop}
                atBottomStateChange={(b) => { atBottom.current = b; }}
                rangeChanged={onRange}
                increaseViewportBy={{ top: 600, bottom: 400 }}
                components={{ Header, Footer }}
                itemContent={(_, row) => (
                    <div className="px-3 md:pl-6 md:pr-10 py-2">{renderRow(row)}</div>
                )}
            />
        </div>
    );
};
