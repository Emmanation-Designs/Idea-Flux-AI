import React, { useState, useRef, useEffect, useMemo } from 'react';
import { Globe, ExternalLink, X } from 'lucide-react';
import { AnimatePresence, motion } from 'motion/react';
import type { SourceCitation } from '../types';

const getHostname = (url: string): string => {
  try {
    return new URL(url).hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
};

const isSafeHttpUrl = (url: string): boolean => {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'http:' || parsed.protocol === 'https:';
  } catch {
    return false;
  }
};

const normalizeUrlKey = (url: string): string => {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname.replace(/\/$/, '')}${parsed.search}`.toLowerCase();
  } catch {
    return url.trim().toLowerCase();
  }
};

const getShortSiteLabel = (source: SourceCitation): string => {
  const rawTitle = (source.title || '').trim();
  const hostname = getHostname(source.url);

  // If title is a plain URL or empty, use hostname without TLD fluff
  if (!rawTitle || /^https?:\/\//i.test(rawTitle)) {
    return hostname || 'Source';
  }

  // Split common SEO separators ("Title | Site", "Title - Site") and prefer concise brand-like segment if short
  const parts = rawTitle.split(/\s+[|\u2013\u2014-]\s+/).map(p => p.trim()).filter(Boolean);
  const candidate = parts.length > 1 && parts[parts.length - 1].length <= 24
    ? parts[parts.length - 1]
    : parts[0] || rawTitle;

  const words = candidate.split(/\s+/);
  if (candidate.length <= 16) return candidate;
  if (words.length >= 2) {
    const twoWords = words.slice(0, 2).join(' ');
    return twoWords.length <= 18 ? twoWords : candidate.slice(0, 14).trim();
  }
  return candidate.slice(0, 14).trim();
};

export const extractSourcesFromMarkdown = (markdown: string): SourceCitation[] => {
  if (!markdown) return [];
  const results: SourceCitation[] = [];
  const seen = new Set<string>();
  const linkRegex = /\[([^\]\n]{1,120})\]\((https?:\/\/[^\s)]+)\)/g;
  let match: RegExpExecArray | null;

  while ((match = linkRegex.exec(markdown)) !== null) {
    const title = match[1].trim();
    const url = match[2].trim().replace(/[.,;:]+$/, '');
    if (!isSafeHttpUrl(url)) continue;
    const key = normalizeUrlKey(url);
    if (seen.has(key)) continue;
    seen.add(key);
    results.push({ title, url });
    if (results.length >= 12) break;
  }

  return results;
};

const FaviconBadge: React.FC<{ url: string; size?: number }> = ({ url, size = 14 }) => {
  const [failed, setFailed] = useState(false);
  const hostname = getHostname(url);

  if (!hostname || failed) {
    return (
      <span
        style={{ width: size, height: size }}
        className="rounded-full bg-zinc-300/70 dark:bg-zinc-600/70 inline-flex items-center justify-center shrink-0"
      >
        <Globe className="w-2.5 h-2.5 text-zinc-600 dark:text-zinc-200" />
      </span>
    );
  }

  return (
    <img
      src={`https://www.google.com/s2/favicons?domain=${encodeURIComponent(hostname)}&sz=32`}
      alt=""
      width={size}
      height={size}
      loading="lazy"
      onError={() => setFailed(true)}
      className="rounded-full object-cover shrink-0 bg-white/80"
    />
  );
};

interface SourceCitationsProps {
  sources?: SourceCitation[];
  markdown?: string;
}

