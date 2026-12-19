import React from 'react';
import { ExternalLink, Github, Globe, Scale, Star } from 'lucide-react';
import {
  GITHUB_DEV_HANDLE,
  GITHUB_DEV_URL,
  GITHUB_ISSUES_URL,
  GITHUB_LICENSE_URL,
  GITHUB_REPO_URL,
  PROJECT_WEBSITE_URL,
  formatStarCount,
  useGitHubStars,
} from '../utils/repo-meta';

interface GitHubMetaBadgeProps {
  variant: 'compact' | 'bar' | 'card';
}

export const GitHubMetaBadge: React.FC<GitHubMetaBadgeProps> = ({ variant }) => {
  const stars = useGitHubStars();

  if (variant === 'compact') {
    return (
      <div className="mt-2 pt-2 border-t border-slate-800/60 flex items-center justify-between gap-1.5 text-[10px]">
        <a
          href={GITHUB_DEV_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="text-slate-400 hover:text-cyan-300 transition truncate"
          title={`Developer: ${GITHUB_DEV_HANDLE}`}
        >
          <span className="font-semibold text-slate-300 hover:text-cyan-300">{GITHUB_DEV_HANDLE}</span>
        </a>
        <div className="flex items-center gap-1 shrink-0">
          <a
            href={PROJECT_WEBSITE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-slate-900 hover:bg-slate-800 border border-slate-700/80 text-slate-300 hover:text-cyan-300 transition"
            title="Open Drishti Browser AI Website"
          >
            <Globe className="w-2.5 h-2.5" />
            <span>Web</span>
          </a>
          <a
            href={GITHUB_REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-slate-900 hover:bg-slate-800 border border-slate-700/80 text-slate-200 font-semibold transition"
            title="Open Drishti Browser AI on GitHub"
          >
            <Github className="w-2.5 h-2.5" />
            <span>GitHub</span>
          </a>
          <a
            href={GITHUB_REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-amber-950/40 hover:bg-amber-900/50 border border-amber-500/30 text-amber-300 font-semibold transition"
            title="Star Drishti Browser AI on GitHub"
          >
            <Star className="w-2.5 h-2.5 fill-amber-400/80 text-amber-300" />
            <span>{stars !== null ? formatStarCount(stars) : 'Star'}</span>
          </a>
          <a
            href={GITHUB_LICENSE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center px-1.5 py-0.5 rounded-full bg-slate-900 hover:bg-slate-800 border border-slate-700/70 text-slate-400 hover:text-slate-200 font-mono text-[9px] transition"
            title="MIT License"
          >
            MIT
          </a>
        </div>
      </div>
    );
  }

  if (variant === 'bar') {
    return (
      <div className="px-4 py-1.5 bg-[#080d18] border-t border-slate-800/70 text-[10px] text-slate-400 flex items-center justify-between gap-2">
        <a
          href={GITHUB_DEV_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="hover:text-cyan-300 transition truncate"
          title={`Developer profile: ${GITHUB_DEV_HANDLE}`}
        >
          <span className="font-semibold text-slate-300">{GITHUB_DEV_HANDLE}</span>
        </a>
        <div className="flex items-center gap-2 shrink-0">
          <a
            href={PROJECT_WEBSITE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 hover:text-cyan-300 transition"
            title="Open Drishti Website"
          >
            <Globe className="w-2.5 h-2.5" />
            <span>Web</span>
          </a>
          <a
            href={GITHUB_REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 hover:text-white transition"
            title="Open GitHub repository"
          >
            <Github className="w-3 h-3" />
            <span>GitHub</span>
          </a>
          <a
            href={GITHUB_REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 px-1.5 py-0.5 rounded-full bg-amber-950/40 border border-amber-500/30 text-amber-300 hover:bg-amber-900/50 font-semibold transition"
            title="Star Drishti Browser AI on GitHub"
          >
            <Star className="w-2.5 h-2.5 fill-amber-400/80 text-amber-300" />
            <span>{stars !== null ? formatStarCount(stars) : 'Star'}</span>
          </a>
          <a
            href={GITHUB_LICENSE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="text-slate-500 hover:text-slate-300 font-mono text-[9px] transition"
            title="MIT License"
          >
            MIT
          </a>
        </div>
      </div>
    );
  }

  return (
    <div className="p-3.5 rounded-xl bg-slate-900/50 border border-slate-800 text-[11px] text-slate-400 space-y-2.5">
      <div className="flex items-center justify-between gap-2">
        <span className="font-bold text-slate-200 flex items-center gap-1.5">
          <Github className="w-3.5 h-3.5 text-cyan-400" />
          Open Source
        </span>
        <a
          href={GITHUB_REPO_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-amber-950/40 border border-amber-500/30 text-amber-300 hover:bg-amber-900/50 text-[10px] font-bold transition"
          title="Star on GitHub"
        >
          <Star className="w-3 h-3 fill-amber-400/80 text-amber-300" />
          <span>{stars !== null ? `${formatStarCount(stars)} Stars` : 'Star'}</span>
        </a>
      </div>
      <div className="text-[11px] text-slate-400">
        Built by{' '}
        <a
          href={GITHUB_DEV_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="font-semibold text-cyan-300 hover:text-cyan-200 transition"
        >
          {GITHUB_DEV_HANDLE}
        </a>
      </div>
      <div className="grid grid-cols-2 gap-1.5 pt-1.5 border-t border-slate-800/70 text-[10px]">
        <a
          href={PROJECT_WEBSITE_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-slate-300 hover:text-cyan-300 transition"
        >
          <Globe className="w-2.5 h-2.5" />
          <span>Website</span>
        </a>
        <a
          href={GITHUB_REPO_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-slate-300 hover:text-white transition"
        >
          <span>GitHub Repo</span>
          <ExternalLink className="w-2.5 h-2.5" />
        </a>
        <a
          href={GITHUB_LICENSE_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-slate-400 hover:text-emerald-300 transition"
        >
          <Scale className="w-2.5 h-2.5" />
          <span>MIT License</span>
        </a>
        <a
          href={GITHUB_ISSUES_URL}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-1 text-slate-400 hover:text-cyan-300 transition"
        >
          <span>Issues</span>
          <ExternalLink className="w-2.5 h-2.5" />
        </a>
      </div>
    </div>
  );
};
