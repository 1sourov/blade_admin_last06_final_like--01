import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Bookmark,
  Check,
  Database,
  Film,
  Heart,
  Loader2,
  MessageSquare,
  Phone,
  RefreshCw,
  Search,
  Send,
  Share2,
  UserCheck,
  UserPlus,
  Users,
} from 'lucide-react';
import { AddUserModal } from '../components/AddUserModal';
import { SqlSetupModal } from '../components/SqlSetupModal';
import { Avatar } from '../components/ui/Avatar';
import { TableSkeleton } from '../components/ui/Skeletons';
import { useToast } from '../components/ui/ToastProvider';
import { formatCompactNumber, isSafeHttpUrl } from '../lib/formatters';
import { inspectSupabaseSchema } from '../lib/schemaInspector';
import { getSupabaseClient } from '../lib/supabaseClient';
import {
  executeDemoFollowAll,
  executeDemoVideoEngagement,
  fetchDemoEngagementDirectory,
  fetchDemoUserEngagementStatus,
} from '../services/adminApi';
import type {
  AppUser,
  DemoEngagementStatus,
  DemoVideoEngagementAction,
  SchemaInspectionResult,
  VideoRecord,
} from '../types/blade';

interface DemoEngagementPageProps {
  schema: SchemaInspectionResult;
  onSelectUser: (userId: string) => void;
  onSchemaUpdated?: (next: SchemaInspectionResult) => void;
}

const PRESET_COMMENTS = [
  'Nice!',
  'Beautiful!',
  'Amazing!',
  'Love this!',
  'Awesome!',
  'Superb!',
  'Great video!',
  'Keep it up!',
] as const;

type VideoEngagementFilter =
  | 'not_liked'
  | 'not_commented'
  | 'not_shared'
  | 'not_saved'
  | 'pending'
  | 'all';

type DirectoryViewTab = 'videos' | 'accounts';

