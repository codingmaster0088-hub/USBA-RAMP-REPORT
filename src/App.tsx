import React, { useState, useEffect, useMemo, useRef } from 'react';
import {
  UserProfile,
  SavedReport,
  ReportType,
  FlightMode,
  RampReportFormData,
  StationCode,
  ActiveTab,
  ScheduleFlight,
  AdminNotice,
  UserLog,
  UserActionType
} from './types';
import { parseFLSTData, sampleFLSTInput } from './utils/flstParser';
import { verifiedFlightReports } from './data/verifiedFlightReports';
import {
  subscribeToSavedReports,
  syncReportToFirestore,
  deleteReportFromFirestore,
  subscribeToSchedule,
  syncScheduleToFirestore,
  subscribeToNotices,
  broadcastNoticeToFirestore,
  deleteNoticeFromFirestore,
  subscribeToUserLogs,
  logUserActivityToFirestore,
  saveDailyAnalyticalSnapshotToFirestore,
  subscribeToOutstationAccess,
  setOutstationAccessInFirestore,
  getIsFirestoreQuotaExceeded,
  subscribeToFirestoreQuotaStatus
} from './lib/firebase';
import { parseDateToIso, buildDailyAnalyticalSnapshot, buildOutstationAnalyticalSnapshot, cleanFlightNum } from './utils/analyticalSnapshotBuilder';
import { isReportLocked, ADMIN_PIN, SUPER_ADMIN_PIN, TEN_MINUTES_MS } from './utils/reportLock';
import { Header } from './components/Header';
import { MobileBottomNav } from './components/MobileBottomNav';
import { LiveMonitor } from './components/LiveMonitor';
import { ReportForm } from './components/ReportForm';
import { SavedReports } from './components/SavedReports';
import { AdminSection } from './components/AdminSection';
import { LoginModal } from './components/LoginModal';
import { NoticeModal } from './components/NoticeModal';
import { OutstationRestrictedModal } from './components/OutstationRestrictedModal';
import { ReportCanvasCard } from './components/ReportCanvasCard';
import { DownloadModal } from './components/DownloadModal';
import { CheckCircle2, AlertCircle, RefreshCw, X, Wifi } from 'lucide-react';

const FIVE_HOURS_MS = 5 * 60 * 60 * 1000; // 5 hours in milliseconds

