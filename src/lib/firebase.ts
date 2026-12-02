import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getFirestore,
  initializeFirestore,
  persistentLocalCache,
  persistentMultipleTabManager,
  collection,
  doc,
  setDoc,
  deleteDoc,
  getDocFromServer,
  getDocsFromServer,
  onSnapshot,
  query,
  orderBy,
  where,
  limit,
  Firestore
} from 'firebase/firestore';
import { SavedReport, ScheduleFlight, AdminNotice, UserLog, DailyAnalyticalSnapshot } from '../types';
import { nov26VerifiedReports } from '../data/nov26VerifiedReports';
import { buildDailyAnalyticalSnapshot, cleanFlightNum, parseDateToIso } from '../utils/analyticalSnapshotBuilder';
import config from '../../firebase-applet-config.json';

const app = !getApps().length ? initializeApp(config) : getApp();

// Enable persistent IndexedDB multi-tab cache so browser refreshes & mobile tab switches
// reuse cached documents instead of re-downloading the entire collection from Firestore.
let dbInstance: Firestore;
try {
  const settings = {
    localCache: persistentLocalCache({
      tabManager: persistentMultipleTabManager()
    })
  };
  dbInstance = config.firestoreDatabaseId
    ? initializeFirestore(app, settings, config.firestoreDatabaseId)
    : initializeFirestore(app, settings);
} catch {
  dbInstance = config.firestoreDatabaseId
    ? getFirestore(app, config.firestoreDatabaseId)
    : getFirestore(app);
}

export const db = dbInstance;

const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;
export const FIFTEEN_DAYS_MS = 15 * 24 * 60 * 60 * 1000; // Strict 15-Day rolling retention for database records

// =========================================================================
// QUOTA-SHIELD READ BUDGET ENGINE (KEEPS TEAM READS WELL UNDER 20K–30K/DAY)
// =========================================================================

const REPORTS_RELOAD_COOLDOWN_MS = 90 * 1000;       // 90s reload cooldown (prevents burst reads on rapid refresh)
const REPORTS_FULL_SYNC_INTERVAL_MS = 3 * 60 * 60 * 1000; // Full 55-doc refresh at most once every 3 hours; delta-only in between
const SNAPSHOTS_COOLDOWN_MS = 5 * 60 * 1000;        // 5-min TTL between snapshot fetches
const SNAPSHOTS_GRACE_MS = 60 * 1000;               // Keep snapshot listener alive 60s across modal switches
const SCHEDULE_COOLDOWN_MS = 3 * 60 * 1000;         // 3-min reload cooldown
const NOTICES_COOLDOWN_MS = 2 * 60 * 1000;          // 2-min reload cooldown
const LOGS_COOLDOWN_MS = 3 * 60 * 1000;             // 3-min reload cooldown
const OUTSTATION_COOLDOWN_MS = 5 * 60 * 1000;       // 5-min reload cooldown

const OFFICER_DAILY_READ_SOFT_CAP = 1200; // Per-device daily read cap for normal officers
const ADMIN_DAILY_READ_SOFT_CAP = 3000;   // Per-device daily read cap for admin stations

function getTodayBudgetKey(): string {
  return `usb_daily_read_count_${new Date().toISOString().slice(0, 10)}`;
}

function isAdminDevice(): boolean {
  try {
    if (sessionStorage.getItem('usb_admin_unlocked_pin')) return true;
    const rawUser = localStorage.getItem('usb_user');
    if (rawUser) {
      const u = JSON.parse(rawUser);
      if (u?.id === '1425' || u?.id === '0088') return true;
    }
  } catch (_) {}
  return false;
}

export function getDailyDeviceReadCount(): number {
  try {
    const val = parseInt(localStorage.getItem(getTodayBudgetKey()) || '0', 10);
    return isNaN(val) ? 0 : val;
  } catch {
    return 0;
  }
}

export function getDailyDeviceReadCap(): number {
  return isAdminDevice() ? ADMIN_DAILY_READ_SOFT_CAP : OFFICER_DAILY_READ_SOFT_CAP;
}

export function isDailyDeviceBudgetReached(): boolean {
  return getDailyDeviceReadCount() >= getDailyDeviceReadCap();
}

function recordDeviceReads(docsCount: number) {
  if (docsCount <= 0) return;
  try {
    const key = getTodayBudgetKey();
    const current = getDailyDeviceReadCount();
    localStorage.setItem(key, String(current + docsCount));
  } catch (_) {}
}

function getLastSyncTime(storageKey: string): number {
  try {
    const v = parseInt(localStorage.getItem(storageKey) || '0', 10);
    return isNaN(v) ? 0 : v;
  } catch {
    return 0;
  }
}

function markSyncTime(storageKey: string, ts: number = Date.now()) {
  try {
    localStorage.setItem(storageKey, String(ts));
  } catch (_) {}
}

// Track global Firestore quota exhaustion state so UI never falsely claims LIVE sync
let firestoreQuotaExceeded = false;
let quotaStatusListeners: Array<(exceeded: boolean) => void> = [];

export function getIsFirestoreQuotaExceeded(): boolean {
  return firestoreQuotaExceeded;
}

export function subscribeToFirestoreQuotaStatus(cb: (exceeded: boolean) => void): () => void {
  quotaStatusListeners.push(cb);
  cb(firestoreQuotaExceeded);
  return () => {
    quotaStatusListeners = quotaStatusListeners.filter((l) => l !== cb);
  };
}

function setFirestoreQuotaExceeded(exceeded: boolean) {
  if (firestoreQuotaExceeded !== exceeded) {
    firestoreQuotaExceeded = exceeded;
    quotaStatusListeners.forEach((cb) => {
      try {
        cb(exceeded);
      } catch (_) {}
    });
  }
}

// Helper to detect if an error is a Firebase quota limit or rate-limit exhaustion
export function isQuotaExceededError(err: any): boolean {
  if (!err) return false;
  const msg = String(err?.message || err || '').toLowerCase();
  const code = String(err?.code || '').toLowerCase();
  return (
    code === 'resource-exhausted' ||
    msg.includes('quota') ||
    msg.includes('resource-exhausted') ||
    msg.includes('read units') ||
    msg.includes('limit exceeded')
  );
}

// Helper to recursively remove undefined fields and ensure Firestore compatibility
export function sanitizeForFirestore<T>(data: T): T {
  if (data === undefined) {
    return null as unknown as T;
  }
  if (data === null || typeof data !== 'object') {
    return data;
  }
  if (Array.isArray(data)) {
    return data.map((item) => sanitizeForFirestore(item)) as unknown as T;
  }
  const cleanObj: Record<string, any> = {};
  for (const [key, val] of Object.entries(data as Record<string, any>)) {
    if (val !== undefined) {
      cleanObj[key] = sanitizeForFirestore(val);
    }
  }
  return cleanObj as T;
}

// Helper to extract timestamp from notice or log ID/createdAt
function getCreatedTimestamp(item: { createdAt?: number; id: string }): number {
  if (item.createdAt) return item.createdAt;
  const parts = item.id.split('-');
  const lastPart = parts[parts.length - 1];
  const parsed = parseInt(lastPart, 10);
  return !isNaN(parsed) && parsed > 1600000000000 ? parsed : Date.now();
}

// =========================================================================
// OFFLINE & QUOTA PENDING SYNC QUEUE
// Ensures any report created or edited on any browser/device is queued and
// guaranteed to sync to Firestore the moment connection is active!
// =========================================================================