export function DemoEngagementPage({
  schema,
  onSelectUser,
  onSchemaUpdated,
}: DemoEngagementPageProps) {
  const { pushToast } = useToast();
  const commentInputRef = useRef<HTMLInputElement | null>(null);
  const busyRef = useRef(false);
  const realtimeTimerRef = useRef<number | null>(null);
  const selectedDemoIdRef = useRef<string | null>(null);

  const [demoUsers, setDemoUsers] = useState<AppUser[]>([]);
  const [allUsers, setAllUsers] = useState<AppUser[]>([]);
  const [allUsersCount, setAllUsersCount] = useState(0);
  const [videos, setVideos] = useState<VideoRecord[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [demoSearch, setDemoSearch] = useState('');
  const [videoSearch, setVideoSearch] = useState('');
  const [accountSearch, setAccountSearch] = useState('');
  const [directoryTab, setDirectoryTab] = useState<DirectoryViewTab>('videos');
  const [videoFilter, setVideoFilter] = useState<VideoEngagementFilter>('not_liked');

  const [selectedDemoId, setSelectedDemoId] = useState<string | null>(null);
  const [selectedVideoIds, setSelectedVideoIds] = useState<Set<string>>(new Set());
  const [selectedFollowIds, setSelectedFollowIds] = useState<Set<string>>(new Set());

  const [statusLoading, setStatusLoading] = useState(false);
  const [demoStatus, setDemoStatus] = useState<DemoEngagementStatus>({
    likedVideoIds: [],
    commentedVideoIds: [],
    savedVideoIds: [],
    sharedVideoIds: [],
    followedUserIds: [],
  });

  const [customComment, setCustomComment] = useState('');
  const [skipExistingComments, setSkipExistingComments] = useState(true);
  const [busyAction, setBusyAction] = useState<
    DemoVideoEngagementAction | 'follow' | null
  >(null);
  const [showAddUserModal, setShowAddUserModal] = useState(false);
  const [showSqlModal, setShowSqlModal] = useState(false);

  useEffect(() => {
    busyRef.current = busyAction !== null;
  }, [busyAction]);

  useEffect(() => {
    selectedDemoIdRef.current = selectedDemoId;
  }, [selectedDemoId]);

  const needsEngagementSql =
    !schema.rawRpcs.includes('admin_demo_engage_videos') ||
    !schema.rawRpcs.includes('admin_demo_follow_all') ||
    !schema.rawRpcs.includes('admin_get_demo_engagement_status') ||
    !schema.rawRpcs.includes('get_blade_migration_version') ||
    (schema.migrationVersion ?? 0) < 17 ||
    !schema.videos?.sharesCol ||
    !schema.videos?.savesCol;

  const loadDirectory = useCallback(
    async (silent = false) => {
      if (!silent) setLoading(true);
      setError(null);
      try {
        const res = await fetchDemoEngagementDirectory(schema);
        setDemoUsers(res.demoUsers);
        setAllUsers(res.allUsers);
        setAllUsersCount(res.allUsersCount);
        setVideos(res.videos);
        setSelectedDemoId((prev) => {
          if (prev && res.demoUsers.some((u) => u.id === prev)) return prev;
          return res.demoUsers[0]?.id ?? null;
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Failed to load Demo IDs and videos.';
        setError(msg);
      } finally {
        setLoading(false);
      }
    },
    [schema]
  );

  const loadSelectedStatus = useCallback(
    async (demoId: string | null, silent = false) => {
      if (!demoId) {
        setDemoStatus({
          likedVideoIds: [],
          commentedVideoIds: [],
          savedVideoIds: [],
          sharedVideoIds: [],
          followedUserIds: [],
        });
        return;
      }
      if (!silent) setStatusLoading(true);
      try {
        const st = await fetchDemoUserEngagementStatus(schema, demoId);
        if (selectedDemoIdRef.current === demoId) {
          setDemoStatus(st);
        }
      } catch {
        // Non-fatal; keep existing status snapshot
      } finally {
        setStatusLoading(false);
      }
    },
    [schema]
  );

  useEffect(() => {
    void loadDirectory(false);
  }, [loadDirectory]);

  useEffect(() => {
    setSelectedVideoIds(new Set());
    setSelectedFollowIds(new Set());
    void loadSelectedStatus(selectedDemoId, false);
  }, [selectedDemoId, loadSelectedStatus]);

  useEffect(() => {
    const supabase = getSupabaseClient();
    const channel = supabase.channel('blade-demo-engagement-realtime');
    const tables = Array.from(
      new Set(
        [
          schema.users?.table,
          schema.videos?.table,
          schema.comments?.table,
          schema.likesTable,
          schema.savesTable,
          schema.sharesTable,
          schema.followersTable,
        ].filter(Boolean) as string[]
      )
    );

    const scheduleRealtimeSync = () => {
      // Never flood Supabase with overlapping directory reloads while bulk engagement writes are running
      if (busyRef.current) return;
      if (realtimeTimerRef.current !== null) {
        window.clearTimeout(realtimeTimerRef.current);
      }
      realtimeTimerRef.current = window.setTimeout(() => {
        realtimeTimerRef.current = null;
        if (busyRef.current) return;
        void loadDirectory(true);
        if (selectedDemoIdRef.current) {
          void loadSelectedStatus(selectedDemoIdRef.current, true);
        }
      }, 700);
    };

    for (const table of tables) {
      channel.on('postgres_changes', { event: '*', schema: 'public', table }, scheduleRealtimeSync);
    }
    channel.subscribe();
    return () => {
      if (realtimeTimerRef.current !== null) {
        window.clearTimeout(realtimeTimerRef.current);
        realtimeTimerRef.current = null;
      }
      void supabase.removeChannel(channel);
    };
  }, [schema, loadDirectory, loadSelectedStatus]);

  const filteredDemoUsers = useMemo(() => {
    const term = demoSearch.trim().toLowerCase();
    if (!term) return demoUsers;
    return demoUsers.filter(
      (u) =>
        u.name.toLowerCase().includes(term) ||
        u.username.toLowerCase().includes(term) ||
        u.phone.toLowerCase().includes(term) ||
        u.email.toLowerCase().includes(term)
    );
  }, [demoUsers, demoSearch]);

  const selectedDemoUser = useMemo(
    () => demoUsers.find((u) => u.id === selectedDemoId) ?? null,
    [demoUsers, selectedDemoId]
  );

  const likedSet = useMemo(() => new Set(demoStatus.likedVideoIds), [demoStatus.likedVideoIds]);
  const commentedSet = useMemo(
    () => new Set(demoStatus.commentedVideoIds),
    [demoStatus.commentedVideoIds]
  );
  const savedSet = useMemo(() => new Set(demoStatus.savedVideoIds), [demoStatus.savedVideoIds]);
  const sharedSet = useMemo(() => new Set(demoStatus.sharedVideoIds), [demoStatus.sharedVideoIds]);
  const followedSet = useMemo(
    () => new Set(demoStatus.followedUserIds),
    [demoStatus.followedUserIds]
  );

  // Strict unfollowed accounts list: excludes selected Demo ID AND any IDs already followed by it
  const unfollowedUsers = useMemo(() => {
    if (!selectedDemoUser) return [];
    return allUsers.filter(
      (u) => u.id !== selectedDemoUser.id && !followedSet.has(u.id)
    );
  }, [allUsers, selectedDemoUser, followedSet]);

  const filteredUnfollowedUsers = useMemo(() => {
    const term = accountSearch.trim().toLowerCase();
    if (!term) return unfollowedUsers;
    return unfollowedUsers.filter(
      (u) =>
        u.name.toLowerCase().includes(term) ||
        u.username.toLowerCase().includes(term) ||
        u.phone.toLowerCase().includes(term) ||
        u.email.toLowerCase().includes(term)
    );
  }, [unfollowedUsers, accountSearch]);

  // Strict counts across all videos for filter tab badges
  const unlikedVideosCount = useMemo(
    () => videos.filter((v) => !likedSet.has(v.id)).length,
    [videos, likedSet]
  );
  const uncommentedVideosCount = useMemo(
    () => videos.filter((v) => !commentedSet.has(v.id)).length,
    [videos, commentedSet]
  );
  const unsharedVideosCount = useMemo(
    () => videos.filter((v) => !sharedSet.has(v.id)).length,
    [videos, sharedSet]
  );
  const unsavedVideosCount = useMemo(
    () => videos.filter((v) => !savedSet.has(v.id)).length,
    [videos, savedSet]
  );
  const pendingAnyVideosCount = useMemo(
    () =>
      videos.filter(
        (v) =>
          !likedSet.has(v.id) ||
          !commentedSet.has(v.id) ||
          !sharedSet.has(v.id) ||
          !savedSet.has(v.id)
      ).length,
    [videos, likedSet, commentedSet, sharedSet, savedSet]
  );

  // Filter videos strictly by selected action filter + search term
  const filteredVideos = useMemo(() => {
    const term = videoSearch.trim().toLowerCase();
    return videos.filter((v) => {
      if (videoFilter === 'not_liked' && likedSet.has(v.id)) return false;
      if (videoFilter === 'not_commented' && commentedSet.has(v.id)) return false;
      if (videoFilter === 'not_shared' && sharedSet.has(v.id)) return false;
      if (videoFilter === 'not_saved' && savedSet.has(v.id)) return false;
      if (
        videoFilter === 'pending' &&
        likedSet.has(v.id) &&
        commentedSet.has(v.id) &&
        sharedSet.has(v.id) &&
        savedSet.has(v.id)
      ) {
        return false;
      }
      if (!term) return true;
      return (
        v.caption.toLowerCase().includes(term) ||
        v.ownerName.toLowerCase().includes(term) ||
        v.ownerUsername.toLowerCase().includes(term) ||
        v.id.toLowerCase().includes(term)
      );
    });
  }, [videos, videoSearch, videoFilter, likedSet, commentedSet, sharedSet, savedSet]);

  const targetVideoScope = useMemo(() => {
    if (selectedVideoIds.size === 0) return videos;
    return videos.filter((v) => selectedVideoIds.has(v.id));
  }, [videos, selectedVideoIds]);

  const remainingLikes = targetVideoScope.filter((v) => !likedSet.has(v.id)).length;
  const remainingComments = targetVideoScope.filter((v) => !commentedSet.has(v.id)).length;
  const remainingSaves = targetVideoScope.filter((v) => !savedSet.has(v.id)).length;
  const remainingShares = targetVideoScope.filter((v) => !sharedSet.has(v.id)).length;

  const followableTotal = selectedDemoUser ? Math.max(0, allUsersCount - 1) : 0;
  const followedByDemoCount = selectedDemoUser
    ? demoStatus.followedUserIds.filter((id) => id !== selectedDemoUser.id).length
    : 0;
  const remainingFollows = unfollowedUsers.length;

  const handleVideoAction = async (
    action: DemoVideoEngagementAction,
    commentOverride?: string
  ) => {
    if (!selectedDemoUser) {
      pushToast({ title: 'Select a Demo ID first', variant: 'error' });
      return;
    }
    const commentText = (commentOverride ?? customComment).trim();
    if (action === 'comment' && !commentText) {
      pushToast({
        title: 'Comment required',
        description: 'Click a quick comment button or enter a custom comment.',
        variant: 'error',
      });
      commentInputRef.current?.focus();
      return;
    }

    // Strictly exclude videos that already have this action from the selected Demo ID
    const eligibleVideos = targetVideoScope.filter((v) => {
      if (action === 'like') return !likedSet.has(v.id);
      if (action === 'save') return !savedSet.has(v.id);
      if (action === 'share') return !sharedSet.has(v.id);
      if (action === 'comment' && skipExistingComments) return !commentedSet.has(v.id);
      return true;
    });

    const actionLabel =
      action === 'like'
        ? 'Likes'
        : action === 'comment'
        ? 'Comments'
        : action === 'save'
        ? 'Saves'
        : 'Shares';

    if (eligibleVideos.length === 0) {
      pushToast({
        title: `No new ${actionLabel.toLowerCase()} needed`,
        description: `All target videos are already completed by ${
          selectedDemoUser.name || selectedDemoUser.phone
        }.`,
        variant: 'info',
      });
      return;
    }

    const eligibleIds = eligibleVideos.map((v) => v.id);
    setBusyAction(action);
    try {
      const result = await executeDemoVideoEngagement(schema, {
        demoUserId: selectedDemoUser.id,
        action,
        commentText: action === 'comment' ? commentText : undefined,
        videoIds: eligibleIds,
        skipExisting: skipExistingComments,
        hasVerifiedPhoneHint: Boolean(selectedDemoUser.phone.trim()),
      });

      if (result.insertedCount === 0) {
        pushToast({
          title: `No new ${actionLabel.toLowerCase()} added`,
          description: `All ${result.totalTargets} target videos were already completed by ${
            selectedDemoUser.name || selectedDemoUser.phone
          }.`,
          variant: 'info',
        });
      } else {
        pushToast({
          title: `${result.insertedCount} ${actionLabel} applied`,
          description:
            result.skippedCount > 0
              ? `${result.skippedCount} already completed videos were skipped.`
              : `Completed across ${result.totalTargets} videos.`,
          variant: 'success',
        });
      }

      if (action === 'comment' && !commentOverride) {
        setCustomComment('');
      }

      // Optimistically remove completed videos from unacted state immediately
      const eligibleSet = new Set(eligibleIds);
      setDemoStatus((prev) => {
        const mergeUnique = (arr: string[]) => Array.from(new Set([...arr, ...eligibleIds]));
        return {
          ...prev,
          likedVideoIds: action === 'like' ? mergeUnique(prev.likedVideoIds) : prev.likedVideoIds,
          commentedVideoIds:
            action === 'comment' ? mergeUnique(prev.commentedVideoIds) : prev.commentedVideoIds,
          savedVideoIds: action === 'save' ? mergeUnique(prev.savedVideoIds) : prev.savedVideoIds,
          sharedVideoIds: action === 'share' ? mergeUnique(prev.sharedVideoIds) : prev.sharedVideoIds,
        };
      });

      if (result.insertedCount > 0) {
        setVideos((prev) =>
          prev.map((vid) => {
            if (!eligibleSet.has(vid.id)) return vid;
            return {
              ...vid,
              likesCount: action === 'like' ? vid.likesCount + 1 : vid.likesCount,
              commentsCount: action === 'comment' ? vid.commentsCount + 1 : vid.commentsCount,
              sharesCount: action === 'share' ? vid.sharesCount + 1 : vid.sharesCount,
              savesCount: action === 'save' ? vid.savesCount + 1 : vid.savesCount,
            };
          })
        );
      }

      setSelectedVideoIds((prev) => {
        if (prev.size === 0) return prev;
        const next = new Set(prev);
        for (const id of eligibleIds) next.delete(id);
        return next;
      });

      await Promise.all([
        loadDirectory(true),
        loadSelectedStatus(selectedDemoUser.id, true),
      ]);
    } catch (err) {
      pushToast({
        title: 'Engagement action failed',
        description: err instanceof Error ? err.message : 'Unable to apply engagement.',
        variant: 'error',
      });
    } finally {
      setBusyAction(null);
    }
  };

  const handleFollowAll = async () => {
    if (!selectedDemoUser) {
      pushToast({ title: 'Select a Demo ID first', variant: 'error' });
      return;
    }

    // Strictly target ONLY unfollowed accounts
    const scopedAccounts =
      selectedFollowIds.size > 0
        ? unfollowedUsers.filter((u) => selectedFollowIds.has(u.id))
        : unfollowedUsers;

    if (scopedAccounts.length === 0) {
      pushToast({
        title: 'Already following all accounts',
        description: `All accounts are already followed by ${
          selectedDemoUser.name || selectedDemoUser.phone
        }.`,
        variant: 'info',
      });
      return;
    }

    const targetIds = scopedAccounts.map((u) => u.id);
    setBusyAction('follow');
    try {
      const result = await executeDemoFollowAll(schema, {
        demoUserId: selectedDemoUser.id,
        targetUserIds: targetIds,
        hasVerifiedPhoneHint: Boolean(selectedDemoUser.phone.trim()),
      });

      if (result.insertedCount === 0) {
        pushToast({
          title: 'Already following all accounts',
          description: `All ${result.totalTargets} accounts are already followed by ${
            selectedDemoUser.name || selectedDemoUser.phone
          }.`,
          variant: 'info',
        });
      } else {
        pushToast({
          title: `Followed ${result.insertedCount} accounts`,
          description:
            result.skippedCount > 0
              ? `${result.skippedCount} already-followed accounts were skipped.`
              : `Follower and following counts updated.`,
          variant: 'success',
        });
      }

      // Optimistically mark those accounts as followed so they immediately vanish from Unfollowed Accounts
      setDemoStatus((prev) => ({
        ...prev,
        followedUserIds: Array.from(new Set([...prev.followedUserIds, ...targetIds])),
      }));
      setSelectedFollowIds(new Set());

      await Promise.all([
        loadDirectory(true),
        loadSelectedStatus(selectedDemoUser.id, true),
      ]);
    } catch (err) {
      pushToast({
        title: 'Follow action failed',
        description: err instanceof Error ? err.message : 'Unable to follow accounts.',
        variant: 'error',
      });
    } finally {
      setBusyAction(null);
    }
  };

  const toggleVideoCheckbox = (videoId: string) => {
    setSelectedVideoIds((prev) => {
      const next = new Set(prev);
      if (next.has(videoId)) next.delete(videoId);
      else next.add(videoId);
      return next;
    });
  };

  const toggleFollowCheckbox = (userId: string) => {
    setSelectedFollowIds((prev) => {
      const next = new Set(prev);
      if (next.has(userId)) next.delete(userId);
      else next.add(userId);
      return next;
    });
  };

  const allVisibleSelected =
    filteredVideos.length > 0 && filteredVideos.every((v) => selectedVideoIds.has(v.id));

  const toggleAllVisibleVideos = () => {
    if (allVisibleSelected) {
      setSelectedVideoIds((prev) => {
        const next = new Set(prev);
        for (const v of filteredVideos) next.delete(v.id);
        return next;
      });
    } else {
      setSelectedVideoIds((prev) => {
        const next = new Set(prev);
        for (const v of filteredVideos) next.add(v.id);
        return next;
      });
    }
  };

  const allVisibleUnfollowedSelected =
    filteredUnfollowedUsers.length > 0 &&
    filteredUnfollowedUsers.every((u) => selectedFollowIds.has(u.id));

  const toggleAllVisibleUnfollowed = () => {
    if (allVisibleUnfollowedSelected) {
      setSelectedFollowIds((prev) => {
        const next = new Set(prev);
        for (const u of filteredUnfollowedUsers) next.delete(u.id);
        return next;
      });
    } else {
      setSelectedFollowIds((prev) => {
        const next = new Set(prev);
        for (const u of filteredUnfollowedUsers) next.add(u.id);
        return next;
      });
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-4">
        <div>
          <h1 className="font-display text-2xl font-bold text-zinc-950">
            Likes, Comments &amp; Demo Engagement
          </h1>
          <p className="text-sm text-zinc-600 mt-0.5">
            Only accounts created with a phone number are counted as Demo IDs. Select a Demo ID to
            apply non-duplicate likes, comments, follows, shares, and saves.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={() => {
              void loadDirectory(false);
              if (selectedDemoId) void loadSelectedStatus(selectedDemoId, true);
            }}
            disabled={loading}
            className="inline-flex items-center gap-2 px-3.5 py-2 text-xs font-semibold text-zinc-800 bg-white border border-zinc-300 rounded-md hover:bg-zinc-50 transition-colors"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
          <button
            type="button"
            onClick={() => setShowAddUserModal(true)}
            className="inline-flex items-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-md transition-colors"
          >
            <UserPlus className="w-3.5 h-3.5" />
            Create Demo ID
          </button>
        </div>
      </div>

      {/* SQL Migration v17 Prompt */}
      {needsEngagementSql && (
        <div className="bg-zinc-950 text-white rounded-lg p-4 flex flex-wrap items-center justify-between gap-4 border border-zinc-800">
          <div className="text-xs space-y-1">
            <div className="font-semibold text-sm">
              Supabase SQL Update v17 Required for Shares, Saves &amp; Instant Bulk Engagement
            </div>
            <p className="text-zinc-300">
              Run non-destructive SQL migration v17 to install{' '}
              <span className="font-mono">shares_count</span>,{' '}
              <span className="font-mono">saves_count</span>, and fast set-based{' '}
              <span className="font-mono">admin_demo_engage_videos()</span> /{' '}
              <span className="font-mono">admin_demo_follow_all()</span> RPCs.
            </p>
          </div>
          <button
            type="button"
            onClick={() => setShowSqlModal(true)}
            className="inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold bg-red-600 hover:bg-red-700 text-white rounded-md whitespace-nowrap shrink-0"
          >
            <Database className="w-3.5 h-3.5" />
            Open SQL Migration
          </button>
        </div>
      )}

      {/* Summary KPIs */}
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
        <div className="bg-zinc-950 text-white border border-zinc-900 rounded-lg p-4">
          <div className="text-xs font-medium text-zinc-400">Total Demo IDs (Phone Verified)</div>
          <div className="text-2xl font-bold mt-1.5 tabular-nums">
            {formatCompactNumber(demoUsers.length)}
          </div>
        </div>
        <div className="bg-white border border-zinc-200 rounded-lg p-4">
          <div className="text-xs font-medium text-zinc-500">Unfollowed Accounts Left</div>
          <div className="text-2xl font-bold text-zinc-950 mt-1.5 tabular-nums">
            {selectedDemoUser
              ? formatCompactNumber(remainingFollows)
              : formatCompactNumber(allUsersCount)}
          </div>
        </div>
        <div className="bg-white border border-zinc-200 rounded-lg p-4">
          <div className="text-xs font-medium text-zinc-500">Unliked Videos Left</div>
          <div className="text-2xl font-bold text-zinc-950 mt-1.5 tabular-nums">
            {selectedDemoUser
              ? formatCompactNumber(unlikedVideosCount)
              : formatCompactNumber(videos.length)}
          </div>
        </div>
        <div className="bg-white border border-zinc-200 rounded-lg p-4">
          <div className="text-xs font-medium text-zinc-500">Target Scope</div>
          <div className="text-2xl font-bold text-zinc-950 mt-1.5 tabular-nums">
            {selectedVideoIds.size > 0
              ? `${selectedVideoIds.size} Selected`
              : `All ${videos.length}`}
          </div>
        </div>
      </div>

      {error && (
        <div className="p-4 rounded-lg bg-red-50 border border-red-200 text-sm text-red-700 flex items-center justify-between gap-3">
          <span>{error}</span>
          <button
            type="button"
            onClick={() => void loadDirectory(false)}
            className="px-3 py-1.5 text-xs font-semibold text-red-700 bg-white border border-red-300 rounded-md hover:bg-red-50 shrink-0"
          >
            Retry
          </button>
        </div>
      )}

      {/* Main Split Workspace */}
      <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
        {/* Left Panel: Demo IDs List */}
        <section className="lg:col-span-4 bg-white border border-zinc-200 rounded-lg overflow-hidden">
          <div className="p-4 border-b border-zinc-200 space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-bold text-zinc-950">Demo IDs</h2>
              <span className="text-xs font-semibold text-zinc-500 tabular-nums">
                {filteredDemoUsers.length} of {demoUsers.length}
              </span>
            </div>
            <div className="relative">
              <Search className="w-4 h-4 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={demoSearch}
                onChange={(e) => setDemoSearch(e.target.value)}
                placeholder="Search name, @username, or phone…"
                className="w-full pl-9 pr-3 py-2 text-xs border border-zinc-300 rounded-md focus:outline-none focus:ring-2 focus:ring-red-600"
              />
            </div>
          </div>

          {loading ? (
            <div className="p-4">
              <TableSkeleton rows={6} cols={2} />
            </div>
          ) : filteredDemoUsers.length === 0 ? (
            <div className="py-12 px-6 text-center">
              <Users className="w-8 h-8 text-zinc-300 mx-auto" />
              <p className="text-sm font-semibold text-zinc-950 mt-3">
                {demoUsers.length === 0
                  ? 'No Demo IDs with phone numbers found'
                  : 'No matching Demo IDs'}
              </p>
              <p className="text-xs text-zinc-500 mt-1">
                {demoUsers.length === 0
                  ? 'Create an account with a phone number to add it as a Demo ID.'
                  : 'Try a different name, username, or phone number.'}
              </p>
              {demoUsers.length === 0 && (
                <button
                  type="button"
                  onClick={() => setShowAddUserModal(true)}
                  className="mt-4 inline-flex items-center gap-1.5 px-3.5 py-2 text-xs font-semibold text-white bg-red-600 hover:bg-red-700 rounded-md"
                >
                  <UserPlus className="w-3.5 h-3.5" />
                  Create First Demo ID
                </button>
              )}
            </div>
          ) : (
            <div className="max-h-[640px] overflow-y-auto divide-y divide-zinc-200">
              {filteredDemoUsers.map((demo) => {
                const isSelected = demo.id === selectedDemoId;
                return (
                  <button
                    key={demo.id}
                    type="button"
                    onClick={() => setSelectedDemoId(demo.id)}
                    className={`w-full text-left px-4 py-3 flex items-center gap-3 transition-colors ${
                      isSelected
                        ? 'bg-zinc-950 text-white'
                        : 'hover:bg-zinc-50 text-zinc-950'
                    }`}
                  >
                    <Avatar
                      src={demo.avatarUrl}
                      name={demo.name || demo.username || demo.phone}
                      size="sm"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-xs font-bold truncate">
                          {demo.name || demo.username || 'Demo Account'}
                        </span>
                        {isSelected && (
                          <span className="text-[11px] font-semibold text-red-400 shrink-0">
                            Selected
                          </span>
                        )}
                      </div>
                      <div
                        className={`text-[11px] truncate ${
                          isSelected ? 'text-zinc-300' : 'text-zinc-500'
                        }`}
                      >
                        {demo.username ? `@${demo.username}` : demo.email}
                      </div>
                      <div
                        className={`flex items-center gap-1.5 text-[11px] font-mono mt-0.5 truncate ${
                          isSelected ? 'text-zinc-300' : 'text-zinc-600'
                        }`}
                      >
                        <Phone className="w-3 h-3 shrink-0" />
                        <span>{demo.phone}</span>
                      </div>
                    </div>
                  </button>
                );
              })}
            </div>
          )}
        </section>

        {/* Right Panel: Selected Demo ID Action Console + Filtered Videos / Unfollowed Accounts */}
        <section className="lg:col-span-8 space-y-5">
          {!selectedDemoUser ? (
            <div className="bg-white border border-zinc-200 rounded-lg p-12 text-center">
              <Users className="w-9 h-9 text-zinc-300 mx-auto" />
              <h2 className="text-base font-bold text-zinc-950 mt-3">
                Select a Demo ID to Manage Engagement
              </h2>
              <p className="text-xs text-zinc-500 mt-1 max-w-md mx-auto">
                Choose any phone-verified Demo ID from the left list, or create a new Demo ID with
                a phone number to start liking, commenting, following, sharing, and saving.
              </p>
            </div>
          ) : (
            <>
              {/* Active Demo ID Control Card */}
              <div className="bg-white border border-zinc-200 rounded-lg p-5 space-y-5">
                <div className="flex flex-wrap items-center justify-between gap-4 pb-4 border-b border-zinc-200">
                  <div className="flex items-center gap-3 min-w-0">
                    <Avatar
                      src={selectedDemoUser.avatarUrl}
                      name={selectedDemoUser.name || selectedDemoUser.username}
                      size="md"
                    />
                    <div className="min-w-0">
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => onSelectUser(selectedDemoUser.id)}
                          className="text-base font-bold text-zinc-950 hover:text-red-600 truncate"
                        >
                          {selectedDemoUser.name || selectedDemoUser.username || 'Demo ID'}
                        </button>
                      </div>
                      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-zinc-600 mt-0.5">
                        {selectedDemoUser.username && <span>@{selectedDemoUser.username}</span>}
                        <span className="font-mono text-zinc-800">{selectedDemoUser.phone}</span>
                        <span className="tabular-nums">
                          {formatCompactNumber(selectedDemoUser.followingCount)} following
                        </span>
                        <span className="tabular-nums">
                          {formatCompactNumber(selectedDemoUser.followersCount)} followers
                        </span>
                      </div>
                    </div>
                  </div>

                  <div className="flex items-center gap-2">
                    {statusLoading && (
                      <span className="inline-flex items-center gap-1.5 text-xs text-zinc-500">
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        Syncing status…
                      </span>
                    )}
                    {selectedVideoIds.size > 0 && (
                      <button
                        type="button"
                        onClick={() => setSelectedVideoIds(new Set())}
                        className="px-3 py-1.5 text-xs font-semibold text-zinc-700 bg-zinc-100 hover:bg-zinc-200 rounded-md"
                      >
                        Clear Video Selection ({selectedVideoIds.size})
                      </button>
                    )}
                  </div>
                </div>

                {/* Primary Engagement Action Buttons (Like, Comment, Follow, Share, Save) */}
                <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-5 gap-3">
                  {/* LIKE */}
                  <button
                    type="button"
                    disabled={busyAction !== null || remainingLikes === 0}
                    onClick={() => void handleVideoAction('like')}
                    className="flex flex-col items-start justify-between p-3.5 rounded-lg border border-zinc-200 bg-white hover:border-red-600 hover:bg-red-50/40 transition-colors text-left disabled:opacity-50"
                  >
                    <div className="flex items-center justify-between w-full">
                      <span className="inline-flex items-center gap-1.5 text-xs font-bold text-zinc-950">
                        {busyAction === 'like' ? (
                          <Loader2 className="w-4 h-4 animate-spin text-red-600" />
                        ) : (
                          <Heart className="w-4 h-4 text-red-600" />
                        )}
                        Like
                      </span>
                      <span className="text-[11px] font-semibold text-zinc-500 tabular-nums">
                        {remainingLikes} left
                      </span>
                    </div>
                    <div className="text-[11px] text-zinc-500 mt-2 tabular-nums">
                      {likedSet.size} / {videos.length} liked
                    </div>
                  </button>

                  {/* COMMENT (scrolls/focuses composer) */}
                  <button
                    type="button"
                    disabled={busyAction !== null || targetVideoScope.length === 0}
                    onClick={() => {
                      setDirectoryTab('videos');
                      setVideoFilter('not_commented');
                      commentInputRef.current?.focus();
                    }}
                    className="flex flex-col items-start justify-between p-3.5 rounded-lg border border-zinc-200 bg-white hover:border-zinc-950 hover:bg-zinc-50 transition-colors text-left disabled:opacity-50"
                  >
                    <div className="flex items-center justify-between w-full">
                      <span className="inline-flex items-center gap-1.5 text-xs font-bold text-zinc-950">
                        {busyAction === 'comment' ? (
                          <Loader2 className="w-4 h-4 animate-spin text-zinc-900" />
                        ) : (
                          <MessageSquare className="w-4 h-4 text-zinc-900" />
                        )}
                        Comment
                      </span>
                      <span className="text-[11px] font-semibold text-zinc-500 tabular-nums">
                        {remainingComments} left
                      </span>
                    </div>
                    <div className="text-[11px] text-zinc-500 mt-2 tabular-nums">
                      {commentedSet.size} / {videos.length} commented
                    </div>
                  </button>

                  {/* FOLLOW */}
                  <button
                    type="button"
                    disabled={busyAction !== null || remainingFollows === 0}
                    onClick={() => void handleFollowAll()}
                    className="flex flex-col items-start justify-between p-3.5 rounded-lg border border-zinc-200 bg-white hover:border-zinc-950 hover:bg-zinc-50 transition-colors text-left disabled:opacity-50"
                  >
                    <div className="flex items-center justify-between w-full">
                      <span className="inline-flex items-center gap-1.5 text-xs font-bold text-zinc-950">
                        {busyAction === 'follow' ? (
                          <Loader2 className="w-4 h-4 animate-spin text-zinc-900" />
                        ) : (
                          <UserCheck className="w-4 h-4 text-zinc-900" />
                        )}
                        Follow
                      </span>
                      <span className="text-[11px] font-semibold text-zinc-500 tabular-nums">
                        {remainingFollows} left
                      </span>
                    </div>
                    <div className="text-[11px] text-zinc-500 mt-2 tabular-nums">
                      {followedByDemoCount} / {followableTotal} accounts
                    </div>
                  </button>

                  {/* SHARE */}
                  <button
                    type="button"
                    disabled={busyAction !== null || remainingShares === 0}
                    onClick={() => void handleVideoAction('share')}
                    className="flex flex-col items-start justify-between p-3.5 rounded-lg border border-zinc-200 bg-white hover:border-zinc-950 hover:bg-zinc-50 transition-colors text-left disabled:opacity-50"
                  >
                    <div className="flex items-center justify-between w-full">
                      <span className="inline-flex items-center gap-1.5 text-xs font-bold text-zinc-950">
                        {busyAction === 'share' ? (
                          <Loader2 className="w-4 h-4 animate-spin text-zinc-900" />
                        ) : (
                          <Share2 className="w-4 h-4 text-zinc-900" />
                        )}
                        Share
                      </span>
                      <span className="text-[11px] font-semibold text-zinc-500 tabular-nums">
                        {remainingShares} left
                      </span>
                    </div>
                    <div className="text-[11px] text-zinc-500 mt-2 tabular-nums">
                      {sharedSet.size} / {videos.length} shared
                    </div>
                  </button>

                  {/* SAVE */}
                  <button
                    type="button"
                    disabled={busyAction !== null || remainingSaves === 0}
                    onClick={() => void handleVideoAction('save')}
                    className="flex flex-col items-start justify-between p-3.5 rounded-lg border border-zinc-200 bg-white hover:border-zinc-950 hover:bg-zinc-50 transition-colors text-left disabled:opacity-50"
                  >
                    <div className="flex items-center justify-between w-full">
                      <span className="inline-flex items-center gap-1.5 text-xs font-bold text-zinc-950">
                        {busyAction === 'save' ? (
                          <Loader2 className="w-4 h-4 animate-spin text-zinc-900" />
                        ) : (
                          <Bookmark className="w-4 h-4 text-zinc-900" />
                        )}
                        Save
                      </span>
                      <span className="text-[11px] font-semibold text-zinc-500 tabular-nums">
                        {remainingSaves} left
                      </span>
                    </div>
                    <div className="text-[11px] text-zinc-500 mt-2 tabular-nums">
                      {savedSet.size} / {videos.length} saved
                    </div>
                  </button>
                </div>

                {/* Preset Comments & Custom Comment Studio */}
                <div className="pt-4 border-t border-zinc-200 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div>
                      <h3 className="text-xs font-bold text-zinc-950">
                        Ready-Made Comments (One-Click Post)
                      </h3>
                      <p className="text-[11px] text-zinc-500">
                        Click any preset comment to post it from{' '}
                        <span className="font-semibold text-zinc-800">
                          {selectedDemoUser.name || selectedDemoUser.phone}
                        </span>{' '}
                        onto {selectedVideoIds.size > 0 ? `${selectedVideoIds.size} selected` : 'uncommented'}{' '}
                        videos.
                      </p>
                    </div>
                    <label className="inline-flex items-center gap-2 text-xs text-zinc-700 cursor-pointer select-none">
                      <input
                        type="checkbox"
                        checked={skipExistingComments}
                        onChange={(e) => setSkipExistingComments(e.target.checked)}
                        className="rounded border-zinc-300 text-red-600 focus:ring-red-600"
                      />
                      <span>Skip videos already commented by this ID</span>
                    </label>
                  </div>

                  <div className="flex flex-wrap gap-2">
                    {PRESET_COMMENTS.map((preset) => (
                      <button
                        key={preset}
                        type="button"
                        disabled={
                          busyAction !== null ||
                          (skipExistingComments ? remainingComments === 0 : targetVideoScope.length === 0)
                        }
                        onClick={() => void handleVideoAction('comment', preset)}
                        className="px-3 py-1.5 text-xs font-semibold text-zinc-900 bg-zinc-100 hover:bg-zinc-950 hover:text-white border border-zinc-200 rounded-md transition-colors disabled:opacity-50"
                      >
                        {preset}
                      </button>
                    ))}
                  </div>

                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      void handleVideoAction('comment');
                    }}
                    className="flex flex-col sm:flex-row gap-2.5 pt-1"
                  >
                    <input
                      ref={commentInputRef}
                      type="text"
                      value={customComment}
                      onChange={(e) => setCustomComment(e.target.value)}
                      maxLength={1000}
                      placeholder="Write a custom comment to post across uncommented videos…"
                      className="flex-1 px-3 py-2 text-xs border border-zinc-300 rounded-md focus:outline-none focus:ring-2 focus:ring-red-600"
                    />
                    <button
                      type="submit"
                      disabled={
                        busyAction !== null ||
                        !customComment.trim() ||
                        (skipExistingComments ? remainingComments === 0 : targetVideoScope.length === 0)
                      }
                      className="inline-flex items-center justify-center gap-1.5 px-4 py-2 text-xs font-semibold text-white bg-zinc-950 hover:bg-zinc-800 rounded-md transition-colors disabled:opacity-50 whitespace-nowrap"
                    >
                      {busyAction === 'comment' ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Send className="w-3.5 h-3.5" />
                      )}
                      Post Comment
                    </button>
                  </form>
                </div>
              </div>

              {/* Filtered Directory Card: Videos vs Unfollowed Accounts */}
              <div className="bg-white border border-zinc-200 rounded-lg overflow-hidden">
                <div className="p-4 border-b border-zinc-200 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex items-center gap-1 p-1 bg-zinc-100 rounded-md">
                      <button
                        type="button"
                        onClick={() => setDirectoryTab('videos')}
                        className={`px-3 py-1.5 text-xs font-semibold rounded transition-colors ${
                          directoryTab === 'videos'
                            ? 'bg-zinc-950 text-white'
                            : 'text-zinc-600 hover:text-zinc-950'
                        }`}
                      >
                        Videos ({filteredVideos.length})
                      </button>
                      <button
                        type="button"
                        onClick={() => setDirectoryTab('accounts')}
                        className={`px-3 py-1.5 text-xs font-semibold rounded transition-colors ${
                          directoryTab === 'accounts'
                            ? 'bg-zinc-950 text-white'
                            : 'text-zinc-600 hover:text-zinc-950'
                        }`}
                      >
                        Unfollowed Accounts ({unfollowedUsers.length})
                      </button>
                    </div>

                    <div className="relative w-full sm:w-64">
                      <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2" />
                      <input
                        type="text"
                        value={directoryTab === 'videos' ? videoSearch : accountSearch}
                        onChange={(e) =>
                          directoryTab === 'videos'
                            ? setVideoSearch(e.target.value)
                            : setAccountSearch(e.target.value)
                        }
                        placeholder={
                          directoryTab === 'videos'
                            ? 'Search videos…'
                            : 'Search unfollowed accounts…'
                        }
                        className="w-full pl-8 pr-3 py-1.5 text-xs border border-zinc-300 rounded-md focus:outline-none focus:ring-2 focus:ring-red-600"
                      />
                    </div>
                  </div>

                  {directoryTab === 'videos' ? (
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <div className="flex flex-wrap items-center gap-1.5">
                        {(
                          [
                            { id: 'not_liked', label: 'Unliked Only', count: unlikedVideosCount },
                            {
                              id: 'not_commented',
                              label: 'Uncommented',
                              count: uncommentedVideosCount,
                            },
                            { id: 'not_shared', label: 'Unshared', count: unsharedVideosCount },
                            { id: 'not_saved', label: 'Unsaved', count: unsavedVideosCount },
                            { id: 'pending', label: 'Pending Any', count: pendingAnyVideosCount },
                            { id: 'all', label: 'All Videos', count: videos.length },
                          ] as const
                        ).map((tab) => (
                          <button
                            key={tab.id}
                            type="button"
                            onClick={() => setVideoFilter(tab.id)}
                            className={`px-2.5 py-1 text-[11px] font-semibold rounded border transition-colors tabular-nums ${
                              videoFilter === tab.id
                                ? 'bg-red-600 text-white border-red-600'
                                : 'bg-white text-zinc-700 border-zinc-200 hover:bg-zinc-50'
                            }`}
                          >
                            {tab.label} ({tab.count})
                          </button>
                        ))}
                      </div>
                      <span className="text-[11px] text-zinc-500">
                        Already completed items are automatically filtered out.
                      </span>
                    </div>
                  ) : (
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                      <p className="text-[11px] text-zinc-500">
                        Only showing accounts not yet followed by{' '}
                        <span className="font-semibold text-zinc-800">
                          {selectedDemoUser.name || selectedDemoUser.phone}
                        </span>
                        . Already-followed accounts are excluded.
                      </p>
                      {unfollowedUsers.length > 0 && (
                        <button
                          type="button"
                          disabled={busyAction !== null}
                          onClick={() => void handleFollowAll()}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-white bg-zinc-950 hover:bg-zinc-800 rounded-md disabled:opacity-50"
                        >
                          {busyAction === 'follow' ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <UserCheck className="w-3.5 h-3.5" />
                          )}
                          {selectedFollowIds.size > 0
                            ? `Follow Selected (${selectedFollowIds.size})`
                            : `Follow All Unfollowed (${unfollowedUsers.length})`}
                        </button>
                      )}
                    </div>
                  )}
                </div>

                {loading ? (
                  <TableSkeleton rows={6} cols={6} />
                ) : directoryTab === 'videos' ? (
                  filteredVideos.length === 0 ? (
                    <div className="py-12 px-6 text-center">
                      <Film className="w-8 h-8 text-zinc-300 mx-auto" />
                      <p className="text-sm font-semibold text-zinc-950 mt-3">
                        {videos.length === 0
                          ? 'No videos found'
                          : 'No remaining videos in this filter'}
                      </p>
                      <p className="text-xs text-zinc-500 mt-1">
                        {videos.length > 0 &&
                          'All videos for this action have already been completed by this Demo ID.'}
                      </p>
                    </div>
                  ) : (
                    <div className="overflow-x-auto max-h-[520px] overflow-y-auto">
                      <table className="w-full text-left border-collapse">
                        <thead className="sticky top-0 z-10 bg-zinc-50 border-b border-zinc-200 text-[11px] font-semibold text-zinc-500">
                          <tr>
                            <th className="py-2.5 px-3 w-10">
                              <input
                                type="checkbox"
                                checked={allVisibleSelected}
                                onChange={toggleAllVisibleVideos}
                                aria-label="Select all visible videos"
                                className="rounded border-zinc-300 text-red-600 focus:ring-red-600"
                              />
                            </th>
                            <th className="py-2.5 px-3">Video</th>
                            <th className="py-2.5 px-3 text-right">Likes</th>
                            <th className="py-2.5 px-3 text-right">Comments</th>
                            <th className="py-2.5 px-3 text-right">Shares</th>
                            <th className="py-2.5 px-3 text-right">Saves</th>
                            <th className="py-2.5 px-3">Demo ID Status</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-zinc-200 text-xs">
                          {filteredVideos.map((vid) => {
                            const isChecked = selectedVideoIds.has(vid.id);
                            const isLiked = likedSet.has(vid.id);
                            const isCommented = commentedSet.has(vid.id);
                            const isShared = sharedSet.has(vid.id);
                            const isSaved = savedSet.has(vid.id);
                            const creatorFollowed = followedSet.has(vid.ownerId);

                            return (
                              <tr
                                key={vid.id}
                                className={isChecked ? 'bg-red-50/40' : 'hover:bg-zinc-50'}
                              >
                                <td className="py-2.5 px-3">
                                  <input
                                    type="checkbox"
                                    checked={isChecked}
                                    onChange={() => toggleVideoCheckbox(vid.id)}
                                    aria-label={`Select ${vid.caption || vid.id}`}
                                    className="rounded border-zinc-300 text-red-600 focus:ring-red-600"
                                  />
                                </td>
                                <td className="py-2.5 px-3">
                                  <div className="flex items-center gap-2.5 min-w-[200px]">
                                    {vid.thumbnailUrl && isSafeHttpUrl(vid.thumbnailUrl) ? (
                                      <img
                                        src={vid.thumbnailUrl}
                                        alt={vid.caption || 'Video'}
                                        className="w-9 h-12 rounded object-cover bg-zinc-100 shrink-0"
                                      />
                                    ) : (
                                      <div className="w-9 h-12 rounded bg-zinc-100 flex items-center justify-center shrink-0">
                                        <Film className="w-4 h-4 text-zinc-400" />
                                      </div>
                                    )}
                                    <div className="min-w-0">
                                      <div className="font-semibold text-zinc-950 truncate max-w-[220px]">
                                        {vid.caption || 'Untitled video'}
                                      </div>
                                      <button
                                        type="button"
                                        onClick={() => vid.ownerId && onSelectUser(vid.ownerId)}
                                        className="text-[11px] text-zinc-500 hover:text-red-600 truncate block"
                                      >
                                        {vid.ownerUsername
                                          ? `@${vid.ownerUsername}`
                                          : vid.ownerName || vid.ownerId.slice(0, 8)}
                                        {creatorFollowed ? ' · Following' : ''}
                                      </button>
                                    </div>
                                  </div>
                                </td>
                                <td className="py-2.5 px-3 text-right font-semibold tabular-nums text-zinc-900">
                                  {formatCompactNumber(vid.likesCount)}
                                </td>
                                <td className="py-2.5 px-3 text-right font-semibold tabular-nums text-zinc-900">
                                  {formatCompactNumber(vid.commentsCount)}
                                </td>
                                <td className="py-2.5 px-3 text-right font-semibold tabular-nums text-zinc-900">
                                  {formatCompactNumber(vid.sharesCount)}
                                </td>
                                <td className="py-2.5 px-3 text-right font-semibold tabular-nums text-zinc-900">
                                  {formatCompactNumber(vid.savesCount)}
                                </td>
                                <td className="py-2.5 px-3 whitespace-nowrap">
                                  <div className="flex flex-wrap items-center gap-2 text-[11px]">
                                    <span
                                      className={`inline-flex items-center gap-0.5 ${
                                        isLiked ? 'text-red-600 font-semibold' : 'text-zinc-400'
                                      }`}
                                    >
                                      {isLiked && <Check className="w-3 h-3" />}
                                      Like
                                    </span>
                                    <span
                                      className={`inline-flex items-center gap-0.5 ${
                                        isCommented
                                          ? 'text-zinc-950 font-semibold'
                                          : 'text-zinc-400'
                                      }`}
                                    >
                                      {isCommented && <Check className="w-3 h-3" />}
                                      Comment
                                    </span>
                                    <span
                                      className={`inline-flex items-center gap-0.5 ${
                                        isShared ? 'text-zinc-950 font-semibold' : 'text-zinc-400'
                                      }`}
                                    >
                                      {isShared && <Check className="w-3 h-3" />}
                                      Share
                                    </span>
                                    <span
                                      className={`inline-flex items-center gap-0.5 ${
                                        isSaved ? 'text-zinc-950 font-semibold' : 'text-zinc-400'
                                      }`}
                                    >
                                      {isSaved && <Check className="w-3 h-3" />}
                                      Save
                                    </span>
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )
                ) : filteredUnfollowedUsers.length === 0 ? (
                  <div className="py-12 px-6 text-center">
                    <UserCheck className="w-8 h-8 text-zinc-300 mx-auto" />
                    <p className="text-sm font-semibold text-zinc-950 mt-3">
                      {unfollowedUsers.length === 0
                        ? 'All accounts already followed'
                        : 'No matching unfollowed accounts'}
                    </p>
                    <p className="text-xs text-zinc-500 mt-1">
                      {unfollowedUsers.length === 0 &&
                        'This Demo ID is already following every available account.'}
                    </p>
                  </div>
                ) : (
                  <div className="overflow-x-auto max-h-[520px] overflow-y-auto">
                    <table className="w-full text-left border-collapse">
                      <thead className="sticky top-0 z-10 bg-zinc-50 border-b border-zinc-200 text-[11px] font-semibold text-zinc-500">
                        <tr>
                          <th className="py-2.5 px-3 w-10">
                            <input
                              type="checkbox"
                              checked={allVisibleUnfollowedSelected}
                              onChange={toggleAllVisibleUnfollowed}
                              aria-label="Select all visible unfollowed accounts"
                              className="rounded border-zinc-300 text-red-600 focus:ring-red-600"
                            />
                          </th>
                          <th className="py-2.5 px-3">Account</th>
                          <th className="py-2.5 px-3">Contact</th>
                          <th className="py-2.5 px-3 text-right">Followers</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-zinc-200 text-xs">
                        {filteredUnfollowedUsers.map((acc) => {
                          const isChecked = selectedFollowIds.has(acc.id);
                          return (
                            <tr
                              key={acc.id}
                              className={isChecked ? 'bg-red-50/40' : 'hover:bg-zinc-50'}
                            >
                              <td className="py-2.5 px-3">
                                <input
                                  type="checkbox"
                                  checked={isChecked}
                                  onChange={() => toggleFollowCheckbox(acc.id)}
                                  aria-label={`Select ${acc.name || acc.username || acc.id}`}
                                  className="rounded border-zinc-300 text-red-600 focus:ring-red-600"
                                />
                              </td>
                              <td className="py-2.5 px-3">
                                <div className="flex items-center gap-2.5">
                                  <Avatar
                                    src={acc.avatarUrl}
                                    name={acc.name || acc.username || acc.phone || acc.email}
                                    size="sm"
                                  />
                                  <div className="min-w-0">
                                    <button
                                      type="button"
                                      onClick={() => onSelectUser(acc.id)}
                                      className="font-semibold text-zinc-950 hover:text-red-600 truncate block"
                                    >
                                      {acc.name || acc.username || 'User'}
                                    </button>
                                    {acc.username && (
                                      <div className="text-[11px] text-zinc-500 truncate">
                                        @{acc.username}
                                      </div>
                                    )}
                                  </div>
                                </div>
                              </td>
                              <td className="py-2.5 px-3 text-zinc-600 font-mono text-[11px]">
                                {acc.phone || acc.email || '—'}
                              </td>
                              <td className="py-2.5 px-3 text-right font-semibold tabular-nums text-zinc-900">
                                {formatCompactNumber(acc.followersCount)}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </>
          )}
        </section>
      </div>

      <AddUserModal
        open={showAddUserModal}
        schema={schema}
        onClose={() => setShowAddUserModal(false)}
        onCreated={(created) => {
          setShowAddUserModal(false);
          setSelectedDemoId(created.id);
          void loadDirectory(true);
        }}
      />

      <SqlSetupModal
        open={showSqlModal}
        schema={schema}
        onClose={() => setShowSqlModal(false)}
        onRecheck={async () => {
          setShowSqlModal(false);
          try {
            const next = await inspectSupabaseSchema();
            onSchemaUpdated?.(next);
            pushToast({ title: 'Supabase schema refreshed', variant: 'success' });
          } catch (err) {
            pushToast({
              title: 'Schema check failed',
              description: err instanceof Error ? err.message : 'Could not inspect schema.',
              variant: 'error',
            });
          }
        }}
      />
    </div>
  );
}
