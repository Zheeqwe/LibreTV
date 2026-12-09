'use client';

import { cn } from '@/lib/utils';
import { useAppStore } from '@/lib/store';
import { SOURCE_SORT_MODES } from '@/lib/source-sort';

/**
 * 来源排序切换：智能 / 画质优先 / 无广告优先。
 * 偏好存 store（localStorage 持久化），卡片展开面板与换源面板共用同一份，
 * 在一处切换、另一处立刻跟随，列表按新顺序即时重排。
 */
export function SourceSortSwitch({ className }: { className?: string }) {
  const mode = useAppStore((s) => s.sourceSortMode);
  const updateSettings = useAppStore((s) => s.updateSettings);

  return (
    <div
      className={cn('inline-flex rounded-lg border border-line bg-chip p-0.5', className)}
      role="radiogroup"
      aria-label="来源排序方式"
    >
      {SOURCE_SORT_MODES.map((m) => {
        const active = mode === m.value;
        return (
          <button
            key={m.value}
            type="button"
            role="radio"
            aria-checked={active}
            title={m.title}
            onClick={(e) => {
              // 切换器常嵌在整卡可点击区域里：拦住冒泡，否则点排序会连带收起/展开卡片
              e.stopPropagation();
              if (!active) updateSettings({ sourceSortMode: m.value });
            }}
            onKeyDown={(e) => e.stopPropagation()}
            className={cn(
              'px-2 py-1 rounded-md text-[11px] leading-none transition-colors whitespace-nowrap',
              'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/50',
              active ? 'bg-accent/15 text-accent font-medium' : 'text-muted hover:text-content'
            )}
          >
            {m.label}
          </button>
        );
      })}
    </div>
  );
}