export function addToPendingSync(report: SavedReport) {
  try {
    const queue: SavedReport[] = JSON.parse(localStorage.getItem('usb_pending_sync_reports') || '[]');
    const filtered = queue.filter((r) => r.id !== report.id);
    filtered.push(report);
    localStorage.setItem('usb_pending_sync_reports', JSON.stringify(filtered));
  } catch (e) {
    console.warn('Failed to add to pending sync queue:', e);
  }
}

export function removeFromPendingSync(reportId: string) {
  try {
    const queue: SavedReport[] = JSON.parse(localStorage.getItem('usb_pending_sync_reports') || '[]');
    const filtered = queue.filter((r) => r.id !== reportId);
    localStorage.setItem('usb_pending_sync_reports', JSON.stringify(filtered));
  } catch (e) {}
}

export async function flushPendingSyncReports(): Promise<number> {
  let syncedCount = 0;
  try {
    const queue: SavedReport[] = JSON.parse(localStorage.getItem('usb_pending_sync_reports') || '[]');
    if (!queue.length) return 0;

    const remaining: SavedReport[] = [];
    for (const report of queue) {
      try {
        const docRef = doc(db, 'savedReports', report.id);
        await setDoc(docRef, sanitizeForFirestore(report), { merge: true });
        syncedCount++;
        console.log(`[Pending Sync] Synced flight ${report.flight} (${report.id}) to Firestore`);
      } catch (err) {
        remaining.push(report);
      }
    }
    localStorage.setItem('usb_pending_sync_reports', JSON.stringify(remaining));
  } catch (e) {
    console.warn('Error flushing pending sync reports:', e);
  }
  return syncedCount;
}

// Auto-flush pending queue whenever window comes online
if (typeof window !== 'undefined') {
  window.addEventListener('online', () => {
    flushPendingSyncReports().catch(() => {});
  });
}

// Helper to merge, retention-filter (15d), and deduplicate saved reports cleanly
function normalizeAndDedupeReports(rawList: SavedReport[]): SavedReport[] {
  const now = Date.now();
  let deletedIds = new Set<string>();
  try {
    const stored = JSON.parse(localStorage.getItem('usb_deleted_report_ids') || '[]');
    if (Array.isArray(stored)) deletedIds = new Set(stored);
  } catch (_) {}

  const valid = rawList.filter((rep) => {
    if (!rep || !rep.id) return false;
    if (deletedIds.has(rep.id)) return false;
    const repTime = rep.createdAt || (rep.timestamp ? new Date(rep.timestamp).getTime() : 0);
    if (repTime > 0 && now - repTime > FIFTEEN_DAYS_MS) return false;
    return true;
  });

  valid.sort((a, b) => {
    const tA = a.createdAt || (a.timestamp ? new Date(a.timestamp).getTime() : 0);
    const tB = b.createdAt || (b.timestamp ? new Date(b.timestamp).getTime() : 0);
    return tB - tA;
  });

  const deduped: SavedReport[] = [];
  const seenFlightDateKeys = new Set<string>();

  valid.forEach((rep) => {
    const flightNum = (rep.flight || rep.formData?.deptFlt || rep.formData?.arvFlt || '')
      .replace(/^BS-?/i, '')
      .trim()
      .toUpperCase();
    const rDate = (rep.formData?.date || rep.date || '').trim().toUpperCase();
    const key = flightNum && rDate ? `BS-${flightNum}-${rDate}` : rep.id;

    if (!seenFlightDateKeys.has(key)) {
      seenFlightDateKeys.add(key);
      deduped.push(rep);
    }
  });

  return deduped;
}

// =========================================================================
// MULTICAST SHARED SUBSCRIBER FOR SAVED REPORTS (DELTA-SYNC + 55-DOC CAP)
// Cuts daily reads by ~80-90%: reloads within 90s cost 0 reads, reloads within
// 3h fetch ONLY newly modified flights (createdAt >= lastTs - 60s)!
// =========================================================================

let savedReportsSubscribers: Array<{
  onUpdate: (reports: SavedReport[]) => void;
  onError?: (err: any) => void;
}> = [];
let savedReportsUnsub: (() => void) | null = null;
let savedReportsDelayTimer: ReturnType<typeof setTimeout> | null = null;
let savedReportsRecoveryTimer: ReturnType<typeof setTimeout> | null = null;
let lastKnownSavedReports: SavedReport[] | null = null;
let activeSavedReportsScopeKey: string | null = null;

export interface SavedReportsScope {
  officerId?: string | null;
  isAdmin?: boolean;
}

function filterReportsByScope(reports: SavedReport[], isAdmin: boolean, officerId: string): SavedReport[] {
  if (isAdmin) return reports;
  if (!officerId) return [];
  const targetId = officerId.trim().toUpperCase();
  return reports.filter((r) => (r.officerId || '').trim().toUpperCase() === targetId);
}

