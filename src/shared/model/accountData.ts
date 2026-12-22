import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { api, TransientRequestError, DEFAULT_ACCOUNT_FEATURES, type ResolvedAccountFeatures } from "../api/api";
import type { AccountHistoryItem, AccountIdentity, AccountInteractions, User } from "../api/types";
import { AUTH_EXPIRED_MESSAGE, captureAuthFailure, observeAuthFailures } from "../api/authFailure";
import { accountKey, mergeRebasedAccounts } from "../storage/accountRebase";
import { favoriteChanges, historyRemovals, syncedFavorites, type FavoriteChanges } from "../storage/libraryChanges";
import type { WatchProgress } from "./store";
import { autoLineEnabled, pickLine, waitForPendingLinePick } from "../network/autoLine";
import { recordFavoriteAdded, removeFavoriteOrderEntry, STORAGE_KEYS } from "../storage/storage";
import { clearUserFavoriteSnapshots } from "./favoriteDetailCache";
import { formatI18nList, N_, tr } from "../i18n";
import { MAX_LAN_HISTORY_ITEMS, mergeSourceLibraryBucket } from "../lan/merge";
import type { LanSourceLibraryBucket } from "../lan/types";

export type SaveGuestOptions = { quiet?: boolean; flush?: boolean };

export type PeerLibraryMergeInput = {
  favoritesKnown?: boolean;
  favs?: readonly number[];
  postFavs?: readonly number[];
  history?: readonly WatchProgress[];
};

export type MergePeerLibraryOptions = {
  targetSourceId?: string | null;
  expectedAccountScope?: string;
};

export type PeerLibraryMergeResult = {
  addedFavs: number;
  addedPostFavs: number;
  updatedHistory: number;
};

export type MultiSourceMergeResult = PeerLibraryMergeResult & {
  sourcesMerged: number;
};

export type SourceLibrarySnapshot = {
  favs: number[];
  postFavs: number[];
  history: WatchProgress[];
  favEpCounts: Record<number, number>;
  isAccountBucket: boolean;
  userId: number | null;
};

/** External watch-history store so 5s playback ticks never fan out to monolithic useStore() consumers. */
let historySnapshot: WatchProgress[] = [];
let historyStoreActive = false;
const historyListeners = new Set<() => void>();
const noopHistorySubscribe = () => () => {};
const subscribeHistory = (listener: () => void) => {
  historyListeners.add(listener);
  return () => { historyListeners.delete(listener); };
};
export function getHistorySnapshot(): WatchProgress[] {
  return historySnapshot;
}
export function hasHistoryStore(): boolean {
  return historyStoreActive;
}
function publishHistorySnapshot(next: WatchProgress[], notify = true) {
  historyStoreActive = true;
  if (historySnapshot === next) return;
  historySnapshot = next;
  if (notify) historyListeners.forEach((listener) => listener());
}
export function useHistory(enabled = true): WatchProgress[] {
  return useSyncExternalStore(enabled ? subscribeHistory : noopHistorySubscribe, getHistorySnapshot);
}

type Kind = "video" | "post";
export type GuestData = {
  likes: number[]; favs: number[]; follows: number[]; history: WatchProgress[];
  postLikes?: number[]; postFavs?: number[];
  likeEpisodes?: { video_id: number; ep: number }[];
  localHistory?: number[];
  favEpCounts?: Record<number, number>;
};

/** Share one library-only boundary without losing guest post or episode interactions. */
export function pickGuestData(data: GuestData): GuestData {
  return { likes: data.likes, favs: data.favs, follows: data.follows, history: data.history,
    postLikes: data.postLikes, postFavs: data.postFavs, likeEpisodes: data.likeEpisodes,
    localHistory: data.localHistory, favEpCounts: data.favEpCounts };
}
export type AccountData = GuestData & {
  postLikes: number[]; postFavs: number[];
  likeEpisodes?: { video_id: number; ep: number }[];
  favoriteChanges?: FavoriteChanges;
  postFavoriteChanges?: FavoriteChanges;
  historyRemovedAt?: Record<number, number>;
  dirtyHistory: Record<number, { ep: number; at: number }>;
  localHistory: number[];
};
type SyncState = { busy: boolean; error: string; authError: boolean; lastSynced: number; favoritesKnown: boolean };
const ACCOUNT_KEY = "hghubx_accounts_v1";
const PENDING_LINE = N_("account.awaitingTrustedLine");
const SOURCE_LIBRARY_KEY = STORAGE_KEYS.sourceLibrary;
const empty = (): AccountData => ({ likes: [], favs: [], follows: [], history: [], postLikes: [], postFavs: [], dirtyHistory: {}, localHistory: [] });
const hasGuestData = (data: GuestData): boolean =>
  data.likes.length > 0 || data.favs.length > 0 || data.follows.length > 0 || data.history.length > 0
  || (data.postLikes?.length ?? 0) > 0 || (data.postFavs?.length ?? 0) > 0;
const hasRawGuestData = (raw: unknown): boolean => {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
  const data = raw as Record<string, unknown>;
  return (Array.isArray(data.likes) && data.likes.length > 0)
    || (Array.isArray(data.favs) && data.favs.length > 0)
    || (Array.isArray(data.follows) && data.follows.length > 0)
    || (Array.isArray(data.history) && data.history.length > 0)
    || (Array.isArray(data.postLikes) && data.postLikes.length > 0)
    || (Array.isArray(data.postFavs) && data.postFavs.length > 0);
};
const guestKeyFor = (sourceId: string | null): string => (sourceId ? `guest:${sourceId}` : "guest");
const ids = (value: unknown): number[] => Array.isArray(value)
  ? [...new Set(value.filter((id): id is number => Number.isSafeInteger(id) && id > 0))] : [];
const validProgress = (value: unknown): value is WatchProgress => {
  const row = value as WatchProgress | null;
  return !!row && Number.isSafeInteger(row.id) && row.id > 0 && Number.isFinite(row.at)
    && Number.isSafeInteger(row.ep) && row.ep > 0 && Number.isFinite(row.t) && row.t >= 0 && Number.isFinite(row.dur) && row.dur >= 0;
};
function sanitizeEpCounts(raw: Record<number, number> | undefined, favIds: number[]): Record<number, number> | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const favSet = new Set(favIds);
  const entries = Object.entries(raw).filter(([id, count]) => {
    const numId = Number(id);
    return favSet.has(numId) && Number.isSafeInteger(count) && count > 0;
  });
  return entries.length ? Object.fromEntries(entries) : undefined;
}
function sanitize(value: Partial<AccountData> | null | undefined): AccountData {
  const data = { ...empty(), ...value };
  const favs = ids(data.favs);
  // Account snapshots must never retain unrelated application preferences.
  return { likes: ids(data.likes), favs, follows: ids(data.follows), postLikes: ids(data.postLikes), postFavs: ids(data.postFavs),
    history: Array.isArray(data.history) ? data.history.filter(validProgress) : [], localHistory: ids(data.localHistory),
    likeEpisodes: Array.isArray(data.likeEpisodes) ? data.likeEpisodes.filter(row => Number.isSafeInteger(row?.video_id) && row.video_id > 0 && Number.isSafeInteger(row.ep) && row.ep > 0) : undefined,
    favoriteChanges: favoriteChanges(data.favoriteChanges), postFavoriteChanges: favoriteChanges(data.postFavoriteChanges),
    historyRemovedAt: historyRemovals(data.historyRemovedAt),
    favEpCounts: sanitizeEpCounts(data.favEpCounts, favs),
    dirtyHistory: Object.fromEntries(Object.entries(data.dirtyHistory || {}).filter(([id, row]) => Number.isSafeInteger(Number(id)) && Number(id) > 0 && Number.isSafeInteger(row?.ep) && row.ep > 0 && Number.isFinite(row.at))),
  };
}
const selected = (list: number[], id: number, on: boolean) => on ? [id, ...list.filter(x => x !== id)] : list.filter(x => x !== id);
const message = (error: unknown) => error instanceof Error ? error.message : tr("shared.accountSyncFailedPleaseRetry");
const isSourceUnsupported = (error: unknown) => {
  if ((error as { code?: string } | null)?.code === "SRC_UNSUPPORTED") return true;
  const msg = typeof error === "string" ? error : message(error);
  return /\bSRC_UNSUPPORTED\b/.test(msg) || /当前视频源未实现该方法/.test(msg);
};
const FOCUS_REFRESH_DEBOUNCE_MS = 300;
const AUTO_REFRESH_COOLDOWN_MS = 5_000;
const HISTORY_PERSIST_DEBOUNCE_MS = 10_000;
const MAX_LOCAL_HISTORY = 1000;

