import React from 'react';
import {
  ExternalLink,
  Github,
  Globe,
  Info,
  Scale,
  ShieldCheck,
  Sparkles,
  Star,
  Tag,
} from 'lucide-react';
import {
  GITHUB_DEV_HANDLE,
  GITHUB_DEV_URL,
  GITHUB_ISSUES_URL,
  GITHUB_LICENSE_URL,
  GITHUB_RELEASES_URL,
  GITHUB_REPO_URL,
  PROJECT_LICENSE_NAME,
  PROJECT_VERSION,
  PROJECT_WEBSITE_URL,
  formatStarCount,
  useGitHubStars,
} from '../utils/repo-meta';

export const AboutLicensePanel: React.FC = () => {
  const stars = useGitHubStars();

  const quickLinks = [
    {
      label: 'Live Website',
      subtitle: 'Docs, interactive showcase & guides',
      href: PROJECT_WEBSITE_URL,
      icon: Globe,
      accent: 'text-cyan-400 border-cyan-500/30 hover:border-cyan-400/60',
    },
    {
      label: 'GitHub Repository',
      subtitle: 'Source code, issues & contributions',
      href: GITHUB_REPO_URL,
      icon: Github,
      accent: 'text-slate-200 border-slate-700 hover:border-slate-500',
    },
    {
      label: 'Releases & Changelog',
      subtitle: 'Latest builds & version history',
      href: GITHUB_RELEASES_URL,
      icon: Tag,
      accent: 'text-blue-400 border-blue-500/30 hover:border-blue-400/60',
    },
    {
      label: 'Report an Issue',
      subtitle: 'Bugs, ideas & feature requests',
      href: GITHUB_ISSUES_URL,
      icon: Info,
      accent: 'text-amber-400 border-amber-500/30 hover:border-amber-400/60',
    },
    {
      label: PROJECT_LICENSE_NAME,
      subtitle: 'Permissive open-source license',
      href: GITHUB_LICENSE_URL,
      icon: Scale,
      accent: 'text-emerald-400 border-emerald-500/30 hover:border-emerald-400/60',
    },
    {
      label: 'Star on GitHub',
      subtitle: stars !== null ? `${formatStarCount(stars)} stargazers` : 'Support the project',
      href: GITHUB_REPO_URL,
      icon: Star,
      accent: 'text-amber-300 border-amber-500/30 hover:border-amber-400/60',
    },
  ];

  return (
    <div className="card-linear rounded-2xl p-6 space-y-6 animate-in fade-in duration-200">
      <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800/80 pb-5">
        <div className="space-y-1">
          <h2 className="text-base font-extrabold text-white flex items-center gap-2">
            <Sparkles className="w-5 h-5 text-cyan-400" />
            About Drishti Browser AI
          </h2>
          <p className="text-xs text-slate-400">
            Autonomous Multi-Agent Browser Controller, MCP Gateway &amp; Control Deck for Chrome, Brave &amp; Edge.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <span className="px-2.5 py-1 rounded-full text-[10px] font-black uppercase bg-blue-500/15 text-blue-300 border border-blue-500/30 font-mono">
            {PROJECT_VERSION}
          </span>
          <a
            href={GITHUB_REPO_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-amber-950/40 hover:bg-amber-900/50 border border-amber-500/30 text-amber-300 text-[10px] font-bold transition"
          >
            <Star className="w-3 h-3 fill-amber-400/80 text-amber-300" />
            <span>{stars !== null ? `${formatStarCount(stars)} Stars` : 'Star'}</span>
          </a>
        </div>
      </div>

      {/* Developer Attribution Card */}
      <div className="p-4 rounded-xl bg-slate-900/60 border border-slate-800 flex flex-wrap items-center justify-between gap-3">
        <div className="space-y-0.5">
          <div className="text-[10px] uppercase tracking-wider font-bold text-slate-400">Developer</div>
          <div className="text-sm font-bold text-white flex items-center gap-2">
            <span>{GITHUB_DEV_HANDLE}</span>
            <span className="text-[10px] font-mono text-emerald-300 bg-emerald-950/50 border border-emerald-500/30 px-1.5 py-0.5 rounded">
              Open Source
            </span>
          </div>
          <p className="text-[11px] text-slate-400">
            Built with local-first security, real browser vision, and MCP interoperability.
          </p>
        </div>
        <div className="flex items-center gap-2">
          <a
            href={GITHUB_DEV_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="btn-interactive inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-xs font-bold text-slate-100 transition"
          >
            <Github className="w-3.5 h-3.5" />
            <span>GitHub Profile</span>
          </a>
          <a
            href={PROJECT_WEBSITE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="btn-interactive inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-cyan-600/20 hover:bg-cyan-600/30 border border-cyan-500/40 text-xs font-bold text-cyan-300 transition"
          >
            <Globe className="w-3.5 h-3.5" />
            <span>Website</span>
          </a>
        </div>
      </div>

      {/* Quick Links Grid */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
        {quickLinks.map((item) => {
          const Icon = item.icon;
          return (
            <a
              key={item.label}
              href={item.href}
              target="_blank"
              rel="noopener noreferrer"
              className={`p-3.5 rounded-xl bg-slate-900/50 border ${item.accent} transition flex flex-col justify-between gap-2 group`}
            >
              <div className="flex items-center justify-between gap-2">
                <Icon className="w-4 h-4 shrink-0" />
                <ExternalLink className="w-3 h-3 text-slate-500 group-hover:text-slate-300 transition" />
              </div>
              <div>
                <div className="text-xs font-bold text-white">{item.label}</div>
                <div className="text-[10px] text-slate-400 mt-0.5">{item.subtitle}</div>
              </div>
            </a>
          );
        })}
      </div>

      {/* Security & License Summary */}
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <div className="p-4 rounded-xl bg-[#060a12] border border-slate-800 space-y-2">
          <div className="text-xs font-bold text-white flex items-center gap-1.5">
            <ShieldCheck className="w-4 h-4 text-emerald-400" />
            Security &amp; Architecture
          </div>
          <ul className="text-[11px] text-slate-400 space-y-1 list-disc list-inside leading-relaxed">
            <li>Manifest V3 compliant with zero <code className="text-slate-300">eval()</code> / <code className="text-slate-300">new Function()</code></li>
            <li>Local-only bridge on <code className="text-cyan-300">127.0.0.1:7483</code> + Native Pipe</li>
            <li>PBKDF2 + AES-GCM encrypted API key vault</li>
            <li>51 MCP Tools + BYOK Subagent + SSE Streaming Chat</li>
          </ul>
        </div>
        <div className="p-4 rounded-xl bg-[#060a12] border border-slate-800 space-y-2">
          <div className="text-xs font-bold text-white flex items-center gap-1.5">
            <Scale className="w-4 h-4 text-blue-400" />
            {PROJECT_LICENSE_NAME}
          </div>
          <p className="text-[11px] text-slate-400 leading-relaxed">
            Copyright (c) {GITHUB_DEV_HANDLE}. Permission is hereby granted, free of charge, to any person obtaining a copy of this software to use, copy, modify, merge, publish, distribute, and sublicense copies subject to the standard MIT License terms.
          </p>
          <a
            href={GITHUB_LICENSE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1 text-[10px] font-bold text-cyan-300 hover:text-cyan-200 transition"
          >
            <span>Read full LICENSE</span>
            <ExternalLink className="w-2.5 h-2.5" />
          </a>
        </div>
      </div>
    </div>
  );
};
