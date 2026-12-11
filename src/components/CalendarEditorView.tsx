import React, { useMemo, useState } from 'react';
import {
  CalendarDays,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Circle,
  Clock,
  MapPin,
  Network,
  Plus,
  Trash2,
} from 'lucide-react';
import type { CalendarData, CalendarEventItem } from '../types/linkdraw';
import { makeSafeId } from '../lib/firestoreSync';

const EVENT_COLORS = [
  { label: 'Blue', value: '#2563eb' },
  { label: 'Emerald', value: '#10b981' },
  { label: 'Amber', value: '#f59e0b' },
  { label: 'Rose', value: '#e11d48' },
  { label: 'Violet', value: '#7c3aed' },
  { label: 'Teal', value: '#0d9488' },
];

const MONTH_NAMES = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

interface CalendarEditorViewProps {
  title: string;
  onChangeTitle: (next: string) => void;
  calendarData: CalendarData;
  onChangeCalendarData: (next: CalendarData) => void;
  cardWidth: number;
  cardHeight: number;
  onChangeCardSize: (w: number, h: number) => void;
  onSpawnEventsAsNodes?: (events: CalendarEventItem[]) => void;
  flushPendingRef?: React.MutableRefObject<(() => CalendarData) | null>;
  isEditMode?: boolean;
  lastSavedAt?: number | null;
}

function getLocalTodayIso(): string {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return `${y}-${m}-${day}`;
}

function shiftMonth(monthStr: string, delta: number): string {
  const [yRaw, mRaw] = monthStr.split('-').map(Number);
  const d = new Date(yRaw || new Date().getFullYear(), (mRaw || 1) - 1 + delta, 1);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
}