const idSetCache = new WeakMap<readonly number[], ReadonlySet<number>>();
function idSetOf(list: readonly number[]): ReadonlySet<number> {
  let set = idSetCache.get(list);
  if (!set) {
    set = new Set(list);
    idSetCache.set(list, set);
  }
  return set;
}
const likeEpSetCache = new WeakMap<readonly { video_id: number; ep: number }[], ReadonlySet<string>>();
function likeEpSetOf(list: readonly { video_id: number; ep: number }[]): ReadonlySet<string> {
  let set = likeEpSetCache.get(list);
  if (!set) {
    const next = new Set<string>();
    for (const row of list) next.add(`${row.video_id}:${row.ep}`);
    likeEpSetCache.set(list, next);
    set = next;
  }
  return set;
}
const CREDENTIAL_KEY = "hghubx_credential_v1";
type SavedCredential = { username: string; password: string; userId: number; origin: string; fields?: Record<string, string> };
type CredentialStoreV2 = { version: 2; bySource: Record<string, SavedCredential>; legacy?: SavedCredential };
const normalizeCredentialOrigin = (origin: string): string => origin.trim().replace(/\/+$/, "").toLowerCase();
const sanitizeCredential = (raw: unknown): SavedCredential | null => {
  if (!raw || typeof raw !== "object") return null;
  const item = raw as Partial<SavedCredential>;
  if (typeof item.userId !== "number" || !Number.isSafeInteger(item.userId) || item.userId <= 0
    || typeof item.origin !== "string" || !item.origin
    || typeof item.username !== "string" || !item.username
    || typeof item.password !== "string" || !item.password) {
    return null;
  }
  let fields: Record<string, string> | undefined;
  if (item.fields && typeof item.fields === "object" && !Array.isArray(item.fields)) {
    const clean = Object.fromEntries(
      Object.entries(item.fields).filter((entry): entry is [string, string] => typeof entry[0] === "string" && typeof entry[1] === "string"),
    );
    if (Object.keys(clean).length > 0) fields = clean;
  }
  return fields
    ? { username: item.username, password: item.password, userId: item.userId, origin: item.origin, fields }
    : { username: item.username, password: item.password, userId: item.userId, origin: item.origin };
};
const readCredentialStore = (): CredentialStoreV2 => {
  try {
    const parsed = JSON.parse(localStorage.getItem(CREDENTIAL_KEY) || "null") as Record<string, unknown> | null;
    if (!parsed || typeof parsed !== "object") return { version: 2, bySource: {} };
    if (parsed.version === 2) {
      const bySource: Record<string, SavedCredential> = {};
      if (parsed.bySource && typeof parsed.bySource === "object" && !Array.isArray(parsed.bySource)) {
        for (const [rawId, rawEntry] of Object.entries(parsed.bySource as Record<string, unknown>)) {
          const sid = rawId.trim();
          if (!sid) continue;
          const clean = sanitizeCredential(rawEntry);
          if (clean) bySource[sid] = clean;
        }
      }
      const legacy = sanitizeCredential(parsed.legacy);
      return legacy ? { version: 2, bySource, legacy } : { version: 2, bySource };
    }
    const legacy = sanitizeCredential(parsed);
    return legacy ? { version: 2, bySource: {}, legacy } : { version: 2, bySource: {} };
  } catch {
    return { version: 2, bySource: {} };
  }
};
/** 仅用于当前视频源账号 401 后的静默重登；不进入日志、IPC 返回值或同步错误文案。 */
const readCredential = (userId: number, sourceId?: string | null, expectedOrigin?: string): SavedCredential | null => {
  try {
    const store = readCredentialStore();
    const sid = sourceId?.trim() || "";
    if (sid && Object.prototype.hasOwnProperty.call(store.bySource, sid)) {
      const entry = store.bySource[sid];
      return entry.userId === userId ? entry : null;
    }
    const legacy = store.legacy;
    if (!legacy || legacy.userId !== userId) return null;
    const normalizedExpected = expectedOrigin ? normalizeCredentialOrigin(expectedOrigin) : "";
    if (normalizedExpected && normalizeCredentialOrigin(legacy.origin) !== normalizedExpected) return null;
    return legacy;
  } catch { return null; }
};
export const saveCredential = (
  username: string,
  password: string,
  userId: number,
  origin: string,
  fields?: Record<string, string>,
  sourceId?: string | null,
) => {
  try {
    const payload = sanitizeCredential(
      fields && Object.keys(fields).length > 0
        ? { username, password, userId, origin, fields }
        : { username, password, userId, origin },
    );
    if (!payload) return;
    const store = readCredentialStore();
    const sid = sourceId?.trim() || "";
    if (sid) {
      store.bySource[sid] = payload;
      const normalizedOrigin = normalizeCredentialOrigin(origin);
      if (store.legacy && normalizedOrigin && normalizeCredentialOrigin(store.legacy.origin) === normalizedOrigin) {
        delete store.legacy;
      }
      localStorage.setItem(CREDENTIAL_KEY, JSON.stringify(store));
    } else if (Object.keys(store.bySource).length === 0) {
      localStorage.setItem(CREDENTIAL_KEY, JSON.stringify(payload));
    } else {
      store.legacy = payload;
      localStorage.setItem(CREDENTIAL_KEY, JSON.stringify(store));
    }
  } catch { /* 存储不可用时静默重登降级为手动 */ }
};
export const clearCredential = (sourceId?: string | null, origin?: string | readonly string[]) => {
  try {
    const sid = sourceId?.trim() || "";
    if (!sid) {
      localStorage.removeItem(CREDENTIAL_KEY);
      return;
    }
    const store = readCredentialStore();
    delete store.bySource[sid];
    const expectedOrigins = (Array.isArray(origin) ? origin : typeof origin === "string" ? [origin] : [])
      .map(normalizeCredentialOrigin)
      .filter(Boolean);
    if (
      store.legacy &&
      expectedOrigins.length > 0 &&
      expectedOrigins.includes(normalizeCredentialOrigin(store.legacy.origin))
    ) {
      delete store.legacy;
    }
    if (Object.keys(store.bySource).length === 0 && !store.legacy) {
      localStorage.removeItem(CREDENTIAL_KEY);
    } else {
      localStorage.setItem(CREDENTIAL_KEY, JSON.stringify(store));
    }
  } catch { /* ignore */ }
};
function applyInteractions(data: AccountData, incoming?: AccountInteractions, origin = ""): AccountData {
  if (!incoming) return data;
  const next = { ...data };
  for (const [local, remote] of [["likes", "like_video_ids"], ["favs", "favorite_video_ids"], ["follows", "follow_user_ids"], ["postLikes", "like_post_ids"], ["postFavs", "favorite_post_ids"]] as const) {
    if (!Array.isArray(incoming[remote])) continue;
    const values = ids(incoming[remote]);
    if (local === "favs" || local === "postFavs") {
      const field = local === "favs" ? "favoriteChanges" : "postFavoriteChanges";
      const synced = syncedFavorites(values, next[field], origin);
      next[local] = synced.ids;
      next[field] = synced.changes;
    } else next[local] = values;
  }
  if (Array.isArray(incoming.favorite_video_ids)) next.favEpCounts = sanitizeEpCounts(next.favEpCounts, next.favs);
  if (Array.isArray(incoming.like_video_episodes)) next.likeEpisodes = sanitize({ likeEpisodes: incoming.like_video_episodes }).likeEpisodes;
  return next;
}

