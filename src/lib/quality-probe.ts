import {
  decryptAes128CbcPrefix,
  looksLikeMp4,
  parseMp4VideoResolution,
  parseTsVideoResolution,
} from './codec-parse';
import { cmsRequestHeaders, parseDetailEpisodeGroups, parseDetailPageHtml } from './cms-parser';
import { fetchUpstream } from './fetch-utils';
import { inferHeightFromBitrate } from './quality';
import { checkUpstreamAllowed } from './ssrf';
import type { QualityProbeItem, QualityProbeResult, SourceConfig } from './types';

/**
 * 服务端画质探测。
 *
 * 画质不在 CMS 搜索接口里，只写在 m3u8 内部（#EXT-X-STREAM-INF 的 RESOLUTION），
 * 所以「搜索阶段就知道哪个源是 1080P」只能靠真实拉取一次播放列表。
 *
 * 两级策略：
 * 1. 多码率源：master playlist 里就有各档位分辨率，解析文本即可（最快）；
 *    master 没写 RESOLUTION 也没给 BANDWIDTH 时，跟进最高档子清单再下沉分片；
 * 2. 单码率源（大量采集站如此）：m3u8 里什么都没有，下沉到分片本身，
 *    从 H.264 的 SPS / MP4 的 VisualSampleEntry 里把分辨率挖出来。
 *
 * 失败回退（「未测到」的主要来源不是源没有画质，而是探测姿势不对）：
 * - 防盗链：换 UA（桌面/移动）与 Referer（源站根 / CDN 根 / 详情页 / 无）轮换重试；
 * - 线路失效：首条播放线路探不到时依次试其他线路（最多 3 条），线路内再换集；
 * - 超时：重试时放宽单跳超时，仍受单条总死线约束。
 *
 * 剩下的盲区只有两种，前端按「未知」而非「标清」展示：
 * - HEVC/H.265 的 TS 分片（SPS 跳过逻辑复杂，暂无可靠实现）；
 * - CDN 按出口 IP 整体拦截（如海外机房 IP 被国内 CDN 拒绝）：换任何姿势都测不到，
 *   只能等播放实测回填。
 */

/** m3u8 读取上限：master playlist 通常 < 1KB，媒体列表可能几百 KB，只读够解析的头部 */
const M3U8_MAX_BYTES = 64 * 1024;

/** 分片前缀：SPS / moov 必然在开头，96KB 足够，不必为几十 MB 的分片买单 */
const SEGMENT_PREFIX_BYTES = 96 * 1024;

/** fMP4 的 init segment 很小，moov 就在里面 */
const INIT_PREFIX_BYTES = 64 * 1024;

/**
 * 单条探测总死线。
 * 一次探测要串行走 3~5 跳（列表接口 → m3u8 → init/分片 → 可能还有 AES key），
 * 失败时还要换请求头姿势、换集、换线路重试；机房到国内源站的 RTT 远高于本地开发，
 * 死线太短会让可用源被误判成「未测到」。15s 内各跳仍各自受单跳超时限制，
 * 批量探测的并发与客户端看门狗（60s）都容得下。
 */
export const QUALITY_PROBE_TIMEOUT_MS = 15000;

/**
 * 分片解析的独立预算。
 * 走这条路径意味着 m3u8 已经拿到了，此时源本身是好的；若分片下载慢而耗尽总死线，
 * 会把「已探到但没探出画质」误报成「探测失败」，所以单独限一笔更短的预算。
 * 预算内分片请求同样走请求头轮换（防盗链 403 往往回得很快，轮换来得及）。
 */
const SEGMENT_BUDGET_MS = 5000;

/** 线路回退上限：一条源通常 1~3 条线路，探满 3 条还测不到就认了 */
const MAX_PROBE_GROUPS = 3;

/**
 * 解析 master playlist 的最高档：返回其短边高度与子清单地址。
 * 非 master playlist（无 STREAM-INF）返回 undefined。
 * 高度优先取 RESOLUTION，缺失时按 BANDWIDTH 反推；两者都没有时 height 为空，
 * 调用方应跟进 uri 指向的子清单再下沉分片，而不是直接判「未知」。
 */
