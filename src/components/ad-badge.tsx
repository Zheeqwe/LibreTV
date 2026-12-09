'use client';

import { cn } from '@/lib/utils';
import { describeAdBadge, type SourceAdClass } from '@/lib/source-ads';

/**
 * 广告徽章：只显示实测结论（无广告 / 可去广告 / 有广告），未知不渲染。
 * 与画质徽章并排时用颜色区分语义：干净=绿、可过滤=灰、有广告=红，
 * 让用户扫一眼就知道哪行不用点。
 */
export function AdBadge({ adClass, className }: { adClass: SourceAdClass; className?: string }) {
  const view = describeAdBadge(adClass);
  if (!view) return null;
  return (
    <span
      className={cn(
        'tag shrink-0 font-medium',
        adClass === 'clean' && 'bg-success/15 text-success',
        adClass === 'filterable' && 'bg-chip text-muted',
        adClass === 'ads' && 'bg-danger/15 text-danger',
        className
      )}
      title={view.title}
    >
      {view.label}
    </span>
  );
}