export default function App() {
  // LocalStorage User Session with 5-Hour Inactivity Check
  const [user, setUser] = useState<UserProfile | null>(() => {
    try {
      const lastAct = localStorage.getItem('usb_last_activity');
      if (lastAct) {
        const lastTime = parseInt(lastAct, 10);
        if (!isNaN(lastTime) && Date.now() - lastTime >= FIVE_HOURS_MS) {
          localStorage.removeItem('usb_user');
          localStorage.removeItem('usb_last_activity');
          return null;
        }
      }
      const saved = localStorage.getItem('usb_user');
      return saved ? JSON.parse(saved) : null;
    } catch {
      return null;
    }
  });

  // Theme Mode State (Defaults to false -> High-Sun Ramp Light Mode / White Background)
  const [isDarkMode, setIsDarkMode] = useState<boolean>(() => {
    return localStorage.getItem('usb_theme') === 'dark';
  });

  useEffect(() => {
    if (isDarkMode) {
      document.body.classList.remove('light-mode');
      document.body.classList.add('dark-mode');
    } else {
      document.body.classList.remove('dark-mode');
      document.body.classList.add('light-mode');
    }
  }, [isDarkMode]);

  const handleToggleTheme = () => {
    setIsDarkMode((prev) => {
      const next = !prev;
      localStorage.setItem('usb_theme', next ? 'dark' : 'light');
      return next;
    });
  };

  const [unlockedAdminPin, setUnlockedAdminPin] = useState<string>(() => {
    try {
      return sessionStorage.getItem('usb_admin_unlocked_pin') || '';
    } catch {
      return '';
    }
  });

  const isAdminAccess = Boolean(
    user &&
      (user.id === '1425' ||
        user.id === '0088' ||
        unlockedAdminPin === ADMIN_PIN ||
        unlockedAdminPin === SUPER_ADMIN_PIN)
  );
  const isSuperAdminAccess = unlockedAdminPin === SUPER_ADMIN_PIN;

  // Saved Reports state with Firebase real-time sync (strictly scoped for officers vs full view for admins)
  const [savedReports, setSavedReports] = useState<SavedReport[]>(() => {
    try {
      const saved = localStorage.getItem('usb_reports');
      let currentList: SavedReport[] = [];
      if (saved) {
        const parsed: SavedReport[] = JSON.parse(saved);
        currentList = parsed.filter(
          (r) => !r.id.startsWith('demo-') && !r.id.startsWith('sub-')
        );
      }

      const savedUserRaw = localStorage.getItem('usb_user');
      const savedUser: UserProfile | null = savedUserRaw ? JSON.parse(savedUserRaw) : null;
      const savedPin = sessionStorage.getItem('usb_admin_unlocked_pin') || '';
      const hasAdminOnBoot = Boolean(
        savedUser &&
          (savedUser.id === '1425' ||
            savedUser.id === '0088' ||
            savedPin === ADMIN_PIN ||
            savedPin === SUPER_ADMIN_PIN)
      );

      if (hasAdminOnBoot) {
        // Merge verified flight reports (22 Aug & 23 Aug) only for Admin accounts
        const existingKeys = new Set(
          currentList.map(
            (r) =>
              `${cleanFlightNum(r.flight || r.formData?.deptFlt || r.formData?.arvFlt || '')}-${parseDateToIso(r.date || r.formData?.date || '')}`
          )
        );
        verifiedFlightReports.forEach((rep) => {
          const key = `${cleanFlightNum(rep.flight || rep.formData?.deptFlt || rep.formData?.arvFlt || '')}-${parseDateToIso(rep.date || rep.formData?.date || '')}`;
          if (!existingKeys.has(key)) {
            currentList.push(rep);
            existingKeys.add(key);
          }
        });
        localStorage.setItem('usb_reports', JSON.stringify(currentList));
        return currentList;
      }

      // Regular officer on boot: strictly filter to only their own officerId
      if (savedUser?.id) {
        const targetId = savedUser.id.trim().toUpperCase();
        return currentList.filter((r) => (r.officerId || '').trim().toUpperCase() === targetId);
      }
      return [];
    } catch {
      return [];
    }
  });

  const savedReportsRef = useRef<SavedReport[]>(savedReports);
  useEffect(() => {
    savedReportsRef.current = savedReports;
  }, [savedReports]);

  // Schedule Flights State for LIVE tab with Firebase real-time sync
  const [scheduleFlights, setScheduleFlights] = useState<ScheduleFlight[]>(() => {
    try {
      const saved = localStorage.getItem('usb_schedule_data');
      if (saved) return JSON.parse(saved);
      const parsed = parseFLSTData(sampleFLSTInput);
      return parsed.flights;
    } catch {
      return parseFLSTData(sampleFLSTInput).flights;
    }
  });

  const [scheduleDate, setScheduleDate] = useState<string>(() => {
    try {
      const saved = localStorage.getItem('usb_schedule_date');
      if (saved) return saved;
      return parseFLSTData(sampleFLSTInput).dateHeader;
    } catch {
      return parseFLSTData(sampleFLSTInput).dateHeader;
    }
  });

  const [isLiveConnected, setIsLiveConnected] = useState<boolean>(true);
  const [isQuotaExceeded, setIsQuotaExceeded] = useState<boolean>(() => getIsFirestoreQuotaExceeded());

  // Admin Notices State & Pop-up Modal
  const [notices, setNotices] = useState<AdminNotice[]>([]);
  const [activePopupNotice, setActivePopupNotice] = useState<AdminNotice | null>(null);

  // User Logs State (48h auto-vanish)
  const [userLogs, setUserLogs] = useState<UserLog[]>([]);

  // Active Tab: 'live' | 'form' | 'saved' | 'admin'
  const [activeTab, setActiveTabState] = useState<ActiveTab>(() => {
    try {
      const saved = localStorage.getItem('usb_active_tab') as ActiveTab;
      if (saved && ['live', 'form', 'saved', 'admin'].includes(saved)) {
        return saved;
      }
    } catch (e) {}
    return 'live';
  });

  const setActiveTab = (tab: ActiveTab) => {
    setActiveTabState(tab);
    try {
      localStorage.setItem('usb_active_tab', tab);
    } catch (e) {}
  };

  // Form Initial Sector Mode & Report to Edit
  const [reportType, setReportType] = useState<ReportType>('DOMESTIC');
  const [reportToEdit, setReportToEditState] = useState<SavedReport | null>(() => {
    try {
      const saved = localStorage.getItem('usb_report_to_edit');
      if (saved) return JSON.parse(saved);
    } catch (e) {}
    return null;
  });

  const setReportToEdit = (rep: SavedReport | null) => {
    setReportToEditState(rep);
    try {
      if (rep) {
        localStorage.setItem('usb_report_to_edit', JSON.stringify(rep));
      } else {
        localStorage.removeItem('usb_report_to_edit');
      }
    } catch (e) {}
  };

  // Toast Modal State
  const [toastMessage, setToastMessage] = useState<{ title: string; subtitle?: string; type: 'success' | 'info' | 'error' } | null>(null);

  // Download Target Modal State for iOS/Mobile Share Support
  const [downloadModalTarget, setDownloadModalTarget] = useState<{ dataUrl: string; fileName: string } | null>(null);

  // JPG Export Render Trigger
  const [renderExportTarget, setRenderExportTarget] = useState<{
    formData: RampReportFormData;
    type: ReportType;
    mode: FlightMode;
  } | null>(null);

  const [isExporting, setIsExporting] = useState(false);

  // Helper function to log user activity
  const logUserAction = async (
    action: UserActionType,
    details: string,
    overrideUser?: UserProfile | null
  ) => {
    const activeUser = overrideUser !== undefined ? overrideUser : user;
    if (!activeUser) return;

    const now = new Date();
    const timeStr =
      now.toLocaleDateString('en-GB', {
        day: '2-digit',
        month: 'short',
        hour: '2-digit',
        minute: '2-digit'
      }) + ' LT';

    const newLog: UserLog = {
      id: `log-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
      timestamp: timeStr,
      createdAt: Date.now(),
      userName: activeUser.name,
      userId: activeUser.id,
      station: activeUser.station,
      action,
      details
    };

    try {
      await logUserActivityToFirestore(newLog);
    } catch (err) {
      console.error('Failed to log activity:', err);
    }
  };

  // Active Saved Count (Within 20 Hours Active Shift) for the bottom nav badge & header indicators
  const activeSavedCount = useMemo(() => {
    const now = Date.now();
    const TWENTY_HOURS_MS = 20 * 60 * 60 * 1000;
    const userStation = (user?.station || 'DAC').toUpperCase();
    const currentOfficerId = (user?.id || '').trim().toUpperCase();

    return savedReports.filter((r) => {
      if (!isAdminAccess) {
        if ((r.officerId || '').trim().toUpperCase() !== currentOfficerId) return false;
      }
      if (!isSuperAdminAccess) {
        const reportStation = (r.formData?.station || 'DAC').toUpperCase();
        if (reportStation !== userStation) return false;
      }
      const t = r.createdAt || (r.timestamp ? new Date(r.timestamp).getTime() : 0);
      return t > 0 ? now - t <= TWENTY_HOURS_MS : true;
    }).length;
  }, [savedReports, user?.station, user?.id, isAdminAccess, isSuperAdminAccess]);

  // Track Firestore daily quota exhaustion globally
  useEffect(() => {
    const unsubQuota = subscribeToFirestoreQuotaStatus((exceeded) => {
      setIsQuotaExceeded(exceeded);
      if (exceeded) {
        setIsLiveConnected(false);
      }
    });
    return () => unsubQuota();
  }, []);

  const isAuthenticated = Boolean(user);

  // Subscribe to Firebase Firestore real-time updates for Saved Reports (strictly scoped by officer vs admin), Schedules & Notices
  useEffect(() => {
    if (!isAuthenticated || !user) return;

    const unsubReports = subscribeToSavedReports(
      (reports) => {
        const deletedIds = new Set(JSON.parse(localStorage.getItem('usb_deleted_report_ids') || '[]'));
        const validReports = (reports || []).filter((r) => {
          if (r.id.startsWith('demo-') || r.id.startsWith('sub-')) {
            return false;
          }
          if (deletedIds.has(r.id)) {
            return false;
          }
          return true;
        });

        setSavedReports(validReports);
        setIsLiveConnected(true);
      },
      () => setIsLiveConnected(false),
      { officerId: user.id, isAdmin: isAdminAccess }
    );

    const unsubSchedule = subscribeToSchedule((data) => {
      if (data && data.flights && data.flights.length > 0) {
        setScheduleFlights(data.flights);
        setScheduleDate(data.dateHeader);
        localStorage.setItem('usb_schedule_data', JSON.stringify(data.flights));
        localStorage.setItem('usb_schedule_date', data.dateHeader);
        if (data.rawFlst) localStorage.setItem('usb_flst_raw', data.rawFlst);
      } else {
        // If Firestore empty schedule, sync initial parsed sample
        const defaultParsed = parseFLSTData(sampleFLSTInput);
        syncScheduleToFirestore(defaultParsed.flights, defaultParsed.dateHeader, sampleFLSTInput).catch(() => {});
      }
      setIsLiveConnected(true);
    }, () => setIsLiveConnected(false));

    const unsubNotices = subscribeToNotices((incomingNotices) => {
      setNotices(incomingNotices);
      if (incomingNotices && incomingNotices.length > 0) {
        const latest = incomingNotices[0];
        const ackId = localStorage.getItem(`usb_notice_ack_${latest.id}`);
        if (!ackId) {
          setActivePopupNotice(latest);
        }
      }
    });

    return () => {
      unsubReports();
      unsubSchedule();
      unsubNotices();
    };
  }, [isAuthenticated, user?.id, isAdminAccess]);

  // Subscribe to User Activity Logs ONLY when Admin tab is active (saves 20-50 reads/session for every regular officer)
  useEffect(() => {
    if (!isAuthenticated || activeTab !== 'admin') return;

    const unsubLogs = subscribeToUserLogs((incomingLogs) => {
      setUserLogs(incomingLogs);
    });

    return () => {
      unsubLogs();
    };
  }, [isAuthenticated, activeTab]);

  // Automated 23:55 Daily Outstation Analytical Snapshot Auto-Save to Firestore (Admin sessions only so partial officer lists never overwrite)
  useEffect(() => {
    if (!isAuthenticated || !isAdminAccess) return;
    const checkAndAutoSaveOutstations = async () => {
      const todayIso = new Date().toISOString().slice(0, 10);
      const now = new Date();
      const hours = now.getHours();
      const minutes = now.getMinutes();

      // Check if 23:55 or later today
      const is2355OrLater = hours === 23 && minutes >= 55;
      const autoSaveKey = `usb_auto_saved_outstation_2355_${todayIso}`;
      const initSaveKey = `usb_auto_saved_outstation_init_${todayIso}`;
      const currentReports = savedReportsRef.current;

      // 1. Initial snapshot sync for TODAY so data save starts from today immediately
      if (!sessionStorage.getItem(initSaveKey)) {
        try {
          const snap = buildOutstationAnalyticalSnapshot(currentReports, todayIso, {
            name: 'Outstation System Init',
            id: 'INIT_TODAY'
          });
          if (currentReports.length > 0 && snap.totalReportsCount > 0) {
            await saveDailyAnalyticalSnapshotToFirestore(snap);
            sessionStorage.setItem(initSaveKey, 'true');
            console.log(`[Auto Database] Outstation snapshot initialized in database for ${todayIso}`);
          }
        } catch (e) {
          console.warn('[Auto Database] Init save error:', e);
        }
      }

      // 2. Strict 23:55 automated daily snapshot archive for 15-day retention (only if outstation flights exist)
      if (is2355OrLater && !localStorage.getItem(autoSaveKey)) {
        try {
          const snapshot = buildOutstationAnalyticalSnapshot(currentReports, todayIso, {
            name: 'Automated Daily System (23:55)',
            id: 'SYSTEM_2355'
          });
          if (currentReports.length > 0 && snapshot.totalReportsCount > 0) {
            await saveDailyAnalyticalSnapshotToFirestore(snapshot);
            localStorage.setItem(autoSaveKey, 'true');
            console.log(`[Auto 23:55] Outstation reports saved automatically to database for 15 days retention: ${todayIso}`);
          }
        } catch (e) {
          console.error('[Auto 23:55] Failed to save outstation daily snapshot:', e);
        }
      }
    };

    // Run once on mount and check periodically
    checkAndAutoSaveOutstations();
    const interval = setInterval(checkAndAutoSaveOutstations, 60000);
    return () => clearInterval(interval);
  }, [isAuthenticated, isAdminAccess]);

  // Show Toast after login auto-reload
  useEffect(() => {
    const pendingToast = sessionStorage.getItem('usb_show_login_toast');
    if (pendingToast) {
      try {
        const { name, station } = JSON.parse(pendingToast);
        showToast(`Welcome, Officer ${name}`, `Station: ${station}`, 'success');
      } catch (e) {}
      sessionStorage.removeItem('usb_show_login_toast');
    }
  }, []);

  // 5-Hour Inactivity Activity Listener & Auto-Logout Monitor
  useEffect(() => {
    if (!user) return;

    // Set initial activity timestamp on mount/login
    const now = Date.now();
    localStorage.setItem('usb_last_activity', now.toString());

    let lastSavedTime = now;
    const registerActivity = () => {
      const current = Date.now();
      if (current - lastSavedTime > 10000) { // Throttle updates to once every 10 seconds
        lastSavedTime = current;
        localStorage.setItem('usb_last_activity', current.toString());
      }
    };

    const activityEvents = ['mousemove', 'keydown', 'click', 'touchstart', 'scroll'];
    activityEvents.forEach((evt) => window.addEventListener(evt, registerActivity, { passive: true }));

    // Periodic check every 30 seconds for 5-hour timeout
    const inactivityCheckInterval = setInterval(() => {
      const lastAct = localStorage.getItem('usb_last_activity');
      if (lastAct) {
        const lastTime = parseInt(lastAct, 10);
        if (!isNaN(lastTime) && Date.now() - lastTime >= FIVE_HOURS_MS) {
          logUserAction('LOGOUT', `Auto-logged out due to 5 hours of inactivity from station ${user.station}`);
          localStorage.removeItem('usb_user');
          localStorage.removeItem('usb_last_activity');
          setUser(null);
          showToast('Session Expired', 'Auto logged out due to 5 hours of inactivity', 'info');
        }
      }
    }, 30000);

    return () => {
      activityEvents.forEach((evt) => window.removeEventListener(evt, registerActivity));
      clearInterval(inactivityCheckInterval);
    };
  }, [user]);

  // Automatic Activity Logging when User Opens/Enters App with Existing Session
  useEffect(() => {
    if (!user) return;
    const sessionKey = `usb_session_entry_${user.id}_${new Date().toISOString().slice(0, 13)}`; // Once per hour per user
    if (!sessionStorage.getItem(sessionKey)) {
      sessionStorage.setItem(sessionKey, 'true');
      logUserAction('LOGIN', `App opened with active session at station ${user.station}`, user);
    }
  }, [user?.id, user?.station]);

  // Outstation Barrier Access Control State (Defaults to true: restricted)
  const [isOutstationRestricted, setIsOutstationRestricted] = useState<boolean>(() => {
    const local = localStorage.getItem('usb_outstation_restricted');
    if (local !== null) return local === 'true';
    return true; // restricted by default as requested
  });
  const [blockedStationAttempt, setBlockedStationAttempt] = useState<string | null>(null);

  // Subscribe to real-time outstation access setting in Firestore
  useEffect(() => {
    const unsubscribe = subscribeToOutstationAccess((restricted) => {
      setIsOutstationRestricted(restricted);
      localStorage.setItem('usb_outstation_restricted', String(restricted));
    });
    return () => unsubscribe();
  }, []);

  // Enforce barrier on active user session if from outstation
  useEffect(() => {
    if (user && user.station !== 'DAC' && isOutstationRestricted) {
      const st = user.station;
      setUser(null);
      localStorage.removeItem('usb_user');
      localStorage.removeItem('usb_last_activity');
      setBlockedStationAttempt(st);
    }
  }, [user, isOutstationRestricted]);

  const handleToggleOutstationAccess = async (restricted: boolean) => {
    setIsOutstationRestricted(restricted);
    localStorage.setItem('usb_outstation_restricted', String(restricted));
    try {
      await setOutstationAccessInFirestore(restricted);
      showToast(
        restricted ? 'Outstations Restricted' : 'Outstations Open',
        restricted ? 'Access for stations other than DAC is blocked' : 'Outstation access has been restored',
        restricted ? 'info' : 'success'
      );
    } catch {
      showToast('Saved Locally', 'Setting saved locally', 'info');
    }
  };

  // Handle Login (Saves credentials and securely logs activity to Firestore)
  const handleLogin = async (newUser: UserProfile) => {
    // Outstation barrier: If not DAC and restricted, block login and show popup
    if (newUser.station !== 'DAC' && isOutstationRestricted) {
      setBlockedStationAttempt(newUser.station);
      return;
    }

    // If a different user logs in, clear previous session's reports and admin unlock state
    if (user?.id !== newUser.id) {
      sessionStorage.removeItem('usb_admin_unlocked_pin');
      sessionStorage.removeItem('usb_admin_role');
      setUnlockedAdminPin('');
      setSavedReports([]);
    }

    setUser(newUser);
    localStorage.setItem('usb_user', JSON.stringify(newUser));
    localStorage.setItem('usb_last_activity', Date.now().toString());
    sessionStorage.setItem('usb_show_login_toast', JSON.stringify({ name: newUser.name, station: newUser.station }));
    showToast(`Welcome ${newUser.name}`, `Station: ${newUser.station}`, 'success');
    
    // Await logging so the Firestore write request completes cleanly before any state transitions
    await logUserAction('LOGIN', `Logged in to system at station ${newUser.station}`, newUser);
  };

  // Handle Logout
  const handleLogout = () => {
    if (user) {
      logUserAction('LOGOUT', `Logged out from station ${user.station}`);
    }
    showToast('Logged out successfully', 'Thank you Officer!', 'info');
    setTimeout(() => {
      localStorage.removeItem('usb_user');
      localStorage.removeItem('usb_last_activity');
      sessionStorage.removeItem('usb_admin_unlocked_pin');
      sessionStorage.removeItem('usb_admin_role');
      setUnlockedAdminPin('');
      setSavedReports([]);
      setUser(null);
    }, 1000);
  };

  // Station Change
  const handleStationChange = (station: StationCode) => {
    if (!user) return;
    const updatedUser = { ...user, station };
    setUser(updatedUser);
    localStorage.setItem('usb_user', JSON.stringify(updatedUser));
    showToast(`Station changed to ${station}`, '', 'info');
    logUserAction('OTHER', `Changed active station to ${station}`, updatedUser);
  };

  // Toast Helper
  const showToast = (title: string, subtitle: string = '', type: 'success' | 'info' | 'error' = 'success') => {
    setToastMessage({ title, subtitle, type });
    setTimeout(() => {
      setToastMessage(null);
    }, 3000);
  };

  // Update Schedule Action from ADMIN -> Syncs live to cloud Firestore!
  const handleUpdateSchedule = async (flights: ScheduleFlight[], dateHeader: string, rawFlst: string) => {
    setScheduleFlights(flights);
    setScheduleDate(dateHeader);
    try {
      localStorage.setItem('usb_schedule_data', JSON.stringify(flights));
      localStorage.setItem('usb_schedule_date', dateHeader);
      localStorage.setItem('usb_flst_raw', rawFlst);
      await syncScheduleToFirestore(flights, dateHeader, rawFlst);
      showToast('Flight Schedule Broadcasted Live!', `All connected devices updated (${flights.length} flights)`, 'success');
      logUserAction('UPDATE_SCHEDULE', `Updated flight schedule (${flights.length} flights) for ${dateHeader}`);
    } catch (e) {
      console.error('Error saving schedule:', e);
      showToast('Updated locally', 'Cloud sync will retry automatically', 'info');
    }
  };

  // Broadcast Special Notice from Admin
  const handleBroadcastNotice = async (message: string) => {
    if (!user) return;
    const createdAt = Date.now();
    const newNotice: AdminNotice = {
      id: `notice-${createdAt}`,
      message,
      timestamp: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + ' LT',
      author: `${user.name} (${user.id})`,
      authorName: user.name,
      authorId: user.id,
      createdAt
    };

    await broadcastNoticeToFirestore(newNotice);
    showToast('Special Notice Broadcasted Live!', 'All online officers will receive the notice modal', 'success');
    logUserAction('BROADCAST_NOTICE', `Broadcasted special notice: "${message.slice(0, 45)}${message.length > 45 ? '...' : ''}"`);
  };

  // Delete Special Notice (Admin action)
  const handleDeleteNotice = async (noticeId: string) => {
    try {
      await deleteNoticeFromFirestore(noticeId);
      if (activePopupNotice?.id === noticeId) {
        setActivePopupNotice(null);
      }
      showToast('Notice Removed', 'Notice deleted successfully', 'info');
      logUserAction('OTHER', `Deleted broadcast notice (${noticeId})`);
    } catch (e) {
      console.error(e);
      showToast('Delete Failed', 'Could not remove notice', 'error');
    }
  };

  const handleAcknowledgeNotice = () => {
    if (activePopupNotice) {
      localStorage.setItem(`usb_notice_ack_${activePopupNotice.id}`, 'true');
      setActivePopupNotice(null);
    }
  };

  // Launch prefilled report form from LIVE schedule
  const handleStartReportWithFlight = (flt: ScheduleFlight) => {
    const todayStr = new Date()
      .toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' })
      .toUpperCase()
      .replace(/ /g, ' ');

    const userStation = (user?.station || 'DAC').toUpperCase();
    const isOutstation = userStation !== 'DAC';
    const fltNumInt = parseInt(flt.flightNum, 10);

    let arvFlt = '';
    let arvRoute = '';
    let deptFlt = '';
    let deptRoute = '';

    if (isOutstation) {
      if (flt.isDeparture) {
        deptFlt = flt.flightNum;
        deptRoute = `${userStation}-DAC`;
        if (!isNaN(fltNumInt) && fltNumInt % 2 === 0) {
          arvFlt = (fltNumInt - 1).toString();
          arvRoute = `DAC-${userStation}`;
        }
      } else {
        arvFlt = flt.flightNum;
        arvRoute = `DAC-${userStation}`;
        if (!isNaN(fltNumInt) && fltNumInt % 2 !== 0) {
          deptFlt = (fltNumInt + 1).toString();
          deptRoute = `${userStation}-DAC`;
        }
      }
    } else {
      arvFlt = flt.isDeparture ? '' : flt.flightNum;
      arvRoute = flt.isDeparture ? '' : `${flt.sector || 'CGP'}-DAC`;
      deptFlt = flt.isDeparture ? flt.flightNum : '';
      deptRoute = flt.isDeparture ? `DAC-${flt.sector || 'CGP'}` : '';
    }

    const newFormData: RampReportFormData = {
      date: flt.dateStr ? `${flt.dateStr} 26` : todayStr,
      ac: flt.aircraft || '',
      bay: '25',
      arvFlt,
      arvRoute,
      con: '',
      do: '',
      disem: '',
      deptFlt,
      deptRoute,
      std: flt.isDeparture ? flt.timeStr.replace(':', '') : '',
      dc: '',
      co: '',
      ab: '',
      status: 'ON TIME',
      securitySt: '',
      securityEnd: '',
      cleaningSt: '',
      cleaningEnd: '',
      cateringSt: '',
      cateringEnd: '',
      crew: '',
      refuel: '',
      lbag: '',
      permit: '',
      pax: flt.paxLoad || '',
      trimSigned: '',
      ground: '30',
      station: user ? user.station : 'DAC'
    };

    setReportToEdit({
      id: `report-prefill-${Date.now()}`,
      type: 'DOMESTIC',
      mode: 'ROUND',
      flight: `BS-${flt.flightNum}`,
      date: newFormData.date,
      route: newFormData.deptRoute || 'N/A',
      timestamp: new Date().toISOString(),
      formData: newFormData,
      officerName: user ? user.name : 'OFFICER',
      officerId: user ? user.id : '0000'
    });

    setReportType('DOMESTIC');
    setActiveTab('form');
    showToast(`Form Created for Flight ${flt.flightFull}`, `Station: ${userStation}`, 'info');
  };

  // Navigation handlers
  const handleStartReport = (type: ReportType) => {
    setReportType(type);
    setReportToEdit(null);
    setActiveTab('form');
  };

  const handleEditReport = (id: string) => {
    const report = savedReports.find((r) => r.id === id);
    if (report) {
      setReportToEdit(report);
      setReportType(report.type);
      setActiveTab('form');
    }
  };

  const handleSuperAdminUnlock = (pin: string): boolean => {
    if (pin === SUPER_ADMIN_PIN) {
      sessionStorage.setItem('usb_admin_unlocked_pin', pin);
      setUnlockedAdminPin(pin);
      showToast('Super Admin Mode Unlocked', 'Direct edit privilege enabled', 'success');
      return true;
    }
    return false;
  };

  const handleDeleteReport = async (id: string) => {
    if (window.confirm('Are you sure you want to delete this report?')) {
      const targetReport = savedReports.find((r) => r.id === id);
      setSavedReports((prev) => prev.filter((r) => r.id !== id));
      try {
        const deletedIds = JSON.parse(localStorage.getItem('usb_deleted_report_ids') || '[]');
        if (!deletedIds.includes(id)) {
          deletedIds.push(id);
          localStorage.setItem('usb_deleted_report_ids', JSON.stringify(deletedIds));
        }
        await deleteReportFromFirestore(id);
        logUserAction(
          'DELETE_REPORT',
          `Deleted report ${targetReport ? targetReport.flight : id}`
        );
      } catch (e) {
        console.error('Delete from cloud failed:', e);
      }
      showToast('Report deleted', '', 'info');
    }
  };

  const handleDeleteAllReports = async () => {
    const count = savedReports.length;
    if (count === 0) {
      showToast('No Reports', 'Saved reports list is empty', 'info');
      return;
    }

    if (
      !window.confirm(
        `⚠️ ADMIN CONFIRMATION: Are you sure you want to permanently delete ALL ${count} saved turnaround reports from the database? This cannot be undone.`
      )
    ) {
      return;
    }

    const currentReports = [...savedReports];
    setSavedReports([]);
    try {
      const deletedIds = JSON.parse(localStorage.getItem('usb_deleted_report_ids') || '[]');
      currentReports.forEach((r) => {
        if (!deletedIds.includes(r.id)) deletedIds.push(r.id);
      });
      localStorage.setItem('usb_deleted_report_ids', JSON.stringify(deletedIds));
      localStorage.removeItem('usb_reports');

      await Promise.all(currentReports.map((r) => deleteReportFromFirestore(r.id).catch(() => {})));
      logUserAction('DELETE_REPORT', `Admin purged ALL (${count}) saved turnaround reports`);
      showToast('All Saved Reports Deleted', `Removed ${count} records from database`, 'success');
    } catch (e) {
      console.error('Purge all failed:', e);
      showToast('Purge Encountered Error', 'Some records could not be removed', 'error');
    }
  };

  const handleNewReport = () => {
    try {
      localStorage.removeItem('usb_ramp_report_draft');
      localStorage.removeItem('usb_report_to_edit');
    } catch (e) {}
    setReportToEdit(null);
    setActiveTab('form');
    showToast('New report form initialized', '', 'info');
  };

  // Save Report Action -> Syncs to Firestore in real time with partial data preservation
  const handleSaveReport = async (
    data: RampReportFormData,
    type: ReportType,
    mode: FlightMode,
    existingId?: string,
    officerOverrideOrDownloadAction?: { name: string; id: string } | boolean,
    isDownloadActionParam?: boolean
  ) => {
    let officerOverride: { name: string; id: string } | undefined;
    let isDownloadAction = false;

    if (typeof officerOverrideOrDownloadAction === 'boolean') {
      isDownloadAction = officerOverrideOrDownloadAction;
    } else if (officerOverrideOrDownloadAction && typeof officerOverrideOrDownloadAction === 'object') {
      officerOverride = officerOverrideOrDownloadAction;
      if (typeof isDownloadActionParam === 'boolean') {
        isDownloadAction = isDownloadActionParam;
      }
    }

    const activeUser = officerOverride || user || {
      id: '0000',
      name: 'RAMP OFFICER',
      station: data.station || 'DAC',
      pin: '0000',
      role: 'OFFICER' as const
    };

    if (!data.deptFlt && !data.arvFlt) {
      showToast('Flight Number Required', 'Enter Departure or Arrival Flight Number', 'error');
      return;
    }

    try {
      localStorage.removeItem('usb_ramp_report_draft');
      localStorage.removeItem('usb_report_to_edit');
    } catch (e) {}
    setReportToEdit(null);

    const targetFlightClean = cleanFlightNum(data.deptFlt || data.arvFlt || '');
    const flightKey = targetFlightClean ? `BS-${targetFlightClean}` : 'BS-FLT';

    const getTodayFormattedDate = (): string => {
      return new Date()
        .toLocaleDateString('en-GB', { day: '2-digit', month: 'short', year: '2-digit' })
        .toUpperCase();
    };

    const finalReportDate = (data.date && data.date.trim()) ? data.date : getTodayFormattedDate();
    const reportDateIso = parseDateToIso(finalReportDate || 'TODAY');

    // Check if active session has Super Admin privileges
    const isSuperAdminUser = sessionStorage.getItem('usb_admin_unlocked_pin') === SUPER_ADMIN_PIN;

    // Strict Verification for Editing vs Building a Separate Flight:
    // A save is ONLY an update of an existing report if:
    // 1. existingId was provided AND
    // 2. The report with existingId has the SAME flight number AND the SAME date as the form being saved.
    // 3. The report is within the 10-minute window OR user is Super Admin!
    const origReportWithId = existingId ? savedReports.find((r) => r.id === existingId) : undefined;
    const isSameFlightNumber = origReportWithId
      ? cleanFlightNum(origReportWithId.flight || origReportWithId.formData?.deptFlt || origReportWithId.formData?.arvFlt || '') === targetFlightClean
      : false;
    const isSameDate = origReportWithId
      ? parseDateToIso(origReportWithId.formData?.date || origReportWithId.date || '') === reportDateIso
      : false;

    // 10-Minute Lockout Rule:
    const isLockedReport = origReportWithId ? isReportLocked(origReportWithId, isSuperAdminUser) : false;

    // If report is locked (> 10 mins and not Super Admin), it cannot directly mutate the previous report.
    // It is saved as a clean NEW REPORT for this flight with the latest information!
    const isGenuineEditOfSameFlight = Boolean(
      origReportWithId &&
      !isLockedReport &&
      isSameFlightNumber &&
      isSameDate
    );
    const isCreatingSeparatedFlight = Boolean(origReportWithId && !isSameFlightNumber);

    // Determine target ID:
    const canonicalFlightId = `report-bs${targetFlightClean.toLowerCase()}-${reportDateIso.replace(/-/g, '')}`;
    const id = isGenuineEditOfSameFlight ? origReportWithId!.id : canonicalFlightId;

    // Ensure this ID is removed from deleted ids cache so it is never hidden
    try {
      const deletedIds = JSON.parse(localStorage.getItem('usb_deleted_report_ids') || '[]');
      const updatedDeleted = deletedIds.filter((dId: string) => dId !== id);
      localStorage.setItem('usb_deleted_report_ids', JSON.stringify(updatedDeleted));
    } catch (e) {}

    // Clean form data:
    // If genuinely editing within 10 minutes (or Super Admin), merge if needed.
    // If creating a NEW report (or saving fresh report for flight), use data directly so old discarded fields (e.g. old A/C reg) are NOT merged!
    const mergedFormData: RampReportFormData = isGenuineEditOfSameFlight
      ? {
          ...origReportWithId!.formData,
          ...data,
          date: finalReportDate,
          station: activeUser.station
        }
      : { ...data, date: finalReportDate, station: activeUser.station };

    // Clean undefined or empty overrides if existing had value, BUT do NOT keep old delay reasons if new report is early/on-time
    if (isGenuineEditOfSameFlight && origReportWithId) {
      const isNewStatusEarlyOrOnTime = (data.status || '').toUpperCase().includes('EARLY') || (data.status || '').toUpperCase().includes('ON TIME');
      Object.keys(origReportWithId.formData).forEach((key) => {
        const k = key as keyof RampReportFormData;
        if (isNewStatusEarlyOrOnTime && (k === 'delayReason' || k === 'delayRemarks')) {
          if (!data[k]) {
            mergedFormData[k] = '';
          }
        } else if ((!data[k] || data[k] === '') && origReportWithId.formData[k]) {
          (mergedFormData as any)[k] = origReportWithId.formData[k];
        }
      });
    }

    let resolvedType = type;
    const cleanNum = parseInt(targetFlightClean, 10);
    if (cleanNum && !isNaN(cleanNum)) {
      if ((cleanNum >= 100 && cleanNum <= 199) || (cleanNum >= 500 && cleanNum <= 599)) {
        resolvedType = 'DOMESTIC';
      } else if (cleanNum >= 200 && cleanNum <= 499) {
        resolvedType = 'INTERNATIONAL';
      }
    }

    // 10-Minute Lockout Window rule:
    // Only starts when user clicked on 'DOWNLOAD JPG'.
    // If user clicked 'SAVE REPORT' for inputting the rest of data later, the report remains editable!
    const previouslyDownloaded = Boolean(origReportWithId?.isDownloaded || (origReportWithId?.downloadedAt && origReportWithId.downloadedAt > 0));
    const isNowDownloaded = isDownloadAction || (isGenuineEditOfSameFlight && previouslyDownloaded);
    const downloadedAtTimestamp = isNowDownloaded
      ? (isGenuineEditOfSameFlight && origReportWithId?.downloadedAt ? origReportWithId.downloadedAt : Date.now())
      : undefined;

    const newEntry: SavedReport = {
      id,
      type: resolvedType,
      mode,
      flight: flightKey,
      date: finalReportDate,
      route: data.deptRoute || data.arvRoute || origReportWithId?.route || 'N/A',
      timestamp: new Date().toISOString(),
      createdAt: Date.now(),
      downloadedAt: downloadedAtTimestamp,
      isDownloaded: isNowDownloaded,
      officerName: activeUser.name || (isGenuineEditOfSameFlight ? origReportWithId?.officerName : activeUser.name) || 'RAMP OFFICER',
      officerId: activeUser.id || (isGenuineEditOfSameFlight ? origReportWithId?.officerId : activeUser.id) || '0000',
      formData: mergedFormData
    };

    setSavedReports((prev) => {
      const filtered = prev.filter((r) => {
        // If this report has the specific ID being updated, replace it
        if (r.id === id) return false;
        // If this report has the EXACT SAME flight number AND exact same date:
        const rFltClean = cleanFlightNum(r.flight || r.formData?.deptFlt || r.formData?.arvFlt || '');
        const rDateIso = parseDateToIso(r.formData?.date || r.date || '');
        if (rFltClean === targetFlightClean && rDateIso === reportDateIso) {
          // If an older report with a different ID existed in Firestore for this flight & date,
          // delete the older report ID from Firestore in background so server only keeps the latest information!
          if (r.id !== id) {
            deleteReportFromFirestore(r.id).catch(() => {});
          }
          return false;
        }
        // ALL other reports, including the original flight that was edited/cloned, are 100% PRESERVED!
        return true;
      });
      const updated = [newEntry, ...filtered];
      localStorage.setItem('usb_reports', JSON.stringify(updated));
      return updated;
    });

    try {
      await syncReportToFirestore(newEntry);
      if (isCreatingSeparatedFlight) {
        showToast(
          `Created as Separate Flight: ${newEntry.flight}`,
          `Previous flight ${origReportWithId?.flight || ''} remains 100% safe & untouched!`,
          'success'
        );
      } else if (isLockedReport) {
        showToast(
          `Latest Report Saved to Server: ${newEntry.flight}`,
          `Server updated with latest information for ${newEntry.flight}`,
          'success'
        );
      } else {
        showToast(
          isGenuineEditOfSameFlight ? 'Report Updated & Synced Live!' : 'Report Saved & Synced Live!',
          `${newEntry.flight} (${newEntry.route})`,
          'success'
        );
      }
      logUserAction(
        'SAVE_REPORT',
        `${isCreatingSeparatedFlight ? 'Created separate flight' : existingId ? 'Updated' : 'Saved'} report for ${newEntry.flight} (${newEntry.route})`
      );

      // Auto-update Daily Analytical Snapshot ONLY in Admin sessions (so regular officers' scoped lists never overwrite full-day archive)
      if (isAdminAccess) {
        try {
          const targetDateIso = parseDateToIso(newEntry.date || newEntry.formData?.date);
          const updatedList = [
            newEntry,
            ...savedReports.filter((r) => {
              if (r.id === id) return false;
              const rFltClean = cleanFlightNum(r.flight || r.formData?.deptFlt || r.formData?.arvFlt || '');
              const rDateIso = parseDateToIso(r.date || r.formData?.date || '');
              if (rFltClean === targetFlightClean && rDateIso === targetDateIso) {
                return false;
              }
              return true;
            })
          ];

          const reportsForDate = updatedList.filter((r) => {
            const rDateIso = parseDateToIso(r.date || r.formData?.date);
            return rDateIso === targetDateIso;
          });

          const snapshotPayload = buildDailyAnalyticalSnapshot(
            reportsForDate,
            targetDateIso,
            activeUser.station || 'DAC',
            { name: activeUser.name || 'RAMP OFFICER', id: activeUser.id || '0000' }
          );

          await saveDailyAnalyticalSnapshotToFirestore(snapshotPayload);

          // Check if all scheduled departure flights for today are completed
          const departureFlights = scheduleFlights.filter((f) => f.isDeparture !== false);
          const targetCount = departureFlights.length > 0 ? departureFlights.length : 41;

          if (reportsForDate.length >= targetCount) {
            showToast(
              'Daily Flight Schedule Completed!',
              `All ${reportsForDate.length}/${targetCount} flights completed & auto-archived in 15-Day Backend Storage`,
              'success'
            );
            logUserAction(
              'OTHER',
              `Auto-archived full daily snapshot (${snapshotPayload.dateDisplay}, ${reportsForDate.length} flights) to 15-day backend storage`
            );
          }
        } catch (snapErr) {
          console.error('Auto daily analytical snapshot save error:', snapErr);
        }
      }
    } catch (e) {
      console.error('Sync failed:', e);
      showToast('Report Saved Locally', 'Will sync when online', 'info');
    }
  };

  // Trigger Download JPG
  const handleDownloadJPG = (
    data: RampReportFormData,
    type: ReportType,
    mode: FlightMode
  ) => {
    if (!data.deptFlt || !data.std) {
      showToast('Flight Number & STD Required', 'Enter STD to download JPG report', 'error');
      return;
    }

    setIsExporting(true);
    setRenderExportTarget({ formData: data, type, mode });
  };

  const handleDownloadFromSaved = async (report: SavedReport) => {
    setIsExporting(true);
    setRenderExportTarget({
      formData: report.formData,
      type: report.type,
      mode: report.mode
    });

    // 10-Minute Lockout Rule:
    // Starts from the moment user clicks DOWNLOAD JPG
    if (!report.isDownloaded || !report.downloadedAt) {
      const now = Date.now();
      const updatedReport: SavedReport = {
        ...report,
        isDownloaded: true,
        downloadedAt: report.downloadedAt || now
      };

      setSavedReports((prev) => {
        const next = prev.map((r) => (r.id === report.id ? updatedReport : r));
        try {
          localStorage.setItem('usb_reports', JSON.stringify(next));
        } catch (e) {}
        return next;
      });

      try {
        await syncReportToFirestore(updatedReport);
      } catch (e) {
        console.error('Failed to sync download timestamp to firestore:', e);
      }
    }
  };

  // JPG Render Completion
  const handleCaptureComplete = (dataUrl: string) => {
    if (!renderExportTarget || !user) return;

    const rawFlt = (renderExportTarget.formData.deptFlt || renderExportTarget.formData.arrFlt || 'REPORT').replace(/^BS-?/i, '').trim().toUpperCase();
    const fltNo = rawFlt ? `BS-${rawFlt}` : 'BS-FLIGHT';
    const routeStr = (renderExportTarget.formData.deptRoute || renderExportTarget.formData.route || renderExportTarget.formData.arrRoute || '').trim().toUpperCase();

    const fileName = routeStr ? `${fltNo} (${routeStr}).jpg` : `${fltNo}.jpg`;

    // Attempt direct download anchor trigger
    try {
      const link = document.createElement('a');
      link.download = fileName;
      link.href = dataUrl;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    } catch (e) {
      console.error('Direct download click exception:', e);
    }

    // Always open DownloadModal for iOS Safari/Chrome, WebViews, and desktop share
    setDownloadModalTarget({ dataUrl, fileName });

    setIsExporting(false);
    setRenderExportTarget(null);
    showToast('JPG Report Ready!', fileName, 'success');
  };

  const handleCaptureError = (err: any) => {
    console.error('Canvas capture failed:', err);
    setIsExporting(false);
    setRenderExportTarget(null);
    showToast('Download Error', 'Failed to generate JPG image. Retry.', 'error');
  };

  if (!user) {
    return (
      <>
        <LoginModal onLogin={handleLogin} isOutstationRestricted={isOutstationRestricted} />
        <OutstationRestrictedModal
          isOpen={!!blockedStationAttempt}
          station={blockedStationAttempt || undefined}
          onClose={() => setBlockedStationAttempt(null)}
        />
      </>
    );
  }

  return (
    <div className={`min-h-screen flex flex-col font-sans select-none antialiased transition-colors ${
      isDarkMode ? 'bg-slate-950 text-slate-100' : 'bg-slate-100 text-slate-900'
    }`}>
      {/* App Navigation Header */}
      <Header
        user={user}
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        onLogout={handleLogout}
        onStationChange={handleStationChange}
        isDarkMode={isDarkMode}
        onToggleTheme={handleToggleTheme}
      />

      {/* Main Content Area */}
      <main className="flex-1 max-w-md w-full mx-auto p-3 sm:p-4">
        {/* TAB 1: LIVE MONITOR */}
        {activeTab === 'live' && (
          <LiveMonitor
            user={user}
            scheduleFlights={scheduleFlights}
            scheduleDate={scheduleDate}
            notices={notices}
            onStartReportWithFlight={handleStartReportWithFlight}
            onStartReport={handleStartReport}
            isDarkMode={isDarkMode}
            isAdmin={isAdminAccess}
            onDeleteNotice={handleDeleteNotice}
          />
        )}

        {/* TAB 2: NEW REPORT FORM */}
        {activeTab === 'form' && (
          <ReportForm
            user={user}
            initialType={reportType}
            reportToEdit={reportToEdit}
            onSaveReport={handleSaveReport}
            onDownloadJPG={handleDownloadJPG}
            onNewReport={handleNewReport}
            isDarkMode={isDarkMode}
            isSuperAdmin={isSuperAdminAccess}
            onSuperAdminUnlock={handleSuperAdminUnlock}
          />
        )}

        {/* TAB 3: SAVED REPORTS */}
        {activeTab === 'saved' && (
          <SavedReports
            user={user}
            savedReports={savedReports}
            onEditReport={handleEditReport}
            onNewReport={handleNewReport}
            onNewReportForFlight={handleNewReport}
            onDeleteReport={handleDeleteReport}
            onDeleteAllReports={handleDeleteAllReports}
            onDownloadJPG={handleDownloadFromSaved}
            onSaveUploadedReport={handleSaveReport}
            onSuperAdminUnlock={handleSuperAdminUnlock}
            isDarkMode={isDarkMode}
            isAdmin={isAdminAccess}
            isSuperAdmin={isSuperAdminAccess}
          />
        )}

        {/* TAB 4: ADMIN SECTION */}
        {activeTab === 'admin' && (
          <AdminSection
            user={user}
            scheduleFlights={scheduleFlights}
            scheduleDate={scheduleDate}
            userLogs={userLogs}
            notices={notices}
            savedReports={savedReports}
            onUpdateSchedule={handleUpdateSchedule}
            onBroadcastNotice={handleBroadcastNotice}
            onDeleteNotice={handleDeleteNotice}
            onDeleteReport={handleDeleteReport}
            showToast={showToast}
            isOutstationRestricted={isOutstationRestricted}
            onToggleOutstationRestricted={handleToggleOutstationAccess}
            isLiveConnected={isLiveConnected}
            isQuotaExceeded={isQuotaExceeded}
            onAdminPinChange={setUnlockedAdminPin}
          />
        )}
      </main>

      {/* SPECIAL NOTICE POPUP MODAL FOR OFFICERS */}
      {activePopupNotice && (
        <NoticeModal
          notice={activePopupNotice}
          onClose={handleAcknowledgeNotice}
          isDarkMode={isDarkMode}
          isAdmin={isAdminAccess}
          onDeleteNotice={handleDeleteNotice}
        />
      )}

      {/* Mobile Bottom Navigation */}
      <MobileBottomNav
        user={user}
        activeTab={activeTab}
        setActiveTab={setActiveTab}
        savedCount={activeSavedCount}
        isDarkMode={isDarkMode}
      />

      {/* Toast Notification */}
      {toastMessage && (
        <div className="fixed top-16 left-1/2 -translate-x-1/2 z-50 w-full max-w-xs px-2 animate-bounce-short">
          <div
            className={`p-3 rounded-2xl border shadow-2xl backdrop-blur-md flex items-center justify-between gap-3 ${
              toastMessage.type === 'error'
                ? 'bg-red-950/95 border-red-500/50 text-red-200'
                : toastMessage.type === 'info'
                ? 'bg-blue-950/95 border-blue-500/50 text-blue-200'
                : 'bg-emerald-950/95 border-emerald-500/50 text-emerald-200'
            }`}
          >
            <div className="flex items-center gap-2.5">
              {toastMessage.type === 'error' ? (
                <AlertCircle className="w-5 h-5 text-red-400 flex-shrink-0" />
              ) : (
                <CheckCircle2 className="w-5 h-5 text-emerald-400 flex-shrink-0" />
              )}
              <div>
                <p className="text-xs font-black tracking-wide">{toastMessage.title}</p>
                {toastMessage.subtitle && (
                  <p className="text-[10px] opacity-80 font-mono mt-0.5">{toastMessage.subtitle}</p>
                )}
              </div>
            </div>

            <button
              onClick={() => setToastMessage(null)}
              className="p-1 rounded-lg hover:bg-white/10 text-slate-400"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Export Loading Overlay & Offscreen Canvas */}
      {isExporting && renderExportTarget && (
        <>
          <div className="fixed inset-0 z-50 bg-slate-950/80 backdrop-blur-sm flex flex-col items-center justify-center">
            <div className="w-12 h-12 rounded-2xl bg-amber-500/20 border border-amber-400/40 flex items-center justify-center text-amber-400 animate-spin mb-3">
              <RefreshCw className="w-6 h-6" />
            </div>
            <p className="text-xs font-black uppercase text-amber-300 tracking-wider">
              GENERATING JPG REPORT...
            </p>
            <p className="text-[10px] text-slate-400 font-mono mt-1">Please wait while downloading image</p>
          </div>

          <ReportCanvasCard
            formData={renderExportTarget.formData}
            type={renderExportTarget.type}
            mode={renderExportTarget.mode}
            user={user}
            onCaptureComplete={handleCaptureComplete}
            onCaptureError={handleCaptureError}
          />
        </>
      )}

      {/* Download Modal for iOS / Mobile / Web Share */}
      {downloadModalTarget && (
        <DownloadModal
          isOpen={!!downloadModalTarget}
          onClose={() => setDownloadModalTarget(null)}
          dataUrl={downloadModalTarget.dataUrl}
          fileName={downloadModalTarget.fileName}
          isDarkMode={isDarkMode}
        />
      )}
    </div>
  );
}