export function parseBestVariant(text: string): { height?: number; uri?: string } | undefined {
  if (!text.includes('#EXT-X-STREAM-INF')) return undefined;
  let best: { score: number; bandwidth: number; height?: number; uri?: string } | undefined;
  let pending: { bandwidth: number; height?: number } | undefined;
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('#EXT-X-STREAM-INF')) {
      const bandwidth = parseInt(line.match(/BANDWIDTH=(\d+)/)?.[1] || '0', 10);
      const resolution = line.match(/RESOLUTION=(\d+)x(\d+)/);
      // 取短边而非第二个数字：档位本就按短边定义（720P = 1280×720 的 720），
      // 采集站常把宽高写反（如把 1280×720 写成 720x1280），按 height 取会得到 1280 → 标成 2K
      pending = {
        bandwidth,
        height: resolution
          ? Math.min(parseInt(resolution[1], 10), parseInt(resolution[2], 10))
          : undefined,
      };
      continue;
    }
    if (!line || line.startsWith('#') || !pending) continue;
    // 只有 BANDWIDTH 的源站按常见转码参数反推高度，与播放器的档位命名口径一致
    const height = pending.height ?? (pending.bandwidth > 0 ? inferHeightFromBitrate(pending.bandwidth) : undefined);
    const score = height ?? 0;
    if (!best || score > best.score || (score === best.score && pending.bandwidth > best.bandwidth)) {
      best = { score, bandwidth: pending.bandwidth, height, uri: line };
    }
    pending = undefined;
  }
  return best ? { height: best.height, uri: best.uri } : undefined;
}

/** 从 m3u8 文本解析最高档的短边高度；非 master playlist（无 STREAM-INF）返回 undefined */
export function parseBestHeight(text: string): number | undefined {
  return parseBestVariant(text)?.height;
}

/** 媒体列表里解析分片所需的片段信息 */
export interface MediaPlaylistInfo {
  initUri?: string;
  firstSegment?: string;
  keyMethod?: string;
  keyUri?: string;
  keyIv?: Uint8Array;
  mediaSequence: number;
}

function hexToBytes(hex: string): Uint8Array | undefined {
  if (hex.length % 2 !== 0) return undefined;
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    const value = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(value)) return undefined;
    out[i] = value;
  }
  return out;
}

/** 解析媒体列表：init segment、第一个分片、加密方式与 IV */
export function parseMediaPlaylist(text: string): MediaPlaylistInfo {
  const info: MediaPlaylistInfo = { mediaSequence: 0 };
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith('#EXT-X-MAP:')) {
      info.initUri = line.match(/URI="([^"]+)"/)?.[1];
      continue;
    }
    if (line.startsWith('#EXT-X-KEY:')) {
      info.keyMethod = line.match(/METHOD=([^,]+)/)?.[1]?.trim();
      info.keyUri = line.match(/URI="([^"]+)"/)?.[1];
      const iv = line.match(/IV=0x([0-9a-fA-F]+)/)?.[1];
      info.keyIv = iv ? hexToBytes(iv) : undefined;
      continue;
    }
    if (line.startsWith('#EXT-X-MEDIA-SEQUENCE:')) {
      const seq = parseInt(line.slice(line.indexOf(':') + 1).trim(), 10);
      info.mediaSequence = Number.isNaN(seq) ? 0 : seq;
      continue;
    }
    // 第一个非注释行即首个分片（可能是相对路径）
    if (!line.startsWith('#') && info.firstSegment === undefined) {
      info.firstSegment = line;
    }
  }
  return info;
}

/** HLS 规定未显式给 IV 时用媒体序列号作大端 128 位 IV */
function defaultIv(sequence: number): Uint8Array {
  const iv = new Uint8Array(16);
  const seq = sequence >>> 0;
  iv[12] = (seq >>> 24) & 0xff;
  iv[13] = (seq >>> 16) & 0xff;
  iv[14] = (seq >>> 8) & 0xff;
  iv[15] = seq & 0xff;
  return iv;
}

/** 只读取响应体前 maxBytes 字节：分片动辄几十 MB，全量拉取纯属浪费 */
async function readBytesPrefix(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(await res.arrayBuffer());
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    // 提前放弃剩余 body：不 cancel 会让连接挂着等上游写完
    reader.cancel().catch(() => {});
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/** 只读取响应体前 maxBytes 字符（m3u8 用） */
async function readTextPrefix(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return res.text();
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let text = '';
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      text += decoder.decode(value, { stream: true });
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return text + decoder.decode();
}

/** 源站根地址：探测时作为 Referer，绕过最常见的 Referer 防盗链 */
function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return '';
  }
}

