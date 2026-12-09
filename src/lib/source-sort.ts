/**
 * 来源排序：同一部影片的多个来源按什么顺序排、默认推荐哪一个。
 *
 * 三种模式（偏好持久化在 store.sourceSortMode）：
 * - smart（智能，默认）：干净优先（可过滤的插播广告视为干净），同档内画质降序；
 * - quality（画质优先）：探测分辨率降序，未测到的排最后，同画质时干净的在前；
 * - clean（无广告优先）：严格按干净程度分档（干净 > 可过滤 > 未知 > 有广告），档内画质降序。
 *
 * 画质来自画质探测/播放实测（qualityMap），未探到按 0 处理——排在同档最后，
 * 探测结果陆续回来时列表会自己往上走，用户不必等全部探完再选。
 */

import type { QualityEntry, SearchResultItem } from './types';
import { qualityKey } from './quality';
import { classifySourceAds, cleanTier, type SourceAdClass } from './source-ads';

export type SourceSortMode = 'smart' | 'quality' | 'clean';

export const SOURCE_SORT_MODES: ReadonlyArray<{
  value: SourceSortMode;
  label: string;
  title: string;
}> = [
  { value: 'smart', label: '智能', title: '无广告优先，同等干净程度按画质从高到低' },
  { value: 'quality', label: '画质优先', title: '按探测到的分辨率从高到低，未测到的排后面' },
  { value: 'clean', label: '无广告优先', title: '干净源在前，干净源内部按画质从高到低' },
];

export function isSourceSortMode(value: unknown): value is SourceSortMode {
  return value === 'smart' || value === 'quality' || value === 'clean';
}

export interface SourceRank {
  /** 探测/实测高度；未测到为 0 */
  height: number;
  adClass: SourceAdClass;
}

/** 单个来源条目的排序依据：画质高度 + 广告分类 */
export function rankOfItem(
  item: SearchResultItem,
  qualities: Record<string, QualityEntry>
): SourceRank {
  return {
    height: qualities[qualityKey(item.sourceKey, item.vodId)]?.height ?? 0,
    adClass: classifySourceAds(item.sourceName, item.sourceUrl),
  };
}

/**
 * 比较两个已算好 rank 的来源（负数 = a 在前）。
 * `index` 是原始顺序，同等条件下保持稳定，避免探测结果刷新时列表无故跳动。
 */
export function compareRanks(
  a: SourceRank & { index: number },
  b: SourceRank & { index: number },
  mode: SourceSortMode
): number {
  if (mode === 'quality') {
    if (b.height !== a.height) return b.height - a.height;
    const tier = cleanTier(a.adClass, 'clean') - cleanTier(b.adClass, 'clean');
    if (tier !== 0) return tier;
    return a.index - b.index;
  }
  const tierMode = mode === 'smart' ? 'smart' : 'clean';
  const tier = cleanTier(a.adClass, tierMode) - cleanTier(b.adClass, tierMode);
  if (tier !== 0) return tier;
  if (b.height !== a.height) return b.height - a.height;
  return a.index - b.index;
}

/** 按模式排序来源条目（不改动入参顺序，返回新数组） */
export function sortSourceItems(
  items: SearchResultItem[],
  qualities: Record<string, QualityEntry>,
  mode: SourceSortMode
): SearchResultItem[] {
  return items
    .map((item, index) => ({ item, index, rank: rankOfItem(item, qualities) }))
    .sort((a, b) => compareRanks({ ...a.rank, index: a.index }, { ...b.rank, index: b.index }, mode))
    .map((entry) => entry.item);
}

/**
 * 当前模式下的推荐来源（排序第一名）：点击播放/换源默认选中它。
 * 还没有任何画质结论且第一名也无干净结论时返回 undefined——
 * 这时「推荐」只是原始顺序第一名，贴上推荐框反而误导。
 */
export function pickRecommendedSource(
  sorted: SearchResultItem[],
  qualities: Record<string, QualityEntry>
): SearchResultItem | undefined {
  const first = sorted[0];
  if (!first) return undefined;
  const rank = rankOfItem(first, qualities);
  if (rank.height > 0 || rank.adClass === 'clean' || rank.adClass === 'filterable') return first;
  return undefined;
}