export function subscribeToSavedReports(
  onUpdate: (reports: SavedReport[]) => void,
  onError?: (err: any) => void,
  scope?: SavedReportsScope
) {
  const isAdmin = Boolean(scope?.isAdmin);
  const cleanOfficerId = (scope?.officerId || '').trim();
  const scopeKey = isAdmin ? 'ADMIN' : (cleanOfficerId ? `OFFICER_${cleanOfficerId.toUpperCase()}` : 'NONE');

  // If scope changed (e.g. user logged in as another officer or unlocked Admin PIN), reset active listener cleanly
  if (activeSavedReportsScopeKey !== scopeKey) {
    if (savedReportsDelayTimer) {
      clearTimeout(savedReportsDelayTimer);
      savedReportsDelayTimer = null;
    }
    if (savedReportsRecoveryTimer) {
      clearTimeout(savedReportsRecoveryTimer);
      savedReportsRecoveryTimer = null;
    }
    if (savedReportsUnsub) {
      savedReportsUnsub();
      savedReportsUnsub = null;
    }
    activeSavedReportsScopeKey = scopeKey;
    lastKnownSavedReports = null;

    try {
      const prevStoredScope = localStorage.getItem('usb_reports_scope_key');
      if (prevStoredScope !== scopeKey) {
        // Clear sync timestamps so the new scope fetches fresh data for its own role/officer
        localStorage.removeItem('usb_reports_synced_at');
        localStorage.removeItem('usb_reports_full_sync_at');
        localStorage.removeItem('usb_reports_last_ts');
        localStorage.setItem('usb_reports_scope_key', scopeKey);
      }
    } catch (_) {}
  }

  // 1. Serve in-memory or cached reports immediately (strictly filtered for current scope!)
  if (lastKnownSavedReports) {
    onUpdate(filterReportsByScope(lastKnownSavedReports, isAdmin, cleanOfficerId));
  } else {
    try {
      const cached = localStorage.getItem('usb_reports');
      const parsed: SavedReport[] = cached ? JSON.parse(cached) : [];
      const pending: SavedReport[] = JSON.parse(localStorage.getItem('usb_pending_sync_reports') || '[]');
      const combined = [...pending, ...(Array.isArray(parsed) ? parsed : [])];
      const scopedCached = normalizeAndDedupeReports(
        filterReportsByScope(combined, isAdmin, cleanOfficerId)
      );
      if (scopedCached.length > 0) {
        lastKnownSavedReports = scopedCached;
        onUpdate(scopedCached);
      } else {
        onUpdate([]);
      }
    } catch (e) {
      console.warn('Could not read cached reports:', e);
    }
  }

  if (scopeKey === 'NONE') {
    return () => {};
  }

  const sub = { onUpdate, onError };
  savedReportsSubscribers.push(sub);

  if (savedReportsUnsub || savedReportsDelayTimer) {
    return () => {
      savedReportsSubscribers = savedReportsSubscribers.filter((s) => s !== sub);
      if (savedReportsSubscribers.length === 0) {
        if (savedReportsDelayTimer) {
          clearTimeout(savedReportsDelayTimer);
          savedReportsDelayTimer = null;
        }
        if (savedReportsRecoveryTimer) {
          clearTimeout(savedReportsRecoveryTimer);
          savedReportsRecoveryTimer = null;
        }
        if (savedReportsUnsub) {
          savedReportsUnsub();
          savedReportsUnsub = null;
        }
      }
    };
  }

  // Flush any pending reports on connect (writes do not burn read quota)
  flushPendingSyncReports().catch(() => {});

  const attachSavedReportsListener = () => {
    savedReportsDelayTimer = null;
    if (savedReportsRecoveryTimer) {
      clearTimeout(savedReportsRecoveryTimer);
      savedReportsRecoveryTimer = null;
    }
    if (savedReportsSubscribers.length === 0) return;

    // Enforce per-device daily read cap so runaway/kiosk tabs stay in cache mode
    if (isDailyDeviceBudgetReached() && lastKnownSavedReports && lastKnownSavedReports.length > 0) {
      console.warn('[Quota-Shield] Per-device daily read budget reached; serving savedReports from local cache.');
      return;
    }

    try {
      const now = Date.now();
      const hasCached = Boolean(lastKnownSavedReports && lastKnownSavedReports.length > 0);
      const lastFullSyncAt = getLastSyncTime('usb_reports_full_sync_at');
      const lastDocTs = getLastSyncTime('usb_reports_last_ts');

      // Regular Officers: query ONLY their own reports by officerId (single-field index, zero cross-officer reads!)
      // Admins: full team query (limit 90 on full sync every 3h, delta sync in between)
      const useAdminDeltaQuery =
        isAdmin &&
        hasCached &&
        lastDocTs > 0 &&
        now - lastFullSyncAt < REPORTS_FULL_SYNC_INTERVAL_MS;

      let qRef;
      if (!isAdmin) {
        qRef = query(
          collection(db, 'savedReports'),
          where('officerId', '==', cleanOfficerId),
          limit(60)
        );
      } else if (useAdminDeltaQuery) {
        qRef = query(
          collection(db, 'savedReports'),
          where('createdAt', '>=', lastDocTs - 60000),
          orderBy('createdAt', 'desc'),
          limit(90)
        );
      } else {
        try {
          qRef = query(collection(db, 'savedReports'), orderBy('timestamp', 'desc'), limit(90));
        } catch {
          qRef = query(collection(db, 'savedReports'), limit(90));
        }
      }

      let isFirstSnapshot = true;

      savedReportsUnsub = onSnapshot(
        qRef,
        (snapshot) => {
          setFirestoreQuotaExceeded(false);

          // Count real billed reads accurately (initial query size vs incremental changes)
          if (!snapshot.metadata.fromCache) {
            if (isFirstSnapshot) {
              recordDeviceReads(snapshot.size || 1);
            } else {
              recordDeviceReads(snapshot.docChanges().length);
            }
          }
          isFirstSnapshot = false;

          const incoming: SavedReport[] = [];
          let maxDocTs = lastDocTs;

          snapshot.forEach((docSnap) => {
            const raw = docSnap.data();
            if (!raw) return;
            const rep = { ...raw, id: raw.id || docSnap.id } as SavedReport;
            incoming.push(rep);
            const repCreated = rep.createdAt || (rep.timestamp ? new Date(rep.timestamp).getTime() : 0);
            if (repCreated > maxDocTs) {
              maxDocTs = repCreated;
            }
          });

          // Merge pending local unsynced reports for this scope so offline saves never vanish
          let pendingScoped: SavedReport[] = [];
          try {
            const pending: SavedReport[] = JSON.parse(localStorage.getItem('usb_pending_sync_reports') || '[]');
            pendingScoped = filterReportsByScope(pending, isAdmin, cleanOfficerId);
          } catch (_) {}

          // Merge delta results with cached reports (for admin delta), or replace with scoped incoming
          const combinedRaw = useAdminDeltaQuery
            ? [
                ...pendingScoped,
                ...incoming,
                ...(lastKnownSavedReports || []).filter(
                  (existing) => !incoming.some((inc) => inc.id === existing.id)
                )
              ]
            : [...pendingScoped, ...incoming];

          const reports = normalizeAndDedupeReports(
            filterReportsByScope(combinedRaw, isAdmin, cleanOfficerId)
          );
          lastKnownSavedReports = reports;

          markSyncTime('usb_reports_synced_at');
          if (!useAdminDeltaQuery) {
            markSyncTime('usb_reports_full_sync_at');
          }
          if (maxDocTs > 0) {
            markSyncTime('usb_reports_last_ts', maxDocTs);
          }

          try {
            localStorage.setItem('usb_reports', JSON.stringify(reports));
          } catch (e) {
            console.warn('LocalStorage save failed:', e);
          }

          savedReportsSubscribers.forEach((s) => {
            try {
              s.onUpdate(reports);
            } catch (e) {
              console.error('Subscriber callback error:', e);
            }
          });

          if (isAdmin && !snapshot.metadata.fromCache) {
            crosscheckAndBackfillNov26ToFirestore()
              .then(() => syncLateNov26ReportsIntoSnapshotIfAny(reports))
              .catch(() => {});
          }
        },
        (error) => {
          if (isQuotaExceededError(error)) {
            setFirestoreQuotaExceeded(true);
            console.warn('[Firestore Cache Mode] Daily read quota limit reached for savedReports; seamlessly serving from local cache.');
            if (savedReportsUnsub) {
              try { savedReportsUnsub(); } catch (_) {}
              savedReportsUnsub = null;
            }
            if (!savedReportsRecoveryTimer && savedReportsSubscribers.length > 0) {
              savedReportsRecoveryTimer = setTimeout(() => {
                savedReportsRecoveryTimer = null;
                if (savedReportsSubscribers.length === 0) return;
                flushPendingSyncReports().catch(() => {});
                attachSavedReportsListener();
              }, 3 * 60 * 1000);
            }
            try {
              const cached = localStorage.getItem('usb_reports');
              const parsed: SavedReport[] = cached ? JSON.parse(cached) : [];
              const scoped = normalizeAndDedupeReports(
                filterReportsByScope(parsed, isAdmin, cleanOfficerId)
              );
              savedReportsSubscribers.forEach((s) => s.onUpdate(scoped));
            } catch (_) {}
            savedReportsSubscribers.forEach((s) => s.onError && s.onError(error));
            return;
          }
          console.warn('Issue listening to savedReports:', error?.message || error);
          savedReportsSubscribers.forEach((s) => s.onError && s.onError(error));
        }
      );
    } catch (err) {
      if (isQuotaExceededError(err)) {
        setFirestoreQuotaExceeded(true);
        console.warn('[Firestore Cache Mode] Quota reached on subscribeToSavedReports; serving from local cache.');
      } else {
        console.warn('Failed to subscribe to savedReports:', err);
      }
      if (onError) onError(err);
    }
  };

  // Cooldown guard: if user just reloaded within 90s and cache is populated for this scope, defer attaching
  const lastSync = getLastSyncTime('usb_reports_synced_at');
  const elapsed = Date.now() - lastSync;
  if (lastKnownSavedReports && lastKnownSavedReports.length > 0 && elapsed >= 0 && elapsed < REPORTS_RELOAD_COOLDOWN_MS) {
    savedReportsDelayTimer = setTimeout(attachSavedReportsListener, REPORTS_RELOAD_COOLDOWN_MS - elapsed);
  } else {
    attachSavedReportsListener();
  }

  return () => {
    savedReportsSubscribers = savedReportsSubscribers.filter((s) => s !== sub);
    if (savedReportsSubscribers.length === 0) {
      if (savedReportsDelayTimer) {
        clearTimeout(savedReportsDelayTimer);
        savedReportsDelayTimer = null;
      }
      if (savedReportsRecoveryTimer) {
        clearTimeout(savedReportsRecoveryTimer);
        savedReportsRecoveryTimer = null;
      }
      if (savedReportsUnsub) {
        savedReportsUnsub();
        savedReportsUnsub = null;
      }
    }
  };
}

