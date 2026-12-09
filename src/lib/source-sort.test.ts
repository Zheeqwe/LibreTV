import { describe, expect, it } from 'vitest';
import type { QualityEntry, SearchResultItem } from './types';
import { qualityKey } from './quality';
import { isSourceSortMode, pickRecommendedSource, sortSourceItems } from './source-sort';

function item(sourceName: string, sourceUrl?: string, vodId = '1'): SearchResultItem {
  return { sourceKey: sourceName, sourceName, sourceUrl, vodId, name: '测试片' };
}

function q(height?: number): QualityEntry {
  return { height, from: 'probe', timestamp: Date.now() };
}

function qualitiesOf(entries: Array<[SearchResultItem, number | undefined]>): Record<string, QualityEntry> {
  const out: Record<string, QualityEntry> = {};
  for (const [it, h] of entries) out[qualityKey(it.sourceKey, it.vodId)] = q(h);
  return out;
}

const names = (list: SearchResultItem[]) => list.map((i) => i.sourceName);

describe('sortSourceItems · 画质优先', () => {
  it('按分辨率降序，未测到的排最后', () => {
    const low = item('低清源');
    const high = item('高清源');
    const unknown = item('未测源');
    const mid = item('中清源');
    const sorted = sortSourceItems([low, unknown, high, mid], qualitiesOf([[low, 480], [high, 2160], [mid, 1080]]), 'quality');
    expect(names(sorted)).toEqual(['高清源', '中清源', '低清源', '未测源']);
  });

  it('同画质时干净的在前（无广线路胜过烧录广告源）', () => {
    const ads = item('iKun资源', 'https://ikunzyapi.com/api.php/provide/vod');
    const clean = item('无广1线（非凡）');
    const sorted = sortSourceItems([ads, clean], qualitiesOf([[ads, 1080], [clean, 1080]]), 'quality');
    expect(names(sorted)).toEqual(['无广1线（非凡）', 'iKun资源']);
  });
});

describe('sortSourceItems · 智能', () => {
  it('干净优先于画质：720P 无广排在 1080P 有广告之前', () => {
    const ads = item('iKun资源', 'https://ikunzyapi.com/api.php/provide/vod');
    const clean = item('无广1线（非凡）');
    const sorted = sortSourceItems([ads, clean], qualitiesOf([[ads, 1080], [clean, 720]]), 'smart');
    expect(names(sorted)).toEqual(['无广1线（非凡）', 'iKun资源']);
  });

  it('同档内画质降序，未知档在干净档之后、有广告档之前', () => {
    const unknownHigh = item('猫眼资源');
    const cleanLow = item('无广线');
    const adsHigh = item('360资源');
    const sorted = sortSourceItems(
      [adsHigh, unknownHigh, cleanLow],
      qualitiesOf([[unknownHigh, 2160], [cleanLow, 480], [adsHigh, 2160]]),
      'smart'
    );
    expect(names(sorted)).toEqual(['无广线', '猫眼资源', '360资源']);
  });

  it('同档同画质保持原始顺序（探测刷新时不跳动）', () => {
    const a = item('源A');
    const b = item('源B');
    const sorted = sortSourceItems([b, a], qualitiesOf([[a, 1080], [b, 1080]]), 'smart');
    expect(names(sorted)).toEqual(['源B', '源A']);
  });
});

describe('sortSourceItems · 无广告优先', () => {
  it('干净源内部按画质降序', () => {
    const cleanLow = item('无广1线');
    const cleanHigh = item('无广2线');
    const unknown = item('猫眼资源');
    const sorted = sortSourceItems(
      [unknown, cleanLow, cleanHigh],
      qualitiesOf([[unknown, 2160], [cleanLow, 720], [cleanHigh, 1080]]),
      'clean'
    );
    expect(names(sorted)).toEqual(['无广2线', '无广1线', '猫眼资源']);
  });
});

describe('pickRecommendedSource', () => {
  it('返回排序第一名（有画质或干净结论时）', () => {
    const clean = item('无广线');
    const sorted = sortSourceItems([item('iKun资源'), clean], qualitiesOf([[clean, 720]]), 'smart');
    expect(pickRecommendedSource(sorted, qualitiesOf([[clean, 720]]))?.sourceName).toBe('无广线');
  });

  it('没有任何结论时不推荐，避免把原始顺序当推荐', () => {
    const a = item('源A');
    expect(pickRecommendedSource([a], {})).toBeUndefined();
    expect(pickRecommendedSource([], {})).toBeUndefined();
  });
});

describe('isSourceSortMode', () => {
  it('只认三种模式', () => {
    expect(isSourceSortMode('smart')).toBe(true);
    expect(isSourceSortMode('quality')).toBe(true);
    expect(isSourceSortMode('clean')).toBe(true);
    expect(isSourceSortMode('speed')).toBe(false);
    expect(isSourceSortMode(undefined)).toBe(false);
  });
});
