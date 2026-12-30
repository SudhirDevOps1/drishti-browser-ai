import React, { useCallback, useEffect, useState } from 'react';
import { Brain, Play, RefreshCw, ShieldAlert, Sparkles, Trash2, UserCheck } from 'lucide-react';
import { getDrishtiDb, type FailedSelectorRecord, type LearnedWorkflowRecord, type UserPreferenceRecord } from '../utils/drishti-db';
import { getLearnedMemoryStats } from '../utils/self-learning-memory';

export const LearningMemoryCard: React.FC = () => {
  const [loading, setLoading] = useState(true);
  const [stats, setStats] = useState<{ workflows: number; avoidedSelectors: number; topDomains: Array<{ domain: string; count: number }> }>({
    workflows: 0,
    avoidedSelectors: 0,
    topDomains: [],
  });
  const [recentWorkflows, setRecentWorkflows] = useState<LearnedWorkflowRecord[]>([]);
  const [recentAvoided, setRecentAvoided] = useState<FailedSelectorRecord[]>([]);
  const [prefs, setPrefs] = useState<UserPreferenceRecord[]>([]);
  const [replayingId, setReplayingId] = useState<number | null>(null);
  const [autoHeal, setAutoHeal] = useState(false);
  const [replayStatus, setReplayStatus] = useState<Record<number, { ok: boolean; label: string }>>({});

  const loadData = useCallback(async () => {
    setLoading(true);
    try {
      const db = getDrishtiDb();
      const s = await getLearnedMemoryStats();
      setStats(s);
      if (db) {
        const [wf, av, up] = await Promise.all([
          db.learnedWorkflows.orderBy('lastUsedAt').reverse().limit(6).toArray(),
          db.failedSelectors.orderBy('failCount').reverse().limit(6).toArray(),
          db.userPreferences.orderBy('updatedAt').reverse().limit(10).toArray(),
        ]);
        setRecentWorkflows(wf);
        setRecentAvoided(av);
        setPrefs(up);
      }
    } catch {
      // Safe fallback
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  const handleClearAll = async () => {
    const db = getDrishtiDb();
    if (!db) return;
    await Promise.all([db.learnedWorkflows.clear(), db.failedSelectors.clear(), db.userPreferences.clear()]);
    await loadData();
  };

  const handleReplay = async (id?: number) => {
    if (typeof id !== 'number') return;
    setReplayingId(id);
    setReplayStatus((prev) => ({
      ...prev,
      [id]: { ok: true, label: autoHeal ? 'Replaying (auto-heal)...' : 'Replaying (0 tok)...' },
    }));
    try {
      const res = (await chrome.runtime.sendMessage({
        type: 'REPLAY_COMPILED_WORKFLOW',
        payload: { workflowId: id, autoHeal },
      })) as { ok?: boolean; ms?: number; healedSteps?: number; failedStepIndex?: number; error?: string } | undefined;
      if (res?.ok) {
        const healedCount = Number(res.healedSteps || 0);
        setReplayStatus((prev) => ({
          ...prev,
          [id]: {
            ok: true,
            label: healedCount > 0 ? `Healed ${healedCount} step · ${res.ms ?? 0}ms` : `OK · 0 tok · ${res.ms ?? 0}ms`,
          },
        }));
      } else {
        const label =
          typeof res?.failedStepIndex === 'number'
            ? `Failed step ${res.failedStepIndex + 1}`
            : res?.error || 'Replay failed';
        setReplayStatus((prev) => ({ ...prev, [id]: { ok: false, label } }));
      }
      await loadData();
    } catch (err) {
      setReplayStatus((prev) => ({
        ...prev,
        [id]: { ok: false, label: err instanceof Error ? err.message : 'Replay failed' },
      }));
    } finally {
      setReplayingId(null);
    }
  };

  return (
    <div className="card-linear rounded-2xl p-6 space-y-5">
      <div className="border-b border-slate-800/80 pb-4 flex flex-wrap items-center justify-between gap-2">
        <div>
          <h2 className="text-base font-extrabold text-white flex items-center gap-2">
            <Brain className="w-5 h-5 text-violet-400" />
            Self-Learning Memory &amp; Personalization (IndexedDB)
          </h2>
          <p className="text-xs text-slate-400 mt-1">
            Live Dexie.js database showing learned workflows, avoided mistakes, and saved user preferences.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <label
            title="Allow up to 1 targeted LLM call per failed step during replay and save healed selector to Dexie"
            className="inline-flex items-center gap-1.5 px-2 py-1.5 rounded-lg bg-slate-900/80 border border-slate-700/80 text-[10px] font-semibold text-slate-300 cursor-pointer select-none"
          >
            <input
              type="checkbox"
              checked={autoHeal}
              onChange={(e) => setAutoHeal(e.target.checked)}
              className="accent-emerald-500 w-3 h-3"
            />
            <span>Auto-Heal</span>
          </label>
          <button
            type="button"
            onClick={() => void loadData()}
            disabled={loading}
            className="btn-interactive inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-[11px] font-bold text-slate-200 transition"
          >
            <RefreshCw className={`w-3.5 h-3.5 text-cyan-400 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            onClick={() => void handleClearAll()}
            className="btn-interactive inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg bg-rose-950/50 hover:bg-rose-900/60 border border-rose-500/40 text-[11px] font-bold text-rose-300 transition"
          >
            <Trash2 className="w-3.5 h-3.5" />
            <span>Clear</span>
          </button>
        </div>
      </div>

      {/* Live Counters */}
      <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 tabular-nums">
        <div className="p-3.5 rounded-xl bg-[#060a12] border border-slate-800/90">
          <div className="text-[11px] text-slate-400 flex items-center gap-1.5">
            <Sparkles className="w-3.5 h-3.5 text-emerald-400" />
            Learned Workflows
          </div>
          <div className="text-xl font-extrabold text-white mt-1">{stats.workflows}</div>
          <div className="text-[10px] text-slate-500">Max 5,000 indexed</div>
        </div>
        <div className="p-3.5 rounded-xl bg-[#060a12] border border-slate-800/90">
          <div className="text-[11px] text-slate-400 flex items-center gap-1.5">
            <ShieldAlert className="w-3.5 h-3.5 text-amber-400" />
            Mistakes Avoided
          </div>
          <div className="text-xl font-extrabold text-white mt-1">{stats.avoidedSelectors}</div>
          <div className="text-[10px] text-slate-500">Failed selectors blocked</div>
        </div>
        <div className="p-3.5 rounded-xl bg-[#060a12] border border-slate-800/90">
          <div className="text-[11px] text-slate-400 flex items-center gap-1.5">
            <UserCheck className="w-3.5 h-3.5 text-cyan-400" />
            Personal Preferences
          </div>
          <div className="text-xl font-extrabold text-white mt-1">{prefs.length}</div>
          <div className="text-[10px] text-slate-500">Favorites, name &amp; style</div>
        </div>
      </div>

      {/* Top Learned Domains */}
      {stats.topDomains.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5">
          <span className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mr-1">Top Sites:</span>
          {stats.topDomains.map((d) => (
            <span
              key={d.domain}
              className="px-2 py-0.5 rounded-full bg-violet-950/50 border border-violet-500/30 text-[10px] font-mono text-violet-300"
            >
              {d.domain} ({d.count})
            </span>
          ))}
        </div>
      )}

      {/* Detail Lists */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-3 text-[11px]">
        <div className="p-3 rounded-xl bg-slate-900/50 border border-slate-800 space-y-2">
          <div className="font-bold text-emerald-300 text-[10px] uppercase tracking-wider">Recent Learned Workflows</div>
          {recentWorkflows.length === 0 ? (
            <p className="text-slate-500 text-[10px]">No workflows saved yet. Complete any autonomous task to start learning.</p>
          ) : (
            <div className="space-y-1.5 max-h-40 overflow-y-auto pr-1">
              {recentWorkflows.map((w) => {
                const status = typeof w.id === 'number' ? replayStatus[w.id] : undefined;
                const isRunning = typeof w.id === 'number' && replayingId === w.id;
                return (
                  <div key={w.id} className="p-2 rounded-lg bg-[#060a12] border border-slate-800/80 space-y-1">
                    <div className="flex items-start justify-between gap-2">
                      <div className="min-w-0 flex-1">
                        <div className="text-slate-200 font-semibold truncate">{w.goalSample}</div>
                        <div className="text-[9px] font-mono text-slate-400">
                          {w.domain || 'global'} · ok:{w.successCount} · {w.steps.length} steps
                        </div>
                      </div>
                      {typeof w.id === 'number' && w.steps.length > 0 && (
                        <button
                          type="button"
                          onClick={() => void handleReplay(w.id)}
                          disabled={isRunning || replayingId !== null}
                          title="Replay compiled steps with 0 LLM tokens"
                          className="shrink-0 inline-flex items-center gap-1 px-1.5 py-1 rounded-md bg-emerald-950/60 hover:bg-emerald-900/70 disabled:opacity-50 border border-emerald-500/40 text-[9px] font-bold text-emerald-300 transition"
                        >
                          <Play className="w-2.5 h-2.5" />
                          <span>{isRunning ? 'Run' : '0 tok'}</span>
                        </button>
                      )}
                    </div>
                    {status && (
                      <div
                        className={`text-[9px] font-mono truncate ${
                          status.ok ? 'text-emerald-400' : 'text-rose-400'
                        }`}
                      >
                        {status.label}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>

        <div className="p-3 rounded-xl bg-slate-900/50 border border-slate-800 space-y-2">
          <div className="font-bold text-amber-300 text-[10px] uppercase tracking-wider">Avoided Failed Selectors</div>
          {recentAvoided.length === 0 ? (
            <p className="text-slate-500 text-[10px]">No failed selectors recorded yet.</p>
          ) : (
            <div className="space-y-1.5 max-h-40 overflow-y-auto pr-1">
              {recentAvoided.map((a) => (
                <div key={a.id} className="p-2 rounded-lg bg-[#060a12] border border-slate-800/80 space-y-0.5">
                  <div className="text-amber-200 font-mono truncate">{a.selector}</div>
                  <div className="text-[9px] font-mono text-slate-400">
                    {a.domain} · fails:{a.failCount}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="p-3 rounded-xl bg-slate-900/50 border border-slate-800 space-y-2">
          <div className="font-bold text-cyan-300 text-[10px] uppercase tracking-wider">Saved User Preferences</div>
          {prefs.length === 0 ? (
            <p className="text-slate-500 text-[10px]">Say &quot;mera naam ... hai&quot; or &quot;mujhe ... pasand hai&quot; in Chat to save.</p>
          ) : (
            <div className="space-y-1.5 max-h-40 overflow-y-auto pr-1">
              {prefs.map((p) => (
                <div key={p.id} className="p-2 rounded-lg bg-[#060a12] border border-slate-800/80 space-y-0.5">
                  <div className="text-cyan-200 font-semibold truncate">{p.value}</div>
                  <div className="text-[9px] font-mono text-slate-400">
                    [{p.category}] {p.key.replace(/_/g, ' ')}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