// Save or Update a report in Firestore with automatic offline/local fallback and queue
export async function syncReportToFirestore(report: SavedReport): Promise<void> {
  const cleanReport = sanitizeForFirestore({
    ...report,
    id: report.id,
    timestamp: report.timestamp || new Date().toISOString(),
    createdAt: report.createdAt || Date.now()
  });

  // Always update local cache first
  try {
    const cached = JSON.parse(localStorage.getItem('usb_reports') || '[]');
    const filtered = cached.filter((r: SavedReport) => r.id !== cleanReport.id);
    filtered.unshift(cleanReport);
    localStorage.setItem('usb_reports', JSON.stringify(filtered));
    lastKnownSavedReports = filtered;
  } catch (e) {
    console.warn('Failed to update local cache for report:', e);
  }

  try {
    const docRef = doc(db, 'savedReports', cleanReport.id);
    await setDoc(docRef, cleanReport, { merge: true });
    removeFromPendingSync(cleanReport.id);
    console.log(`[Firestore] Report synced: ${cleanReport.id} (${cleanReport.flight})`);
  } catch (err) {
    addToPendingSync(cleanReport);
    if (isQuotaExceededError(err)) {
      console.warn(`[Firestore Offline Cache] Quota limit reached; report ${cleanReport.id} queued in pending sync.`);
      return;
    }
    console.warn(`[Firestore Warning] Could not sync report ${report?.id} to remote:`, err);
    throw err;
  }
}

// Delete a report from Firestore with local cache cleanup
export async function deleteReportFromFirestore(id: string) {
  removeFromPendingSync(id);
  try {
    const cached = JSON.parse(localStorage.getItem('usb_reports') || '[]');
    const filtered = cached.filter((r: SavedReport) => r.id !== id);
    localStorage.setItem('usb_reports', JSON.stringify(filtered));
    lastKnownSavedReports = filtered;
  } catch (e) {
    console.warn('Failed to delete report from local cache:', e);
  }

  try {
    const docRef = doc(db, 'savedReports', id);
    await deleteDoc(docRef);
  } catch (err) {
    if (isQuotaExceededError(err)) {
      console.warn(`[Firestore Offline Cache] Quota reached; report ${id} removed locally.`);
      return;
    }
    console.warn('Failed to delete report from Firestore:', err);
    throw err;
  }
}

// Real-time listener for Schedule Data with local cache & reload cooldown
export function subscribeToSchedule(
  onUpdate: (data: { flights: ScheduleFlight[]; dateHeader: string; rawFlst: string }) => void,
  onError?: (err: any) => void
) {
  let hasCache = false;
  try {
    const cachedFlights = localStorage.getItem('usb_schedule_data');
    const cachedDate = localStorage.getItem('usb_schedule_date') || '';
    const cachedFlst = localStorage.getItem('usb_flst_raw') || '';
    if (cachedFlights) {
      const parsed = JSON.parse(cachedFlights);
      if (Array.isArray(parsed) && parsed.length > 0) {
        hasCache = true;
        onUpdate({ flights: parsed, dateHeader: cachedDate, rawFlst: cachedFlst });
      }
    }
  } catch (e) {
    console.warn('Could not read cached schedule:', e);
  }

  let unsub: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const attach = () => {
    timer = null;
    if (disposed) return;
    if (isDailyDeviceBudgetReached() && hasCache) return;

    try {
      const docRef = doc(db, 'schedules', 'global_schedule');
      let isFirst = true;
      unsub = onSnapshot(
        docRef,
        (docSnap) => {
          if (!docSnap.metadata.fromCache) {
            recordDeviceReads(isFirst ? 1 : 1);
          }
          isFirst = false;
          markSyncTime('usb_schedule_synced_at');
          if (docSnap.exists()) {
            const data = docSnap.data();
            const scheduleData = {
              flights: data.flights || [],
              dateHeader: data.dateHeader || '',
              rawFlst: data.rawFlst || ''
            };
            localStorage.setItem('usb_schedule_data', JSON.stringify(scheduleData.flights));
            localStorage.setItem('usb_schedule_date', scheduleData.dateHeader);
            if (scheduleData.rawFlst) localStorage.setItem('usb_flst_raw', scheduleData.rawFlst);
            onUpdate(scheduleData);
          }
        },
        (error) => {
          if (isQuotaExceededError(error)) {
            setFirestoreQuotaExceeded(true);
            console.warn('[Firestore Cache Mode] Daily read quota reached for schedule; serving from local cache.');
            if (onError) onError(error);
            return;
          }
          console.warn('Issue listening to schedule:', error?.message || error);
          if (onError) onError(error);
        }
      );
    } catch (err) {
      if (isQuotaExceededError(err)) {
        setFirestoreQuotaExceeded(true);
        console.warn('[Firestore Cache Mode] Quota reached on subscribeToSchedule; serving from local cache.');
      } else {
        console.warn('Failed to subscribe to schedule:', err);
      }
      if (onError) onError(err);
    }
  };

  const elapsed = Date.now() - getLastSyncTime('usb_schedule_synced_at');
  if (hasCache && elapsed >= 0 && elapsed < SCHEDULE_COOLDOWN_MS) {
    timer = setTimeout(attach, SCHEDULE_COOLDOWN_MS - elapsed);
  } else {
    attach();
  }

  return () => {
    disposed = true;
    if (timer) clearTimeout(timer);
    if (unsub) unsub();
  };
}

// Save schedule data to Firestore with local cache update
export async function syncScheduleToFirestore(
  flights: ScheduleFlight[],
  dateHeader: string,
  rawFlst: string
) {
  try {
    localStorage.setItem('usb_schedule_data', JSON.stringify(flights));
    localStorage.setItem('usb_schedule_date', dateHeader);
    if (rawFlst) localStorage.setItem('usb_flst_raw', rawFlst);
  } catch (e) {
    console.warn('Failed to save schedule to local cache:', e);
  }

  try {
    const docRef = doc(db, 'schedules', 'global_schedule');
    await setDoc(docRef, {
      flights,
      dateHeader,
      rawFlst,
      updatedAt: new Date().toISOString()
    });
  } catch (err) {
    if (isQuotaExceededError(err)) {
      console.warn('[Firestore Offline Cache] Quota reached; schedule safely saved in local storage.');
      return;
    }
    console.warn('Failed to sync schedule to Firestore:', err);
    throw err;
  }
}

