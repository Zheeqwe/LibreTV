/**
 * 源广告分类：哪些采集站在视频流里烧录了广告（博彩贴片等压进画面的文字），
 * 哪些只有可被广告过滤去掉的插播分片，哪些是干净的。
 *
 * 分类来自部署者侧的实测（抽帧目检），以静态映射表形式随代码下发：
 * - 优先按 API 域名匹配：订阅里源名写法各异（「iKun资源」「IKUN」…），域名不变；
 * - 域名对不上时按源名核心词兜底；
 * - 线路名含「无广」时该线路按干净处理，优先级最高——同一源的无广线路与普通线路
 *   是两套片源，源级分类会把无广线路误判。
 *
 * 未收录的源返回 'unknown'：不显示徽章、排序时排在干净源之后、有广告源之前，
 * 不替用户下结论。
 */

export type SourceAdClass =
  /** 实测无烧录广告、无插播广告 */
  | 'clean'
  /** 有插播广告分片，但广告过滤（adFilter）能去掉，实际观感干净 */
  | 'filterable'
  /** 烧录广告压进画面，任何播放器都去不掉，只能换源 */
  | 'ads'
  /** 未实测 / 测不了，不下结论 */
  | 'unknown';

/** 按 API 域名分类（键为域名，匹配时含子域名）；数据来自 2026-12-09 广告实测（抽帧目检） */
const HOST_RULES: Record<string, SourceAdClass> = {
  // —— 插播广告分片，广告过滤可去掉 ——
  'lziapi.com': 'filterable', // 量子影视
  'lzcaiji.com': 'filterable', // 量子资源
  // —— 实测干净 ——
  'rycjapi.com': 'clean', // 如意资源
  'mujiziyuan.com': 'clean', // 母鸡资源
  // —— 烧录广告压进画面 ——
  'jinyingzy.com': 'ads', // 金鹰资源
  'hongniuzy2.com': 'ads', // 红牛资源
  'taopianapi.com': 'ads', // 淘片资源
  'moduapi.cc': 'ads', // 魔都动漫
  'mdzyapi.com': 'ads', // 魔都资源
  '360zyzz.com': 'ads', // 360资源
  'iqiyizyapi.com': 'ads', // 爱奇艺资源
  'ikunzyapi.com': 'ads', // iKun资源
  'apibdzy.com': 'ads', // 百度资源
};

/** 按源名核心词分类（域名未命中时的兜底；顺序即优先级，用全名避免误伤同名不同源） */
const NAME_RULES: ReadonlyArray<readonly [RegExp, SourceAdClass]> = [
  [/量子/, 'filterable'],
  [/如意资源/, 'clean'],
  [/母鸡资源/, 'clean'],
  [/金鹰资源/, 'ads'],
  [/红牛/, 'ads'],
  [/淘片/, 'ads'],
  [/魔都/, 'ads'],
  [/360/, 'ads'],
  [/爱奇艺/, 'ads'],
  [/ikun/i, 'ads'],
  [/百度/, 'ads'],
];

/** 干净程度分档（越小越干净）：智能模式把「可过滤」并入干净档，严格无广告模式分开排 */
export function cleanTier(cls: SourceAdClass, mode: 'smart' | 'clean'): number {
  if (mode === 'smart') {
    // 广告过滤默认开启，插播广告实际看不到，与干净源同档竞争画质
    return cls === 'clean' || cls === 'filterable' ? 0 : cls === 'unknown' ? 1 : 2;
  }
  return cls === 'clean' ? 0 : cls === 'filterable' ? 1 : cls === 'unknown' ? 2 : 3;
}

function hostOf(url?: string): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * 判定一个来源条目的广告分类。
 * `name` 是展示用源名（可能含线路名，如「无广1线（非凡）」），`url` 是源 API 地址。
 */
export function classifySourceAds(name?: string, url?: string): SourceAdClass {
  const label = (name ?? '').trim();
  // 线路级判定优先于源级：无广线路与同源普通线路是两套片源
  if (label.includes('无广')) return 'clean';

  const host = hostOf(url);
  if (host) {
    for (const [domain, cls] of Object.entries(HOST_RULES)) {
      if (host === domain || host.endsWith(`.${domain}`)) return cls;
    }
  }
  for (const [pattern, cls] of NAME_RULES) {
    if (pattern.test(label)) return cls;
  }
  return 'unknown';
}

export interface AdBadgeView {
  label: string;
  title: string;
}

/**
 * 广告徽章文案：只有实测结论才显示徽章，未知不显示——
 * 给没测过的源贴「无广告」等于替用户打包票，测错一次信任就没了。
 */
export function describeAdBadge(cls: SourceAdClass): AdBadgeView | undefined {
  switch (cls) {
    case 'clean':
      return { label: '无广告', title: '实测无烧录广告，画面干净' };
    case 'filterable':
      return { label: '可去广告', title: '有插播广告片段，开启广告过滤后可去掉' };
    case 'ads':
      return { label: '有广告', title: '广告文字烧录在视频画面里，去不掉，建议换源' };
    default:
      return undefined;
  }
}