export const CalendarEditorView: React.FC<CalendarEditorViewProps> = ({
  title,
  onChangeTitle,
  calendarData,
  onChangeCalendarData,
  cardWidth,
  cardHeight,
  onChangeCardSize,
  onSpawnEventsAsNodes,
  flushPendingRef,
  isEditMode = false,
  lastSavedAt = null,
}) => {
  const todayIso = useMemo(() => getLocalTodayIso(), []);
  const activeMonth = /^\d{4}-\d{2}$/.test(calendarData.month)
    ? calendarData.month
    : todayIso.slice(0, 7);

  const [selectedDate, setSelectedDate] = useState<string>(() =>
    todayIso.startsWith(activeMonth) ? todayIso : `${activeMonth}-01`
  );
  const [newTitle, setNewTitle] = useState('');
  const [newTime, setNewTime] = useState('');
  const [newLocation, setNewLocation] = useState('');
  const [newNotes, setNewNotes] = useState('');
  const [newColor, setNewColor] = useState(EVENT_COLORS[0].value);

  const [year, monthNum] = activeMonth.split('-').map(Number);
  const monthIdx = (monthNum || 1) - 1;
  const firstDow = new Date(year, monthIdx, 1).getDay();
  const daysInMonth = new Date(year, monthIdx + 1, 0).getDate();

  const eventsByDate = useMemo(() => {
    const map = new Map<string, CalendarEventItem[]>();
    for (const ev of calendarData.events) {
      const list = map.get(ev.date) ?? [];
      list.push(ev);
      map.set(ev.date, list);
    }
    return map;
  }, [calendarData.events]);

  const selectedDayEvents = useMemo(() => {
    return [...(eventsByDate.get(selectedDate) ?? [])].sort((a, b) =>
      (a.time ?? '').localeCompare(b.time ?? '')
    );
  }, [eventsByDate, selectedDate]);

  const commitDraftEventToData = React.useCallback(
    (baseData: CalendarData): { data: CalendarData; addedItem: CalendarEventItem | null } => {
      const cleanTitle = newTitle.trim();
      if (!cleanTitle) {
        return { data: baseData, addedItem: null };
      }
      const item: CalendarEventItem = {
        id: makeSafeId('ev'),
        date: /^\d{4}-\d{2}-\d{2}$/.test(selectedDate) ? selectedDate : `${activeMonth}-01`,
        title: cleanTitle.slice(0, 140),
        ...(newTime.trim() ? { time: newTime.trim().slice(0, 24) } : {}),
        ...(newLocation.trim() ? { location: newLocation.trim().slice(0, 140) } : {}),
        ...(newNotes.trim() ? { notes: newNotes.trim().slice(0, 300) } : {}),
        color: newColor,
      };
      const nextData: CalendarData = {
        month: activeMonth,
        events: [...baseData.events, item],
      };
      setNewTitle('');
      setNewTime('');
      setNewLocation('');
      setNewNotes('');
      return { data: nextData, addedItem: item };
    },
    [activeMonth, newColor, newLocation, newNotes, newTime, newTitle, selectedDate]
  );

  React.useEffect(() => {
    if (!flushPendingRef) return;
    flushPendingRef.current = () => {
      const { data, addedItem } = commitDraftEventToData(calendarData);
      if (addedItem) {
        onChangeCalendarData(data);
      }
      return data;
    };
    return () => {
      flushPendingRef.current = null;
    };
  }, [calendarData, commitDraftEventToData, flushPendingRef, onChangeCalendarData]);

  const handleSelectMonth = (nextMonth: string) => {
    onChangeCalendarData({ ...calendarData, month: nextMonth });
    if (!selectedDate.startsWith(nextMonth)) {
      setSelectedDate(todayIso.startsWith(nextMonth) ? todayIso : `${nextMonth}-01`);
    }
  };

  const handleAddEvent = (e: React.FormEvent) => {
    e.preventDefault();
    const { data, addedItem } = commitDraftEventToData(calendarData);
    if (!addedItem) return;
    onChangeCalendarData(data);
  };

  const toggleEventDone = (evId: string) => {
    onChangeCalendarData({
      ...calendarData,
      events: calendarData.events.map((ev) =>
        ev.id === evId ? { ...ev, completed: !ev.completed } : ev
      ),
    });
  };

  const removeEvent = (evId: string) => {
    onChangeCalendarData({
      ...calendarData,
      events: calendarData.events.filter((ev) => ev.id !== evId),
    });
  };

  const gridSlots: (number | null)[] = [];
  for (let i = 0; i < firstDow; i++) gridSlots.push(null);
  for (let d = 1; d <= daysInMonth; d++) gridSlots.push(d);
  while (gridSlots.length % 7 !== 0) gridSlots.push(null);

  return (
    <div className="space-y-4">
      {/* Top Meta Bar */}
      <div className="grid grid-cols-1 sm:grid-cols-12 gap-2.5 items-end">
        <div className="sm:col-span-6">
          <label className="block text-xs font-medium mb-1">Calendar Widget Title</label>
          <input
            type="text"
            value={title}
            onChange={(e) => onChangeTitle(e.target.value)}
            placeholder="Calendar & Schedule"
            className="w-full px-3 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
          />
        </div>
        <div className="sm:col-span-4">
          <label className="block text-xs font-medium mb-1">Canvas Card Size</label>
          <select
            value={`${cardWidth}x${cardHeight}`}
            onChange={(e) => {
              const [nw, nh] = e.target.value.split('x').map(Number);
              if (nw && nh) onChangeCardSize(nw, nh);
            }}
            className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-950"
          >
            <option value="260x210">Compact (260×210)</option>
            <option value="320x250">Standard (320×250)</option>
            <option value="380x280">Wide Agenda (380×280)</option>
            <option value={`${cardWidth}x${cardHeight}`}>
              Current ({Math.round(cardWidth)}×{Math.round(cardHeight)})
            </option>
          </select>
        </div>
        <div className="sm:col-span-2 flex justify-end">
          {onSpawnEventsAsNodes && (calendarData.events.length > 0 || newTitle.trim().length > 0) && (
            <button
              type="button"
              onClick={() => {
                const { data, addedItem } = commitDraftEventToData(calendarData);
                if (addedItem) {
                  onChangeCalendarData(data);
                }
                const dayEvs = data.events.filter((ev) => ev.date === selectedDate);
                const toSpawn = dayEvs.length > 0 ? dayEvs : data.events;
                if (toSpawn.length > 0) {
                  onSpawnEventsAsNodes(toSpawn);
                }
              }}
              title="Spawn selected day events (or all events) onto canvas as linked nodes"
              className="w-full inline-flex items-center justify-center gap-1 px-2.5 py-1.5 rounded-lg text-xs font-medium border border-blue-200 dark:border-blue-800 text-blue-700 dark:text-blue-300 hover:bg-blue-50 dark:hover:bg-blue-950/40 whitespace-nowrap"
            >
              <Network className="w-3.5 h-3.5" />
              <span>Spawn</span>
            </button>
          )}
        </div>
      </div>

      {/* Main Split: Month Grid + Selected Day Events */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
        {/* Left: Month Calendar */}
        <div className="lg:col-span-7 rounded-xl border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/40 p-3 space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5">
              <CalendarDays className="w-4 h-4 text-blue-600" />
              <span className="text-sm font-semibold">
                {MONTH_NAMES[monthIdx]} {year}
              </span>
            </div>
            <div className="flex items-center gap-1">
              <button
                type="button"
                onClick={() => handleSelectMonth(shiftMonth(activeMonth, -1))}
                className="p-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800"
                title="Previous Month"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => {
                  const ym = todayIso.slice(0, 7);
                  onChangeCalendarData({ ...calendarData, month: ym });
                  setSelectedDate(todayIso);
                }}
                className="px-2 py-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800 text-[11px] font-medium"
              >
                Today
              </button>
              <button
                type="button"
                onClick={() => handleSelectMonth(shiftMonth(activeMonth, 1))}
                className="p-1 rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900 hover:bg-slate-100 dark:hover:bg-slate-800"
                title="Next Month"
              >
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>

          <div className="grid grid-cols-7 gap-1 text-center text-[11px] font-semibold text-slate-500">
            {WEEKDAYS.map((d) => (
              <div key={d} className="py-1">
                {d}
              </div>
            ))}
          </div>

          <div className="grid grid-cols-7 gap-1">
            {gridSlots.map((day, idx) => {
              if (!day) {
                return <div key={`empty_${idx}`} className="h-14 rounded-lg bg-transparent" />;
              }
              const iso = `${activeMonth}-${String(day).padStart(2, '0')}`;
              const dayEvents = eventsByDate.get(iso) ?? [];
              const isSelected = iso === selectedDate;
              const isToday = iso === todayIso;
              return (
                <button
                  key={iso}
                  type="button"
                  onClick={() => setSelectedDate(iso)}
                  className={`h-14 rounded-lg p-1 flex flex-col items-start justify-between border text-left transition-colors ${
                    isSelected
                      ? 'border-blue-600 bg-blue-50 dark:bg-blue-950/50 ring-1 ring-blue-500'
                      : isToday
                      ? 'border-blue-300 dark:border-blue-700 bg-white dark:bg-slate-900'
                      : 'border-slate-200/80 dark:border-slate-800 bg-white dark:bg-slate-900 hover:border-slate-300 dark:hover:border-slate-700'
                  }`}
                >
                  <span
                    className={`text-[11px] font-semibold leading-none ${
                      isToday
                        ? 'text-blue-600 dark:text-blue-400'
                        : 'text-slate-700 dark:text-slate-200'
                    }`}
                  >
                    {day}
                  </span>
                  {dayEvents.length > 0 && (
                    <div className="w-full space-y-0.5 overflow-hidden">
                      {dayEvents.slice(0, 2).map((ev) => (
                        <div
                          key={ev.id}
                          className="flex items-center gap-1 text-[9px] leading-tight truncate"
                        >
                          <span
                            className="w-1.5 h-1.5 rounded-full shrink-0"
                            style={{ backgroundColor: ev.color || '#2563eb' }}
                          />
                          <span className={`truncate ${ev.completed ? 'line-through opacity-55' : ''}`}>
                            {ev.title}
                          </span>
                        </div>
                      ))}
                      {dayEvents.length > 2 && (
                        <div className="text-[8.5px] text-slate-400 leading-none">
                          +{dayEvents.length - 2} more
                        </div>
                      )}
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {/* Right: Selected Day Agenda + Add Event */}
        <div className="lg:col-span-5 flex flex-col gap-3 rounded-xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 p-3">
          <div className="flex items-center justify-between gap-2 border-b border-slate-200 dark:border-slate-800 pb-2">
            <div>
              <h3 className="text-xs font-semibold text-slate-900 dark:text-slate-100">
                Schedule for {selectedDate}
              </h3>
              <p className="text-[11px] text-slate-500">
                {selectedDayEvents.length} event(s) · {calendarData.events.length} total on calendar
              </p>
            </div>
            {isEditMode && lastSavedAt && (
              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                <CheckCircle2 className="w-3.5 h-3.5" />
                Saved
              </span>
            )}
          </div>

          {/* Add Event Form */}
          <form onSubmit={handleAddEvent} className="space-y-2 p-2.5 rounded-lg bg-slate-50 dark:bg-slate-950/60 border border-slate-200 dark:border-slate-800">
            <input
              type="text"
              value={newTitle}
              onChange={(e) => setNewTitle(e.target.value)}
              placeholder="Event title (e.g. Site Inspection, Milestone)"
              className="w-full px-2.5 py-1.5 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
            />
            <div className="grid grid-cols-2 gap-1.5">
              <input
                type="text"
                value={newTime}
                onChange={(e) => setNewTime(e.target.value)}
                placeholder="Time (e.g. 14:30)"
                className="px-2.5 py-1 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
              />
              <input
                type="text"
                value={newLocation}
                onChange={(e) => setNewLocation(e.target.value)}
                placeholder="Location (optional)"
                className="px-2.5 py-1 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
              />
            </div>
            <input
              type="text"
              value={newNotes}
              onChange={(e) => setNewNotes(e.target.value)}
              placeholder="Notes (optional)"
              className="w-full px-2.5 py-1 text-xs rounded-lg border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-900"
            />
            <div className="flex items-center justify-between gap-2 pt-0.5">
              <div className="flex items-center gap-1">
                {EVENT_COLORS.map((c) => (
                  <button
                    key={c.value}
                    type="button"
                    onClick={() => setNewColor(c.value)}
                    title={c.label}
                    className={`w-4 h-4 rounded-full border ${
                      newColor === c.value
                        ? 'ring-2 ring-offset-1 ring-slate-900 dark:ring-white border-white'
                        : 'border-black/10'
                    }`}
                    style={{ backgroundColor: c.value }}
                  />
                ))}
              </div>
              <button
                type="submit"
                disabled={!newTitle.trim()}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg text-xs font-medium bg-blue-600 hover:bg-blue-700 text-white disabled:opacity-45"
              >
                <Plus className="w-3.5 h-3.5" />
                Add Event
              </button>
            </div>
          </form>

          {/* Event List for Selected Date */}
          <div className="flex-1 max-h-[240px] overflow-y-auto space-y-1.5 pr-0.5">
            {selectedDayEvents.length === 0 ? (
              <div className="py-6 text-center text-xs text-slate-400">
                No events on {selectedDate}. Add one above.
              </div>
            ) : (
              selectedDayEvents.map((ev) => (
                <div
                  key={ev.id}
                  className="flex items-start gap-2 p-2 rounded-lg border border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50"
                >
                  <button
                    type="button"
                    onClick={() => toggleEventDone(ev.id)}
                    className="mt-0.5 text-slate-400 hover:text-blue-600 shrink-0"
                    title="Toggle completed"
                  >
                    {ev.completed ? (
                      <CheckCircle2 className="w-4 h-4 text-emerald-600" />
                    ) : (
                      <Circle className="w-4 h-4" />
                    )}
                  </button>
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-1.5">
                      <span
                        className="w-2 h-2 rounded-full shrink-0"
                        style={{ backgroundColor: ev.color || '#2563eb' }}
                      />
                      <span
                        className={`text-xs font-semibold truncate ${
                          ev.completed ? 'line-through text-slate-400' : ''
                        }`}
                      >
                        {ev.title}
                      </span>
                    </div>
                    {(ev.time || ev.location) && (
                      <div className="flex flex-wrap items-center gap-2 mt-0.5 text-[10.5px] text-slate-500">
                        {ev.time && (
                          <span className="inline-flex items-center gap-0.5">
                            <Clock className="w-3 h-3" />
                            {ev.time}
                          </span>
                        )}
                        {ev.location && (
                          <span className="inline-flex items-center gap-0.5 truncate">
                            <MapPin className="w-3 h-3" />
                            {ev.location}
                          </span>
                        )}
                      </div>
                    )}
                    {ev.notes && (
                      <p className="text-[11px] text-slate-500 mt-0.5 break-words">{ev.notes}</p>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => removeEvent(ev.id)}
                    className="p-1 text-slate-400 hover:text-red-500 shrink-0"
                    title="Delete event"
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
};