// Real-time listener for Admin Notices with limit(6) & reload cooldown
export function subscribeToNotices(
  onUpdate: (notices: AdminNotice[]) => void,
  onError?: (err: any) => void
) {
  let hasCache = false;
  try {
    const cached = localStorage.getItem('usb_notices');
    if (cached) {
      const parsed = JSON.parse(cached);
      if (Array.isArray(parsed)) {
        hasCache = true;
        onUpdate(parsed);
      }
    }
  } catch (e) {
    console.warn('Could not read cached notices:', e);
  }

  let unsub: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const attach = () => {
    timer = null;
    if (disposed) return;
    if (isDailyDeviceBudgetReached() && hasCache) return;

    try {
      const q = query(collection(db, 'notices'), orderBy('timestamp', 'desc'), limit(6));
      let isFirst = true;
      unsub = onSnapshot(
        q,
        (snapshot) => {
          if (!snapshot.metadata.fromCache) {
            recordDeviceReads(isFirst ? snapshot.size || 1 : snapshot.docChanges().length);
          }
          isFirst = false;
          markSyncTime('usb_notices_synced_at');

          const notices: AdminNotice[] = [];
          const now = Date.now();

          snapshot.forEach((docSnap) => {
            const item = docSnap.data() as AdminNotice;
            const createdTs = getCreatedTimestamp(item);
            const ageMs = now - createdTs;

            if (ageMs <= TWENTY_FOUR_HOURS_MS) {
              notices.push({ ...item, createdAt: createdTs });
            }
          });

          notices.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
          localStorage.setItem('usb_notices', JSON.stringify(notices));
          onUpdate(notices);
        },
        (error) => {
          if (isQuotaExceededError(error)) {
            setFirestoreQuotaExceeded(true);
            console.warn('[Firestore Cache Mode] Daily read quota reached for notices; serving from local cache.');
            if (onError) onError(error);
            return;
          }
          console.warn('Issue listening to notices:', error?.message || error);
          if (onError) onError(error);
        }
      );
    } catch (err) {
      if (isQuotaExceededError(err)) {
        setFirestoreQuotaExceeded(true);
        console.warn('[Firestore Cache Mode] Quota reached on subscribeToNotices; serving from local cache.');
      } else {
        console.warn('Failed to subscribe to notices:', err);
      }
      if (onError) onError(err);
    }
  };

  const elapsed = Date.now() - getLastSyncTime('usb_notices_synced_at');
  if (hasCache && elapsed >= 0 && elapsed < NOTICES_COOLDOWN_MS) {
    timer = setTimeout(attach, NOTICES_COOLDOWN_MS - elapsed);
  } else {
    attach();
  }

  return () => {
    disposed = true;
    if (timer) clearTimeout(timer);
    if (unsub) unsub();
  };
}

// Broadcast Admin Notice to Firestore with local cache update
export async function broadcastNoticeToFirestore(notice: AdminNotice) {
  try {
    const cached: AdminNotice[] = JSON.parse(localStorage.getItem('usb_notices') || '[]');
    cached.unshift(notice);
    localStorage.setItem('usb_notices', JSON.stringify(cached));
  } catch (e) {
    console.warn('Failed to save notice to local cache:', e);
  }

  try {
    const docRef = doc(db, 'notices', notice.id);
    await setDoc(docRef, notice);
  } catch (err) {
    if (isQuotaExceededError(err)) {
      console.warn('[Firestore Offline Cache] Quota reached; notice broadcasted and saved locally.');
      return;
    }
    console.warn('Failed to broadcast notice:', err);
    throw err;
  }
}

// Delete Admin Notice from Firestore
export async function deleteNoticeFromFirestore(id: string) {
  try {
    const cached: AdminNotice[] = JSON.parse(localStorage.getItem('usb_notices') || '[]');
    const filtered = cached.filter((n) => n.id !== id);
    localStorage.setItem('usb_notices', JSON.stringify(filtered));
  } catch (e) {
    console.warn('Failed to delete notice from local cache:', e);
  }

  try {
    const docRef = doc(db, 'notices', id);
    await deleteDoc(docRef);
  } catch (err) {
    if (isQuotaExceededError(err)) {
      console.warn(`[Firestore Offline Cache] Quota reached; notice ${id} removed locally.`);
      return;
    }
    console.warn('Failed to delete notice from Firestore:', err);
    throw err;
  }
}

// Real-time listener for User Activity Logs with limit(20) & reload cooldown (Admin tab only)
export function subscribeToUserLogs(
  onUpdate: (logs: UserLog[]) => void,
  onError?: (err: any) => void
) {
  let hasCache = false;
  try {
    const cached = localStorage.getItem('usb_user_logs');
    if (cached) {
      const parsed = JSON.parse(cached);
      if (Array.isArray(parsed)) {
        hasCache = true;
        onUpdate(parsed);
      }
    }
  } catch (e) {
    console.warn('Could not read cached user logs:', e);
  }

  let unsub: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const attach = () => {
    timer = null;
    if (disposed) return;
    if (isDailyDeviceBudgetReached() && hasCache) return;

    try {
      const q = query(collection(db, 'userLogs'), orderBy('createdAt', 'desc'), limit(20));
      let isFirst = true;
      unsub = onSnapshot(
        q,
        (snapshot) => {
          if (!snapshot.metadata.fromCache) {
            recordDeviceReads(isFirst ? snapshot.size || 1 : snapshot.docChanges().length);
          }
          isFirst = false;
          markSyncTime('usb_logs_synced_at');

          const logs: UserLog[] = [];
          const seenIds = new Set<string>();
          const now = Date.now();

          snapshot.forEach((docSnap) => {
            const item = docSnap.data() as UserLog;
            if (!item) return;
            const logId = item.id || docSnap.id;
            const createdTs = item.createdAt || getCreatedTimestamp(item);
            const ageMs = now - createdTs;

            if (ageMs <= 72 * 60 * 60 * 1000) {
              if (!seenIds.has(logId)) {
                seenIds.add(logId);
                logs.push({ ...item, id: logId, createdAt: createdTs });
              }
            }
          });

          logs.sort((a, b) => b.createdAt - a.createdAt);
          localStorage.setItem('usb_user_logs', JSON.stringify(logs));
          onUpdate(logs);
        },
        (error) => {
          if (isQuotaExceededError(error)) {
            setFirestoreQuotaExceeded(true);
            console.warn('[Firestore Cache Mode] Daily read quota reached for userLogs; serving from local cache.');
            if (onError) onError(error);
            return;
          }
          console.warn('Issue listening to userLogs:', error?.message || error);
          if (onError) onError(error);
        }
      );
    } catch (err) {
      if (isQuotaExceededError(err)) {
        setFirestoreQuotaExceeded(true);
        console.warn('[Firestore Cache Mode] Quota reached on subscribeToUserLogs; serving from local cache.');
      } else {
        console.warn('Failed to subscribe to userLogs:', err);
      }
      if (onError) onError(err);
    }
  };

  const elapsed = Date.now() - getLastSyncTime('usb_logs_synced_at');
  if (hasCache && elapsed >= 0 && elapsed < LOGS_COOLDOWN_MS) {
    timer = setTimeout(attach, LOGS_COOLDOWN_MS - elapsed);
  } else {
    attach();
  }

  return () => {
    disposed = true;
    if (timer) clearTimeout(timer);
    if (unsub) unsub();
  };
}