/** Separate guest/account caches. Async responses may commit only to their initiating session. */
export function useAccountData(initialGuest: GuestData, saveGuest: (data: GuestData, options?: SaveGuestOptions) => void) {
  const [drawTick, redraw] = useState(0);
  const snapshotRevision = useRef(0);
  const render = () => { snapshotRevision.current++; redraw(n => n + 1); };
  const mounted = useRef(true);
  const saveGuestRef = useRef(saveGuest); saveGuestRef.current = saveGuest;
  const state = useRef<{ user: User | null; origin: string; sourceId: string | null; key: string; generation: number; authExpired: boolean; awaitingTrust: boolean; data: AccountData; sync: SyncState } | null>(null);
  const accounts = useRef<Record<string, AccountData>>({});
  const rawAccounts = useRef<Record<string, unknown>>({});
  const aliases = useRef<Record<string, string>>({});
  const owners = useRef<Record<string,string>>({});
  const sourceBuckets = useRef<Record<string, AccountData>>({});
  const rawSourceBuckets = useRef<Record<string, unknown>>({});
  const legacyClaimedBy = useRef<string | null>(null);
  const guestSourceId = useRef<string | null>(null);
  const guest = useRef(sanitize(initialGuest));
  if (!state.current) {
    try {
      const savedAccountRaw = localStorage.getItem(ACCOUNT_KEY);
      if (savedAccountRaw) {
        const saved = JSON.parse(savedAccountRaw) as { version?: unknown; accounts?: unknown; aliases?: Record<string,string>; owners?: Record<string,string> } | null;
        if (saved?.version === 1 && saved.accounts && typeof saved.accounts === "object" && !Array.isArray(saved.accounts)) {
          rawAccounts.current = { ...(saved.accounts as Record<string, unknown>) };

          aliases.current = Object.fromEntries(Object.entries(saved.aliases ?? {}).filter(([, target]) => typeof target === "string" && Object.prototype.hasOwnProperty.call(rawAccounts.current, target)));
          owners.current = Object.fromEntries(Object.entries(saved.owners ?? {}).filter(([, owner]) => typeof owner === "string"));
        }
      }
    } catch { /* A damaged account cache must not erase legacy guest records. */ }
    try {
      const savedSourceRaw = localStorage.getItem(SOURCE_LIBRARY_KEY);
      if (savedSourceRaw) {
        const savedSources = JSON.parse(savedSourceRaw) as { version?: unknown; buckets?: unknown; legacyClaimedBy?: unknown } | null;
        if (savedSources?.version === 1 && savedSources.buckets && typeof savedSources.buckets === "object" && !Array.isArray(savedSources.buckets)) {
          rawSourceBuckets.current = { ...(savedSources.buckets as Record<string, unknown>) };
          if (typeof savedSources.legacyClaimedBy === "string" && savedSources.legacyClaimedBy.trim()) {
            legacyClaimedBy.current = savedSources.legacyClaimedBy.trim();
          }
        }
      }
    } catch { /* A damaged per-source cache must not block startup or erase legacy data. */ }
    state.current = { user: null, origin: "", sourceId: null, key: "guest", generation: 0, authExpired: false, awaitingTrust: false, data: guest.current, sync: { busy: false, error: "", authError: false, lastSynced: 0, favoritesKnown: false } };
    publishHistorySnapshot(guest.current.history, false);
  }
  // Older builds keyed account data by origin and user. Keep that bucket for its first source.
  const bucketKey = (sourceId: string | null, origin: string, userId: number, mode: "claim" | "read" = "claim") => {
    const legacy = JSON.stringify([origin, userId]);
    if (!sourceId) return legacy;
    const owner = owners.current[legacy];
    if (owner !== sourceId && (owner || mode === "read")) return JSON.stringify([sourceId, origin, userId]);
    if (mode === "claim") owners.current[legacy] = sourceId;
    return legacy;
  };
  const getAccountBucket = (key: string): AccountData | undefined => {
    key = accountKey(aliases.current, key);
    if (Object.prototype.hasOwnProperty.call(accounts.current, key)) {
      return accounts.current[key];
    }
    if (Object.prototype.hasOwnProperty.call(rawAccounts.current, key)) {
      const sanitized = sanitize(rawAccounts.current[key] as Partial<AccountData> | null | undefined);
      delete rawAccounts.current[key];
      accounts.current[key] = sanitized;
      return sanitized;
    }
    return undefined;
  };
  const setAccountBucket = (key: string, data: AccountData) => {
    key = accountKey(aliases.current, key);
    delete rawAccounts.current[key];
    accounts.current[key] = data;
  };
  const persistAccountsStore = () => {
    const combined: Record<string, unknown> = { ...rawAccounts.current, ...accounts.current };
    localStorage.setItem(ACCOUNT_KEY, JSON.stringify({ version: 1, accounts: combined, aliases: aliases.current, owners: owners.current }));
  };
  const getSourceBucket = (sourceId: string): AccountData | undefined => {
    if (Object.prototype.hasOwnProperty.call(sourceBuckets.current, sourceId)) {
      return sourceBuckets.current[sourceId];
    }
    if (Object.prototype.hasOwnProperty.call(rawSourceBuckets.current, sourceId)) {
      const sanitized = sanitize(rawSourceBuckets.current[sourceId] as Partial<AccountData> | null | undefined);
      delete rawSourceBuckets.current[sourceId];
      sourceBuckets.current[sourceId] = sanitized;
      return sanitized;
    }
    return undefined;
  };
  const setSourceBucket = (sourceId: string, data: AccountData) => {
    delete rawSourceBuckets.current[sourceId];
    sourceBuckets.current[sourceId] = data;
  };
  const saveSourceBuckets = () => {
    const buckets: Record<string, unknown> = {};
    for (const [id, raw] of Object.entries(rawSourceBuckets.current)) {
      if (Object.prototype.hasOwnProperty.call(sourceBuckets.current, id)) continue;
      if (hasRawGuestData(raw)) buckets[id] = raw;
    }
    for (const [id, bucket] of Object.entries(sourceBuckets.current)) {
      if (hasGuestData(bucket)) buckets[id] = pickGuestData(bucket);
    }
    localStorage.setItem(
      SOURCE_LIBRARY_KEY,
      JSON.stringify({
        version: 1,
        ...(legacyClaimedBy.current ? { legacyClaimedBy: legacyClaimedBy.current } : {}),
        buckets,
      }),
    );
  };
  const resolveGuestData = (sourceId: string | null): AccountData => {
    if (!sourceId) return guest.current;
    const existing = getSourceBucket(sourceId);
    if (existing) return existing;
    if (!legacyClaimedBy.current && hasGuestData(guest.current)) {
      const claimed = sanitize(guest.current);
      setSourceBucket(sourceId, claimed);
      legacyClaimedBy.current = sourceId;
      try { saveSourceBuckets(); } catch { /* Keep in-memory bucket; legacy guest remains untouched. */ }
      return claimed;
    }
    const fresh = empty();
    setSourceBucket(sourceId, fresh);
    return fresh;
  };
  const pending = useRef(new Map<string, Promise<void>>());
  const mutation = useRef(0);
  const historyMutation = useRef(0);
  const clearVersion = useRef(0);
  const storageError = useRef("");
  const needsResync = useRef(false);
  const synchronizing = useRef<{ generation: number; promise: Promise<void> } | null>(null);
  const upload = useRef<{ generation: number; promise: Promise<void> } | null>(null);
  const uploadsAwaitingAuth = useRef<number | null>(null);
  const sentHistory = useRef(new Map<number, number>());
  const clearing = useRef<number | null>(null);
  const flushTimer = useRef<number | undefined>(undefined);
  const syncTimer = useRef<number | undefined>(undefined);
  const refreshTimer = useRef<number | undefined>(undefined);
  const persistTimer = useRef<number | undefined>(undefined);
  const persistDirty = useRef(false);
  const accountEnabled = useRef(true);
  const accountFeatures = useRef<ResolvedAccountFeatures>(DEFAULT_ACCOUNT_FEATURES);
  const silentReloginEnabled = useRef(true);
  const accountUnsupported = useRef(false);
  const historyRecordUnsupported = useRef(false);
  const historyReadUnsupported = useRef(false);
  const lastAutoSyncAt = useRef(0);
  const isCurrent = (generation: number) => mounted.current && state.current!.generation === generation;
  const canSync = (generation: number) => isCurrent(generation) && accountEnabled.current && !accountUnsupported.current && !state.current!.authExpired && !state.current!.awaitingTrust;
  useLayoutEffect(() => observeAuthFailures(args => {
    const { user, origin, generation } = state.current!;
    if (!user || !origin) return;
    if (state.current!.awaitingTrust) return () => false;
    if ((args?.expectedSourceId != null && args.expectedSourceId !== state.current!.sourceId)
      || (args?.expectedUserId != null && args.expectedUserId !== user.id)
      || (args?.expectedOrigin != null && args.expectedOrigin !== origin)) return () => false;
    return () => {
      if (!isCurrent(generation)) return false;
      const s = state.current!;
      if (s.authExpired) return true;
      // Keep the account identity and its library visible. Expiry is NOT logout:
      // never clear guest/account storage or move records between the two scopes.
      clearCredential(s.sourceId, s.origin);
      s.authExpired = true;
      s.sync = { ...s.sync, busy: false, authError: true, error: AUTH_EXPIRED_MESSAGE };
      window.clearTimeout(flushTimer.current); flushTimer.current = undefined;
      window.clearTimeout(syncTimer.current);
      pending.current.clear(); needsResync.current = false;
      render();
      return true;
    };
  }), []);
  const identity = (): AccountIdentity => {
    const s = state.current!;
    if (s.authExpired) throw new Error(tr(AUTH_EXPIRED_MESSAGE));
    if (s.awaitingTrust) throw new Error(PENDING_LINE);
    if (!s.user || !s.origin) throw new Error(tr("shared.pleaseSignInToYourAccount"));
    return {
      expectedUserId: s.user.id,
      expectedOrigin: s.origin,
      ...(s.sourceId ? { expectedSourceId: s.sourceId } : {}),
    };
  };
  const writeStorage = (data: AccountData, options?: { quietGuest?: boolean; flushGuest?: boolean }): boolean => {
    const s = state.current!;
    if (!s.user) {
      const sid = guestSourceId.current;
      if (!sid) {
        guest.current = data;
        saveGuestRef.current(pickGuestData(data), { quiet: options?.quietGuest, flush: options?.flushGuest });
        return false;
      }
      setSourceBucket(sid, data);
      try {
        saveSourceBuckets();
        storageError.current = "";
        return false;
      } catch {
        storageError.current = tr("shared.failedToSaveLocalAccountCache");
        s.sync = { ...s.sync, error: storageError.current };
        return true;
      }
    }
    setAccountBucket(s.key, data);
    try {
      persistAccountsStore();
      storageError.current = "";
      return false;
    } catch {
      storageError.current = tr("shared.failedToSaveLocalAccountCache");
      s.sync = { ...s.sync, error: storageError.current };
      return true;
    }
  };
  const flushPendingPersist = () => {
    if (persistTimer.current !== undefined) {
      window.clearTimeout(persistTimer.current);
      persistTimer.current = undefined;
    }
    if (!persistDirty.current || !state.current) return;
    persistDirty.current = false;
    const storageFailed = writeStorage(state.current.data, { quietGuest: true, flushGuest: true });
    if (mounted.current && storageFailed) render();
  };
  const persist = (
    data: AccountData,
    options: boolean | { silent?: boolean; defer?: boolean; historyOnly?: boolean } = false,
  ) => {
    const opts = typeof options === "boolean" ? { silent: options } : options;
    const silent = opts.silent === true;
    const defer = opts.defer === true;
    const historyOnly = opts.historyOnly === true;
    const s = state.current!;
    s.data = data;
    publishHistorySnapshot(data.history);
    if (defer) {
      if (!s.user) {
        const sid = guestSourceId.current;
        if (!sid) {
          guest.current = data;
          saveGuestRef.current(pickGuestData(data), { quiet: true, flush: false });
        } else {
          setSourceBucket(sid, data);
        }
      } else {
        setAccountBucket(s.key, data);
      }
      persistDirty.current = true;
      if (persistTimer.current !== undefined) window.clearTimeout(persistTimer.current);
      persistTimer.current = window.setTimeout(() => {
        persistTimer.current = undefined;
        flushPendingPersist();
      }, HISTORY_PERSIST_DEBOUNCE_MS);
      return;
    }
    if (persistTimer.current !== undefined) {
      window.clearTimeout(persistTimer.current);
      persistTimer.current = undefined;
    }
    persistDirty.current = false;
    const storageFailed = writeStorage(data, { quietGuest: historyOnly, flushGuest: true });
    if (!s.user && !guestSourceId.current) {
      if (!historyOnly) snapshotRevision.current++;
      return;
    }
    if (mounted.current && ((!silent && !historyOnly) || storageFailed)) render();
    else if (!historyOnly) snapshotRevision.current++;
  };
  const canUpload = (generation: number) => canSync(generation)
    && accountFeatures.current.history && !historyRecordUnsupported.current && clearing.current !== generation && uploadsAwaitingAuth.current !== generation;
  const flushHistory = async () => {
    const generation = state.current!.generation;
    if (!state.current!.user || !canUpload(generation)) return;
    if (upload.current?.generation === generation) return upload.current.promise;
    const auth = identity();
    const run = (async () => {
      for (const [key, row] of Object.entries(state.current!.data.dirtyHistory)) {
        if (!canUpload(generation)) return;
        const id = Number(key);
        try {
          await api.accountHistoryRecord(auth, id, row.ep);
        } catch (error) {
          if (isCurrent(generation) && isSourceUnsupported(error)) {
            historyRecordUnsupported.current = true;
            window.clearTimeout(flushTimer.current); flushTimer.current = undefined;
            return;
          }
          throw error;
        }
        if (!canSync(generation)) return;
        sentHistory.current.set(id, row.ep);
        const current = state.current!.data;
        if (current.dirtyHistory[id]?.at === row.at) {
          const dirtyHistory = { ...current.dirtyHistory }; delete dirtyHistory[id];
          persist({ ...current, dirtyHistory }, true);
        }
      }
    })();
    upload.current = { generation, promise: run };
    try {
      await run;
      // A timer firing while an upload was in flight joined that upload. Drain new entries afterwards.
      if (canUpload(generation) && Object.keys(state.current!.data.dirtyHistory).length) scheduleUpload(generation);
    } finally { if (upload.current?.promise === run) upload.current = null; }
  };
  function scheduleUpload(generation: number) {
    if (!canUpload(generation) || flushTimer.current) return;
    flushTimer.current = window.setTimeout(() => {
      flushTimer.current = undefined;
      if (canSync(generation)) void flushHistory().catch(error => {
        if (canSync(generation)) { state.current!.sync = { ...state.current!.sync, error: tr("shared.watchHistoryPendingSync", message(error)) }; render(); }
      });
    }, 1500);
  }
  const readHistory = async (auth: AccountIdentity, generation: number, deferExpiry = false) => {
    const rows: AccountHistoryItem[] = [];
    const seen = new Set<number>();
    for (let page = 1; page <= 200; page++) {
      const result = await api.accountHistory(auth, page, 100, deferExpiry);
      if (!isCurrent(generation)) throw new Error(tr("shared.accountSwitched"));
      if (state.current!.authExpired) throw new Error(tr(AUTH_EXPIRED_MESSAGE));
      if (!result || !Array.isArray(result.items) || !result.pagination || result.pagination.page !== page
        || !Number.isInteger(result.pagination.pages) || result.pagination.pages < 0 || result.pagination.pages > 200) throw new Error(tr("shared.invalidAccountHistoryResponseFormat"));
      for (const row of result.items) if (!seen.has(row.id)) { seen.add(row.id); rows.push(row); }
      if (page >= result.pagination.pages) return rows;
    }
    throw new Error(tr("shared.tooManyAccountHistoryPagesPlease"));
  };
  const lineRecovered = useRef(false);
  const syncRef = useRef<() => Promise<void>>(async () => {});
  const syncAccount = useCallback(async (options?: { manual?: boolean }) => {
    const s = state.current!;
    if (!s.user || !accountEnabled.current) return;
    if (s.authExpired) throw new Error(tr(AUTH_EXPIRED_MESSAGE));
    if (options?.manual) {
      accountUnsupported.current = false;
      historyRecordUnsupported.current = false;
      historyReadUnsupported.current = false;
    } else if (accountUnsupported.current) return;
    const generation = s.generation;
    if (synchronizing.current?.generation === generation) return synchronizing.current.promise;
    if (clearing.current === generation) return;
    const auth = identity();
    s.sync = { ...s.sync, busy: true, error: "", authError: false }; render();
    const startMutation = mutation.current;
    const startClear = clearVersion.current;
    const startHistory = new Map(s.data.history.map(row => [row.id, row]));
    const run = (async () => {
      if (options?.manual) {
        lineRecovered.current = false;
        await api.lineHealth(true).catch(() => {});
        if (!canSync(generation)) return;
      }
      const features = accountFeatures.current;
      // Only replay observed playback, never silently upload the guest's library.
      const credential = silentReloginEnabled.current ? readCredential(auth.expectedUserId, auth.expectedSourceId, auth.expectedOrigin) : null;
      // Let the account reads verify the session before a queued progress write can return 401.
      uploadsAwaitingAuth.current = generation;
      const expire = captureAuthFailure("api_me", { ...auth });
      const loadHistory = async () => {
        if (!features.history || historyReadUnsupported.current) return null;
        try {
          return await readHistory(auth, generation, true);
        } catch (error) {
          if (!isCurrent(generation) || !isSourceUnsupported(error)) throw error;
          historyReadUnsupported.current = true;
          historyRecordUnsupported.current = true;
          window.clearTimeout(flushTimer.current);
          flushTimer.current = undefined;
          return null;
        }
      };
      const load = () => Promise.allSettled([
        api.me(auth, true),
        loadHistory(),
      ] as const);
      const has401 = (results: PromiseSettledResult<unknown>[]) => results.some(result =>
        result.status === "rejected" && message(result.reason) === tr(AUTH_EXPIRED_MESSAGE));
      const recoverLine = async () => {
        if (!lineRecovered.current && autoLineEnabled()) {
          lineRecovered.current = true;
          return pickLine("auth-401", true);
        }
        return false;
      };
      let [profile, remote] = await load();
      if (!isCurrent(generation)) return;
      if (s.authExpired) throw new Error(tr(AUTH_EXPIRED_MESSAGE));
      if (credential && has401([profile, remote])) {
        try {
          const snapshot = await api.login(credential.username, credential.password, { ...auth, credentialOrigin: credential.origin }, { fields: credential.fields, sourceId: auth.expectedSourceId });
          if (!canSync(generation)) return;
          if (snapshot.origin !== auth.expectedOrigin || snapshot.user?.id !== auth.expectedUserId) throw new Error(tr("shared.accountReturnedByCurrentLineDoes"));
          saveCredential(credential.username, credential.password, auth.expectedUserId, auth.expectedOrigin, credential.fields, auth.expectedSourceId);
        } catch (error) {
          if (!isCurrent(generation)) return;
          if (error instanceof TransientRequestError && !s.authExpired) {
            if (await recoverLine() || !canSync(generation)) return;
            s.sync = { ...s.sync, busy: false, error: tr("account.syncInterrupted") };
            render();
            throw error;
          }
          expire?.();
          const mismatch = tr("shared.accountReturnedByCurrentLineDoes");
          s.sync = { ...s.sync, error: message(error) === mismatch ? mismatch : tr("shared.automaticReLoginFailedPleaseSign") };
          render();
          throw new Error(tr(AUTH_EXPIRED_MESSAGE));
        }
        [profile, remote] = await load();
        if (!isCurrent(generation)) return;
        if (s.authExpired) throw new Error(tr(AUTH_EXPIRED_MESSAGE));
      }
      if (has401([profile, remote])) {
        if (await recoverLine() || !canSync(generation)) return;
        expire?.();
        throw new Error(tr(AUTH_EXPIRED_MESSAGE));
      }
      let current = state.current!.data;
      let favoritesKnown = state.current!.sync.favoritesKnown;
      const errors: string[] = [];
      let authError = false;
      if (profile.status === "fulfilled") {
        const snapshot = profile.value;
        if (snapshot?.origin !== auth.expectedOrigin || snapshot.user?.id !== auth.expectedUserId) {
          errors.push(tr("shared.accountIdentityMismatchPleaseSignIn"));
          authError = true;
        } else {
          if (uploadsAwaitingAuth.current === generation) {
            uploadsAwaitingAuth.current = null;
            if (Object.keys(current.dirtyHistory).length) scheduleUpload(generation);
          }
          if (mutation.current === startMutation && pending.current.size === 0) {
            state.current!.user = snapshot.user;
            current = applyInteractions(current, snapshot.interactions, auth.expectedOrigin);
            if (Array.isArray(snapshot.interactions?.favorite_video_ids)) favoritesKnown = true;
            else if (features.favorites && !favoritesKnown) errors.push(tr("shared.serverDidNotReturnFavoritesData"));
          } else if (pending.current.size === 0) needsResync.current = true;
        }
      } else errors.push(message(profile.reason));
      if (remote.status === "fulfilled" && remote.value !== null && clearVersion.current === startClear) {
        const localRows = new Map(current.history.map(row => [row.id, row]));
        const changed = (row: WatchProgress) => startHistory.get(row.id) !== row;
        const localOnly = new Set(current.localHistory);
        const merged = new Map(current.history.filter(row => localOnly.has(row.id) || current.dirtyHistory[row.id] || changed(row)).map(row => [row.id, row]));
        for (const row of remote.value) {
          if (row.target_type !== "video" || !Number.isSafeInteger(row.video_id) || row.video_id <= 0) continue;
          const local = localRows.get(row.video_id);
          const timestamp = Date.parse(row.updated_at.replace(" ", "T")) || 0;
          const removedAt = current.historyRemovedAt?.[row.video_id];
          if (removedAt && timestamp <= removedAt) continue;
          const ep = Math.max(1, row.last_ep || 1);
          if (!local || (timestamp > local.at && !current.dirtyHistory[row.video_id] && !changed(local))) {
            merged.set(row.video_id, { id: row.video_id, ep, t: local?.ep === ep ? local.t : 0, dur: local?.ep === ep ? local.dur : 0, at: timestamp });
          } else merged.set(row.video_id, local);
          if (!current.dirtyHistory[row.video_id] && (!local || !changed(local))) localOnly.delete(row.video_id);
        }
        current = { ...current, history: [...merged.values()].sort((a, b) => b.at - a.at), localHistory: [...localOnly] };
      } else if (remote.status === "rejected") errors.push(message(remote.reason));
      if (profile.status === "rejected" && isSourceUnsupported(profile.reason)) {
        accountUnsupported.current = true;
        window.clearTimeout(flushTimer.current); flushTimer.current = undefined;
        needsResync.current = false;
      }
      if (current !== state.current!.data || storageError.current) persist(current, true);
      if (storageError.current) errors.push(storageError.current);
      const uniqueErrors = [...new Set(errors.filter(Boolean))];
      const joinedErrors = formatI18nList(uniqueErrors);
      state.current!.sync = { busy: false, error: joinedErrors, authError, lastSynced: uniqueErrors.length ? s.sync.lastSynced : Date.now(), favoritesKnown };
      render();
      if (uniqueErrors.length) throw new Error(joinedErrors);
    })();
    synchronizing.current = { generation, promise: run };
    try { await run; } finally {
      if (isCurrent(generation)) lastAutoSyncAt.current = Date.now();
      if (synchronizing.current?.promise === run) synchronizing.current = null;
      if (canSync(generation) && needsResync.current) {
        needsResync.current = false;
        window.clearTimeout(syncTimer.current);
        syncTimer.current = window.setTimeout(() => { if (canSync(generation)) void syncRef.current().catch(() => {}); }, 500);
      }
    }
  }, []);
  syncRef.current = syncAccount;
  const retrySync = useCallback(async (options?: { manual?: boolean }) => {
    if (state.current!.awaitingTrust) window.dispatchEvent(new Event("hg:session-retry"));
    else await syncAccount(options);
  }, [syncAccount]);
  const switchSession = useCallback((user: User | null, origin?: string, restored = false, awaitingTrust = false, libraryOrigin?: string | null) => {
    flushPendingPersist();
    const s = state.current!;
    const nextOrigin = origin ?? s.origin;
    const nextSourceId = guestSourceId.current;
    const next = user && Number.isSafeInteger(user.id) && user.id > 0 ? user : null;
    const key = next ? bucketKey(nextSourceId, nextOrigin, next.id) : guestKeyFor(guestSourceId.current);
    const sameAccount = restored && next && s.user?.id === next.id && s.sourceId === nextSourceId;
    const expired = !!sameAccount && s.authExpired;
    const sourceOrigin = libraryOrigin ?? (sameAccount ? s.origin : undefined);
    storageError.current = "";
    if (restored && next && sourceOrigin && sourceOrigin !== nextOrigin && (!awaitingTrust || libraryOrigin)) {
      const sourceKey = accountKey(aliases.current, bucketKey(nextSourceId, sourceOrigin, next.id));
      const targetKey = accountKey(aliases.current, key);
      if (sourceKey !== targetKey) {
        const source = sameAccount ? s.data : getAccountBucket(sourceKey);
        // Boot, not an arbitrary same-ID login, authorizes a cross-origin merge.
        // Persist data and aliases together; failed writes leave the old disk
        // value intact and the in-memory merge is retried by the next persist.
        const target = getAccountBucket(targetKey);
        accounts.current[targetKey] = source ? mergeRebasedAccounts(source, target) : target ?? applyInteractions(empty(), next.interactions);
        aliases.current[sourceKey] = targetKey;
        try { persistAccountsStore(); }
        catch { storageError.current = "本机账号缓存保存失败，请检查存储空间"; }
      }
    }
    window.clearTimeout(flushTimer.current); flushTimer.current = undefined;
    window.clearTimeout(syncTimer.current);
    window.clearTimeout(refreshTimer.current); refreshTimer.current = undefined;
    s.generation++; mutation.current++; historyMutation.current++;
    s.user = next; s.origin = nextOrigin; s.sourceId = nextSourceId; s.key = key;
    accountUnsupported.current = false;
    historyRecordUnsupported.current = false;
    historyReadUnsupported.current = false;
    lastAutoSyncAt.current = 0;
    s.authExpired = expired;
    if (!sameAccount) lineRecovered.current = false;
    s.awaitingTrust = awaitingTrust;
    s.data = next ? getAccountBucket(key) || applyInteractions(empty(), next.interactions) : resolveGuestData(guestSourceId.current);
    publishHistorySnapshot(s.data.history);
    s.sync = { busy: false, authError: expired, error: storageError.current || (expired ? AUTH_EXPIRED_MESSAGE : awaitingTrust ? PENDING_LINE : ""), lastSynced: 0, favoritesKnown: false };
    sentHistory.current.clear(); pending.current.clear(); needsResync.current = false;
    render();
    if (next && accountEnabled.current && !expired && !awaitingTrust) void syncRef.current().catch(() => {});
  }, []);
  const setUser = useCallback((user: User | null, origin?: string) => switchSession(user, origin), [switchSession]);
  const setAccountEnabled = useCallback((enabled: boolean) => {
    if (accountEnabled.current === enabled) return;
    accountEnabled.current = enabled;
    if (!enabled) {
      window.clearTimeout(refreshTimer.current); refreshTimer.current = undefined;
      window.clearTimeout(flushTimer.current); flushTimer.current = undefined;
      window.clearTimeout(syncTimer.current);
      if (state.current!.user) setUser(null, state.current!.origin);
    }
  }, [setUser]);
  const setAccountFeatures = useCallback((next: ResolvedAccountFeatures) => {
    const prev = accountFeatures.current;
    accountFeatures.current = next;
    if (prev.history !== next.history) {
      historyRecordUnsupported.current = false;
      historyReadUnsupported.current = false;
    }
    if (!next.history) {
      window.clearTimeout(flushTimer.current); flushTimer.current = undefined;
    }
    if (prev.favorites && !next.favorites && state.current?.user
      && state.current.sync.error === tr("shared.serverDidNotReturnFavoritesData")) {
      state.current.sync = { ...state.current.sync, error: "" };
      render();
    }
  }, []);
  const setSilentReloginEnabled = useCallback((enabled: boolean) => {
    silentReloginEnabled.current = enabled;
  }, []);
  const resetUnsupported = useCallback(() => {
    const hadUnsupported =
      accountUnsupported.current ||
      historyRecordUnsupported.current ||
      historyReadUnsupported.current;
    if (!hadUnsupported) return;
    accountUnsupported.current = false;
    historyRecordUnsupported.current = false;
    historyReadUnsupported.current = false;
    const s = state.current!;
    if (s.user && canSync(s.generation)) {
      if (accountFeatures.current.history && Object.keys(s.data.dirtyHistory).length) {
        scheduleUpload(s.generation);
      }
      window.clearTimeout(syncTimer.current);
      const version = s.generation;
      syncTimer.current = window.setTimeout(() => {
        if (canSync(version)) void syncRef.current().catch(() => {});
      }, 150);
    }
  }, []);
  const setGuestSource = useCallback((sourceId: string | null) => {
    const nextId = sourceId?.trim() || null;
    const prevId = guestSourceId.current;
    if (prevId === nextId) return;
    const s = state.current!;
    // Real switch between sources (including clearing to null when the last source is removed):
    // persist pending writes to the previous bucket, then reset session state before app_boot.
    if (prevId !== null) {
      flushPendingPersist();
      window.clearTimeout(flushTimer.current); flushTimer.current = undefined;
      window.clearTimeout(syncTimer.current); syncTimer.current = undefined;
      window.clearTimeout(refreshTimer.current); refreshTimer.current = undefined;
      guestSourceId.current = nextId;
      s.generation++;
      mutation.current++;
      historyMutation.current++;
      s.user = null;
      s.authExpired = false;
      s.awaitingTrust = false;
      s.origin = "";
      s.sourceId = nextId;
      s.key = guestKeyFor(nextId);
      const nextData = resolveGuestData(nextId);
      s.data = nextData;
      publishHistorySnapshot(nextData.history);
      s.sync = { busy: false, error: "", authError: false, lastSynced: 0, favoritesKnown: false };
      sentHistory.current.clear();
      pending.current.clear();
      needsResync.current = false;
      storageError.current = "";
      lineRecovered.current = false;
      accountUnsupported.current = false;
      historyRecordUnsupported.current = false;
      historyReadUnsupported.current = false;
      lastAutoSyncAt.current = 0;
      render();
      return;
    }
    // Initial cold-boot hydration from null -> first active source must not churn
    // generation so an in-flight initial readBoot() is never dropped by isCurrent().
    if (!s.user) flushPendingPersist();
    guestSourceId.current = nextId;
    if (s.user) {
      if (!s.sourceId) s.sourceId = nextId;
      return;
    }
    s.sourceId = nextId;
    const prevData = s.data;
    const nextData = resolveGuestData(nextId);
    s.data = nextData;
    publishHistorySnapshot(nextData.history);
    if (hasGuestData(prevData) && prevData !== nextData) {
      mutation.current++;
      historyMutation.current++;
      s.key = guestKeyFor(nextId);
      pending.current.clear();
      storageError.current = "";
    }
    render();
  }, []);
  const generation = useCallback(() => state.current!.generation, []);
  const restoreSession = useCallback((user: User | null, origin: string, expectedGeneration: number, awaitingTrust: boolean, libraryOrigin?: string | null) => {
    if (!isCurrent(expectedGeneration)) return;
    const effectiveUser = accountEnabled.current ? user : null;
    if (!effectiveUser && !state.current!.user) { state.current!.origin = origin; return; }
    // 同一视频源内同一账号同一线路的重复 boot（切线后 rebase 成功）不重置 generation/同步状态。
    const s = state.current!;
    if (effectiveUser && s.user && s.user.id === effectiveUser.id && s.origin === origin && s.awaitingTrust === awaitingTrust && s.sourceId === guestSourceId.current) return;
    switchSession(effectiveUser, origin, true, awaitingTrust, libraryOrigin);
  }, [switchSession]);
  const logout = useCallback(async () => {
    flushPendingPersist();
    const version = state.current!.generation;
    const loggedOutUserId = state.current!.user?.id ?? null;
    const loggedOutSourceId = state.current!.sourceId;
    const loggedOutOrigin = state.current!.origin;
    await api.logout(loggedOutUserId != null ? { expectedUserId: loggedOutUserId, expectedOrigin: loggedOutOrigin, ...(loggedOutSourceId ? {expectedSourceId: loggedOutSourceId} : {}) } : undefined);
    if (!isCurrent(version)) throw new Error(tr("shared.accountSwitched"));
    clearUserFavoriteSnapshots(loggedOutUserId, loggedOutSourceId);
    setUser(null);
    clearCredential(loggedOutSourceId, loggedOutOrigin);
  }, [setUser]);
  const mutate = (
    key: string,
    request: (auth: AccountIdentity) => Promise<unknown>,
    update: (data: AccountData) => AccountData,
    remoteEnabled = true,
  ) => {
    const s = state.current!;
    const version = s.generation;
    if (pending.current.has(key)) return pending.current.get(key)!;
    mutation.current++;
    const run = (async () => {
      if (s.user && remoteEnabled) await request(identity());
      if (!isCurrent(version)) throw new Error(tr("shared.accountSwitchedPreviousOperationWill"));
      if (state.current!.authExpired) throw new Error(tr(AUTH_EXPIRED_MESSAGE));
      mutation.current++;
      persist(update(state.current!.data));
    })();
    pending.current.set(key, run); render();
    void run.finally(() => {
      if (isCurrent(version) && pending.current.get(key) === run) {
        pending.current.delete(key); render();
        // Pending writes own their follow-up refresh; a slow write must not make sync poll every 500ms.
        if (state.current!.user && remoteEnabled && canSync(version)) {
          window.clearTimeout(syncTimer.current);
          syncTimer.current = window.setTimeout(() => { if (canSync(version)) void syncRef.current().catch(() => {}); }, 500);
        }
      }
    }).catch(() => {});
    return run;
  };
  const setCollected = useCallback((kind: Kind, id: number, on: boolean, knownEpisodes?: number) => mutate(
    `collect:${kind}:${id}`,
    auth => kind === "video" ? api.collect(id, on, auth) : api.postCollect(id, on, auth),
    data => {
      if (on) recordFavoriteAdded(state.current!.sourceId, kind, id);
      else removeFavoriteOrderEntry(state.current!.sourceId, kind, id);
      const field = kind === "video" ? "favoriteChanges" : "postFavoriteChanges";
      const edits = state.current!.user ? { [field]: { ...data[field], [id]: { on, at: Date.now(), origin: state.current!.origin } } } : {};
      if (kind !== "video") return { ...data, ...edits, postFavs: selected(data.postFavs, id, on) };
      const favs = selected(data.favs, id, on);
      const nextCounts = { ...(data.favEpCounts || {}) };
      if (!on) delete nextCounts[id];
      else if (knownEpisodes && Number.isSafeInteger(knownEpisodes) && knownEpisodes > 0) nextCounts[id] = knownEpisodes;
      return { ...data, ...edits, favs, favEpCounts: sanitizeEpCounts(nextCounts, favs) };
    },
    accountFeatures.current.favorites,
  ), []);
  const setLiked = useCallback((kind: Kind, id: number, ep: number, on: boolean) => mutate(`like:${kind}:${id}:${ep}`,
    auth => kind === "video" ? api.like(id, ep, on, auth) : api.postLike(id, on, auth), data => {
      if (kind === "post") return { ...data, postLikes: selected(data.postLikes, id, on) };
      const likeEpisodes = (data.likeEpisodes || data.likes.map(video_id => ({ video_id, ep: 1 }))).filter(row => row.video_id !== id || row.ep !== ep);
      if (on) likeEpisodes.push({ video_id: id, ep });
      return { ...data, likeEpisodes, likes: selected(data.likes, id, likeEpisodes.some(row => row.video_id === id)) };
    }), []);
  const setFollowing = useCallback((id: number, on: boolean) => {
    if (!state.current!.user) return Promise.reject(new Error(tr("shared.pleaseSignInFirst")));
    return mutate(
      `follow:${id}`,
      auth => api.follow(id, on, auth),
      data => ({ ...data, follows: selected(data.follows, id, on) }),
      accountFeatures.current.following,
    );
  }, []);
  const currentGeneration = state.current.generation;
  const currentClearVersion = clearVersion.current;
  const addHistory = useCallback((id: number, ep?: number, time?: number, duration?: number) => {
    if (!isCurrent(currentGeneration) || clearVersion.current !== currentClearVersion || !Number.isSafeInteger(id) || id <= 0) return;
    const s = state.current!;
    if (clearing.current === currentGeneration) return;
    const previous = s.data.history.find(row => row.id === id);
    const nextEp = ep ?? previous?.ep ?? 1;
    const changed = previous && previous.ep !== nextEp;
    const row: WatchProgress = { id, ep: nextEp, t: time ?? (changed ? 0 : previous?.t ?? 0), dur: duration ?? (changed ? 0 : previous?.dur ?? 0), at: Date.now() };
    if (!validProgress(row)) return;
    const removedAt = s.data.historyRemovedAt?.[id];
    if (removedAt) row.at = Math.max(row.at, removedAt + 1);
    historyMutation.current++;
    let dirtyHistory = s.data.dirtyHistory;
    if (s.user && accountEnabled.current && accountFeatures.current.history && !accountUnsupported.current && !historyRecordUnsupported.current && time !== undefined && time >= 3 && sentHistory.current.get(id) !== nextEp && dirtyHistory[id]?.ep !== nextEp) {
      dirtyHistory = { ...dirtyHistory, [id]: { ep: nextEp, at: row.at } };
    }
    let favEpCounts = s.data.favEpCounts;
    if (idSetOf(s.data.favs).has(id) && favEpCounts?.[id] !== undefined && nextEp > favEpCounts[id]) {
      favEpCounts = { ...favEpCounts, [id]: nextEp };
    }
    const historyOnly = favEpCounts === s.data.favEpCounts;
    const nextHistory: WatchProgress[] = [row];
    for (let i = 0; i < s.data.history.length && nextHistory.length < MAX_LOCAL_HISTORY; i++) {
      const item = s.data.history[i];
      if (item.id !== id) nextHistory.push(item);
    }
    const rawLocalHistory = s.data.localHistory[0] === id ? s.data.localHistory : selected(s.data.localHistory, id, true);
    const nextLocalHistory = rawLocalHistory.length > MAX_LOCAL_HISTORY ? rawLocalHistory.slice(0, MAX_LOCAL_HISTORY) : rawLocalHistory;
    persist(
      { ...s.data, history: nextHistory, dirtyHistory, localHistory: nextLocalHistory, favEpCounts },
      { defer: historyOnly, historyOnly },
    );
    if (s.user && accountEnabled.current && accountFeatures.current.history && !accountUnsupported.current && !historyRecordUnsupported.current && Object.keys(dirtyHistory).length) scheduleUpload(currentGeneration);
  }, [currentGeneration, currentClearVersion]);
  const deleteHistory = useCallback(async (videoIds?: number[]) => {
    const selectedIds = videoIds && new Set(videoIds.filter(id => Number.isSafeInteger(id) && id > 0));
    if (selectedIds?.size === 0) return;
    const version = state.current!.generation;
    if (clearing.current === version) {
      if (!selectedIds) return;
      throw new Error(tr("shared.anotherWatchHistoryOperationIsIn"));
    }
    clearing.current = version;
    historyMutation.current++; clearVersion.current++;
    render();
    window.clearTimeout(flushTimer.current); flushTimer.current = undefined;
    const data = state.current!.data;
    const targetIds = selectedIds ?? new Set([...data.history.map(row => row.id), ...data.localHistory, ...Object.keys(data.dirtyHistory).map(Number)]);
    const remoteTimes = new Map<number, number>();
    const commitRemoved = (ids: number[]) => {
      const current = state.current!.data;
      const removed = new Set(ids);
      const historyRemovedAt = { ...current.historyRemovedAt };
      const now = Date.now();
      for (const id of removed) {
        sentHistory.current.delete(id);
        if (state.current!.user) historyRemovedAt[id] = Math.max(now, historyRemovedAt[id] || 0, remoteTimes.get(id) || 0);
      }
      for (const row of current.history) {
        if (removed.has(row.id) && state.current!.user) historyRemovedAt[row.id] = Math.max(historyRemovedAt[row.id], row.at);
      }
      historyMutation.current++; clearVersion.current++;
      persist({ ...current, historyRemovedAt, history: current.history.filter(row => !removed.has(row.id)),
        dirtyHistory: Object.fromEntries(Object.entries(current.dirtyHistory).filter(([id]) => !removed.has(+id))),
        localHistory: current.localHistory.filter(id => !removed.has(id)) });
    };
    try {
      if (!state.current!.user || !accountFeatures.current.history || historyReadUnsupported.current) { commitRemoved([...targetIds]); return; }
      if (synchronizing.current?.generation === version) await synchronizing.current.promise.catch(() => {});
      if (!isCurrent(version)) throw new Error(tr("shared.accountSwitched"));
      if (upload.current?.generation === version) await upload.current.promise.catch(() => {});
      if (!isCurrent(version)) throw new Error(tr("shared.accountSwitched"));
      const auth = identity();
      const rows = (await readHistory(auth, version)).filter(row => row.target_type === "video" && (!selectedIds || selectedIds.has(row.video_id)));
      if (!isCurrent(version)) throw new Error(tr("shared.accountSwitched"));
      if (state.current!.authExpired) throw new Error(tr(AUTH_EXPIRED_MESSAGE));
      const remaining = new Map<number, number>();
      for (const row of rows) {
        targetIds.add(row.video_id);
        remaining.set(row.video_id, (remaining.get(row.video_id) || 0) + 1);
        const at = Date.parse(row.updated_at.replace(" ", "T")) || 0;
        remoteTimes.set(row.video_id, Math.max(at, remoteTimes.get(row.video_id) || 0));
      }
      const localOnly = [...targetIds].filter(id => !remaining.has(id));
      if (localOnly.length) commitRemoved(localOnly);
      for (let offset = 0; offset < rows.length; offset += 100) {
        const batch = rows.slice(offset, offset + 100);
        await api.accountHistoryDelete(auth, batch.map(row => row.id));
        if (!isCurrent(version)) throw new Error(tr("shared.accountSwitched"));
        if (state.current!.authExpired) throw new Error(tr(AUTH_EXPIRED_MESSAGE));
        const confirmed = [];
        for (const row of batch) {
          const left = remaining.get(row.video_id)! - 1;
          remaining.set(row.video_id, left);
          if (!left) confirmed.push(row.video_id);
        }
        if (confirmed.length) commitRemoved(confirmed);
      }
    } finally {
      if (clearing.current === version) clearing.current = null;
      if (isCurrent(version) && state.current!.user && accountEnabled.current && accountFeatures.current.history && !accountUnsupported.current && !historyRecordUnsupported.current && Object.keys(state.current!.data.dirtyHistory).length) scheduleUpload(version);
    }
  }, []);
  const clearHistory = useCallback(() => deleteHistory(), [deleteHistory]);
  const removeHistory = useCallback((ids: number[]) => deleteHistory(ids), [deleteHistory]);
  const seedFavoriteEpisodes = useCallback((entries: Record<number, number>) => {
    const cur = state.current!.data;
    const favSet = idSetOf(cur.favs);
    const nextCounts = { ...(cur.favEpCounts || {}) };
    let changed = false;
    for (const [rawId, count] of Object.entries(entries)) {
      const id = Number(rawId);
      if (!favSet.has(id) || nextCounts[id] !== undefined || !Number.isSafeInteger(count) || count <= 0) continue;
      nextCounts[id] = count;
      changed = true;
    }
    if (changed) persist({ ...cur, favEpCounts: sanitizeEpCounts(nextCounts, cur.favs) });
  }, []);
  const ackFavoriteEpisodes = useCallback((id: number, knownEpisodes: number) => {
    const cur = state.current!.data;
    if (!idSetOf(cur.favs).has(id) || !Number.isSafeInteger(knownEpisodes) || knownEpisodes <= 0) return;
    if ((cur.favEpCounts?.[id] ?? 0) >= knownEpisodes) return;
    persist({ ...cur, favEpCounts: sanitizeEpCounts({ ...(cur.favEpCounts || {}), [id]: knownEpisodes }, cur.favs) });
  }, []);
  const localToggle = useCallback((field: "likes" | "favs" | "follows", id: number) => {
    const on = !idSetOf(state.current!.data[field]).has(id); mutation.current++;
    const nextList = selected(state.current!.data[field], id, on);
    const favEpCounts = field === "favs" ? sanitizeEpCounts(state.current!.data.favEpCounts, nextList) : state.current!.data.favEpCounts;
    persist({ ...state.current!.data, [field]: nextList, favEpCounts }); return on;
  }, []);
  useEffect(() => {
    mounted.current = true;
    if (state.current) publishHistorySnapshot(state.current.data.history);
    const cancelRefresh = () => {
      window.clearTimeout(refreshTimer.current);
      refreshTimer.current = undefined;
    };
    const refresh = () => {
      cancelRefresh();
      if (document.visibilityState === "hidden") return;
      if (!state.current?.user || !accountEnabled.current || accountUnsupported.current) return;
      refreshTimer.current = window.setTimeout(() => {
        refreshTimer.current = undefined;
        if (!mounted.current || document.visibilityState === "hidden") return;
        if (!state.current?.user || !accountEnabled.current || accountUnsupported.current) return;
        if (Date.now() - lastAutoSyncAt.current < AUTO_REFRESH_COOLDOWN_MS) return;
        void Promise.resolve().then(() => waitForPendingLinePick()).then(() => {
          if (mounted.current && document.visibilityState !== "hidden" && accountEnabled.current && !accountUnsupported.current) {
            void syncRef.current().catch(() => {});
          }
        });
      }, FOCUS_REFRESH_DEBOUNCE_MS);
    };
    const onVisibilityChange = () => {
      if (document.hidden || document.visibilityState === "hidden") flushPendingPersist();
      refresh();
    };
    const onPageFlush = () => {
      flushPendingPersist();
    };
    const onOnline = async () => {
      cancelRefresh();
      lineRecovered.current = false;
      if (!state.current?.user || !accountEnabled.current || accountUnsupported.current || document.visibilityState === "hidden") return;
      const active = synchronizing.current;
      if (!autoLineEnabled()) await api.lineHealth(true).catch(() => {});
      const syncAfterLineCheck = async () => {
        await waitForPendingLinePick();
        if (mounted.current && document.visibilityState === "visible") await syncRef.current().catch(() => {});
      };
      if (!active) { await syncAfterLineCheck(); return; }
      // A request on the old network may time out after the online event.
      await active.promise.catch(() => { if (canSync(active.generation)) return syncAfterLineCheck(); });
    };
    window.addEventListener("focus", refresh);
    window.addEventListener("online", onOnline);
    window.addEventListener("pagehide", onPageFlush);
    window.addEventListener("beforeunload", onPageFlush);
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      flushPendingPersist();
      mounted.current = false;
      cancelRefresh();
      window.clearTimeout(flushTimer.current);
      window.clearTimeout(syncTimer.current);
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", onOnline);
      window.removeEventListener("pagehide", onPageFlush);
      window.removeEventListener("beforeunload", onPageFlush);
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, []);
  const mergePeerLibrary = useCallback((
    incoming: PeerLibraryMergeInput,
    targetOrOptions?: string | null | MergePeerLibraryOptions,
  ): PeerLibraryMergeResult => {
    const s = state.current!;
    const activeSid = guestSourceId.current;
    const targetSourceId =
      typeof targetOrOptions === "string"
        ? targetOrOptions.trim() || null
        : targetOrOptions && typeof targetOrOptions === "object"
          ? targetOrOptions.targetSourceId?.trim() || null
          : null;
    const expectedAccountScope =
      targetOrOptions && typeof targetOrOptions === "object"
        ? targetOrOptions.expectedAccountScope
        : undefined;

    // Non-active sourceId: write strictly into its isolated guest bucket in hghubx_source_library_v1.
    if (targetSourceId !== null && targetSourceId !== activeSid) {
      const existing = getSourceBucket(targetSourceId) ?? empty();
      const merged = mergeSourceLibraryBucket(
        {
          favoritesKnown: true,
          favs: existing.favs,
          postFavs: existing.postFavs,
          history: existing.history,
        },
        incoming,
      );
      if (!merged.changed) {
        return { addedFavs: 0, addedPostFavs: 0, updatedHistory: 0 };
      }
      const localOnly = new Set(existing.localHistory);
      for (const row of merged.updatedHistory) localOnly.add(row.id);
      setSourceBucket(targetSourceId, sanitize({
        ...existing,
        favs: merged.bucket.favs,
        postFavs: merged.bucket.postFavs,
        history: merged.bucket.history,
        localHistory: [...localOnly],
      }));
      try {
        saveSourceBuckets();
        storageError.current = "";
      } catch {
        storageError.current = tr("shared.failedToSaveLocalAccountCache");
        s.sync = { ...s.sync, error: storageError.current };
        if (mounted.current) render();
      }
      return {
        addedFavs: merged.addedFavs.length,
        addedPostFavs: merged.addedPostFavs.length,
        updatedHistory: merged.updatedHistory.length,
      };
    }

    // Active sourceId (or legacy unscoped caller): verify accountScope & generation guards (Invariant 2).
    const version = s.generation;
    const currentScope = `${s.key}:${version}`;
    if (expectedAccountScope && expectedAccountScope !== currentScope) {
      return { addedFavs: 0, addedPostFavs: 0, updatedHistory: 0 };
    }

    const cur = s.data;
    const currentFavoritesKnown = s.user ? s.sync.favoritesKnown : true;
    const merged = mergeSourceLibraryBucket(
      {
        favoritesKnown: currentFavoritesKnown,
        favs: cur.favs,
        postFavs: cur.postFavs,
        history: cur.history,
      },
      incoming,
    );
    if (!merged.changed) {
      return { addedFavs: 0, addedPostFavs: 0, updatedHistory: 0 };
    }

    const localOnly = new Set(cur.localHistory);
    const dirtyHistory = { ...cur.dirtyHistory };
    let dirtyAdded = 0;

    for (const row of merged.updatedHistory) {
      localOnly.add(row.id);
      if (
        s.user &&
        accountEnabled.current &&
        accountFeatures.current.history &&
        !accountUnsupported.current &&
        !historyRecordUnsupported.current &&
        row.t >= 3 &&
        sentHistory.current.get(row.id) !== row.ep &&
        dirtyHistory[row.id]?.ep !== row.ep &&
        dirtyAdded < 20
      ) {
        dirtyHistory[row.id] = { ep: row.ep, at: row.at };
        dirtyAdded++;
      }
    }

    mutation.current++;
    if (merged.updatedHistory.length > 0) historyMutation.current++;
    persist({
      ...cur,
      favs: merged.bucket.favs,
      postFavs: merged.bucket.postFavs,
      history: merged.bucket.history,
      dirtyHistory,
      localHistory: [...localOnly],
    });

    const isSameScope = () =>
      isCurrent(version) && `${state.current!.key}:${state.current!.generation}` === currentScope;

    if (s.user && accountEnabled.current && !accountUnsupported.current && isSameScope()) {
      if (dirtyAdded > 0 && accountFeatures.current.history && !historyRecordUnsupported.current) scheduleUpload(version);
      if (accountFeatures.current.favorites && (merged.addedFavs.length || merged.addedPostFavs.length)) {
        const auth = identity();
        const videoIds = merged.addedFavs.slice(0, 30);
        const postIds = merged.addedPostFavs.slice(0, 30);
        void (async () => {
          for (const id of videoIds) {
            if (!isSameScope()) return;
            await api.collect(id, true, auth).catch(() => {});
          }
          for (const id of postIds) {
            if (!isSameScope()) return;
            await api.postCollect(id, true, auth).catch(() => {});
          }
        })();
      }
    }
    return {
      addedFavs: merged.addedFavs.length,
      addedPostFavs: merged.addedPostFavs.length,
      updatedHistory: merged.updatedHistory.length,
    };
  }, []);

  const mergePeerLibraries = useCallback((
    buckets: Readonly<Record<string, PeerLibraryMergeInput>> | null | undefined,
    installedSourceIds?: Iterable<string>,
    expectedAccountScope?: string,
  ): MultiSourceMergeResult => {
    if (!buckets || typeof buckets !== "object") {
      return { addedFavs: 0, addedPostFavs: 0, updatedHistory: 0, sourcesMerged: 0 };
    }
    const allowed = installedSourceIds ? new Set(installedSourceIds) : null;
    let addedFavs = 0;
    let addedPostFavs = 0;
    let updatedHistory = 0;
    let sourcesMerged = 0;
    for (const [rawId, bucket] of Object.entries(buckets)) {
      const sourceId = rawId.trim();
      if (!sourceId || (allowed && !allowed.has(sourceId))) continue;
      const res = mergePeerLibrary(bucket, {
        targetSourceId: sourceId,
        expectedAccountScope,
      });
      if (res.addedFavs || res.addedPostFavs || res.updatedHistory) {
        addedFavs += res.addedFavs;
        addedPostFavs += res.addedPostFavs;
        updatedHistory += res.updatedHistory;
        sourcesMerged++;
      }
    }
    return { addedFavs, addedPostFavs, updatedHistory, sourcesMerged };
  }, [mergePeerLibrary]);

  const exportSourceLibraries = useCallback((
    installedSourceIds?: Iterable<string>,
  ): Record<string, LanSourceLibraryBucket> => {
    const s = state.current!;
    const activeSid = guestSourceId.current;
    const allowed = installedSourceIds ? new Set(installedSourceIds) : null;
    const out: Record<string, LanSourceLibraryBucket> = {};

    const toHistory = (list: readonly WatchProgress[]) =>
      [...list]
        .sort((a, b) => b.at - a.at || a.id - b.id)
        .slice(0, MAX_LAN_HISTORY_ITEMS)
        .map((h) => ({ id: h.id, ep: h.ep, t: h.t, dur: h.dur, at: h.at }));

    const knownSourceIds = new Set([
      ...Object.keys(rawSourceBuckets.current),
      ...Object.keys(sourceBuckets.current),
    ]);
    for (const rawId of knownSourceIds) {
      const sid = rawId.trim();
      if (!sid || sid === activeSid || (allowed && !allowed.has(sid))) continue;
      const bucket = getSourceBucket(rawId);
      if (!bucket || (!bucket.favs.length && !bucket.postFavs.length && !bucket.history.length)) continue;
      out[sid] = {
        favoritesKnown: true,
        favs: [...bucket.favs],
        postFavs: [...bucket.postFavs],
        history: toHistory(bucket.history),
      };
    }

    if (activeSid && (!allowed || allowed.has(activeSid))) {
      // Invariant 1: when logged in and favoritesKnown is false, NEVER emit cached/empty favs as known.
      const favoritesKnown = s.user ? s.sync.favoritesKnown : true;
      out[activeSid] = {
        favoritesKnown,
        favs: favoritesKnown ? [...s.data.favs] : [],
        postFavs: favoritesKnown ? [...s.data.postFavs] : [],
        history: toHistory(s.data.history),
      };
    }

    return out;
  }, []);

  // A background read cannot claim a legacy bucket or infer a trusted line from a matching user ID.
  // getAccountBucket follows only the aliases confirmed at boot.
  const findAccountBucketKey = (sid: string, session: { userId: number; origin: string }): string | null => {
    if (!sid || !Number.isSafeInteger(session.userId) || session.userId <= 0) return null;
    const origin = session.origin.trim();
    for (const candidate of new Set([origin, origin.replace(/\/+$/, "")])) {
      if (!candidate) continue;
      const key = bucketKey(sid, candidate, session.userId, "read");
      if (getAccountBucket(key)) return key;
    }
    return null;
  };

  const readSourceLibrarySnapshot = useCallback((
    sourceId: string,
    session?: { userId: number; origin: string } | null,
  ): SourceLibrarySnapshot => {
    const sid = sourceId.trim();
    if (session) {
      const key = findAccountBucketKey(sid, session);
      const bucket = (key && getAccountBucket(key)) || empty();
      return {
        favs: bucket.favs,
        postFavs: bucket.postFavs,
        history: bucket.history,
        favEpCounts: bucket.favEpCounts || {},
        isAccountBucket: true,
        userId: session.userId,
      };
    }
    const guestBucket = sid ? getSourceBucket(sid) : undefined;
    return {
      favs: guestBucket?.favs ?? [],
      postFavs: guestBucket?.postFavs ?? [],
      history: guestBucket?.history ?? [],
      favEpCounts: guestBucket?.favEpCounts || {},
      isAccountBucket: false,
      userId: null,
    };
  }, []);

  const removeOtherSourceFavorite = useCallback((
    sourceId: string,
    kind: Kind,
    id: number,
    session?: { userId: number; origin: string } | null,
  ): boolean => {
    const sid = sourceId.trim();
    if (!sid || sid === guestSourceId.current || !Number.isSafeInteger(id) || id <= 0) return false;
    if (session) {
      const key = findAccountBucketKey(sid, session);
      if (!key) return false;
      const existing = getAccountBucket(key);
      if (!existing) return false;
      const list = kind === "video" ? existing.favs : existing.postFavs;
      if (!list.includes(id)) return false;
      const nextFavs = kind === "video" ? existing.favs.filter(x => x !== id) : existing.favs;
      const nextPostFavs = kind === "post" ? existing.postFavs.filter(x => x !== id) : existing.postFavs;
      const nextCounts = { ...(existing.favEpCounts || {}) };
      if (kind === "video") delete nextCounts[id];
      const field = kind === "video" ? "favoriteChanges" : "postFavoriteChanges";
      setAccountBucket(key, sanitize({
        ...existing,
        [field]: { ...existing[field], [id]: { on: false, at: Date.now(), origin: session.origin } },
        favs: nextFavs,
        postFavs: nextPostFavs,
        favEpCounts: sanitizeEpCounts(nextCounts, nextFavs),
      }));
      removeFavoriteOrderEntry(sid, kind, id);
      try { persistAccountsStore(); } catch { /* 保留内存修改 */ }
      if (mounted.current) render();
      return true;
    }
    const existing = getSourceBucket(sid);
    if (!existing) return false;
    const list = kind === "video" ? existing.favs : existing.postFavs;
    if (!list.includes(id)) return false;
    const nextFavs = kind === "video" ? existing.favs.filter(x => x !== id) : existing.favs;
    const nextPostFavs = kind === "post" ? existing.postFavs.filter(x => x !== id) : existing.postFavs;
    const nextCounts = { ...(existing.favEpCounts || {}) };
    if (kind === "video") delete nextCounts[id];
    setSourceBucket(sid, sanitize({
      ...existing,
      favs: nextFavs,
      postFavs: nextPostFavs,
      favEpCounts: sanitizeEpCounts(nextCounts, nextFavs),
    }));
    removeFavoriteOrderEntry(sid, kind, id);
    try { saveSourceBuckets(); } catch { /* 保留内存修改 */ }
    if (mounted.current) render();
    return true;
  }, []);

  const actionPending = useCallback((key: string) => pending.current.has(key), []);
  const toggleLikeLocal = useCallback((id: number) => localToggle("likes", id), [localToggle]);
  const toggleFavLocal = useCallback((id: number) => localToggle("favs", id), [localToggle]);
  const toggleFollowLocal = useCallback((id: number) => localToggle("follows", id), [localToggle]);

  const s = state.current;
  const rev = snapshotRevision.current;
  return useMemo(() => {
    const favSet = idSetOf(s.data.favs);
    const postFavSet = idSetOf(s.data.postFavs);
    const likeSet = idSetOf(s.data.likes);
    const postLikeSet = idSetOf(s.data.postLikes);
    const followSet = idSetOf(s.data.follows);
    const likeEpSet = s.data.likeEpisodes ? likeEpSetOf(s.data.likeEpisodes) : null;
    return {
      user: s.user, authExpired: s.authExpired, setUser, setGuestSource, setAccountEnabled, setAccountFeatures, setSilentReloginEnabled, resetUnsupported, restoreSession, generation, logout, accountScope: `${s.key}:${s.generation}`, accountSync: s.sync,
      sourceLibraryRevision: rev,
      syncAccount: retrySync, likes: s.data.likes, favs: s.data.favs, postLikes: s.data.postLikes, postFavs: s.data.postFavs, follows: s.data.follows, history: s.data.history,
      favSet, postFavSet, likeSet, postLikeSet, followSet,
      favEpCounts: s.data.favEpCounts || {}, seedFavoriteEpisodes, ackFavoriteEpisodes,
      isFav: (id: number, kind: Kind = "video") => (kind === "video" ? favSet : postFavSet).has(id),
      isLiked: (id: number, ep?: number, kind: Kind = "video") => kind === "post" ? postLikeSet.has(id)
        : ep !== undefined && likeEpSet ? likeEpSet.has(`${id}:${ep}`) : likeSet.has(id),
      isFollowing: (id: number) => followSet.has(id),
      setCollected, setLiked, setFollowing, addHistory, clearHistory, removeHistory, mergePeerLibrary, mergePeerLibraries, exportSourceLibraries,
      readSourceLibrarySnapshot, removeOtherSourceFavorite,
      actionPending, toggleLikeLocal, toggleFavLocal, toggleFollowLocal,
    };
  }, [rev, drawTick, setUser, setGuestSource, setAccountEnabled, setAccountFeatures, setSilentReloginEnabled, resetUnsupported, restoreSession, generation, logout, retrySync, seedFavoriteEpisodes, ackFavoriteEpisodes, setCollected, setLiked, setFollowing, addHistory, clearHistory, removeHistory, mergePeerLibrary, mergePeerLibraries, exportSourceLibraries, readSourceLibrarySnapshot, removeOtherSourceFavorite, actionPending, toggleLikeLocal, toggleFavLocal, toggleFollowLocal]);
}