export const SourceCitations: React.FC<SourceCitationsProps> = ({ sources, markdown }) => {
  const [isOpen, setIsOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  const uniqueSources = useMemo(() => {
    const combined: SourceCitation[] = [];
    const seen = new Set<string>();

    const add = (src: SourceCitation) => {
      if (!src?.url || !isSafeHttpUrl(src.url)) return;
      const key = normalizeUrlKey(src.url);
      if (seen.has(key)) return;
      seen.add(key);
      combined.push({
        title: (src.title || '').trim() || getHostname(src.url) || 'Source',
        url: src.url.trim(),
        snippet: src.snippet ? src.snippet.trim() : undefined,
      });
    };

    if (Array.isArray(sources) && sources.length > 0) {
      sources.forEach(add);
    }

    // Fallback to links embedded in markdown so older messages also get citation pills
    if (combined.length === 0 && markdown) {
      extractSourcesFromMarkdown(markdown).forEach(add);
    }

    return combined.slice(0, 12);
  }, [sources, markdown]);

  useEffect(() => {
    if (!isOpen) return;
    const handleOutsideClick = (e: MouseEvent) => {
      if (containerRef.current && !containerRef.current.contains(e.target as Node)) {
        setIsOpen(false);
      }
    };
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setIsOpen(false);
    };
    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isOpen]);

  if (uniqueSources.length === 0) return null;

  const primary = uniqueSources[0];
  const extraCount = uniqueSources.length - 1;
  const primaryLabel = getShortSiteLabel(primary);
  const isTruncated = primaryLabel.length < (primary.title || '').trim().length && !primaryLabel.endsWith('...');
  const displayLabel = isTruncated && primaryLabel.length >= 12 ? `${primaryLabel} ...` : primaryLabel;

  return (
    <div
      ref={containerRef}
      className="relative mt-3 inline-block max-w-full"
      onClick={(e) => e.stopPropagation()}
    >
      <button
        type="button"
        onClick={() => setIsOpen(prev => !prev)}
        className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-zinc-200/80 hover:bg-zinc-300/80 dark:bg-zinc-800/90 dark:hover:bg-zinc-700/90 border border-zinc-300/50 dark:border-zinc-700/60 text-[11px] font-medium text-zinc-700 dark:text-zinc-200 transition-colors cursor-pointer max-w-full"
        title={`View ${uniqueSources.length} ${uniqueSources.length === 1 ? 'source' : 'sources'}`}
      >
        <FaviconBadge url={primary.url} size={14} />
        <span className="truncate max-w-[140px] sm:max-w-[190px]">{displayLabel}</span>
        {extraCount > 0 && (
          <span className="text-zinc-500 dark:text-zinc-400 font-semibold shrink-0">
            +{extraCount}
          </span>
        )}
      </button>

      <AnimatePresence>
        {isOpen && (
          <motion.div
            initial={{ opacity: 0, y: 6, scale: 0.98 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: 4, scale: 0.98 }}
            transition={{ duration: 0.15 }}
            className="absolute left-0 bottom-full mb-2 z-40 w-[min(90vw,340px)] max-h-[320px] overflow-y-auto rounded-2xl bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 shadow-2xl p-2"
          >
            <div className="flex items-center justify-between px-2.5 py-1.5 border-b border-zinc-100 dark:border-zinc-800 mb-1">
              <span className="text-[11px] font-semibold text-zinc-500 dark:text-zinc-400 uppercase tracking-wider">
                Sources ({uniqueSources.length})
              </span>
              <button
                type="button"
                onClick={() => setIsOpen(false)}
                className="p-1 rounded-lg text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors cursor-pointer"
                aria-label="Close sources"
              >
                <X className="w-3.5 h-3.5" />
              </button>
            </div>
            <div className="space-y-0.5">
              {uniqueSources.map((src, idx) => {
                const hostname = getHostname(src.url);
                return (
                  <a
                    key={`${src.url}-${idx}`}
                    href={src.url}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="flex items-start gap-2.5 px-2.5 py-2 rounded-xl hover:bg-zinc-100 dark:hover:bg-zinc-800/80 transition-colors group"
                  >
                    <div className="mt-0.5">
                      <FaviconBadge url={src.url} size={16} />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="text-xs font-semibold text-zinc-900 dark:text-zinc-100 line-clamp-1 group-hover:text-emerald-600 dark:group-hover:text-emerald-400 transition-colors">
                          {src.title}
                        </span>
                        <ExternalLink className="w-3 h-3 text-zinc-400 shrink-0 opacity-60 group-hover:opacity-100" />
                      </div>
                      <div className="text-[10px] text-zinc-500 dark:text-zinc-400 truncate mt-0.5">
                        {hostname || src.url}
                      </div>
                      {src.snippet && (
                        <p className="text-[11px] text-zinc-500 dark:text-zinc-400 line-clamp-2 mt-1 leading-snug">
                          {src.snippet}
                        </p>
                      )}
                    </div>
                  </a>
                );
              })}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};