// Log User Activity to Firestore
export async function logUserActivityToFirestore(log: UserLog) {
  const cleanLog = sanitizeForFirestore(log);

  try {
    const cached: UserLog[] = JSON.parse(localStorage.getItem('usb_user_logs') || '[]');
    cached.unshift(cleanLog);
    if (cached.length > 50) cached.length = 50;
    localStorage.setItem('usb_user_logs', JSON.stringify(cached));
  } catch (e) {
    console.warn('Failed to save log to local cache:', e);
  }

  try {
    const docRef = doc(db, 'userLogs', cleanLog.id);
    await setDoc(docRef, cleanLog);
  } catch (err) {
    if (isQuotaExceededError(err)) {
      console.warn('[Firestore Offline Cache] Quota reached; user log saved in local cache.');
      return;
    }
    console.warn('Failed to log user activity to Firestore:', err);
  }
}

// =========================================================================
// 15-DAY BACKEND STORAGE FOR DAILY ANALYTICAL & TIME SNAPSHOTS
// =========================================================================

// Save full-day analytical snapshot to Firestore with 15-day retention
export async function saveDailyAnalyticalSnapshotToFirestore(snapshot: DailyAnalyticalSnapshot): Promise<void> {
  const docId = `SNAPSHOT_${snapshot.dateIso}_${snapshot.station || 'ALL'}`;
  const now = Date.now();
  const expiresAt = snapshot.expiresAt || (now + FIFTEEN_DAYS_MS);

  const payload: DailyAnalyticalSnapshot = {
    ...snapshot,
    id: docId,
    savedAt: snapshot.savedAt || now,
    expiresAt: expiresAt
  };

  const cleanPayload = sanitizeForFirestore(payload);

  try {
    const cached: DailyAnalyticalSnapshot[] = JSON.parse(localStorage.getItem('usb_daily_snapshots') || '[]');
    const filtered = cached.filter((s) => s.id !== docId);
    filtered.unshift(cleanPayload);
    localStorage.setItem('usb_daily_snapshots', JSON.stringify(filtered));
    lastKnownSnapshots = filtered;
    dailySnapshotsSubscribers.forEach((s) => {
      try {
        s.onUpdate(filtered);
      } catch (_) {}
    });
  } catch (e) {
    console.warn('Failed to save snapshot to local cache:', e);
  }

  try {
    const docRef = doc(db, 'dailyAnalyticalSnapshots', docId);
    await setDoc(docRef, cleanPayload, { merge: true });
    console.log(`[Firestore] Daily analytical snapshot saved: ${docId}`);
  } catch (err) {
    if (isQuotaExceededError(err)) {
      console.warn(`[Firestore Offline Cache] Quota reached; snapshot ${docId} retained in local cache.`);
      return;
    }
    console.warn('Failed to save daily analytical snapshot to Firestore:', err);
    throw err;
  }
}

// Multicast shared listener for Daily Analytical Snapshots with 5-min TTL + 60s modal grace keep-alive
let dailySnapshotsSubscribers: Array<{
  onUpdate: (snapshots: DailyAnalyticalSnapshot[]) => void;
  onError?: (err: any) => void;
}> = [];
let dailySnapshotsUnsub: (() => void) | null = null;
let dailySnapshotsGraceTimer: ReturnType<typeof setTimeout> | null = null;
let dailySnapshotsDelayTimer: ReturnType<typeof setTimeout> | null = null;
let lastKnownSnapshots: DailyAnalyticalSnapshot[] | null = null;

// Real-time subscription to 15-Day Daily Analytical Snapshots with strict auto-purge, cooldown & quota resilience
export function subscribeToDailyAnalyticalSnapshots(
  onUpdate: (snapshots: DailyAnalyticalSnapshot[]) => void,
  onError?: (err: any) => void
) {
  // Cancel pending grace teardown if admin switches quickly between analytical modals
  if (dailySnapshotsGraceTimer) {
    clearTimeout(dailySnapshotsGraceTimer);
    dailySnapshotsGraceTimer = null;
  }

  // 1. If we already have memory or cached snapshots, serve immediately
  if (lastKnownSnapshots) {
    onUpdate(lastKnownSnapshots);
  } else {
    try {
      const cached = localStorage.getItem('usb_daily_snapshots');
      if (cached) {
        const parsed = JSON.parse(cached);
        if (Array.isArray(parsed) && parsed.length > 0) {
          lastKnownSnapshots = parsed;
          onUpdate(parsed);
        }
      }
    } catch (e) {
      console.warn('Could not read cached snapshots:', e);
    }
  }

  const sub = { onUpdate, onError };
  dailySnapshotsSubscribers.push(sub);

  const cleanup = () => {
    dailySnapshotsSubscribers = dailySnapshotsSubscribers.filter((s) => s !== sub);
    if (dailySnapshotsSubscribers.length === 0) {
      if (dailySnapshotsDelayTimer) {
        clearTimeout(dailySnapshotsDelayTimer);
        dailySnapshotsDelayTimer = null;
      }
      if (dailySnapshotsUnsub && !dailySnapshotsGraceTimer) {
        // Keep listener alive for 60s across quick modal switches to avoid re-reading 18 docs
        dailySnapshotsGraceTimer = setTimeout(() => {
          dailySnapshotsGraceTimer = null;
          if (dailySnapshotsSubscribers.length === 0 && dailySnapshotsUnsub) {
            dailySnapshotsUnsub();
            dailySnapshotsUnsub = null;
          }
        }, SNAPSHOTS_GRACE_MS);
      }
    }
  };

  if (dailySnapshotsUnsub || dailySnapshotsDelayTimer) {
    return cleanup;
  }

  const attachSnapshotsListener = () => {
    dailySnapshotsDelayTimer = null;
    if (dailySnapshotsSubscribers.length === 0) return;

    if (isDailyDeviceBudgetReached() && lastKnownSnapshots && lastKnownSnapshots.length > 0) {
      console.warn('[Quota-Shield] Per-device daily read budget reached; serving snapshots from local cache.');
      return;
    }

    try {
      let qRef;
      try {
        qRef = query(collection(db, 'dailyAnalyticalSnapshots'), orderBy('dateIso', 'desc'), limit(45));
      } catch {
        qRef = query(collection(db, 'dailyAnalyticalSnapshots'), limit(45));
      }

      let isFirst = true;

      dailySnapshotsUnsub = onSnapshot(
        qRef,
        (snapshot) => {
          setFirestoreQuotaExceeded(false);
          if (!snapshot.metadata.fromCache) {
            recordDeviceReads(isFirst ? snapshot.size || 1 : snapshot.docChanges().length);
          }
          isFirst = false;
          markSyncTime('usb_snapshots_synced_at');

          const list: DailyAnalyticalSnapshot[] = [];
          const now = Date.now();

          snapshot.forEach((docSnap) => {
            try {
              const item = docSnap.data() as DailyAnalyticalSnapshot;
              if (!item) return;
              const expiresAt = item.expiresAt || (item.savedAt ? item.savedAt + FIFTEEN_DAYS_MS : now + FIFTEEN_DAYS_MS);

              if (now <= expiresAt) {
                list.push({ ...item, id: item.id || docSnap.id });
              }
            } catch (e) {
              console.warn('Error parsing snapshot doc:', e);
            }
          });

          list.sort((a, b) => (b.dateIso || '').localeCompare(a.dateIso || ''));
          lastKnownSnapshots = list;
          try {
            localStorage.setItem('usb_daily_snapshots', JSON.stringify(list));
          } catch (_) {}

          dailySnapshotsSubscribers.forEach((s) => {
            try {
              s.onUpdate(list);
            } catch (e) {
              console.error('Snapshot subscriber error:', e);
            }
          });
        },
        (error) => {
          if (isQuotaExceededError(error)) {
            setFirestoreQuotaExceeded(true);
            console.warn('[Firestore Cache Mode] Daily read quota reached for dailyAnalyticalSnapshots; serving from local cache.');
            try {
              const cached = localStorage.getItem('usb_daily_snapshots');
              if (cached) {
                const parsed = JSON.parse(cached);
                dailySnapshotsSubscribers.forEach((s) => s.onUpdate(parsed));
              }
            } catch (_) {}
            dailySnapshotsSubscribers.forEach((s) => s.onError && s.onError(error));
            return;
          }
          console.warn('Issue listening to dailyAnalyticalSnapshots:', error?.message || error);
          dailySnapshotsSubscribers.forEach((s) => s.onError && s.onError(error));
        }
      );
    } catch (err) {
      if (isQuotaExceededError(err)) {
        setFirestoreQuotaExceeded(true);
        console.warn('[Firestore Cache Mode] Quota reached on subscribeToDailyAnalyticalSnapshots; serving from local cache.');
      } else {
        console.warn('Failed to subscribe to dailyAnalyticalSnapshots:', err);
      }
      if (onError) onError(err);
    }
  };

  // Cooldown guard: if snapshots were fetched within last 5 minutes, defer server fetch
  const elapsed = Date.now() - getLastSyncTime('usb_snapshots_synced_at');
  if (lastKnownSnapshots && lastKnownSnapshots.length > 0 && elapsed >= 0 && elapsed < SNAPSHOTS_COOLDOWN_MS) {
    dailySnapshotsDelayTimer = setTimeout(attachSnapshotsListener, SNAPSHOTS_COOLDOWN_MS - elapsed);
  } else {
    attachSnapshotsListener();
  }

  return cleanup;
}

