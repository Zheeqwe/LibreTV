import type { SearchResultItem, VideoDetail } from './types';

/**
 * Apple CMS（苹果CMS）资源站响应解析
 * 与旧版 js/api.js 逻辑对齐，迁移为纯函数以便单元测试。
 */

const M3U8_PATTERN = /\$https?:\/\/[^"'\s]+?\.m3u8/g;

const UA_HEADERS = {
  'User-Agent':
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36',
  Accept: 'application/json',
};

export function cmsRequestHeaders(): Record<string, string> {
  return { ...UA_HEADERS };
}

/** 搜索响应 → 统一结果列表 */
export function parseSearchList(
  data: unknown,
  source: { key: string; name: string; url: string; isAdult?: boolean }
): SearchResultItem[] {
  if (!data || typeof data !== 'object') throw new Error('API返回的数据格式无效');
  const list = (data as { list?: unknown }).list;
  // 部分源站无结果时返回 list: null（而非 []），视为空结果而非格式错误
  if (list !== null && list !== undefined && !Array.isArray(list)) {
    throw new Error('API返回的数据格式无效');
  }
  return (Array.isArray(list) ? list : []).map((item) => {
    const vod = item as Record<string, unknown>;
    return {
      sourceKey: source.key,
      sourceName: source.name,
      vodId: String(vod.vod_id ?? ''),
      name: String(vod.vod_name ?? ''),
      pic: typeof vod.vod_pic === 'string' ? vod.vod_pic : undefined,
      typeName: typeof vod.type_name === 'string' ? vod.type_name : undefined,
      year: typeof vod.vod_year === 'string' ? vod.vod_year : undefined,
      area: typeof vod.vod_area === 'string' ? vod.vod_area : undefined,
      remarks: typeof vod.vod_remarks === 'string' ? vod.vod_remarks : undefined,
      sourceUrl: source.url,
      isAdult: source.isAdult,
    };
  });
}

/**
 * 从 vod_play_url 中提取全部分集线路：格式 源1$$$源2，集1$URL1#集2$URL2。
 * 返回按线路分组的地址表；含 m3u8 直链的线路排在前面（相对顺序不变），
 * 因为部分源（如量子 lziapi、非凡 ffzy）第一条线路是网页中转页（…/share/xxx，不可播），
 * 真实 m3u8 在后面的线路里。播放取第一组即可；画质探测需要全部组做线路回退。
 */
export function extractEpisodeGroupsFromPlayUrl(playUrl: string): string[][] {
  if (!playUrl) return [];
  const groups = playUrl
    .split('$$$')
    .map((group) =>
      group
        .split('#')
        .map((ep) => {
          const parts = ep.split('$');
          return parts.length > 1 ? parts[1] : '';
        })
        .filter((url) => url.startsWith('http://') || url.startsWith('https://'))
    )
    .filter((eps) => eps.length > 0);
  const withM3u8 = groups.filter((eps) => eps.some((url) => url.includes('.m3u8')));
  const rest = groups.filter((eps) => !eps.some((url) => url.includes('.m3u8')));
  return [...withM3u8, ...rest];
}

/** 从 vod_play_url 中提取分集地址：取排序后的第一条线路（播放用） */
export function extractEpisodesFromPlayUrl(playUrl: string): string[] {
  return extractEpisodeGroupsFromPlayUrl(playUrl)[0] ?? [];
}

/**
 * 详情 JSON 响应 → 全部分集线路（画质探测的线路回退用）。
 * 与 parseDetail 的取数口径一致：vod_play_url 优先，简介里的 m3u8 兜底成单线路。
 */
export function parseDetailEpisodeGroups(data: unknown): string[][] {
  const d = data as { list?: Record<string, unknown>[] };
  if (!d || !Array.isArray(d.list) || d.list.length === 0) return [];
  const vod = d.list[0];
  const groups = extractEpisodeGroupsFromPlayUrl(String(vod.vod_play_url ?? ''));
  if (groups.length > 0) return groups;
  const fallback = extractM3u8FromText(String(vod.vod_content ?? ''));
  return fallback.length > 0 ? [fallback] : [];
}

/** 从简介文本中兜底提取 m3u8 链接 */
export function extractM3u8FromText(text: string): string[] {
  if (!text) return [];
  const matches = text.match(M3U8_PATTERN) || [];
  return matches.map((link) => link.replace(/^\$/, ''));
}

/** 详情 JSON 响应 → 统一详情 */
export function parseDetail(
  data: unknown,
  source: { key: string; name: string; url: string }
): VideoDetail {
  const d = data as { list?: Record<string, unknown>[] };
  if (!d || !Array.isArray(d.list) || d.list.length === 0) {
    throw new Error('获取到的详情内容无效');
  }
  const vod = d.list[0];
  let episodes = extractEpisodesFromPlayUrl(String(vod.vod_play_url ?? ''));
  if (episodes.length === 0) {
    episodes = extractM3u8FromText(String(vod.vod_content ?? ''));
  }
  return {
    episodes,
    videoInfo: {
      title: str(vod.vod_name),
      cover: str(vod.vod_pic),
      desc: str(vod.vod_content),
      typeName: str(vod.type_name),
      year: str(vod.vod_year),
      area: str(vod.vod_area),
      director: str(vod.vod_director),
      actor: str(vod.vod_actor),
      remarks: str(vod.vod_remarks),
      sourceKey: source.key,
      sourceName: source.name,
      sourceUrl: source.url,
    },
  };
}

function str(v: unknown): string | undefined {
  const s = typeof v === 'string' ? v.trim() : '';
  return s || undefined;
}

/**
 * 部分源的列表接口不返回播放地址，需要爬详情页 HTML 提取 m3u8。
 * 与旧版 handleSpecialSourceDetail 对齐。
 */
export function parseDetailPageHtml(
  html: string,
  source: { key: string; name: string; url: string }
): VideoDetail {
  // 先尝试通用模式，再尝试非凡影视的日期哈希特征路径
  let matches = html.match(/\$(https?:\/\/[^"'\s]+?\.m3u8)/g) || [];
  if (matches.length === 0) {
    matches = html.match(/\$(https?:\/\/[^"'\s]+?\/\d{8}\/\d+_[a-f0-9]+\/index\.m3u8)/g) || [];
  }
  // 去重并清理尾缀
  const episodes = [...new Set(matches)].map((link) => {
    let u = link.substring(1);
    const parenIndex = u.indexOf('(');
    if (parenIndex > 0) u = u.substring(0, parenIndex);
    return u;
  });

  const titleMatch = html.match(/<h1[^>]*>([^<]+)<\/h1>/);
  const descMatch = html.match(/<div[^>]*class=["']sketch["'][^>]*>([\s\S]*?)<\/div>/);

  return {
    episodes,
    videoInfo: {
      title: titleMatch ? titleMatch[1].trim() : undefined,
      desc: descMatch ? descMatch[1].replace(/<[^>]+>/g, ' ').trim() : undefined,
      sourceKey: source.key,
      sourceName: source.name,
      sourceUrl: source.url,
    },
  };
}

/**
 * 成人内容过滤（yellowFilter 开启时生效）。
 *
 * 口径（2026-12-09 用户定稿）：伦理类（伦理片/伦理剧/韩国伦理等）正常保留，只拦露骨成人内容。
 * 两层判定：
 * 1) 分类层：typeName 命中露骨分类词即拦（福利/成人/情色/里番/三级/写真/AV 等）。
 *    伦理不在拦截词内——几乎所有普通源都有伦理片分类，按它拦会误杀整源正常内容。
 * 2) 标题层：只拦强露骨词（无码/情欲/性爱/番号等），避开正常剧名用词：
 *    福利院的阳光、死亡写真、愤怒的伦理学、成人礼、激情燃烧的岁月、三级警戒、午夜凶铃均放行。
 * 源级 isAdult 排除仍在 store 层（整源标记为成人时不参与搜索），与本层互补。
 */
const ADULT_CATEGORY_KEYWORDS = [
  '福利', '成人', '情色', '色情', '激情', '艳情', '里番', '三级', '写真', '午夜', '限制级',
  '秀场', '无码', '有码', '自拍', '偷拍', '人妻', '巨乳', '口交', '自慰', '颜射', '强奸',
  '乱伦', '制服诱惑', '黑丝诱惑', '大秀', '两性', '大尺度', '门事件', '萝莉少女', '主播',
  '美女', '国产传媒', 'mini传媒', '91视频', 'SWAG', '国产精品', '日韩精品', '欧美精品',
  '动漫精品', '精品合辑',
];

/** AV 作为独立词元出现（AV明星/AV女优等），避免误伤含 av 的拉丁词 */
const ADULT_CATEGORY_AV_PATTERN = /(^|[^A-Za-z])AV([^A-Za-z]|$)/i;

/** 标题强露骨词：正常影视剧名几乎不会出现，出现即可判定露骨 */
const ADULT_TITLE_KEYWORDS = [
  '无码', '里番', '情欲', '情慾', '色情', '情色', '性爱', '做爱', '巨乳', '口交', '自慰',
  '颜射', '中出', '乱伦', '强奸', '乳色', '裸露', '裸体', '福利姬', 'AV女优', 'AV明星',
  '限制级', '大尺度', '淫', '偷拍',
];

/** 成人番号（如 [HIGR-048]、GREDB-1037）：方括号内或独立出现的 字母-数字 编号 */
const ADULT_TITLE_CODE_PATTERN = /\[[A-Za-z]{2,6}-?\d{3,4}\]|\b[A-Z]{3,6}-\d{3,4}\b/;

/** 繁简归一：源站分类偶有繁体写法（倫理片/寫真等），匹配前统一成简体 */
const TRADITIONAL_TO_SIMPLIFIED: Record<string, string> = {
  倫: '伦', 寫: '写', 慾: '欲', 門: '门', 蘿: '萝', 絲: '丝', 誘: '诱', 碼: '码', 頻: '频', 艷: '艳', 強: '强', 姦: '奸',
};

function normalizeForAdultMatch(s: string): string {
  return s.replace(/[倫寫慾門蘿絲誘碼頻艷強姦]/g, (ch) => TRADITIONAL_TO_SIMPLIFIED[ch] ?? ch);
}

/** 分类是否露骨成人分类（伦理类返回 false，正常保留） */
export function isAdultContent(typeName: string | undefined): boolean {
  if (!typeName) return false;
  const normalized = normalizeForAdultMatch(typeName);
  if (ADULT_CATEGORY_AV_PATTERN.test(normalized)) return true;
  return ADULT_CATEGORY_KEYWORDS.some((k) => normalized.includes(k));
}

/** 标题是否含强露骨词（分类正常但标题露骨的条目靠这一层拦） */
export function isExplicitAdultTitle(name: string | undefined): boolean {
  if (!name) return false;
  const normalized = normalizeForAdultMatch(name);
  if (ADULT_TITLE_CODE_PATTERN.test(normalized)) return true;
  return ADULT_TITLE_KEYWORDS.some((k) => normalized.includes(k));
}

/** 条目级判定：露骨分类或露骨标题，任一命中即视为成人条目 */
export function isAdultItem(item: { typeName?: string; name?: string }): boolean {
  return isAdultContent(item.typeName) || isExplicitAdultTitle(item.name);
}

export function filterAdultResults<T extends { typeName?: string; name?: string }>(items: T[], enabled: boolean): T[] {
  if (!enabled) return items;
  return items.filter((item) => !isAdultItem(item));
}

/**
 * 归一化标题/关键词：去空白、标点与符号，转小写。
 * 用于跨标点差异匹配（源站存「摔跤吧!爸爸」而用户搜「摔跤吧！爸爸」）。
 */
export function normalizeTitle(s: string): string {
  return s.toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
}

/**
 * 仅将独立数字或明确的「第 N 季」后缀作为季数别名。
 *
 * `bareNeedsSpace` 区分两侧：
 * - 查询侧传 false：用户习惯直接输入「庆余年2」，数字前没有空格也得认成季数
 * - 标题侧保持 true：必须有空格，避免把片名自带的数字（「电影2」）误判成第二季
 */
function parseSeasonSuffix(
  title: string,
  allowAnnotations = false,
  bareNeedsSpace = true
): { base: string; season: number; explicit: boolean } | undefined {
  // 标题侧允许「第二季」后跟任意附注：粤语、预告片、【影视解说】、无分隔符的「第二季粤语」都算
  const explicitPattern = allowAnnotations
    ? /^(.*?)\s*第\s*([1-9]\d?|[一二两三四五六七八九十]{1,3})\s*季.*$/u
    : /^(.*?)\s*第\s*([1-9]\d?|[一二两三四五六七八九十]{1,3})\s*季$/u;
  const explicit = title.trim().match(explicitPattern);
  const bare = title.trim().match(bareNeedsSpace ? /^(.*?)\s+([1-9]\d?)$/u : /^(.*?)\s*([1-9]\d?)$/u);
  const match = explicit ?? bare;
  if (!match || !normalizeTitle(match[1])) return undefined;
  const value = match[2];
  const digits = '零一二三四五六七八九';
  let season = Number(value);
  if (!Number.isFinite(season)) {
    const chinese = value.replace('两', '二');
    if (/^[一二三四五六七八九]$/u.test(chinese)) {
      season = digits.indexOf(chinese);
    } else if (/^[一二三四五六七八九]?十[一二三四五六七八九]?$/u.test(chinese)) {
      const [tens, units] = chinese.split('十');
      season = (tens ? digits.indexOf(tens) : 1) * 10 + (units ? digits.indexOf(units) : 0);
    }
  }
  if (!Number.isFinite(season)) return undefined;
  return { base: match[1], season, explicit: Boolean(explicit) };
}

/** 数字必须完整命中，避免第 2 季误匹配 12 或 20。 */
function includesKeyword(title: string, keyword: string): boolean {
  if (!title || !keyword) return false;
  let index = title.indexOf(keyword);
  while (index >= 0) {
    const before = title[index - 1] ?? '';
    const after = title[index + keyword.length] ?? '';
    if ((!/^\d/u.test(keyword) || !/\d/u.test(before)) &&
        (!/\d$/u.test(keyword) || !/\d/u.test(after))) return true;
    index = title.indexOf(keyword, index + 1);
  }
  return false;
}

/**
 * 关键词只解析一次。
 * filterRelevantResults 会对同一个查询过滤几百上千条结果，
 * 关键词的归一化、季数解析、分词结果对每条都相同，没必要重复算。
 */
interface PreparedQuery {
  normalized: string;
  season?: { base: string; season: number; explicit: boolean };
  tokens: string[];
}

function prepareQuery(wd: string): PreparedQuery | undefined {
  const normalized = normalizeTitle(wd);
  if (!normalized) return undefined;
  return {
    normalized,
    // 查询侧允许「庆余年2」这种无空格写法
    season: parseSeasonSuffix(wd, false, false),
    tokens: wd.trim().split(/\s+/).map(normalizeTitle).filter(Boolean),
  };
}

function matchesPrepared(nName: string, query: PreparedQuery): boolean {
  if (includesKeyword(nName, query.normalized)) return true;
  return query.tokens.length > 1 && query.tokens.every((token) => includesKeyword(nName, token));
}

function isRelevantPrepared(name: string, query: PreparedQuery): boolean {
  const nName = normalizeTitle(name);
  if (!nName) return false;
  const titleSeason = parseSeasonSuffix(name, true);
  if (query.season && titleSeason) {
    if (query.season.season !== titleSeason.season) return false;
    if (query.season.explicit || titleSeason.explicit) {
      const baseQuery = prepareQuery(query.season.base);
      if (baseQuery) return matchesPrepared(normalizeTitle(titleSeason.base), baseQuery);
    }
  }
  return matchesPrepared(nName, query);
}

/**
 * 忽略标点和大小写，多词查询要求每个词都命中。
 * 独立的末尾数字也可匹配明确的中文季数后缀；
 * 标题内部的数字与四位年份不作为季数别名。
 */
export function isRelevant(name: string, wd: string): boolean {
  const query = prepareQuery(wd);
  if (!query) return true;
  return isRelevantPrepared(name, query);
}

/** 丢弃无关结果；即使全部不相关，也不能返回源站的原始目录。 */
export function filterRelevantResults<T extends { name?: string }>(items: T[], wd: string): T[] {
  const query = prepareQuery(wd);
  if (!query) return items;
  return items.filter((item) => isRelevantPrepared(item.name || '', query));
}
