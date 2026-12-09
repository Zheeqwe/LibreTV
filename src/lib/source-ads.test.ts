import { describe, expect, it } from 'vitest';
import { classifySourceAds, cleanTier, describeAdBadge } from './source-ads';

describe('classifySourceAds', () => {
  it('线路名含「无广」按干净处理，优先于源级分类', () => {
    expect(classifySourceAds('无广1线（非凡）')).toBe('clean');
    expect(classifySourceAds('无广告线路')).toBe('clean');
    // 即使域名命中 ads 规则，无广线路仍按干净
    expect(classifySourceAds('无广线', 'https://ikunzyapi.com/api.php/provide/vod')).toBe('clean');
  });

  it('按 API 域名匹配（含子域名）', () => {
    expect(classifySourceAds('某源', 'https://ikunzyapi.com/api.php/provide/vod')).toBe('ads');
    expect(classifySourceAds('某源', 'https://api.ikunzyapi.com/x')).toBe('ads');
    expect(classifySourceAds('某源', 'https://360zyzz.com/api.php/provide/vod')).toBe('ads');
    expect(classifySourceAds('某源', 'https://iqiyizyapi.com/api.php/provide/vod')).toBe('ads');
    expect(classifySourceAds('某源', 'https://cj.lzcaiji.com/api.php/provide/vod')).toBe('filterable');
    expect(classifySourceAds('某源', 'https://cj.lziapi.com/api.php/provide/vod')).toBe('filterable');
  });

  it('域名未命中时按源名核心词兜底', () => {
    expect(classifySourceAds('iKun资源')).toBe('ads');
    expect(classifySourceAds('360资源')).toBe('ads');
    expect(classifySourceAds('爱奇艺资源')).toBe('ads');
    expect(classifySourceAds('量子资源')).toBe('filterable');
    // 同名不同源不误伤：金鹰点播yun 未实测，不能被「金鹰资源」的结论带偏
    expect(classifySourceAds('金鹰点播yun', 'https://jyzyapi.com/provide/vod/from/jinyingyun/at/json')).toBe('unknown');
  });

  it('未收录的源返回 unknown，不下结论', () => {
    expect(classifySourceAds('猫眼资源', 'https://api.maoyanapi.top/api.php/provide/vod')).toBe('unknown');
    expect(classifySourceAds()).toBe('unknown');
    expect(classifySourceAds('某源', 'not-a-url')).toBe('unknown');
  });
});

describe('cleanTier', () => {
  it('智能模式把可过滤并入干净档', () => {
    expect(cleanTier('clean', 'smart')).toBe(0);
    expect(cleanTier('filterable', 'smart')).toBe(0);
    expect(cleanTier('unknown', 'smart')).toBe(1);
    expect(cleanTier('ads', 'smart')).toBe(2);
  });

  it('无广告模式严格分档', () => {
    expect(cleanTier('clean', 'clean')).toBe(0);
    expect(cleanTier('filterable', 'clean')).toBe(1);
    expect(cleanTier('unknown', 'clean')).toBe(2);
    expect(cleanTier('ads', 'clean')).toBe(3);
  });
});

describe('describeAdBadge', () => {
  it('只有实测结论显示徽章', () => {
    expect(describeAdBadge('clean')?.label).toBe('无广告');
    expect(describeAdBadge('filterable')?.label).toBe('可去广告');
    expect(describeAdBadge('ads')?.label).toBe('有广告');
    expect(describeAdBadge('unknown')).toBeUndefined();
  });
});