// System Setting: Outstation Access Control (Defaults to true: restricted) with 5-min reload cooldown
export function subscribeToOutstationAccess(
  onUpdate: (isRestricted: boolean) => void
) {
  let hasCache = false;
  try {
    const cached = localStorage.getItem('usb_outstation_restricted');
    if (cached !== null) {
      hasCache = true;
      onUpdate(cached === 'true');
    }
  } catch (_) {}

  let unsub: (() => void) | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;

  const attach = () => {
    timer = null;
    if (disposed) return;
    if (isDailyDeviceBudgetReached() && hasCache) return;

    try {
      const docRef = doc(db, 'systemSettings', 'outstationAccess');
      let isFirst = true;
      unsub = onSnapshot(
        docRef,
        (docSnap) => {
          if (!docSnap.metadata.fromCache) {
            recordDeviceReads(isFirst ? 1 : 1);
          }
          isFirst = false;
          markSyncTime('usb_outstation_synced_at');

          if (docSnap.exists()) {
            const data = docSnap.data();
            const restricted = data?.isRestricted !== false;
            localStorage.setItem('usb_outstation_restricted', String(restricted));
            onUpdate(restricted);
          } else {
            onUpdate(true);
          }
        },
        (err) => {
          if (isQuotaExceededError(err)) {
            setFirestoreQuotaExceeded(true);
            console.warn('[Firestore Cache Mode] Quota reached for outstationAccess; using local setting.');
            return;
          }
          console.warn('Could not listen to outstationAccess in Firestore:', err);
        }
      );
    } catch (err) {
      console.warn('Error setting up outstation access subscription:', err);
    }
  };

  const elapsed = Date.now() - getLastSyncTime('usb_outstation_synced_at');
  if (hasCache && elapsed >= 0 && elapsed < OUTSTATION_COOLDOWN_MS) {
    timer = setTimeout(attach, OUTSTATION_COOLDOWN_MS - elapsed);
  } else {
    attach();
  }

  return () => {
    disposed = true;
    if (timer) clearTimeout(timer);
    if (unsub) unsub();
  };
}

export async function setOutstationAccessInFirestore(isRestricted: boolean): Promise<void> {
  try {
    localStorage.setItem('usb_outstation_restricted', String(isRestricted));
  } catch (e) {
    console.warn('Failed to save outstation access setting to local cache:', e);
  }

  try {
    const docRef = doc(db, 'systemSettings', 'outstationAccess');
    await setDoc(docRef, {
      isRestricted,
      updatedAt: new Date().toISOString()
    }, { merge: true });
  } catch (err) {
    if (isQuotaExceededError(err)) {
      console.warn('[Firestore Offline Cache] Quota reached; outstation access setting saved locally.');
      return;
    }
    console.warn('Failed to update outstation access in Firestore:', err);
    throw err;
  }
}

// =========================================================================
// ONE-TIME ADMIN POST-QUOTA CROSSCHECK & BACKFILL FOR 26 NOV 26
// Runs automatically only when an Admin gets a live (!fromCache) Firestore
// response after daily read quota renewal. Preserves existing Firestore docs
// (including officer-entered delayReason codes) and restores missing flights.
// =========================================================================

const NOV26_BACKFILL_DONE_KEY = 'usb_nov26_backfill_done_v2';
let nov26BackfillInProgress = false;