const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Mobile Safari/537.36';

/**
 * 一套请求头姿势。采集站/CDN 的防盗链五花八门：
 * 有的只认源站域名的 Referer，有的只认 CDN 自身域名，有的对移动 UA 放行、
 * 对桌面 UA 拦截，还有的见到陌生 Referer 就拒（无 Referer 反而能过）。
 * 单一姿势被拒不代表源不可用，轮换一轮能挽回相当一部分「未测到」。
 */
interface ProbeProfile {
  ua: string;
  /** undefined 表示不带 Referer 头 */
  referer?: string;
}

/** 按目标地址生成姿势序列：源站根 Referer 优先，其次 CDN 根、详情页，最后无 Referer */
function probeProfiles(source: SourceConfig, targetUrl: string): ProbeProfile[] {
  const desktopUa = cmsRequestHeaders()['User-Agent'];
  const sourceOrigin = `${originOf(source.url)}/`;
  const targetOrigin = `${originOf(targetUrl)}/`;
  const candidates: ProbeProfile[] = [
    { ua: desktopUa, referer: sourceOrigin },
    { ua: MOBILE_UA, referer: sourceOrigin },
    { ua: desktopUa, referer: targetOrigin },
    { ua: MOBILE_UA, referer: targetOrigin },
    { ua: desktopUa },
  ];
  if (source.detail) {
    const detailReferer = `${source.detail.replace(/\/+$/, '')}/`;
    if (detailReferer !== sourceOrigin) {
      candidates.splice(2, 0, { ua: MOBILE_UA, referer: detailReferer });
    }
  }
  const seen = new Set<string>();
  return candidates.filter((p) => {
    const key = `${p.ua}|${p.referer ?? ''}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function profileHeaders(profile: ProbeProfile): Record<string, string> {
  const headers: Record<string, string> = { 'User-Agent': profile.ua, Accept: '*/*' };
  if (profile.referer) headers.Referer = profile.referer;
  return headers;
}

/** 换个姿势还有救的 HTTP 状态：防盗链、限流、网关抖动；其余 4xx 换了也不会变 */
function isRetryableStatus(status: number): boolean {
  return status >= 500 || status === 401 || status === 403 || status === 404 || status === 408 || status === 429;
}

interface ProfileFetchResult {
  res?: Response;
  /** 成功（或最后尝试）的姿势下标：后续分片请求从同一姿势起步 */
  profileIndex: number;
  error?: string;
  status?: number;
}

/**
 * 带姿势轮换的拉取：失败时换 UA/Referer 重试，超时重试放宽单跳上限。
 * 所有尝试共享同一条总死线（deadline），死线将尽时不再开启新尝试。
 * startProfile 用于承接上一步（如清单）验证过的姿势，少走弯路。
 */
async function fetchWithProfiles(
  url: string,
  source: SourceConfig,
  signal: AbortSignal,
  deadline: number,
  startProfile = 0
): Promise<ProfileFetchResult> {
  const verdict = await checkUpstreamAllowed(url);
  if (!verdict.ok) return { profileIndex: startProfile, error: verdict.reason };

  const profiles = probeProfiles(source, url);
  let lastError = '探测失败';
  let lastStatus: number | undefined;
  for (let attempt = 0; attempt < profiles.length; attempt++) {
    const idx = (startProfile + attempt) % profiles.length;
    const remaining = deadline - Date.now();
    if (remaining < 800) break;
    const timeoutMs = Math.min(attempt === 0 ? 6000 : 9000, remaining);
    try {
      const res = await fetchUpstream(url, {
        timeoutMs,
        headers: profileHeaders(profiles[idx]),
        signal,
      });
      if (res.ok) return { res, profileIndex: idx };
      lastStatus = res.status;
      lastError = `HTTP ${res.status}`;
      if (!isRetryableStatus(res.status)) break;
    } catch (err) {
      // 客户端主动中止不是探测失败，原样上抛由调用方区分
      if (signal.aborted) throw err;
      lastStatus = undefined;
      lastError = err instanceof Error ? err.message : '探测失败';
    }
  }
  return { profileIndex: startProfile, error: lastError, status: lastStatus };
}

/** 防盗链类错误（401/403）：值得作为失败结论上报（短缓存、徽章可重试） */
function authErrorOf(error?: string): string | undefined {
  return error && /^HTTP (401|403)$/.test(error) ? error : undefined;
}

interface BytesResult {
  bytes?: Uint8Array;
  error?: string;
  profileIndex: number;
}

/** 拉取一段字节前缀（带姿势轮换）；失败时带 error 供调用方分级处理 */
async function fetchBytesPrefix(
  url: string,
  maxBytes: number,
  source: SourceConfig,
  signal: AbortSignal,
  deadline: number,
  startProfile = 0
): Promise<BytesResult> {
  const result = await fetchWithProfiles(url, source, signal, deadline, startProfile);
  if (!result.res) return { error: result.error, profileIndex: result.profileIndex };
  return { bytes: await readBytesPrefix(result.res, maxBytes), profileIndex: result.profileIndex };
}

function resolveUrl(base: string, ref: string): string | undefined {
  try {
    return new URL(ref, base).toString();
  } catch {
    return undefined;
  }
}

/**
 * 从分片本身解析分辨率（单码率源的兜底路径）。
 * height 缺失表示仍测不出——前端显示「未知」，待播放后由实测补上；
 * 仅当分片被防盗链拒绝（401/403）时带 error：这是可重试的失败而非结构性测不出，
 * 上报后走短缓存，下次展开会重探，而不是被长缓存冻成永久「未知」。
 */
async function probeSegmentResolution(
  text: string,
  playlistUrl: string,
  source: SourceConfig,
  signal: AbortSignal,
  deadline: number,
  startProfile = 0
): Promise<{ height?: number; error?: string }> {
  const list = parseMediaPlaylist(text);
  if (!list.firstSegment) return {};

  let authError: string | undefined;
  let profileIndex = startProfile;

  // fMP4：moov 在 init segment 里，比媒体分片小得多且一定含分辨率，优先走这条
  if (list.initUri) {
    const initUrl = resolveUrl(playlistUrl, list.initUri);
    if (initUrl) {
      const init = await fetchBytesPrefix(initUrl, INIT_PREFIX_BYTES, source, signal, deadline, profileIndex);
      profileIndex = init.profileIndex;
      authError = authErrorOf(init.error);
      const found = init.bytes ? parseMp4VideoResolution(init.bytes) : undefined;
      if (found) return { height: found.height };
    }
  }

  const segmentUrl = resolveUrl(playlistUrl, list.firstSegment);
  if (!segmentUrl) return { error: authError };
  const segment = await fetchBytesPrefix(segmentUrl, SEGMENT_PREFIX_BYTES, source, signal, deadline, profileIndex);
  profileIndex = segment.profileIndex;
  authError = authErrorOf(segment.error) ?? authError;
  let buf = segment.bytes;
  if (!buf || buf.length === 0) return { error: authError };

  if (list.keyMethod && list.keyMethod !== 'NONE') {
    // SAMPLE-AES 是按采样加密的，服务端拿不到分片级的解密上下文，直接放弃
    if (list.keyMethod !== 'AES-128' || !list.keyUri) return {};
    const keyUrl = resolveUrl(playlistUrl, list.keyUri);
    if (!keyUrl) return { error: authError };
    const keyResult = await fetchBytesPrefix(keyUrl, 32, source, signal, deadline, profileIndex);
    const key = keyResult.bytes;
    if (!key || key.length < 16) return { error: authErrorOf(keyResult.error) ?? authError };
    buf = decryptAes128CbcPrefix(buf, key, list.keyIv ?? defaultIv(list.mediaSequence));
  }

  // 按内容判断容器比按扩展名可靠：不少源的分片没有扩展名
  if (looksLikeMp4(buf)) return { height: parseMp4VideoResolution(buf)?.height };
  return { height: parseTsVideoResolution(buf)?.height };
}

/**
 * 取影片的播放线路列表（与 /api/detail 同逻辑：列表接口优先，拿不到再爬详情页）。
 * 返回按线路分组的地址表（m3u8 线路在前），探测时逐条线路回退；
 * 列表接口请求失败时换移动 UA 再试一次，有些采集站只对移动端放行。
 */
async function fetchEpisodeGroups(source: SourceConfig, id: string, signal: AbortSignal): Promise<string[][]> {
  const api = `${source.url.replace(/\/+$/, '')}?ac=videolist&ids=${encodeURIComponent(id)}`;
  const headerSets: Record<string, string>[] = [
    cmsRequestHeaders(),
    { 'User-Agent': MOBILE_UA, Accept: 'application/json' },
  ];
  for (const headers of headerSets) {
    let res: Response;
    try {
      res = await fetchUpstream(api, { timeoutMs: 6000, headers, signal });
    } catch (err) {
      if (signal.aborted) throw err;
      continue; // 网络层失败：换一套请求头再试
    }
    if (!res.ok) continue;
    try {
      const groups = parseDetailEpisodeGroups(await res.json());
      if (groups.length > 0) return groups;
    } catch {
      // 接口有响应但内容不可用：换 UA 也不会变，直接去爬详情页
    }
    break;
  }

  // detail 缺失时用接口地址的 origin 推导详情页根地址（与 /api/detail 的推导口径一致）
  const detailRoot = (source.detail || originOf(source.url)).replace(/\/+$/, '');
  if (!/^https?:\/\//.test(detailRoot)) return [];
  const verdict = await checkUpstreamAllowed(detailRoot);
  if (!verdict.ok) return [];
  const detailRes = await fetchUpstream(`${detailRoot}/index.php/vod/detail/id/${id}.html`, {
    timeoutMs: 6000,
    headers: { 'User-Agent': cmsRequestHeaders()['User-Agent'] },
    signal,
  });
  if (!detailRes.ok) return [];
  const episodes = parseDetailPageHtml(await detailRes.text(), source).episodes;
  return episodes.length > 0 ? [episodes] : [];
}

/**
 * 探测顺序：中间集优先，探不出再退到最后一集。
 *
 * 取中间集是因为部分源第一集是预告/广告片；但采集站常有个别集的分片缺失、加密或换过编码，
 * 中间集恰好命中这种集，整部剧就一直是「未知」——用户不点进播放器的话没有实测回填的机会，
 * 一次探不出等于永久未知，所以电视剧（多集）补一次最后一集。
 * 单集影片（电影）无集可换，直接返回唯一那一集。
 */
export function probeEpisodeOrder(episodes: string[]): string[] {
  if (episodes.length < 2) return episodes.slice(0, 1);
  const mid = episodes[Math.floor(episodes.length / 2)] ?? episodes[0];
  const last = episodes[episodes.length - 1];
  return mid === last ? [mid] : [mid, last];
}

/** 探测单集地址：m3u8 走清单 → 子清单 → 分片，mp4 直链直接读 moov */
async function probeEpisode(
  target: string,
  source: SourceConfig,
  merged: AbortSignal,
  deadline: number,
  signal?: AbortSignal
): Promise<{ height?: number; error?: string }> {
  // 末尾允许 ?query / #fragment：不少源在 .m3u8 后挂鉴权参数或分片锚点
  const isM3u8 = /\.m3u8([?#]|$)/i.test(target);

  if (!isM3u8) {
    // mp4 直链：moov 里有分辨率。未 faststart 的文件 moov 在尾部，前缀拿不到 → 仍未知
    if (!/\.mp4([?#]|$)/i.test(target)) return {};
    const result = await fetchBytesPrefix(target, SEGMENT_PREFIX_BYTES, source, merged, deadline);
    return {
      height: result.bytes ? parseMp4VideoResolution(result.bytes)?.height : undefined,
      error: authErrorOf(result.error),
    };
  }

  const playlist = await fetchWithProfiles(target, source, merged, deadline);
  if (!playlist.res) return { error: playlist.error ?? '探测失败' };
  const text = await readTextPrefix(playlist.res, M3U8_MAX_BYTES);

  const variant = parseBestVariant(text);
  if (variant?.height !== undefined) return { height: variant.height };
  if (variant?.uri) {
    // master 没写档位信息：跟进最高档子清单，下沉到它的分片挖分辨率
    const variantUrl = resolveUrl(target, variant.uri);
    if (!variantUrl) return {};
    const sub = await fetchWithProfiles(variantUrl, source, merged, deadline, playlist.profileIndex);
    if (!sub.res) return { error: sub.error ?? '探测失败' };
    const subText = await readTextPrefix(sub.res, M3U8_MAX_BYTES);
    return withSegmentBudget(variantUrl, subText, source, merged, deadline, sub.profileIndex, signal);
  }

  // 单码率媒体列表：m3u8 里没有档位信息，下沉到分片挖分辨率
  return withSegmentBudget(target, text, source, merged, deadline, playlist.profileIndex, signal);
}

/**
 * 探测单条「源 + 影片」的画质。
 * 返回的 height 为 undefined 表示「测不出」（单码率 / 直链 / 被拒），而非请求失败——
 * 失败时带 error，前端据此区分「未知」与「探测失败」两种状态。
 */
export async function probeQuality(item: QualityProbeItem, signal?: AbortSignal): Promise<QualityProbeResult> {
  const { source, id } = item;
  const base: QualityProbeResult = { sourceKey: source.key, vodId: id };

  if (!/^https?:\/\//.test(source.url || '') || !/^[\w-]+$/.test(id)) {
    return { ...base, error: '无效的源或影片 ID' };
  }
  const verdict = await checkUpstreamAllowed(source.url);
  if (!verdict.ok) return { ...base, error: verdict.reason };

  const startedAt = Date.now();
  const deadline = startedAt + QUALITY_PROBE_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new DOMException('画质探测超时', 'TimeoutError')), QUALITY_PROBE_TIMEOUT_MS);
  // 客户端断开（关闭面板/切页）与单条死线合并为一个 signal
  const signals = signal ? [signal, controller.signal] : [controller.signal];
  const merged = AbortSignal.any(signals);

  try {
    const groups = await fetchEpisodeGroups(source, id, merged);
    if (groups.length === 0) return { ...base, error: '未找到播放资源' };

    let lastError: string | undefined;
    let authBlocks = 0;
    // 线路外层、集内层：首条线路整体失效（CDN 挂了/换了域名）时换线路比换集更有救
    outer: for (const group of groups.slice(0, MAX_PROBE_GROUPS)) {
      for (const target of probeEpisodeOrder(group)) {
        if (Date.now() > deadline - 1000) break outer;
        const r = await probeEpisode(target, source, merged, deadline, signal);
        if (r.height !== undefined) return { ...base, height: r.height };
        if (r.error) {
          lastError = r.error;
          if (authErrorOf(r.error)) {
            authBlocks += 1;
            // 两个不同目标都被防盗链拦下（且已轮换过请求头姿势）：
            // 是 CDN 级拦截，换集换线都不会变，不必再耗死线
            if (authBlocks >= 2) break outer;
          }
        }
        // 慢源反复重试会把总死线打穿，反而把「未知」变成「探测失败」：时间过六成就收尾
        if (Date.now() - startedAt > QUALITY_PROBE_TIMEOUT_MS * 0.6) break outer;
      }
    }
    return lastError ? { ...base, error: lastError } : base;
  } catch (err) {
    // 客户端主动中止：不算失败，也不该污染缓存
    if (signal?.aborted) throw err;
    return { ...base, error: err instanceof Error ? err.message : '探测失败' };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 分片解析阶段的独立预算。
 * 走到这里说明 m3u8 已经拿到、源是通的，所以这一阶段的一般性失败（超时/404/解析不出）
 * 只当作「没探出画质」，不能升级成探测失败——否则前端会把一个好源标成「未探到」。
 * 唯独防盗链拒绝（401/403）例外：它走短缓存与可重试徽章，下次展开会重探。
 */
async function withSegmentBudget(
  playlistUrl: string,
  text: string,
  source: SourceConfig,
  merged: AbortSignal,
  deadline: number,
  profileIndex: number,
  clientSignal?: AbortSignal
): Promise<{ height?: number; error?: string }> {
  const segmentDeadline = Math.min(deadline, Date.now() + SEGMENT_BUDGET_MS);
  if (segmentDeadline - Date.now() < 800) return {};
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new DOMException('分片解析超时', 'TimeoutError')),
    segmentDeadline - Date.now()
  );
  try {
    return await probeSegmentResolution(
      text,
      playlistUrl,
      source,
      AbortSignal.any([merged, controller.signal]),
      segmentDeadline,
      profileIndex
    );
  } catch {
    if (clientSignal?.aborted) throw new DOMException('已取消', 'AbortError');
    return {};
  } finally {
    clearTimeout(timer);
  }
}
