import {
  Activity,
  AlertTriangle,
  ArrowLeft,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Download,
  Edit3,
  Eye,
  EyeOff,
  FileJson,
  Film,
  Globe,
  Layers,
  LayoutDashboard,
  LoaderCircle,
  Lock,
  LogOut,
  Play,
  Plus,
  PlusCircle,
  Radio,
  RefreshCw,
  RotateCcw,
  Search,
  Shield,
  Trash2,
  Tv,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { LiveChannel, MediaItem } from '../types';

type AdminSection = 'overview' | 'movies' | 'add' | 'scraper' | 'channels' | 'security';

interface AdminAuthStatus {
  configured: boolean;
  mode: 'env' | 'store' | 'setup';
  authenticated: boolean;
}

interface AdminOverviewData {
  stats: {
    totalItems: number;
    standaloneMovies: number;
    seriesGroups: number;
    totalEpisodes: number;
    liveChannels: number;
    customAdded: number;
    editedCount: number;
    deletedCount: number;
  };
  categories: Array<{ name: string; count: number }>;
  vjs: Array<{ name: string; count: number }>;
  deletedMovies: Array<{ id: string; title: string; vj: string; category_name: string }>;
  activityLog: Array<{ id: string; action: string; target: string; at: string }>;
  authMode: 'env' | 'store' | 'setup';
  passwordUpdatedAt: string | null;
}

interface AdminMovieRow extends MediaItem {
  origin: 'custom' | 'edited' | 'builtin';
}

interface ScrapedCandidate {
  id: string;
  title: string;
  vj: string;
  category_id: string;
  category_name: string;
  duration: string;
  size: string;
  image: string;
  playingurl: string;
  description: string;
  type: 'MOVIE' | 'SERIES';
  is_series: boolean;
  series_code: string;
  quality: string;
  duplicate: boolean;
  duplicateReason?: string;
  selected?: boolean;
}

interface AdminPanelViewProps {
  onExitAdmin: () => void;
  onCatalogUpdated: () => void;
  onPreviewMedia: (item: MediaItem) => void;
}

const CATEGORY_PRESETS = [
  'Action',
  'Adventure',
  'Crime',
  'Drama',
  'Fantasy',
  'Horror',
  'Mafia',
  'Romance',
  'Sci Fi',
  'TV Series',
  'Latest on UG SHACKS',
];

const VJ_PRESETS = [
  'VJ Junior',
  'Vj Soul',
  'Vj Ice P',
  'Vj Kevo',
  'Vj Emmy',
  'Vj Mox',
  'Vj Little T',
  'Vj Martin K',
  'Vj Muba',
  'Vj Banks',
  'Vj Uncle T',
  'Vj Baros',
];

const SAMPLE_JSON_FEED = `{
  "items": [
    {
      "title": "Sample Action Feature",
      "vj": "VJ Junior",
      "category_name": "Action",
      "duration": "01h 42m",
      "size": "920 MB",
      "image": "https://apposters.b-cdn.net/laba/yo/naki/ZOZC7894.jpg",
      "playingurl": "https://munotek-vault.b-cdn.net/ugmvs/ug2/final_tumbeetu.mp4",
      "description": "High-definition action thriller ready to stream."
    }
  ]
}`;

function formatTimestamp(iso: string): string {
  try {
    return new Date(iso).toLocaleString(undefined, {
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  } catch {
    return iso;
  }
}

export function AdminPanelView({
  onExitAdmin,
  onCatalogUpdated,
  onPreviewMedia,
}: AdminPanelViewProps) {
  const [authStatus, setAuthStatus] = useState<AdminAuthStatus | null>(null);
  const [authLoading, setAuthLoading] = useState(true);
  const [token, setToken] = useState<string | null>(null);

  const [passwordInput, setPasswordInput] = useState('');
  const [confirmPasswordInput, setConfirmPasswordInput] = useState('');
  const [showPassword, setShowPassword] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [authSubmitting, setAuthSubmitting] = useState(false);

  const [section, setSection] = useState<AdminSection>('overview');
  const [banner, setBanner] = useState<{ type: 'ok' | 'err'; text: string } | null>(null);

  // Overview state
  const [overview, setOverview] = useState<AdminOverviewData | null>(null);
  const [loadingOverview, setLoadingOverview] = useState(false);

  // Movies table state
  const [movieRows, setMovieRows] = useState<AdminMovieRow[]>([]);
  const [deletedRows, setDeletedRows] = useState<MediaItem[]>([]);
  const [moviesTotal, setMoviesTotal] = useState(0);
  const [moviesPage, setMoviesPage] = useState(1);
  const [moviesTotalPages, setMoviesTotalPages] = useState(1);
  const [moviesLoading, setMoviesLoading] = useState(false);
  const [movieSearch, setMovieSearch] = useState('');
  const [movieTypeFilter, setMovieTypeFilter] = useState('all');
  const [movieCatFilter, setMovieCatFilter] = useState('all');
  const [movieVjFilter, setMovieVjFilter] = useState('all');
  const [facetCategories, setFacetCategories] = useState<string[]>([]);
  const [facetVjs, setFacetVjs] = useState<string[]>([]);

  // Edit modal state
  const [editingItem, setEditingItem] = useState<AdminMovieRow | null>(null);
  const [savingEdit, setSavingEdit] = useState(false);

  // Add new movie form
  const [newTitle, setNewTitle] = useState('');
  const [newId, setNewId] = useState('');
  const [newIsSeries, setNewIsSeries] = useState(false);
  const [newSeriesCode, setNewSeriesCode] = useState('');
  const [newSeriesTitle, setNewSeriesTitle] = useState('');
  const [newSeason, setNewSeason] = useState('1');
  const [newEpisode, setNewEpisode] = useState('1');
  const [newVj, setNewVj] = useState('VJ Junior');
  const [newCategory, setNewCategory] = useState('Action');
  const [newDuration, setNewDuration] = useState('01h 32m');
  const [newSize, setNewSize] = useState('850 MB');
  const [newQuality, setNewQuality] = useState('1080p HD');
  const [newImage, setNewImage] = useState('');
  const [newPlayingUrl, setNewPlayingUrl] = useState('');
  const [newDescription, setNewDescription] = useState('');
  const [submittingNew, setSubmittingNew] = useState(false);

  // Scraper & Importer state
  const [scraperMode, setScraperMode] = useState<'url' | 'json'>('url');
  const [scrapeUrl, setScrapeUrl] = useState('');
  const [scrapeAuthHeader, setScrapeAuthHeader] = useState('');
  const [jsonInput, setJsonInput] = useState('');
  const [scraping, setScraping] = useState(false);
  const [scrapeMeta, setScrapeMeta] = useState<{
    sourceType?: string;
    finalUrl?: string;
    total: number;
    newCount: number;
    duplicateCount: number;
  } | null>(null);
  const [candidates, setCandidates] = useState<ScrapedCandidate[]>([]);
  const [importingBatch, setImportingBatch] = useState(false);

  // Channels state
  const [channels, setChannels] = useState<LiveChannel[]>([]);
  const [loadingChannels, setLoadingChannels] = useState(false);
  const [chName, setChName] = useState('');
  const [chCategory, setChCategory] = useState('Live 24/7');
  const [chShow, setChShow] = useState('');
  const [chVj, setChVj] = useState('VJ Junior');
  const [chResolution, setChResolution] = useState('1080p HD');
  const [chBitrate, setChBitrate] = useState('10.5 Mbps');
  const [chThumb, setChThumb] = useState('');
  const [chStream, setChStream] = useState('');
  const [savingChannel, setSavingChannel] = useState(false);

  // Security tab state
  const [curPw, setCurPw] = useState('');
  const [nextPw, setNextPw] = useState('');
  const [confirmNextPw, setConfirmNextPw] = useState('');
  const [changingPw, setChangingPw] = useState(false);
  const [confirmReset, setConfirmReset] = useState(false);
  const [resettingCatalog, setResettingCatalog] = useState(false);

  const showToast = useCallback((type: 'ok' | 'err', text: string) => {
    setBanner({ type, text });
  }, []);

  const adminFetch = useCallback(
    async (path: string, init: RequestInit = {}) => {
      const headers = new Headers(init.headers);
      if (token) headers.set('Authorization', `Bearer ${token}`);
      if (init.body && !headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
      }
      const res = await fetch(`/api/admin${path}`, { ...init, headers });
      if (res.status === 401 && token) {
        setToken(null);
        setAuthError('Session expired. Enter your admin password to continue.');
      }
      return res;
    },
    [token]
  );

  const loadAuthStatus = useCallback(async () => {
    setAuthLoading(true);
    try {
      const res = await fetch('/api/admin/auth/status');
      if (res.ok) {
        setAuthStatus(await res.json());
      }
    } catch {
      setAuthError('Unable to reach server authentication endpoint.');
    } finally {
      setAuthLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAuthStatus();
  }, [loadAuthStatus]);

  const loadOverview = useCallback(async () => {
    if (!token) return;
    setLoadingOverview(true);
    try {
      const res = await adminFetch('/overview');
      if (res.ok) {
        setOverview(await res.json());
      }
    } finally {
      setLoadingOverview(false);
    }
  }, [adminFetch, token]);

  const loadMovies = useCallback(
    async (pageOverride?: number) => {
      if (!token) return;
      setMoviesLoading(true);
      try {
        const p = pageOverride ?? moviesPage;
        const params = new URLSearchParams({
          page: String(p),
          limit: '25',
          type: movieTypeFilter,
          category: movieCatFilter,
          vj: movieVjFilter,
          q: movieSearch.trim(),
        });
        const res = await adminFetch(`/movies?${params.toString()}`);
        if (res.ok) {
          const data = await res.json();
          setMovieRows(data.items || []);
          setDeletedRows(data.deletedItems || []);
          setMoviesTotal(data.total || 0);
          setMoviesPage(data.page || 1);
          setMoviesTotalPages(data.totalPages || 1);
          setFacetCategories(data.facets?.categories || []);
          setFacetVjs(data.facets?.vjs || []);
        }
      } finally {
        setMoviesLoading(false);
      }
    },
    [adminFetch, token, moviesPage, movieTypeFilter, movieCatFilter, movieVjFilter, movieSearch]
  );

  const loadChannels = useCallback(async () => {
    if (!token) return;
    setLoadingChannels(true);
    try {
      const res = await adminFetch('/channels');
      if (res.ok) {
        const data = await res.json();
        setChannels(data.channels || []);
      }
    } finally {
      setLoadingChannels(false);
    }
  }, [adminFetch, token]);

  useEffect(() => {
    if (!token) return;
    if (section === 'overview' || section === 'security') void loadOverview();
    if (section === 'movies') void loadMovies();
    if (section === 'channels') void loadChannels();
  }, [token, section, loadOverview, loadMovies, loadChannels]);

  useEffect(() => {
    if (!token || section !== 'movies') return;
    const t = setTimeout(() => {
      void loadMovies(1);
    }, 220);
    return () => clearTimeout(t);
  }, [movieSearch, movieTypeFilter, movieCatFilter, movieVjFilter, token, section]);

  const handleUnlockOrSetup = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    if (!passwordInput.trim()) {
      setAuthError('Enter your password.');
      return;
    }

    const isSetup = authStatus?.mode === 'setup' && !authStatus.configured;
    if (isSetup) {
      if (passwordInput.length < 6) {
        setAuthError('Password must be at least 6 characters.');
        return;
      }
      if (passwordInput !== confirmPasswordInput) {
        setAuthError('Passwords do not match.');
        return;
      }
    }

    setAuthSubmitting(true);
    try {
      const res = await fetch(isSetup ? '/api/admin/setup' : '/api/admin/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ password: passwordInput }),
      });
      const data = await res.json();
      if (!res.ok) {
        setAuthError(data.error || 'Authentication failed.');
        return;
      }
      setToken(data.token);
      setPasswordInput('');
      setConfirmPasswordInput('');
      setAuthStatus({ configured: true, mode: data.mode || 'store', authenticated: true });
    } catch {
      setAuthError('Network error communicating with server.');
    } finally {
      setAuthSubmitting(false);
    }
  };

  const handleCreateMovie = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newTitle.trim()) {
      showToast('err', 'Title is required.');
      return;
    }
    setSubmittingNew(true);
    try {
      const res = await adminFetch('/movies', {
        method: 'POST',
        body: JSON.stringify({
          ...(newId.trim() ? { id: newId.trim() } : {}),
          title: newTitle.trim(),
          vj: newVj.trim() || 'VJ Junior',
          category_name: newCategory.trim() || (newIsSeries ? 'TV Series' : 'Movies'),
          category_id: newIsSeries ? '5' : '1',
          duration: newDuration.trim() || '01h 32m',
          size: newSize.trim() || '850 MB',
          quality: newQuality.trim() || '1080p HD',
          image: newImage.trim(),
          playingurl: newPlayingUrl.trim(),
          description: newDescription.trim(),
          is_series: newIsSeries,
          type: newIsSeries ? 'SERIES' : 'MOVIE',
          ...(newIsSeries
            ? {
                series_code: newSeriesCode.trim() || undefined,
                series_title: newSeriesTitle.trim() || newTitle.trim(),
                season: Number(newSeason) || 1,
                episode: Number(newEpisode) || 1,
              }
            : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        showToast('err', data.error || 'Could not add movie.');
        return;
      }
      if (data.addedCount === 0 && data.skipped?.length > 0) {
        showToast('err', `Skipped duplicate: ${data.skipped[0].reason}`);
        return;
      }
      showToast('ok', `Added "${data.added[0].title}" (#${data.added[0].id}) to live catalog.`);
      setNewTitle('');
      setNewId('');
      setNewImage('');
      setNewPlayingUrl('');
      setNewDescription('');
      onCatalogUpdated();
      void loadOverview();
    } finally {
      setSubmittingNew(false);
    }
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingItem) return;
    setSavingEdit(true);
    try {
      const res = await adminFetch(`/movies/${editingItem.id}`, {
        method: 'PATCH',
        body: JSON.stringify({
          title: editingItem.title,
          vj: editingItem.vj,
          category_name: editingItem.category_name,
          duration: editingItem.duration,
          size: editingItem.size,
          quality: editingItem.quality,
          image: editingItem.image,
          playingurl: editingItem.playingurl,
          description: editingItem.description,
          is_series: editingItem.is_series,
          series_code: editingItem.series_code,
          series_title: editingItem.series_title,
          season: editingItem.season,
          episode: editingItem.episode,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        showToast('err', data.error || 'Failed to save changes.');
        return;
      }
      showToast('ok', `Updated "${editingItem.title}" (#${editingItem.id}).`);
      setEditingItem(null);
      onCatalogUpdated();
      void loadMovies();
    } finally {
      setSavingEdit(false);
    }
  };

  const handleDeleteMovie = async (item: AdminMovieRow) => {
    const res = await adminFetch(`/movies/${item.id}`, { method: 'DELETE' });
    const data = await res.json();
    if (!res.ok) {
      showToast('err', data.error || 'Could not delete item.');
      return;
    }
    showToast(
      'ok',
      item.origin === 'custom'
        ? `Permanently removed "${item.title}" (#${item.id}).`
        : `Hid built-in item "${item.title}" (#${item.id}). You can restore it anytime below.`
    );
    onCatalogUpdated();
    void loadMovies();
    void loadOverview();
  };

  const handleRestoreMovie = async (id: string, title: string) => {
    const res = await adminFetch(`/movies/${id}/restore`, { method: 'POST' });
    if (!res.ok) {
      showToast('err', 'Failed to restore item.');
      return;
    }
    showToast('ok', `Restored "${title}" (#${id}) back to catalog.`);
    onCatalogUpdated();
    void loadMovies();
    void loadOverview();
  };

  const handleRunScrape = async (e: React.FormEvent) => {
    e.preventDefault();
    setScraping(true);
    setScrapeMeta(null);
    setCandidates([]);
    try {
      const endpoint = scraperMode === 'url' ? '/scrape' : '/import-json';
      const body =
        scraperMode === 'url'
          ? { url: scrapeUrl, authHeader: scrapeAuthHeader || undefined }
          : { jsonText: jsonInput };
      const res = await adminFetch(endpoint, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (!res.ok) {
        showToast('err', data.error || 'Scan failed.');
        return;
      }
      const list: ScrapedCandidate[] = (data.candidates || []).map((c: ScrapedCandidate) => ({
        ...c,
        selected: !c.duplicate,
      }));
      setCandidates(list);
      setScrapeMeta({
        sourceType: data.sourceType,
        finalUrl: data.finalUrl,
        total: data.total || list.length,
        newCount: data.newCount ?? list.filter((x) => !x.duplicate).length,
        duplicateCount: data.duplicateCount ?? list.filter((x) => x.duplicate).length,
      });
      if (list.length === 0) {
        showToast('err', 'No movie or video metadata found at that target.');
      } else {
        showToast('ok', `Scanned ${list.length} item(s): ${data.newCount} new, ${data.duplicateCount} duplicates flagged.`);
      }
    } finally {
      setScraping(false);
    }
  };

  const handleImportSelectedCandidates = async () => {
    const chosen = candidates.filter((c) => c.selected);
    if (chosen.length === 0) {
      showToast('err', 'Select at least one non-duplicate item to import.');
      return;
    }
    setImportingBatch(true);
    try {
      const res = await adminFetch('/movies', {
        method: 'POST',
        body: JSON.stringify({ items: chosen }),
      });
      const data = await res.json();
      if (!res.ok) {
        showToast('err', data.error || 'Import failed.');
        return;
      }
      showToast(
        'ok',
        `Imported ${data.addedCount} new title(s) using original CDN links (${data.skippedCount} duplicate/invalid skipped).`
      );
      if (data.addedCount > 0) {
        const addedTitles = new Set((data.added as MediaItem[]).map((a) => a.title.toLowerCase()));
        setCandidates((prev) =>
          prev.map((c) =>
            addedTitles.has(c.title.toLowerCase())
              ? { ...c, duplicate: true, duplicateReason: 'Imported to catalog', selected: false }
              : c
          )
        );
        onCatalogUpdated();
        void loadOverview();
      }
    } finally {
      setImportingBatch(false);
    }
  };

  const handleAddChannel = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingChannel(true);
    try {
      const res = await adminFetch('/channels', {
        method: 'POST',
        body: JSON.stringify({
          name: chName,
          category: chCategory,
          currentShow: chShow || chName,
          vj: chVj,
          resolution: chResolution,
          bitrate: chBitrate,
          thumbnail: chThumb,
          playingurl: chStream,
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        showToast('err', data.error || 'Could not add channel.');
        return;
      }
      showToast('ok', `Added channel "${data.channel.name}".`);
      setChName('');
      setChShow('');
      setChThumb('');
      setChStream('');
      onCatalogUpdated();
      void loadChannels();
    } finally {
      setSavingChannel(false);
    }
  };

  const handleDeleteChannel = async (id: string, name: string) => {
    const res = await adminFetch(`/channels/${encodeURIComponent(id)}`, { method: 'DELETE' });
    if (!res.ok) {
      showToast('err', 'Failed to remove channel.');
      return;
    }
    showToast('ok', `Removed channel "${name}".`);
    onCatalogUpdated();
    void loadChannels();
  };

  const handleExportCatalog = async () => {
    const res = await adminFetch('/export');
    if (!res.ok) {
      showToast('err', 'Export failed.');
      return;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `ugshacks-catalog-backup-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    URL.revokeObjectURL(url);
    showToast('ok', 'Catalog JSON backup downloaded.');
  };

  const handleChangePassword = async (e: React.FormEvent) => {
    e.preventDefault();
    if (nextPw.length < 6) {
      showToast('err', 'New password must be at least 6 characters.');
      return;
    }
    if (nextPw !== confirmNextPw) {
      showToast('err', 'New passwords do not match.');
      return;
    }
    setChangingPw(true);
    try {
      const res = await adminFetch('/password', {
        method: 'POST',
        body: JSON.stringify({ currentPassword: curPw, newPassword: nextPw }),
      });
      const data = await res.json();
      if (!res.ok) {
        showToast('err', data.error || 'Failed to update password.');
        return;
      }
      setCurPw('');
      setNextPw('');
      setConfirmNextPw('');
      showToast('ok', 'Admin password updated.');
    } finally {
      setChangingPw(false);
    }
  };

  const handleResetOverrides = async () => {
    if (!confirmReset) return;
    setResettingCatalog(true);
    try {
      const res = await adminFetch('/reset-overrides', { method: 'POST' });
      if (!res.ok) {
        showToast('err', 'Reset failed.');
        return;
      }
      setConfirmReset(false);
      showToast('ok', 'Catalog restored to built-in baseline.');
      onCatalogUpdated();
      void loadOverview();
      void loadMovies(1);
    } finally {
      setResettingCatalog(false);
    }
  };

  const selectedCandidateCount = useMemo(
    () => candidates.filter((c) => c.selected).length,
    [candidates]
  );

  // Loading state before auth status arrives
  if (authLoading) {
    return (
      <div className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center p-6">
        <div className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-xl p-8 flex items-center gap-3">
          <LoaderCircle className="w-5 h-5 text-rose-500 animate-spin shrink-0" />
          <span className="text-sm text-slate-300">Checking admin access status...</span>
        </div>
      </div>
    );
  }

  // Locked or First-Run Password Gate
  if (!token) {
    const isSetup = authStatus?.mode === 'setup' && !authStatus.configured;
    return (
      <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col">
        <header className="border-b border-slate-800 bg-slate-950 px-6 py-4 flex items-center justify-between">
          <div className="flex items-center gap-2 text-sm font-bold text-white">
            <Shield className="w-4 h-4 text-rose-500" />
            <span>UG SHACKS Movie API</span>
            <span className="text-slate-600">/</span>
            <span className="text-slate-300 font-mono text-xs">/add-shacks</span>
          </div>
          <a
            href="/"
            onClick={(e) => {
              e.preventDefault();
              onExitAdmin();
            }}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-slate-300 hover:text-white whitespace-nowrap shrink-0"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            Back to Site
          </a>
        </header>

        <main className="flex-1 flex items-center justify-center p-4">
          <form
            onSubmit={handleUnlockOrSetup}
            className="w-full max-w-md bg-slate-900 border border-slate-800 rounded-xl p-7 space-y-5"
          >
            <div className="flex items-start gap-3">
              <div className="w-10 h-10 rounded-lg bg-rose-500/10 border border-rose-500/30 flex items-center justify-center shrink-0">
                <Lock className="w-5 h-5 text-rose-400" />
              </div>
              <div>
                <h1 className="text-lg font-bold text-white">
                  {isSetup ? 'Set Admin Password' : 'Enter Admin Password'}
                </h1>
                <p className="text-xs text-slate-400 mt-1 leading-relaxed">
                  {isSetup
                    ? 'Set your private password once to protect /add-shacks. After saving, this console requires your password to add, scrape, edit, or delete catalog items.'
                    : 'Enter your admin password to unlock movie scraping, catalog management, and Live TV controls.'}
                </p>
              </div>
            </div>

            {authError && (
              <div className="p-3 rounded-lg bg-rose-950/60 border border-rose-800/80 text-xs text-rose-200 flex items-start gap-2">
                <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                <span>{authError}</span>
              </div>
            )}

            <div className="space-y-3">
              <div>
                <label className="block text-xs font-medium text-slate-300 mb-1.5">
                  {isSetup ? 'Choose Admin Password' : 'Admin Password'}
                </label>
                <div className="relative">
                  <input
                    type={showPassword ? 'text' : 'password'}
                    value={passwordInput}
                    onChange={(e) => setPasswordInput(e.target.value)}
                    placeholder="Enter password..."
                    autoFocus
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3.5 py-2.5 pr-10 text-sm text-white placeholder:text-slate-600 focus:outline-none focus:border-rose-500"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPassword((v) => !v)}
                    aria-label={showPassword ? 'Hide password' : 'Show password'}
                    className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-500 hover:text-slate-300 p-1"
                  >
                    {showPassword ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
                  </button>
                </div>
              </div>

              {isSetup && (
                <div>
                  <label className="block text-xs font-medium text-slate-300 mb-1.5">
                    Confirm Admin Password
                  </label>
                  <input
                    type={showPassword ? 'text' : 'password'}
                    value={confirmPasswordInput}
                    onChange={(e) => setConfirmPasswordInput(e.target.value)}
                    placeholder="Re-enter password..."
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3.5 py-2.5 text-sm text-white placeholder:text-slate-600 focus:outline-none focus:border-rose-500"
                  />
                </div>
              )}
            </div>

            <button
              type="submit"
              disabled={authSubmitting}
              className="w-full py-2.5 px-4 rounded-lg bg-rose-600 hover:bg-rose-500 disabled:opacity-60 text-white text-sm font-semibold transition-colors flex items-center justify-center gap-2"
            >
              {authSubmitting ? (
                <LoaderCircle className="w-4 h-4 animate-spin" />
              ) : (
                <Lock className="w-4 h-4" />
              )}
              <span>{isSetup ? 'Save Password & Unlock Panel' : 'Unlock Admin Panel'}</span>
            </button>
          </form>
        </main>
      </div>
    );
  }

  const SIDEBAR_ITEMS: Array<{ id: AdminSection; label: string; icon: typeof LayoutDashboard }> = [
    { id: 'overview', label: 'Overview', icon: LayoutDashboard },
    { id: 'movies', label: 'All Movies & Series', icon: Film },
    { id: 'add', label: 'Add Movie / Series', icon: PlusCircle },
    { id: 'scraper', label: 'Scraper & Importer', icon: Globe },
    { id: 'channels', label: 'Live TV Channels', icon: Radio },
    { id: 'security', label: 'Security & Backups', icon: Shield },
  ];

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col">
      {/* Top Bar (3-zone contract: Breadcrumb left, max 2 buttons right) */}
      <header className="sticky top-0 z-30 bg-slate-950/95 backdrop-blur-md border-b border-slate-800 px-4 lg:px-6 h-14 flex items-center justify-between gap-4">
        <div className="flex items-center gap-2 text-sm min-w-0">
          <span className="font-extrabold text-white truncate">UG SHACKS Movie API</span>
          <span className="text-slate-600">/</span>
          <span className="text-slate-300 font-medium whitespace-nowrap">Admin Console</span>
        </div>
        <div className="flex items-center gap-2.5 shrink-0">
          <a
            href="/"
            onClick={(e) => {
              e.preventDefault();
              onExitAdmin();
            }}
            className="px-3 py-1.5 rounded-lg border border-slate-800 bg-slate-900 hover:bg-slate-800 text-xs font-medium text-slate-200 whitespace-nowrap shrink-0 inline-flex items-center gap-1.5"
          >
            <ArrowLeft className="w-3.5 h-3.5" />
            Live Site
          </a>
          <button
            type="button"
            onClick={() => {
              setToken(null);
              setBanner(null);
            }}
            className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-xs font-semibold text-white whitespace-nowrap shrink-0 inline-flex items-center gap-1.5"
          >
            <LogOut className="w-3.5 h-3.5" />
            Lock Panel
          </button>
        </div>
      </header>

      <div className="flex-1 flex flex-col lg:flex-row">
        {/* Sidebar Navigation (240px on desktop) */}
        <aside className="lg:w-60 lg:shrink-0 border-b lg:border-b-0 lg:border-r border-slate-800 bg-slate-950">
          <nav
            aria-label="Admin sections"
            className="flex lg:flex-col gap-1 p-3 overflow-x-auto lg:overflow-visible"
          >
            {SIDEBAR_ITEMS.map((item) => {
              const Icon = item.icon;
              const active = section === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setSection(item.id)}
                  className={`flex items-center gap-2.5 px-3 py-2 rounded-lg text-xs font-medium whitespace-nowrap shrink-0 transition-colors text-left ${
                    active
                      ? 'bg-slate-900 text-white border border-slate-700'
                      : 'text-slate-400 hover:text-slate-100 hover:bg-slate-900/50 border border-transparent'
                  }`}
                >
                  <Icon className={`w-4 h-4 shrink-0 ${active ? 'text-rose-400' : 'text-slate-500'}`} />
                  <span>{item.label}</span>
                </button>
              );
            })}
          </nav>
        </aside>

        {/* Main Viewport */}
        <main className="flex-1 min-w-0 p-4 lg:p-6 space-y-6 max-w-7xl">
          {banner && (
            <div
              className={`px-4 py-3 rounded-lg border text-xs flex items-center justify-between gap-3 ${
                banner.type === 'ok'
                  ? 'bg-emerald-950/40 border-emerald-800/70 text-emerald-200'
                  : 'bg-rose-950/50 border-rose-800/80 text-rose-200'
              }`}
            >
              <div className="flex items-center gap-2">
                {banner.type === 'ok' ? (
                  <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
                ) : (
                  <AlertTriangle className="w-4 h-4 text-rose-400 shrink-0" />
                )}
                <span>{banner.text}</span>
              </div>
              <button
                type="button"
                onClick={() => setBanner(null)}
                className="text-slate-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
          )}

          {/* SECTION 1: OVERVIEW */}
          {section === 'overview' && (
            <div className="space-y-6">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h1 className="text-xl font-bold text-white">Catalog Overview</h1>
                  <p className="text-xs text-slate-400 mt-0.5">
                    Live server inventory synced immediately across /dashboard, /search, /movie/:id, and /stream/:id.
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setSection('scraper')}
                    className="px-3.5 py-2 rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 text-xs font-medium text-slate-200 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
                  >
                    <Globe className="w-3.5 h-3.5 text-rose-400" />
                    Scrape / Import
                  </button>
                  <button
                    type="button"
                    onClick={() => setSection('add')}
                    className="px-3.5 py-2 rounded-lg bg-rose-600 hover:bg-rose-500 text-xs font-semibold text-white inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    Add Movie
                  </button>
                </div>
              </div>

              {loadingOverview && !overview ? (
                <div className="grid grid-cols-2 lg:grid-cols-5 gap-3">
                  {Array.from({ length: 5 }).map((_, i) => (
                    <div
                      key={i}
                      className="h-24 rounded-xl bg-slate-900 border border-slate-800 animate-pulse"
                    />
                  ))}
                </div>
              ) : overview ? (
                <>
                  <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-5 gap-3">
                    <div className="bg-slate-900 border border-slate-800 rounded-xl p-4">
                      <div className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">
                        Total Catalog Items
                      </div>
                      <div className="text-2xl font-bold text-white mt-1.5 tabular-nums font-mono">
                        {overview.stats.totalItems}
                      </div>
                      <div className="text-[11px] text-slate-500 mt-1 tabular-nums">
                        {overview.stats.customAdded} custom · {overview.stats.editedCount} edited
                      </div>
                    </div>

                    <div className="bg-slate-900 border border-slate-800 rounded-xl p-4">
                      <div className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">
                        Movies
                      </div>
                      <div className="text-2xl font-bold text-white mt-1.5 tabular-nums font-mono">
                        {overview.stats.standaloneMovies}
                      </div>
                      <div className="text-[11px] text-slate-500 mt-1">Standalone MP4 films</div>
                    </div>

                    <div className="bg-slate-900 border border-slate-800 rounded-xl p-4">
                      <div className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">
                        TV Series
                      </div>
                      <div className="text-2xl font-bold text-white mt-1.5 tabular-nums font-mono">
                        {overview.stats.seriesGroups}
                      </div>
                      <div className="text-[11px] text-slate-500 mt-1 tabular-nums">
                        {overview.stats.totalEpisodes} total episodes
                      </div>
                    </div>

                    <div className="bg-slate-900 border border-slate-800 rounded-xl p-4">
                      <div className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">
                        Live Channels
                      </div>
                      <div className="text-2xl font-bold text-white mt-1.5 tabular-nums font-mono">
                        {overview.stats.liveChannels}
                      </div>
                      <div className="text-[11px] text-slate-500 mt-1">Active 24/7 streams</div>
                    </div>

                    <div className="bg-slate-900 border border-slate-800 rounded-xl p-4">
                      <div className="text-[11px] font-medium text-slate-400 uppercase tracking-wider">
                        Hidden / Deleted
                      </div>
                      <div className="text-2xl font-bold text-white mt-1.5 tabular-nums font-mono">
                        {overview.stats.deletedCount}
                      </div>
                      <div className="text-[11px] text-slate-500 mt-1">Restorable anytime</div>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
                    {/* Genre Distribution */}
                    <div className="bg-slate-900 border border-slate-800 rounded-xl p-5">
                      <h2 className="text-sm font-semibold text-white mb-4">Top Categories</h2>
                      <div className="space-y-2.5">
                        {overview.categories.map((cat) => {
                          const max = overview.categories[0]?.count || 1;
                          const pct = Math.max(4, Math.round((cat.count / max) * 100));
                          return (
                            <div key={cat.name} className="space-y-1">
                              <div className="flex items-center justify-between text-xs">
                                <span className="text-slate-300 truncate">{cat.name}</span>
                                <span className="font-mono text-slate-400 tabular-nums">
                                  {cat.count}
                                </span>
                              </div>
                              <div className="h-1.5 bg-slate-950 rounded-full overflow-hidden">
                                <div
                                  className="h-full bg-rose-500/80 rounded-full"
                                  style={{ width: `${pct}%` }}
                                />
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </div>

                    {/* VJ Distribution */}
                    <div className="bg-slate-900 border border-slate-800 rounded-xl p-5">
                      <h2 className="text-sm font-semibold text-white mb-4">VJ Translators</h2>
                      <div className="grid grid-cols-2 gap-x-6 gap-y-2.5">
                        {overview.vjs.map((vj) => (
                          <div
                            key={vj.name}
                            className="flex items-center justify-between py-1 border-b border-slate-800/80 text-xs"
                          >
                            <span className="text-slate-200 truncate">{vj.name}</span>
                            <span className="font-mono text-slate-400 tabular-nums">{vj.count}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  </div>

                  {/* Recent Activity */}
                  <div className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden">
                    <div className="px-5 py-3.5 border-b border-slate-800 flex items-center justify-between">
                      <div className="flex items-center gap-2 text-sm font-semibold text-white">
                        <Activity className="w-4 h-4 text-rose-400" />
                        <span>Recent Admin Changes</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => void loadOverview()}
                        className="text-xs text-slate-400 hover:text-white inline-flex items-center gap-1"
                      >
                        <RefreshCw className="w-3.5 h-3.5" />
                        Refresh
                      </button>
                    </div>
                    {overview.activityLog.length === 0 ? (
                      <div className="p-6 text-xs text-slate-400">
                        No admin edits recorded yet. Add a movie, run the scraper, or edit an entry to log changes here.
                      </div>
                    ) : (
                      <div className="divide-y divide-slate-800/80">
                        {overview.activityLog.map((entry) => (
                          <div
                            key={entry.id}
                            className="px-5 py-2.5 flex items-center justify-between gap-4 text-xs"
                          >
                            <div className="flex items-center gap-3 min-w-0">
                              <span className="font-mono text-[11px] text-rose-400 shrink-0">
                                {entry.action}
                              </span>
                              <span className="text-slate-200 truncate">{entry.target}</span>
                            </div>
                            <span className="font-mono text-[11px] text-slate-500 whitespace-nowrap tabular-nums">
                              {formatTimestamp(entry.at)}
                            </span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                </>
              ) : null}
            </div>
          )}

          {/* SECTION 2: ALL MOVIES & SERIES */}
          {section === 'movies' && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h1 className="text-xl font-bold text-white">All Movies & Series</h1>
                  <p className="text-xs text-slate-400 mt-0.5 tabular-nums">
                    Showing {moviesTotal} matching catalog items
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={handleExportCatalog}
                    className="px-3 py-2 rounded-lg border border-slate-700 bg-slate-900 hover:bg-slate-800 text-xs font-medium text-slate-200 inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
                  >
                    <Download className="w-3.5 h-3.5" />
                    Export JSON
                  </button>
                  <button
                    type="button"
                    onClick={() => setSection('add')}
                    className="px-3 py-2 rounded-lg bg-rose-600 hover:bg-rose-500 text-xs font-semibold text-white inline-flex items-center gap-1.5 whitespace-nowrap shrink-0"
                  >
                    <Plus className="w-3.5 h-3.5" />
                    New Item
                  </button>
                </div>
              </div>

              {/* Filters */}
              <div className="bg-slate-900 border border-slate-800 rounded-xl p-3.5 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3">
                <div className="relative">
                  <Search className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
                  <input
                    type="text"
                    value={movieSearch}
                    onChange={(e) => setMovieSearch(e.target.value)}
                    placeholder="Search title, ID, VJ..."
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg pl-9 pr-3 py-2 text-xs text-white placeholder:text-slate-600 focus:outline-none focus:border-rose-500"
                  />
                </div>

                <select
                  value={movieTypeFilter}
                  onChange={(e) => setMovieTypeFilter(e.target.value)}
                  className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-rose-500"
                >
                  <option value="all">All Types & Origins</option>
                  <option value="movie">Movies Only</option>
                  <option value="series">TV Series Only</option>
                  <option value="custom">Custom Added Only</option>
                  <option value="edited">Edited Built-In Only</option>
                </select>

                <select
                  value={movieCatFilter}
                  onChange={(e) => setMovieCatFilter(e.target.value)}
                  className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-rose-500"
                >
                  <option value="all">All Categories</option>
                  {facetCategories.map((c) => (
                    <option key={c} value={c}>
                      {c}
                    </option>
                  ))}
                </select>

                <select
                  value={movieVjFilter}
                  onChange={(e) => setMovieVjFilter(e.target.value)}
                  className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-200 focus:outline-none focus:border-rose-500"
                >
                  <option value="all">All VJs</option>
                  {facetVjs.map((v) => (
                    <option key={v} value={v}>
                      {v}
                    </option>
                  ))}
                </select>
              </div>

              {/* Data Grid */}
              <div className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden">
                <div className="overflow-x-auto">
                  <table className="w-full text-left border-collapse">
                    <thead>
                      <tr className="border-b border-slate-800 text-[11px] font-semibold uppercase tracking-wider text-slate-400 bg-slate-950/60">
                        <th className="py-3 px-4">Item</th>
                        <th className="py-3 px-3">ID</th>
                        <th className="py-3 px-3">Type</th>
                        <th className="py-3 px-3">VJ</th>
                        <th className="py-3 px-3">Category</th>
                        <th className="py-3 px-3 text-right">Duration / Size</th>
                        <th className="py-3 px-4 text-right">Actions</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/80 text-xs">
                      {moviesLoading ? (
                        Array.from({ length: 6 }).map((_, i) => (
                          <tr key={i} className="h-14">
                            <td colSpan={7} className="px-4 py-2">
                              <div className="h-6 bg-slate-800/60 rounded animate-pulse" />
                            </td>
                          </tr>
                        ))
                      ) : movieRows.length === 0 ? (
                        <tr>
                          <td colSpan={7} className="py-10 px-4 text-center text-slate-400">
                            No matching titles found. Adjust your filters or add a new movie.
                          </td>
                        </tr>
                      ) : (
                        movieRows.map((row) => (
                          <tr key={row.id} className="hover:bg-slate-800/40 transition-colors">
                            <td className="py-2.5 px-4">
                              <div className="flex items-center gap-3 min-w-[210px]">
                                <div className="w-9 h-12 rounded bg-slate-800 border border-slate-700/70 overflow-hidden shrink-0 flex items-center justify-center">
                                  {row.image ? (
                                    <img
                                      src={row.image}
                                      alt={row.title}
                                      referrerPolicy="no-referrer"
                                      className="w-full h-full object-cover"
                                    />
                                  ) : (
                                    <Film className="w-4 h-4 text-slate-600" />
                                  )}
                                </div>
                                <div className="min-w-0">
                                  <div className="font-semibold text-white truncate max-w-[240px]">
                                    {row.title}
                                  </div>
                                  <div className="text-[11px] text-slate-400 flex items-center gap-2 mt-0.5">
                                    {row.origin === 'custom' && (
                                      <span className="text-emerald-400 font-medium">Custom</span>
                                    )}
                                    {row.origin === 'edited' && (
                                      <span className="text-amber-400 font-medium">Edited</span>
                                    )}
                                    <span className="truncate max-w-[180px] font-mono text-[10px] text-slate-500">
                                      {row.playingurl}
                                    </span>
                                  </div>
                                </div>
                              </div>
                            </td>
                            <td className="py-2.5 px-3 font-mono text-slate-300 tabular-nums">
                              #{row.id}
                            </td>
                            <td className="py-2.5 px-3 text-slate-300 whitespace-nowrap">
                              {row.is_series ? `Series (${row.series_code})` : 'Movie'}
                            </td>
                            <td className="py-2.5 px-3 text-slate-300 whitespace-nowrap">
                              {row.vj}
                            </td>
                            <td className="py-2.5 px-3 text-slate-400 max-w-[150px] truncate">
                              {row.category_name}
                            </td>
                            <td className="py-2.5 px-3 text-right font-mono text-slate-300 tabular-nums whitespace-nowrap">
                              {row.duration} · {row.size}
                            </td>
                            <td className="py-2.5 px-4 text-right whitespace-nowrap">
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() =>
                                    onPreviewMedia({
                                      ...row,
                                      playingurl: `/stream/${row.id}`,
                                      streamurl: `/stream/${row.id}`,
                                    })
                                  }
                                  title="Test Stream"
                                  className="p-1.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200"
                                >
                                  <Play className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setEditingItem({ ...row })}
                                  title="Edit Movie"
                                  className="p-1.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200"
                                >
                                  <Edit3 className="w-3.5 h-3.5" />
                                </button>
                                <button
                                  type="button"
                                  onClick={() => void handleDeleteMovie(row)}
                                  title="Delete / Hide"
                                  className="p-1.5 rounded bg-slate-800 hover:bg-rose-900/70 text-rose-400"
                                >
                                  <Trash2 className="w-3.5 h-3.5" />
                                </button>
                              </div>
                            </td>
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>

                {/* Pagination */}
                <div className="px-4 py-3 border-t border-slate-800 flex items-center justify-between text-xs text-slate-400">
                  <span className="tabular-nums font-mono">
                    Page {moviesPage} of {moviesTotalPages}
                  </span>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={moviesPage <= 1}
                      onClick={() => void loadMovies(moviesPage - 1)}
                      className="px-2.5 py-1.5 rounded border border-slate-800 bg-slate-950 hover:bg-slate-800 disabled:opacity-40 inline-flex items-center gap-1"
                    >
                      <ChevronLeft className="w-3.5 h-3.5" />
                      Prev
                    </button>
                    <button
                      type="button"
                      disabled={moviesPage >= moviesTotalPages}
                      onClick={() => void loadMovies(moviesPage + 1)}
                      className="px-2.5 py-1.5 rounded border border-slate-800 bg-slate-950 hover:bg-slate-800 disabled:opacity-40 inline-flex items-center gap-1"
                    >
                      Next
                      <ChevronRight className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>

              {/* Hidden / Deleted Built-in Items */}
              {deletedRows.length > 0 && (
                <div className="bg-slate-900 border border-slate-800 rounded-xl p-4 space-y-3">
                  <div className="flex items-center justify-between">
                    <h2 className="text-xs font-semibold text-white uppercase tracking-wider">
                      Hidden Built-In Titles ({deletedRows.length})
                    </h2>
                  </div>
                  <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-2.5">
                    {deletedRows.map((d) => (
                      <div
                        key={d.id}
                        className="flex items-center justify-between gap-2 p-2.5 rounded-lg bg-slate-950 border border-slate-800 text-xs"
                      >
                        <div className="min-w-0">
                          <div className="text-slate-200 font-medium truncate">{d.title}</div>
                          <div className="text-[11px] text-slate-500 font-mono">
                            #{d.id} · {d.vj}
                          </div>
                        </div>
                        <button
                          type="button"
                          onClick={() => void handleRestoreMovie(d.id, d.title)}
                          className="px-2.5 py-1 rounded bg-slate-800 hover:bg-emerald-900/60 text-emerald-300 text-[11px] font-medium inline-flex items-center gap-1 shrink-0"
                        >
                          <RotateCcw className="w-3 h-3" />
                          Restore
                        </button>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* SECTION 3: ADD NEW MOVIE / SERIES */}
          {section === 'add' && (
            <div className="space-y-5">
              <div>
                <h1 className="text-xl font-bold text-white">Add New Movie or Series Episode</h1>
                <p className="text-xs text-slate-400 mt-0.5">
                  Publish directly to the catalog using original CDN poster and video links. Duplicate IDs or exact Title + VJ pairs are automatically prevented.
                </p>
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
                <form
                  onSubmit={handleCreateMovie}
                  className="lg:col-span-2 bg-slate-900 border border-slate-800 rounded-xl p-5 space-y-4"
                >
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <div className="sm:col-span-2">
                      <label className="block text-xs font-medium text-slate-300 mb-1.5">
                        Title *
                      </label>
                      <input
                        type="text"
                        required
                        value={newTitle}
                        onChange={(e) => setNewTitle(e.target.value)}
                        placeholder="e.g. Gladiator II"
                        className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-rose-500"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-300 mb-1.5">
                        Custom sha- ID (optional)
                      </label>
                      <input
                        type="text"
                        value={newId}
                        onChange={(e) => setNewId(e.target.value)}
                        placeholder="Auto (sha-...)"
                        className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-sm font-mono text-white focus:outline-none focus:border-rose-500"
                      />
                    </div>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <div>
                      <label className="block text-xs font-medium text-slate-300 mb-1.5">
                        Content Type
                      </label>
                      <select
                        value={newIsSeries ? 'SERIES' : 'MOVIE'}
                        onChange={(e) => {
                          const s = e.target.value === 'SERIES';
                          setNewIsSeries(s);
                          if (s && newCategory === 'Action') setNewCategory('TV Series');
                        }}
                        className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-rose-500"
                      >
                        <option value="MOVIE">Movie (Standalone)</option>
                        <option value="SERIES">TV Series Episode</option>
                      </select>
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-slate-300 mb-1.5">
                        VJ Narrator
                      </label>
                      <input
                        list="vj-presets"
                        value={newVj}
                        onChange={(e) => setNewVj(e.target.value)}
                        className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-rose-500"
                      />
                      <datalist id="vj-presets">
                        {VJ_PRESETS.map((v) => (
                          <option key={v} value={v} />
                        ))}
                      </datalist>
                    </div>

                    <div>
                      <label className="block text-xs font-medium text-slate-300 mb-1.5">
                        Category / Genre
                      </label>
                      <input
                        list="cat-presets"
                        value={newCategory}
                        onChange={(e) => setNewCategory(e.target.value)}
                        className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-rose-500"
                      />
                      <datalist id="cat-presets">
                        {CATEGORY_PRESETS.map((c) => (
                          <option key={c} value={c} />
                        ))}
                      </datalist>
                    </div>
                  </div>

                  {newIsSeries && (
                    <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 p-3.5 rounded-lg bg-slate-950 border border-slate-800">
                      <div className="sm:col-span-2">
                        <label className="block text-xs font-medium text-slate-300 mb-1">
                          Series Group Title
                        </label>
                        <input
                          type="text"
                          value={newSeriesTitle}
                          onChange={(e) => setNewSeriesTitle(e.target.value)}
                          placeholder="Same name groups episodes"
                          className="w-full bg-slate-900 border border-slate-800 rounded-lg px-3 py-1.5 text-xs text-white focus:outline-none focus:border-rose-500"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-medium text-slate-300 mb-1">
                          series_code
                        </label>
                        <input
                          type="text"
                          value={newSeriesCode}
                          onChange={(e) => setNewSeriesCode(e.target.value)}
                          placeholder="e.g. 49866"
                          className="w-full bg-slate-900 border border-slate-800 rounded-lg px-3 py-1.5 text-xs font-mono text-white focus:outline-none focus:border-rose-500"
                        />
                      </div>
                      <div className="grid grid-cols-2 gap-2">
                        <div>
                          <label className="block text-xs font-medium text-slate-300 mb-1">
                            Season
                          </label>
                          <input
                            type="number"
                            min={1}
                            value={newSeason}
                            onChange={(e) => setNewSeason(e.target.value)}
                            className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2 py-1.5 text-xs font-mono text-white focus:outline-none focus:border-rose-500"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-slate-300 mb-1">
                            Ep #
                          </label>
                          <input
                            type="number"
                            min={1}
                            value={newEpisode}
                            onChange={(e) => setNewEpisode(e.target.value)}
                            className="w-full bg-slate-900 border border-slate-800 rounded-lg px-2 py-1.5 text-xs font-mono text-white focus:outline-none focus:border-rose-500"
                          />
                        </div>
                      </div>
                    </div>
                  )}

                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <div>
                      <label className="block text-xs font-medium text-slate-300 mb-1.5">
                        Duration
                      </label>
                      <input
                        type="text"
                        value={newDuration}
                        onChange={(e) => setNewDuration(e.target.value)}
                        className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-sm font-mono text-white focus:outline-none focus:border-rose-500"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-300 mb-1.5">
                        File Size
                      </label>
                      <input
                        type="text"
                        value={newSize}
                        onChange={(e) => setNewSize(e.target.value)}
                        className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-sm font-mono text-white focus:outline-none focus:border-rose-500"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-300 mb-1.5">
                        Quality
                      </label>
                      <input
                        type="text"
                        value={newQuality}
                        onChange={(e) => setNewQuality(e.target.value)}
                        className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-rose-500"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1.5">
                      Poster Image URL (https://...)
                    </label>
                    <input
                      type="url"
                      value={newImage}
                      onChange={(e) => setNewImage(e.target.value)}
                      placeholder="https://apposters.b-cdn.net/..."
                      className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs font-mono text-white focus:outline-none focus:border-rose-500"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1.5">
                      Original Video Stream URL (.mp4 https://...)
                    </label>
                    <input
                      type="url"
                      value={newPlayingUrl}
                      onChange={(e) => setNewPlayingUrl(e.target.value)}
                      placeholder="https://...mp4"
                      className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-xs font-mono text-white focus:outline-none focus:border-rose-500"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1.5">
                      Synopsis / Description
                    </label>
                    <textarea
                      rows={3}
                      value={newDescription}
                      onChange={(e) => setNewDescription(e.target.value)}
                      placeholder="Short storyline description..."
                      className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-sm text-white focus:outline-none focus:border-rose-500"
                    />
                  </div>

                  <div className="flex justify-end pt-1">
                    <button
                      type="submit"
                      disabled={submittingNew}
                      className="px-5 py-2.5 rounded-lg bg-rose-600 hover:bg-rose-500 disabled:opacity-60 text-sm font-semibold text-white inline-flex items-center gap-2"
                    >
                      {submittingNew ? (
                        <LoaderCircle className="w-4 h-4 animate-spin" />
                      ) : (
                        <PlusCircle className="w-4 h-4" />
                      )}
                      <span>Publish to Catalog</span>
                    </button>
                  </div>
                </form>

                {/* Live Poster Preview */}
                <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 space-y-4 h-fit">
                  <div className="text-xs font-semibold uppercase tracking-wider text-slate-400">
                    Card Preview
                  </div>
                  <div className="aspect-[2/3] w-full max-w-[230px] mx-auto rounded-xl bg-slate-950 border border-slate-800 overflow-hidden flex items-center justify-center">
                    {newImage ? (
                      <img
                        src={newImage}
                        alt="Poster preview"
                        referrerPolicy="no-referrer"
                        className="w-full h-full object-cover"
                      />
                    ) : (
                      <div className="text-center p-4 text-slate-600 text-xs">
                        <Film className="w-8 h-8 mx-auto mb-2 opacity-60" />
                        Poster preview appears here
                      </div>
                    )}
                  </div>
                  <div className="space-y-1 text-center">
                    <div className="text-sm font-bold text-white">
                      {newTitle || 'Untitled Release'}
                    </div>
                    <div className="text-xs text-slate-400">
                      {newVj || 'VJ Junior'} · {newCategory || 'Movies'}
                    </div>
                    <div className="text-[11px] font-mono text-slate-500 tabular-nums">
                      {newDuration} · {newSize} · {newQuality}
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* SECTION 4: MOVIE SCRAPER & JSON IMPORTER */}
          {section === 'scraper' && (
            <div className="space-y-5">
              <div>
                <h1 className="text-xl font-bold text-white">Movie Scraper & Feed Importer</h1>
                <p className="text-xs text-slate-400 mt-0.5">
                  Extract movies, posters, and original MP4 links from public movie pages or JSON API feeds. Duplicates already in your catalog are automatically flagged before import.
                </p>
              </div>

              <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 space-y-4">
                <div className="flex items-center gap-2 border-b border-slate-800 pb-3">
                  <button
                    type="button"
                    onClick={() => setScraperMode('url')}
                    className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                      scraperMode === 'url'
                        ? 'bg-rose-600 text-white'
                        : 'bg-slate-950 text-slate-400 hover:text-white border border-slate-800'
                    }`}
                  >
                    Scrape Webpage or JSON URL
                  </button>
                  <button
                    type="button"
                    onClick={() => setScraperMode('json')}
                    className={`px-3.5 py-1.5 rounded-lg text-xs font-semibold transition-colors ${
                      scraperMode === 'json'
                        ? 'bg-rose-600 text-white'
                        : 'bg-slate-950 text-slate-400 hover:text-white border border-slate-800'
                    }`}
                  >
                    Paste JSON Feed
                  </button>
                </div>

                <form onSubmit={handleRunScrape} className="space-y-3">
                  {scraperMode === 'url' ? (
                    <>
                      <div className="grid grid-cols-1 lg:grid-cols-3 gap-3">
                        <div className="lg:col-span-2">
                          <label className="block text-xs font-medium text-slate-300 mb-1.5">
                            Target URL (Movie Webpage or JSON API Endpoint)
                          </label>
                          <input
                            type="url"
                            required
                            value={scrapeUrl}
                            onChange={(e) => setScrapeUrl(e.target.value)}
                            placeholder="https://example.com/movie-page or https://api.example.com/search?q=action"
                            className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3.5 py-2.5 text-xs font-mono text-white focus:outline-none focus:border-rose-500"
                          />
                        </div>
                        <div>
                          <label className="block text-xs font-medium text-slate-300 mb-1.5">
                            One-Time API Key / Bearer Token (optional)
                          </label>
                          <input
                            type="password"
                            value={scrapeAuthHeader}
                            onChange={(e) => setScrapeAuthHeader(e.target.value)}
                            placeholder="Sent for this request only, never saved"
                            className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3.5 py-2.5 text-xs font-mono text-white focus:outline-none focus:border-rose-500"
                          />
                        </div>
                      </div>
                    </>
                  ) : (
                    <div>
                      <div className="flex items-center justify-between mb-1.5">
                        <label className="text-xs font-medium text-slate-300">
                          Paste JSON Array or API Response Object
                        </label>
                        <button
                          type="button"
                          onClick={() => setJsonInput(SAMPLE_JSON_FEED)}
                          className="text-[11px] text-rose-400 hover:text-rose-300 inline-flex items-center gap-1"
                        >
                          <FileJson className="w-3.5 h-3.5" />
                          Load Sample Format
                        </button>
                      </div>
                      <textarea
                        rows={7}
                        required
                        value={jsonInput}
                        onChange={(e) => setJsonInput(e.target.value)}
                        placeholder='{"items": [{"id": 123, "title": "...", "vj": "VJ Junior", "image": "https://...", "playingurl": "https://...mp4"}]}'
                        className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3.5 py-2.5 text-xs font-mono text-white focus:outline-none focus:border-rose-500"
                      />
                    </div>
                  )}

                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={scraping}
                      className="px-4 py-2.5 rounded-lg bg-rose-600 hover:bg-rose-500 disabled:opacity-60 text-xs font-semibold text-white inline-flex items-center gap-2"
                    >
                      {scraping ? (
                        <LoaderCircle className="w-4 h-4 animate-spin" />
                      ) : (
                        <Search className="w-4 h-4" />
                      )}
                      <span>
                        {scraperMode === 'url' ? 'Scan URL & Extract Movies' : 'Parse & Deduplicate JSON'}
                      </span>
                    </button>
                  </div>
                </form>
              </div>

              {/* Scraped Candidates Preview */}
              {scrapeMeta && (
                <div className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden">
                  <div className="px-5 py-3.5 border-b border-slate-800 flex flex-wrap items-center justify-between gap-3">
                    <div className="text-xs text-slate-300 space-x-3 tabular-nums">
                      <span>
                        Found <strong className="text-white font-mono">{scrapeMeta.total}</strong>
                      </span>
                      <span className="text-emerald-400">
                        New: <strong className="font-mono">{scrapeMeta.newCount}</strong>
                      </span>
                      <span className="text-amber-400">
                        Duplicates Flagged:{' '}
                        <strong className="font-mono">{scrapeMeta.duplicateCount}</strong>
                      </span>
                    </div>

                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() =>
                          setCandidates((prev) =>
                            prev.map((c) => ({ ...c, selected: !c.duplicate }))
                          )
                        }
                        className="px-3 py-1.5 rounded-lg border border-slate-700 bg-slate-950 hover:bg-slate-800 text-xs text-slate-200"
                      >
                        Select All New
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setCandidates((prev) => prev.map((c) => ({ ...c, selected: false })))
                        }
                        className="px-3 py-1.5 rounded-lg border border-slate-700 bg-slate-950 hover:bg-slate-800 text-xs text-slate-200"
                      >
                        Clear
                      </button>
                      <button
                        type="button"
                        disabled={importingBatch || selectedCandidateCount === 0}
                        onClick={() => void handleImportSelectedCandidates()}
                        className="px-4 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 disabled:opacity-50 text-xs font-semibold text-white inline-flex items-center gap-1.5"
                      >
                        {importingBatch ? (
                          <LoaderCircle className="w-3.5 h-3.5 animate-spin" />
                        ) : (
                          <Check className="w-3.5 h-3.5" />
                        )}
                        <span>Import Selected ({selectedCandidateCount})</span>
                      </button>
                    </div>
                  </div>

                  {candidates.length === 0 ? (
                    <div className="p-6 text-xs text-slate-400">
                      No extractable items returned from that source.
                    </div>
                  ) : (
                    <div className="divide-y divide-slate-800/80">
                      {candidates.map((cand, idx) => (
                        <div
                          key={`${cand.id}-${idx}`}
                          className={`p-4 flex flex-col lg:flex-row lg:items-center gap-4 ${
                            cand.duplicate ? 'bg-slate-950/60 opacity-70' : ''
                          }`}
                        >
                          <div className="flex items-center gap-3">
                            <input
                              type="checkbox"
                              checked={Boolean(cand.selected)}
                              disabled={cand.duplicate}
                              onChange={(e) => {
                                const checked = e.target.checked;
                                setCandidates((prev) =>
                                  prev.map((item, i) =>
                                    i === idx ? { ...item, selected: checked } : item
                                  )
                                );
                              }}
                              className="w-4 h-4 accent-rose-600 rounded"
                            />
                            <div className="w-10 h-14 rounded bg-slate-950 border border-slate-800 overflow-hidden shrink-0 flex items-center justify-center">
                              {cand.image ? (
                                <img
                                  src={cand.image}
                                  alt={cand.title}
                                  referrerPolicy="no-referrer"
                                  className="w-full h-full object-cover"
                                />
                              ) : (
                                <Film className="w-4 h-4 text-slate-600" />
                              )}
                            </div>
                          </div>

                          <div className="flex-1 grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5 text-xs">
                            <div>
                              <label className="text-[10px] uppercase text-slate-500">Title</label>
                              <input
                                type="text"
                                value={cand.title}
                                onChange={(e) =>
                                  setCandidates((prev) =>
                                    prev.map((item, i) =>
                                      i === idx ? { ...item, title: e.target.value } : item
                                    )
                                  )
                                }
                                className="w-full bg-slate-950 border border-slate-800 rounded px-2.5 py-1.5 text-white"
                              />
                            </div>
                            <div>
                              <label className="text-[10px] uppercase text-slate-500">VJ</label>
                              <input
                                type="text"
                                value={cand.vj}
                                onChange={(e) =>
                                  setCandidates((prev) =>
                                    prev.map((item, i) =>
                                      i === idx ? { ...item, vj: e.target.value } : item
                                    )
                                  )
                                }
                                className="w-full bg-slate-950 border border-slate-800 rounded px-2.5 py-1.5 text-white"
                              />
                            </div>
                            <div>
                              <label className="text-[10px] uppercase text-slate-500">
                                Category
                              </label>
                              <input
                                type="text"
                                value={cand.category_name}
                                onChange={(e) =>
                                  setCandidates((prev) =>
                                    prev.map((item, i) =>
                                      i === idx ? { ...item, category_name: e.target.value } : item
                                    )
                                  )
                                }
                                className="w-full bg-slate-950 border border-slate-800 rounded px-2.5 py-1.5 text-white"
                              />
                            </div>
                            <div>
                              <label className="text-[10px] uppercase text-slate-500">
                                Stream MP4 URL
                              </label>
                              <input
                                type="text"
                                value={cand.playingurl}
                                onChange={(e) =>
                                  setCandidates((prev) =>
                                    prev.map((item, i) =>
                                      i === idx ? { ...item, playingurl: e.target.value } : item
                                    )
                                  )
                                }
                                className="w-full bg-slate-950 border border-slate-800 rounded px-2.5 py-1.5 font-mono text-[11px] text-slate-300"
                              />
                            </div>
                          </div>

                          <div className="lg:w-44 text-xs shrink-0">
                            {cand.duplicate ? (
                              <span className="text-amber-400 font-medium">
                                Duplicate: {cand.duplicateReason}
                              </span>
                            ) : (
                              <span className="text-emerald-400 font-medium">
                                Ready to import ({cand.type})
                              </span>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* SECTION 5: LIVE TV CHANNELS */}
          {section === 'channels' && (
            <div className="space-y-5">
              <div>
                <h1 className="text-xl font-bold text-white">Live TV Channels</h1>
                <p className="text-xs text-slate-400 mt-0.5">
                  Manage 24/7 channels displayed in the Live TV view and served by /api/channels.
                </p>
              </div>

              <form
                onSubmit={handleAddChannel}
                className="bg-slate-900 border border-slate-800 rounded-xl p-5 space-y-4"
              >
                <div className="text-sm font-semibold text-white">Add Live Channel</div>
                <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 text-xs">
                  <input
                    type="text"
                    required
                    value={chName}
                    onChange={(e) => setChName(e.target.value)}
                    placeholder="Channel Name *"
                    className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-white"
                  />
                  <input
                    type="text"
                    value={chCategory}
                    onChange={(e) => setChCategory(e.target.value)}
                    placeholder="Category (e.g. Action 24/7)"
                    className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-white"
                  />
                  <input
                    type="text"
                    value={chShow}
                    onChange={(e) => setChShow(e.target.value)}
                    placeholder="Now Playing Show"
                    className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-white"
                  />
                  <input
                    type="text"
                    value={chVj}
                    onChange={(e) => setChVj(e.target.value)}
                    placeholder="Host / VJ"
                    className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-white"
                  />
                  <input
                    type="text"
                    value={chResolution}
                    onChange={(e) => setChResolution(e.target.value)}
                    placeholder="Resolution (1080p HD)"
                    className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-white"
                  />
                  <input
                    type="text"
                    value={chBitrate}
                    onChange={(e) => setChBitrate(e.target.value)}
                    placeholder="Bitrate (10.5 Mbps)"
                    className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-white font-mono"
                  />
                  <input
                    type="url"
                    value={chThumb}
                    onChange={(e) => setChThumb(e.target.value)}
                    placeholder="Thumbnail Poster URL"
                    className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-white font-mono"
                  />
                  <input
                    type="url"
                    required
                    value={chStream}
                    onChange={(e) => setChStream(e.target.value)}
                    placeholder="Stream MP4 URL *"
                    className="bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-white font-mono"
                  />
                </div>
                <div className="flex justify-end">
                  <button
                    type="submit"
                    disabled={savingChannel}
                    className="px-4 py-2 rounded-lg bg-rose-600 hover:bg-rose-500 disabled:opacity-60 text-xs font-semibold text-white inline-flex items-center gap-1.5"
                  >
                    <Tv className="w-3.5 h-3.5" />
                    Add Channel
                  </button>
                </div>
              </form>

              <div className="bg-slate-900 border border-slate-800 rounded-xl divide-y divide-slate-800">
                {loadingChannels ? (
                  <div className="p-6 text-xs text-slate-400">Loading channels...</div>
                ) : channels.length === 0 ? (
                  <div className="p-6 text-xs text-slate-400">No active live channels.</div>
                ) : (
                  channels.map((ch) => (
                    <div
                      key={ch.id}
                      className="p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4"
                    >
                      <div className="flex items-center gap-3 min-w-0">
                        <div className="w-16 h-11 rounded bg-slate-950 border border-slate-800 overflow-hidden shrink-0 flex items-center justify-center">
                          {ch.thumbnail ? (
                            <img
                              src={ch.thumbnail}
                              alt={ch.name}
                              referrerPolicy="no-referrer"
                              className="w-full h-full object-cover"
                            />
                          ) : (
                            <Radio className="w-4 h-4 text-slate-600" />
                          )}
                        </div>
                        <div className="min-w-0">
                          <div className="text-sm font-semibold text-white truncate">
                            {ch.name}{' '}
                            <span className="font-mono text-xs text-slate-500">({ch.id})</span>
                          </div>
                          <div className="text-xs text-slate-400 truncate">
                            {ch.currentShow} · {ch.vj} · {ch.resolution} · {ch.bitrate}
                          </div>
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleDeleteChannel(ch.id, ch.name)}
                        className="px-3 py-1.5 rounded-lg border border-slate-800 bg-slate-950 hover:bg-rose-950/60 text-xs text-rose-400 inline-flex items-center gap-1.5 self-start sm:self-center shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                        Remove
                      </button>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          {/* SECTION 6: SECURITY & BACKUPS */}
          {section === 'security' && (
            <div className="space-y-5">
              <div>
                <h1 className="text-xl font-bold text-white">Security & Catalog Backups</h1>
                <p className="text-xs text-slate-400 mt-0.5">
                  Export full JSON backups, rotate your admin password, or restore the catalog baseline.
                </p>
              </div>

              <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
                <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 space-y-4">
                  <div className="text-sm font-semibold text-white">Change Admin Password</div>
                  {overview?.authMode === 'env' ? (
                    <p className="text-xs text-slate-400 leading-relaxed">
                      Admin authentication is currently controlled by the{' '}
                      <code className="text-slate-200">ADMIN_PASSWORD</code> environment secret. Update it in your environment configuration to rotate credentials.
                    </p>
                  ) : (
                    <form onSubmit={handleChangePassword} className="space-y-3 text-xs">
                      <div>
                        <label className="block text-slate-300 mb-1">Current Password</label>
                        <input
                          type="password"
                          required
                          value={curPw}
                          onChange={(e) => setCurPw(e.target.value)}
                          className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-white"
                        />
                      </div>
                      <div>
                        <label className="block text-slate-300 mb-1">New Password</label>
                        <input
                          type="password"
                          required
                          value={nextPw}
                          onChange={(e) => setNextPw(e.target.value)}
                          className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-white"
                        />
                      </div>
                      <div>
                        <label className="block text-slate-300 mb-1">Confirm New Password</label>
                        <input
                          type="password"
                          required
                          value={confirmNextPw}
                          onChange={(e) => setConfirmNextPw(e.target.value)}
                          className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-white"
                        />
                      </div>
                      <button
                        type="submit"
                        disabled={changingPw}
                        className="px-4 py-2 rounded-lg bg-rose-600 hover:bg-rose-500 text-white font-semibold"
                      >
                        {changingPw ? 'Updating...' : 'Update Password'}
                      </button>
                    </form>
                  )}
                </div>

                <div className="bg-slate-900 border border-slate-800 rounded-xl p-5 space-y-5">
                  <div>
                    <div className="text-sm font-semibold text-white">Full JSON Export</div>
                    <p className="text-xs text-slate-400 mt-1">
                      Download all movies, TV series items, posters, stream URLs, and Live TV channels as one backup file.
                    </p>
                    <button
                      type="button"
                      onClick={handleExportCatalog}
                      className="mt-3 px-4 py-2 rounded-lg border border-slate-700 bg-slate-950 hover:bg-slate-800 text-xs font-medium text-white inline-flex items-center gap-1.5"
                    >
                      <Download className="w-3.5 h-3.5" />
                      Download Catalog JSON
                    </button>
                  </div>

                  <div className="pt-4 border-t border-slate-800 space-y-3">
                    <div className="text-sm font-semibold text-rose-400">
                      Reset Custom Additions & Overrides
                    </div>
                    <p className="text-xs text-slate-400">
                      Clears admin-added movies, edits, and deleted item flags while preserving your admin password.
                    </p>
                    <label className="flex items-center gap-2 text-xs text-slate-300">
                      <input
                        type="checkbox"
                        checked={confirmReset}
                        onChange={(e) => setConfirmReset(e.target.checked)}
                        className="accent-rose-600"
                      />
                      Confirm clearing all custom catalog changes
                    </label>
                    <button
                      type="button"
                      disabled={!confirmReset || resettingCatalog}
                      onClick={() => void handleResetOverrides()}
                      className="px-4 py-2 rounded-lg bg-rose-950 hover:bg-rose-900 disabled:opacity-40 border border-rose-800 text-xs font-semibold text-rose-200"
                    >
                      {resettingCatalog ? 'Resetting...' : 'Reset Catalog Overrides'}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          )}
        </main>
      </div>

      {/* Edit Movie Modal */}
      {editingItem && (
        <div className="fixed inset-0 z-50 bg-black/75 backdrop-blur-sm flex items-center justify-center p-4">
          <form
            onSubmit={handleSaveEdit}
            className="w-full max-w-2xl bg-slate-900 border border-slate-800 rounded-xl overflow-hidden max-h-[90vh] flex flex-col"
          >
            <div className="px-5 py-4 border-b border-slate-800 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Layers className="w-4 h-4 text-rose-400" />
                <span className="text-sm font-bold text-white">
                  Edit Media #{editingItem.id}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setEditingItem(null)}
                className="text-slate-400 hover:text-white"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-3.5 text-xs">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-300 mb-1">Title</label>
                  <input
                    type="text"
                    required
                    value={editingItem.title}
                    onChange={(e) => setEditingItem({ ...editingItem, title: e.target.value })}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-white"
                  />
                </div>
                <div>
                  <label className="block text-slate-300 mb-1">VJ Narrator</label>
                  <input
                    type="text"
                    value={editingItem.vj}
                    onChange={(e) => setEditingItem({ ...editingItem, vj: e.target.value })}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-white"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                <div>
                  <label className="block text-slate-300 mb-1">Category</label>
                  <input
                    type="text"
                    value={editingItem.category_name}
                    onChange={(e) =>
                      setEditingItem({ ...editingItem, category_name: e.target.value })
                    }
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-white"
                  />
                </div>
                <div>
                  <label className="block text-slate-300 mb-1">Duration</label>
                  <input
                    type="text"
                    value={editingItem.duration}
                    onChange={(e) => setEditingItem({ ...editingItem, duration: e.target.value })}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-white font-mono"
                  />
                </div>
                <div>
                  <label className="block text-slate-300 mb-1">Size</label>
                  <input
                    type="text"
                    value={editingItem.size}
                    onChange={(e) => setEditingItem({ ...editingItem, size: e.target.value })}
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-white font-mono"
                  />
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-slate-300 mb-1">Type</label>
                  <select
                    value={editingItem.is_series ? 'SERIES' : 'MOVIE'}
                    onChange={(e) =>
                      setEditingItem({
                        ...editingItem,
                        is_series: e.target.value === 'SERIES',
                        type: e.target.value === 'SERIES' ? 'SERIES' : 'MOVIE',
                      })
                    }
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-white"
                  >
                    <option value="MOVIE">Movie</option>
                    <option value="SERIES">TV Series</option>
                  </select>
                </div>
                <div>
                  <label className="block text-slate-300 mb-1">series_code</label>
                  <input
                    type="text"
                    value={editingItem.series_code}
                    onChange={(e) =>
                      setEditingItem({ ...editingItem, series_code: e.target.value })
                    }
                    className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-white font-mono"
                  />
                </div>
              </div>

              <div>
                <label className="block text-slate-300 mb-1">Poster URL</label>
                <input
                  type="url"
                  value={editingItem.image}
                  onChange={(e) => setEditingItem({ ...editingItem, image: e.target.value })}
                  className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-white font-mono"
                />
              </div>

              <div>
                <label className="block text-slate-300 mb-1">Stream Video URL (.mp4)</label>
                <input
                  type="url"
                  value={editingItem.playingurl}
                  onChange={(e) =>
                    setEditingItem({ ...editingItem, playingurl: e.target.value })
                  }
                  className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-white font-mono"
                />
              </div>

              <div>
                <label className="block text-slate-300 mb-1">Description</label>
                <textarea
                  rows={3}
                  value={editingItem.description}
                  onChange={(e) =>
                    setEditingItem({ ...editingItem, description: e.target.value })
                  }
                  className="w-full bg-slate-950 border border-slate-800 rounded-lg px-3 py-2 text-white"
                />
              </div>
            </div>

            <div className="px-5 py-3.5 border-t border-slate-800 flex items-center justify-end gap-2">
              <button
                type="button"
                onClick={() => setEditingItem(null)}
                className="px-4 py-2 rounded-lg border border-slate-700 bg-slate-950 text-xs font-medium text-slate-300"
              >
                Cancel
              </button>
              <button
                type="submit"
                disabled={savingEdit}
                className="px-4 py-2 rounded-lg bg-rose-600 hover:bg-rose-500 text-xs font-semibold text-white"
              >
                {savingEdit ? 'Saving...' : 'Save Changes'}
              </button>
            </div>
          </form>
        </div>
      )}
    </div>
  );
}