export async function crosscheckAndBackfillNov26ToFirestore(): Promise<void> {
  if (nov26BackfillInProgress) return;
  try {
    if (localStorage.getItem(NOV26_BACKFILL_DONE_KEY) === 'true') return;
  } catch (_) {}
  if (isDailyDeviceBudgetReached()) return;

  nov26BackfillInProgress = true;
  try {
    // 1. Live server read for 26 NOV 26 reports (single-field index, no composite index)
    const nov26Query = query(
      collection(db, 'savedReports'),
      where('date', '==', '26 NOV 26')
    );
    const serverSnap = await getDocsFromServer(nov26Query);
    recordDeviceReads(serverSnap.size || 1);

    const existingByCode = new Map<string, SavedReport>();
    serverSnap.forEach((docSnap) => {
      const raw = docSnap.data();
      if (!raw) return;
      const rep = { ...raw, id: raw.id || docSnap.id } as SavedReport;
      const code = cleanFlightNum(rep.formData?.deptFlt || rep.flight || rep.formData?.arvFlt || '');
      if (!code) return;
      const prev = existingByCode.get(code);
      if (!prev) {
        existingByCode.set(code, rep);
      } else {
        const tCurr = rep.createdAt || (rep.timestamp ? new Date(rep.timestamp).getTime() : 0);
        const tPrev = prev.createdAt || (prev.timestamp ? new Date(prev.timestamp).getTime() : 0);
        if (tCurr >= tPrev) {
          existingByCode.set(code, rep);
        }
      }
    });

    // 2. Write only missing verified 26 NOV 26 flights to Firestore
    const combinedByCode = new Map<string, SavedReport>(existingByCode);
    const backfilledReports: SavedReport[] = [];

    for (const vRep of nov26VerifiedReports) {
      const code = cleanFlightNum(vRep.formData?.deptFlt || vRep.flight);
      if (!code) continue;
      if (!existingByCode.has(code)) {
        const cleanRep = sanitizeForFirestore(vRep);
        await setDoc(doc(db, 'savedReports', cleanRep.id), cleanRep, { merge: true });
        backfilledReports.push(cleanRep);
        combinedByCode.set(code, cleanRep);
      }
    }

    // 3. Ensure BS-173 is included in schedules/global_schedule if 26 NOV schedule is active
    try {
      const schedRef = doc(db, 'schedules', 'global_schedule');
      const schedSnap = await getDocFromServer(schedRef);
      recordDeviceReads(1);
      if (schedSnap.exists()) {
        const schedData = schedSnap.data();
        const dateHeader = String(schedData?.dateHeader || '').toUpperCase();
        const flights: ScheduleFlight[] = Array.isArray(schedData?.flights) ? schedData.flights : [];
        const isNov26Schedule =
          dateHeader.includes('26 NOV') ||
          (!dateHeader && flights.some((f) => String(f?.dateStr || '').toUpperCase().includes('26 NOV')));

        if (isNov26Schedule && !flights.some((f) => cleanFlightNum(f.flightNum || f.flightFull) === '173')) {
          const bs173: ScheduleFlight = {
            id: 'flst-26nov-bs173',
            flightNum: '173',
            flightFull: 'BS-173',
            sector: 'CXB',
            dateStr: '26 NOV 26',
            timeStr: '11:30',
            aircraft: 'S2-BBN',
            paxLoad: '0',
            isDeparture: true,
            formattedDisplay: 'BS-173-CXB-S2-BBN-0-11:30'
          };
          const updatedFlights = [...flights, bs173];
          await setDoc(
            schedRef,
            sanitizeForFirestore({
              ...schedData,
              flights: updatedFlights,
              updatedAt: new Date().toISOString()
            }),
            { merge: true }
          );
          try {
            localStorage.setItem('usb_schedule_data', JSON.stringify(updatedFlights));
          } catch (_) {}
        }
      }
    } catch (schedErr) {
      if (isQuotaExceededError(schedErr)) {
        throw schedErr;
      }
      console.warn('[Backfill 26 NOV 26] Schedule check warning:', schedErr);
    }

    // 4. Update SNAPSHOT_2026-11-26_DAC in dailyAnalyticalSnapshots
    const dacDepartures = Array.from(combinedByCode.values()).filter((r) => {
      const route = (r.formData?.deptRoute || r.route || '').toUpperCase().trim();
      return !(route.endsWith('-DAC') && !route.startsWith('DAC-'));
    });

    if (dacDepartures.length > 0) {
      const snapshotPayload = buildDailyAnalyticalSnapshot(dacDepartures, '2026-11-26', 'DAC', {
        name: 'ADMIN_BACKFILL_26NOV',
        id: '0088'
      });
      await saveDailyAnalyticalSnapshotToFirestore(snapshotPayload);
    }

    // 5. Refresh in-memory & local cache if new reports were restored
    if (backfilledReports.length > 0 && activeSavedReportsScopeKey === 'ADMIN') {
      const merged = normalizeAndDedupeReports([
        ...backfilledReports,
        ...(lastKnownSavedReports || [])
      ]);
      lastKnownSavedReports = merged;
      try {
        localStorage.setItem('usb_reports', JSON.stringify(merged));
      } catch (_) {}
      savedReportsSubscribers.forEach((s) => {
        try {
          s.onUpdate(merged);
        } catch (_) {}
      });
      console.log(`[Backfill 26 NOV 26] Synced ${backfilledReports.length} missing report(s) to Firestore & updated snapshot.`);
    }

    try {
      localStorage.setItem(NOV26_BACKFILL_DONE_KEY, 'true');
    } catch (_) {}
  } catch (err) {
    if (isQuotaExceededError(err)) {
      setFirestoreQuotaExceeded(true);
      console.warn('[Backfill 26 NOV 26] Read quota still exceeded; will retry automatically on next live Admin sync.');
      return;
    }
    console.warn('[Backfill 26 NOV 26] Deferred due to error:', err);
  } finally {
    nov26BackfillInProgress = false;
  }
}

// Zero-read helper: if an officer's queued 26 NOV 26 report (e.g. BS-147) syncs later after backfill ran,
// automatically merge it into SNAPSHOT_2026-11-26_DAC so the backend snapshot upgrades from 41 to 42.
async function syncLateNov26ReportsIntoSnapshotIfAny(liveAdminReports: SavedReport[]): Promise<void> {
  try {
    if (localStorage.getItem(NOV26_BACKFILL_DONE_KEY) !== 'true') return;
    const nov26Live = liveAdminReports.filter((r) => {
      const iso = parseDateToIso(r.formData?.date || r.date || '');
      if (iso !== '2026-11-26') return false;
      const route = (r.formData?.deptRoute || r.route || '').toUpperCase().trim();
      return !(route.endsWith('-DAC') && !route.startsWith('DAC-'));
    });
    if (nov26Live.length === 0) return;

    const cachedSnaps: DailyAnalyticalSnapshot[] = JSON.parse(localStorage.getItem('usb_daily_snapshots') || '[]');
    const existingSnap = cachedSnaps.find((s) => s.id === 'SNAPSHOT_2026-11-26_DAC');
    if (!existingSnap || !Array.isArray(existingSnap.reportsSnapshot)) return;

    const snapCodes = new Set(
      existingSnap.reportsSnapshot.map((r) => cleanFlightNum(r.formData?.deptFlt || r.flight || r.formData?.arvFlt || ''))
    );

    const hasNewFlight = nov26Live.some((r) => {
      const code = cleanFlightNum(r.formData?.deptFlt || r.flight || r.formData?.arvFlt || '');
      return code && !snapCodes.has(code);
    });

    if (!hasNewFlight) return;

    const mergedByCode = new Map<string, SavedReport>();
    existingSnap.reportsSnapshot.forEach((r) => {
      const code = cleanFlightNum(r.formData?.deptFlt || r.flight || r.formData?.arvFlt || '');
      if (code) mergedByCode.set(code, r);
    });
    nov26Live.forEach((r) => {
      const code = cleanFlightNum(r.formData?.deptFlt || r.flight || r.formData?.arvFlt || '');
      if (code) mergedByCode.set(code, r);
    });

    const updatedSnap = buildDailyAnalyticalSnapshot(Array.from(mergedByCode.values()), '2026-11-26', 'DAC', {
      name: 'ADMIN_BACKFILL_26NOV',
      id: '0088'
    });
    await saveDailyAnalyticalSnapshotToFirestore(updatedSnap);
  } catch (_) {}
}

// On-demand, session-cached single-date fetch from savedReports (only used by Admin Analytics
// if a past date's snapshot is empty/incomplete so zero extra reads occur during normal browsing).
const dateReportsSessionCache = new Map<string, SavedReport[]>();

export async function fetchReportsForDateFromFirestore(dateDisplay: string): Promise<SavedReport[]> {
  const cleanDate = (dateDisplay || '').trim().toUpperCase();
  if (!cleanDate) return [];
  if (dateReportsSessionCache.has(cleanDate)) {
    return dateReportsSessionCache.get(cleanDate) || [];
  }
  if (isDailyDeviceBudgetReached() || firestoreQuotaExceeded) {
    return [];
  }

  try {
    const qRef = query(
      collection(db, 'savedReports'),
      where('date', '==', cleanDate)
    );
    const snap = await getDocsFromServer(qRef);
    recordDeviceReads(snap.size || 1);

    const list: SavedReport[] = [];
    snap.forEach((docSnap) => {
      const raw = docSnap.data();
      if (!raw) return;
      list.push({ ...raw, id: raw.id || docSnap.id } as SavedReport);
    });
    const deduped = normalizeAndDedupeReports(list);
    dateReportsSessionCache.set(cleanDate, deduped);
    return deduped;
  } catch (err) {
    if (isQuotaExceededError(err)) {
      setFirestoreQuotaExceeded(true);
    }
    console.warn(`[Firestore Date Fetch] Could not fetch reports for ${cleanDate}:`, err);
    return [];
  }
}
