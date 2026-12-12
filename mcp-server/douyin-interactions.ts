import puppeteer, { Browser, ElementHandle, Page } from 'puppeteer';
import fs from 'node:fs/promises';
import path from 'node:path';

const WAIT = {
  navigation: 30_000,
  render: 3_000,
  action: 1_000,
} as const;

let globalBrowserTaskTail: Promise<void> = Promise.resolve();

export type DesiredLikeState = 'liked' | 'unliked';
export type DesiredFavoriteState = 'favorited' | 'unfavorited';
export type DesiredFollowState = 'followed' | 'unfollowed';

export interface WorkSummary {
  url: string;
  text: string;
}

export interface RecommendedFeedItem extends WorkSummary {
  index: number;
  author: string;
  playing: boolean;
  visibleText: string[];
  frameNumber?: number;
}

export interface RecommendedFeedFrame {
  index: number;
  data: string;
  mimeType: 'image/jpeg';
}

export interface CommentSummary {
  index: number;
  text: string;
}

export interface OwnWorkSummary {
  index: number;
  title: string;
  publishText: string;
}

export interface ConversationSummary {
  index: number;
  username: string;
  preview: string;
  time: string;
  unread: boolean;
}

export interface PrivateMessageSummary {
  index: number;
  direction: 'sent' | 'received' | 'unknown';
  text: string;
  time: string;
}

export type SharedWorkDirection = 'received' | 'sent';

export type DeliveryState = 'not-sent' | 'uncertain';
export type DeliveryStage =
  | 'open-conversation'
  | 'verify-recipient'
  | 'compose-message'
  | 'activate-send'
  | 'verify-delivery'
  | 'native-share';

export interface DeliveryReceipt {
  status: 'verified';
  stage: 'conversation-message' | 'native-success-indicator';
  attempts: number;
  retried: boolean;
  duplicateProtected: true;
  recipientVerified: true;
  method: string;
  editorCleared?: boolean;
  exactNewMessageCount?: number;
  successText?: string;
}

export class DeliveryError extends Error {
  constructor(
    message: string,
    public readonly stage: DeliveryStage,
    public readonly deliveryState: DeliveryState,
    public readonly retrySafe: boolean,
    public readonly attempts = 1
  ) {
    super(message);
    this.name = 'DeliveryError';
  }

  toJSON() {
    return {
      status: 'failed' as const,
      stage: this.stage,
      deliveryState: this.deliveryState,
      retrySafe: this.retrySafe,
      attempts: this.attempts,
      message: this.message
    };
  }
}

export function classifyPrivateMessageVerification(
  exactCountBefore: number,
  exactCountAfter: number,
  editorCleared: boolean
): 'verified' | DeliveryState {
  if (exactCountAfter > exactCountBefore) return 'verified';
  return editorCleared ? 'uncertain' : 'not-sent';
}

export interface SharedConversationWork {
  recipient: string;
  direction: SharedWorkDirection;
  workIndex: number;
  availableCount: number;
  cardText: string;
  workUrl: string;
  browserUrl: string;
  openMode: 'work-url' | 'conversation-modal' | 'direct-url-fallback';
  author: string;
  pageTitle: string;
  description: string;
  visibleText: string[];
  frame?: { data: string; mimeType: 'image/jpeg' };
}

export interface SharedConversationComment extends SharedConversationWork {
  commentText: string;
  commentDetected: boolean;
}

export interface UserProfileSummary {
  username: string;
  profileUrl: string;
  bio: string;
  statsText: string;
  works: WorkSummary[];
}

export interface OpenedUserWork {
  requestedUser: string;
  profileUrl: string;
  workIndex: number;
  workUrl: string;
  finalUrl: string;
  browserUrl: string;
  openMode: 'work-url' | 'profile-modal' | 'direct-url-fallback';
  text: string;
  pageTitle: string;
  description: string;
}

export function validateProfileWorkIndex(value: number): number {
  if (!Number.isInteger(value) || value < 1 || value > 50) {
    throw new Error('workIndex must be an integer from 1 to 50');
  }
  return value;
}

export function validateSharedWorkSelection(direction: string, workIndex: number) {
  if (direction !== 'received' && direction !== 'sent') {
    throw new Error('direction must be either received or sent');
  }
  if (!Number.isInteger(workIndex) || workIndex < 1 || workIndex > 50) {
    throw new Error('workIndex must be an integer from 1 to 50');
  }
  return { direction: direction as SharedWorkDirection, workIndex };
}

export function validateCommentSelection(commentIndex?: number, commentText?: string) {
  const normalizedText = commentText?.replace(/\s+/g, ' ').trim();
  if (commentIndex === undefined && !normalizedText) {
    throw new Error('Provide commentIndex or commentText');
  }
  if (commentIndex !== undefined && (!Number.isInteger(commentIndex) || commentIndex < 1 || commentIndex > 100)) {
    throw new Error('commentIndex must be an integer from 1 to 100');
  }
  if (normalizedText && normalizedText.length > 1_000) {
    throw new Error('commentText must be at most 1000 characters');
  }
  return { commentIndex, commentText: normalizedText };
}

export function extractSharedCommentText(cardText: string): string | undefined {
  const normalized = cardText.replace(/\s+/g, ' ').trim();
  if (!normalized) return undefined;
  const quoted = normalized.match(/(?:分享(?:了|的)?|转发(?:了|的)?)?\s*(?:一条)?评论\s*[：:]?\s*[“\"「『]?(.+?)[”\"」』]?(?=(?:\s+(?:来自|视频|图文|作品|回复|点赞|查看))|$)/i);
  const value = quoted?.[1]?.replace(/^[“\"「『]+|[”\"」』]+$/g, '').trim();
  return value && value !== normalized ? value.slice(0, 1_000) : undefined;
}

export function extractSharedWorkUrlHint(value: string): string | undefined {
  if (!value) return undefined;
  const variants = [value];
  try {
    const decoded = decodeURIComponent(value);
    if (decoded !== value) variants.push(decoded);
  } catch {
    // Some request URLs contain a literal '%' and cannot be decoded as a whole.
  }

  for (const candidate of variants) {
    const canonical = candidate.match(/(?:https?:\/\/(?:www\.)?douyin\.com)?\/(video|note)\/([0-9]{15,25})(?:[/?#]|$)/i);
    if (canonical) return `https://www.douyin.com/${canonical[1].toLowerCase()}/${canonical[2]}`;

    const keyedId = candidate.match(/(?:aweme_id|awemeId|item_id|itemId|group_id|groupId|modal_id|modalId|video_id|videoId|note_id|noteId)["'=:\s%]+([0-9]{15,25})/i);
    if (keyedId) {
      const kind = /note_id|noteId/i.test(keyedId[0]) ? 'note' : 'video';
      return `https://www.douyin.com/${kind}/${keyedId[1]}`;
    }
  }
  return undefined;
}

export function dedupeCommentTexts(values: string[]): string[] {
  const normalized = values
    .map((value) => value.replace(/\s+/g, ' ').trim())
    .filter(Boolean);
  const unique = normalized.filter((value, index) => normalized.indexOf(value) === index);
  return unique.filter((value) => !unique.some((other) => {
    if (other === value || other.length <= value.length) return false;
    const isContained = other.startsWith(`${value} `) || other.endsWith(` ${value}`) || other.includes(` ${value} `);
    const looksLikeFragment = value.length <= 40 || /^(?:回复|分享|点赞|收藏|作者|置顶|\d+(?:\.\d+)?万?)/.test(value);
    return isContained && looksLikeFragment;
  }));
}

export function recoverSharedWorkAuthor(author: string, description: string): string {
  const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
  const direct = normalize(author);
  const navigationNoise = /^(?:我的|首页|推荐|关注|朋友|消息|投稿|AI抖音)$/i;
  if (direct && !navigationNoise.test(direct)) return direct.slice(0, 100);
  const descriptionAuthor = normalize(description).match(/\s-\s(.{1,100}?)(?=于\d{8}(?:\d{6})?发布|于\d{4}[-/.年])/u)?.[1];
  return descriptionAuthor && !navigationNoise.test(descriptionAuthor)
    ? descriptionAuthor.slice(0, 100)
    : '';
}

export function validateRecommendationBrowse(count: number, dwellSeconds: number) {
  if (!Number.isInteger(count) || count < 1 || count > 10) {
    throw new Error('count must be an integer from 1 to 10');
  }
  if (!Number.isFinite(dwellSeconds) || dwellSeconds < 1 || dwellSeconds > 8) {
    throw new Error('dwellSeconds must be from 1 to 8');
  }
  if (count * dwellSeconds > 40) {
    throw new Error('count × dwellSeconds must not exceed 40 seconds');
  }
  return { count, dwellSeconds };
}

export class DouyinInteractions {
  private readonly cookiesPath: string;
  private readonly userDataDir: string;

  constructor() {
    const dataDir = process.env.DOUYIN_DATA_DIR || path.join(process.cwd(), '.douyin-data');
    this.cookiesPath = path.join(dataDir, 'cookies.json');
    this.userDataDir = path.join(dataDir, 'chrome-user-data');
  }

  async browseRecommendedFeed(count = 5, dwellSeconds = 3, headless = false, captureFrames = true) {
    const limits = validateRecommendationBrowse(count, dwellSeconds);
    return this.withAuthenticatedPage(headless, async (page) => {
      await this.navigate(page, 'https://www.douyin.com/?recommend=1');
      // The desktop site may redirect the legacy recommendation URL to
      // /jingxuan. Enter the real "推荐" surface through the visible sidebar.
      const recommendationEntry = await page.evaluate(() => {
        const visible = (node: HTMLElement) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
        };
        const candidates = Array.from(document.querySelectorAll<HTMLElement>('a, button, [role="link"], [role="button"], div, span'))
          .filter((node) => visible(node) && (node.innerText || node.textContent || '').replace(/\s+/g, '') === '推荐')
          .map((node) => {
            const rect = node.getBoundingClientRect();
            let score = 0;
            if (node instanceof HTMLAnchorElement && node.href) score += 500;
            if (node.tagName === 'BUTTON' || node.getAttribute('role') === 'button' || node.getAttribute('role') === 'link') score += 300;
            if (rect.left < Math.min(260, innerWidth * 0.25)) score += 500;
            if (rect.width < 260 && rect.height < 120) score += 150;
            return { node, score, area: rect.width * rect.height };
          })
          .sort((a, b) => b.score - a.score || a.area - b.area);
        const best = candidates[0];
        if (!best) return false;
        best.node.click();
        return true;
      });
      if (recommendationEntry) await this.sleep(3_500);
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await this.sleep(1_500);

      const readActiveWork = async () => page.evaluate(() => {
        const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
        const visibleArea = (rect: DOMRect) => {
          const left = Math.max(0, rect.left);
          const top = Math.max(0, rect.top);
          const right = Math.min(innerWidth, rect.right);
          const bottom = Math.min(innerHeight, rect.bottom);
          return Math.max(0, right - left) * Math.max(0, bottom - top);
        };
        const visible = (node: HTMLElement) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return visibleArea(rect) > 0 && style.display !== 'none' && style.visibility !== 'hidden';
        };
        type Candidate = { key: string; url: string; text: string; author: string; playing: boolean; score: number };
        const seen = new Set<string>();
        const candidates: Candidate[] = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href*="/video/"], a[href*="/note/"]'))
          .filter(visible)
          .map((anchor) => {
            const url = new URL(anchor.href, location.origin).href.split('?')[0];
            if (seen.has(url)) return null;
            seen.add(url);
            let container: HTMLElement = anchor;
            let current = anchor.parentElement;
            for (let depth = 0; current && depth < 7; depth++, current = current.parentElement) {
              const rect = current.getBoundingClientRect();
              if (rect.width > innerWidth * 0.92 || rect.height > innerHeight * 1.8) break;
              container = current;
              if (current.querySelector('video')) break;
            }
            const rect = container.getBoundingClientRect();
            const area = visibleArea(rect);
            const centerDistance = Math.hypot(
              rect.left + rect.width / 2 - innerWidth / 2,
              rect.top + rect.height / 2 - innerHeight / 2
            );
            const videos = Array.from(container.querySelectorAll<HTMLVideoElement>('video')).filter(visible);
            const authorLink = Array.from(container.querySelectorAll<HTMLAnchorElement>('a[href*="/user/"]'))
              .find(visible);
            const text = normalize(anchor.getAttribute('aria-label') || container.innerText || container.textContent || '').slice(0, 500);
            let score = area - centerDistance * 100;
            if (videos.length) score += 2_000_000;
            if (videos.some((video) => !video.paused && !video.ended)) score += 3_000_000;
            return {
              key: url,
              url,
              text,
              author: normalize(authorLink?.innerText || authorLink?.textContent || '').slice(0, 100),
              playing: videos.some((video) => !video.paused && !video.ended),
              score
            };
          })
          .filter((value): value is Candidate => Boolean(value));

        // New recommendation pages can render the active work around a video
        // without exposing a /video/ link. Use the media as an identity fallback.
        for (const video of Array.from(document.querySelectorAll<HTMLVideoElement>('video')).filter(visible)) {
          let container: HTMLElement = video;
          let current = video.parentElement;
          for (let depth = 0; current && depth < 9; depth++, current = current.parentElement) {
            const rect = current.getBoundingClientRect();
            if (rect.width > innerWidth * 0.97 && rect.height > innerHeight * 1.8) break;
            container = current;
            if (rect.width >= innerWidth * 0.45 && rect.height >= innerHeight * 0.55) break;
          }
          // The active recommendation card often keeps its canonical work link
          // in a visually hidden anchor. It is still the safest identity for
          // later like/comment/favorite/share actions, so do not require that
          // anchor itself to be visible.
          const workAnchor = Array.from(container.querySelectorAll<HTMLAnchorElement>('a[href*="/video/"], a[href*="/note/"]'))[0];
          const explicitUrl = workAnchor ? new URL(workAnchor.href, location.origin).href.split('?')[0] : '';
          const identityAttributes: string[] = [];
          let detectedWorkId = '';
          for (let node: HTMLElement | null = video; node && identityAttributes.length < 20; node = node.parentElement) {
            for (const name of ['data-aweme-id', 'data-item-id', 'data-video-id', 'data-id', 'data-key', 'id']) {
              const value = node.getAttribute(name);
              if (value) {
                identityAttributes.push(`${name}:${value}`);
                if (!detectedWorkId && /^(?:data-aweme-id|data-item-id|data-video-id)$/.test(name) && /^\d{15,25}$/.test(value)) {
                  detectedWorkId = value;
                }
              }
            }
            if (node === container) break;
          }
          const derivedUrl = detectedWorkId ? `https://www.douyin.com/video/${detectedWorkId}` : '';
          const sourceIdentity = Array.from(video.querySelectorAll<HTMLSourceElement>('source'))
            .map((source) => source.src || source.getAttribute('src') || '')
            .filter(Boolean)
            .join('|');
          const mediaIdentity = [
            video.currentSrc,
            video.src,
            video.poster,
            video.getAttribute('data-src') || '',
            sourceIdentity,
            ...identityAttributes
          ].filter(Boolean).join('|');
          const key = explicitUrl || derivedUrl || mediaIdentity || `${location.pathname}:${video.poster}:${video.duration}`;
          if (!key || seen.has(key)) continue;
          seen.add(key);
          const rect = video.getBoundingClientRect();
          const area = visibleArea(rect);
          const centerDistance = Math.hypot(
            rect.left + rect.width / 2 - innerWidth / 2,
            rect.top + rect.height / 2 - innerHeight / 2
          );
          const authorLink = Array.from(container.querySelectorAll<HTMLAnchorElement>('a[href*="/user/"]')).find(visible);
          const playing = !video.paused && !video.ended;
          const text = normalize(container.innerText || container.textContent || video.getAttribute('aria-label') || '').slice(0, 500);
          candidates.push({
            key,
            url: explicitUrl || derivedUrl || location.href.split('#')[0],
            text,
            author: normalize(authorLink?.innerText || authorLink?.textContent || '').slice(0, 100),
            playing,
            score: area - centerDistance * 100 + (playing ? 5_000_000 : 2_000_000)
          });
        }
        candidates.sort((a, b) => b.score - a.score);
        return candidates[0] || null;
      });

      const readVisibleContext = async () => page.evaluate(() => {
        const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
        const visible = (node: HTMLElement) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 && rect.top < innerHeight && rect.left < innerWidth &&
            style.display !== 'none' && style.visibility !== 'hidden' && Number.parseFloat(style.opacity || '1') > 0;
        };
        const videos = Array.from(document.querySelectorAll<HTMLVideoElement>('video')).filter(visible);
        const activeVideo = videos.sort((a, b) => {
          const aRect = a.getBoundingClientRect();
          const bRect = b.getBoundingClientRect();
          const aScore = aRect.width * aRect.height + (!a.paused && !a.ended ? 10_000_000 : 0);
          const bScore = bRect.width * bRect.height + (!b.paused && !b.ended ? 10_000_000 : 0);
          return bScore - aScore;
        })[0];
        const videoRect = activeVideo?.getBoundingClientRect();
        const noise = /^(?:精选|推荐|AI抖音|关注|朋友|我的|直播|放映厅|短剧|搜索|下载\s*APP|播放|暂停|重播|全屏|退出全屏|音量|静音|点赞|评论|收藏|分享|更多|点击按住可拖动视频|开启读屏标签|读屏标签已关闭)$/i;
        const selectors = [
          '[data-e2e]', '[aria-label]', '[title]',
          '[class*="caption" i]', '[class*="subtitle" i]', '[class*="desc" i]',
          '[class*="author" i]', '[class*="nickname" i]', 'p', 'span'
        ].join(',');
        const values: Array<{ text: string; top: number; left: number; score: number }> = [];
        for (const node of Array.from(document.querySelectorAll<HTMLElement>(selectors))) {
          if (!visible(node) || node.closest('nav, aside, [role="navigation"]')) continue;
          const rect = node.getBoundingClientRect();
          if (rect.width > innerWidth * 0.92 || rect.height > innerHeight * 0.55) continue;
          if (videoRect) {
            const nearVideo = rect.right >= videoRect.left - 180 && rect.left <= videoRect.right + 260 &&
              rect.bottom >= videoRect.top - 100 && rect.top <= videoRect.bottom + 160;
            if (!nearVideo) continue;
          }
          const text = normalize(node.innerText || node.textContent || node.getAttribute('aria-label') || node.getAttribute('title') || '');
          if (text.length < 2 || text.length > 240 || noise.test(text) || /^\d+(?:\.\d+)?(?:万|w)?$/i.test(text)) continue;
          let score = 0;
          const marker = `${node.getAttribute('data-e2e') || ''} ${typeof node.className === 'string' ? node.className : ''}`;
          if (/(?:caption|subtitle|desc|author|nickname|title)/i.test(marker)) score += 200;
          if (rect.bottom > innerHeight * 0.55) score += 50;
          values.push({ text, top: rect.top, left: rect.left, score });
        }
        values.sort((a, b) => b.score - a.score || a.top - b.top || a.left - b.left);
        const unique: string[] = [];
        for (const value of values) {
          if (unique.some((seen) => seen === value.text || seen.includes(value.text))) continue;
          unique.push(value.text);
          if (unique.length >= 12) break;
        }
        return unique;
      });

      const readObservation = async () => {
        const work = await readActiveWork();
        if (!work) return null;
        const context = await readVisibleContext();
        const stableContext = context.filter((text) => {
          if (/^(?:\d{1,2}:\d{2}|连播|清屏|发送|网页全屏Y|充钻石|客户端)$/.test(text)) return false;
          if (/^2026 © 抖音/.test(text)) return false;
          if (/^(?:重播|点击按住可拖动视频)/.test(text)) return false;
          return true;
        });
        const contextAuthor = stableContext.find((text) => /^@[^·]{1,100}$/.test(text));
        const contextTitle = stableContext.find((text) => text !== contextAuthor && !text.startsWith('@') && text.length >= 4);
        const contextIdentity = contextAuthor && contextTitle ? `${contextAuthor}|${contextTitle}` : '';
        return {
          ...work,
          context,
          identity: contextIdentity || work.key
        };
      };

      type FeedObservation = NonNullable<Awaited<ReturnType<typeof readObservation>>>;

      const locateNativeNextPoint = async () => page.evaluate(() => {
          const visible = (node: Element) => {
            const rect = node.getBoundingClientRect();
            const style = getComputedStyle(node);
            return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight &&
              style.display !== 'none' && style.visibility !== 'hidden';
          };
          const candidates = Array.from(document.querySelectorAll<SVGElement>('svg'))
            .filter((node) => {
              if (!visible(node)) return false;
              const rect = node.getBoundingClientRect();
              if (rect.left < innerWidth * 0.93 || rect.right > innerWidth + 2) return false;
              if (rect.width < 8 || rect.width > 80 || rect.height < 8 || rect.height > 80) return false;
              if (rect.top < innerHeight * 0.25 || rect.bottom > innerHeight * 0.72) return false;
              return true;
            })
            .map((node) => {
              const rect = node.getBoundingClientRect();
              return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
            });
          const paired = candidates.filter((candidate) => candidates.some((other) =>
            other !== candidate && Math.abs(other.x - candidate.x) <= 24 && Math.abs(other.y - candidate.y) >= 20
          ));
          const lower = paired.sort((a, b) => b.y - a.y)[0];
          return lower || null;
        });

      const advanceFeed = async (beforeIdentity: string) => {
        // Douyin sometimes consumes a click without changing works after the
        // rail has just been used. Move off the control, resolve its fresh DOM
        // position, click, and verify the visible work actually changed.
        for (let attempt = 0; attempt < 3; attempt++) {
          const viewport = await page.evaluate(() => {
            (document.activeElement as HTMLElement | null)?.blur();
            return { width: innerWidth, height: innerHeight };
          });
          await page.mouse.move(viewport.width * 0.5, viewport.height * 0.2);
          await this.sleep(attempt === 0 ? 250 : 700);

          const nativeNextPoint = await locateNativeNextPoint();
          const mode = nativeNextPoint ? 'right-rail-lower-svg' : 'right-rail-coordinate';
          const point = nativeNextPoint || { x: viewport.width * 0.969, y: viewport.height * 0.535 };
          await page.mouse.click(point.x, point.y);

          for (let poll = 0; poll < 8; poll++) {
            await this.sleep(500);
            const after = await readObservation();
            if (after && after.identity !== beforeIdentity) {
              await this.sleep(500);
              return attempt === 0 ? mode : `${mode}-retry-${attempt}`;
            }
          }
        }
        const gestures = [
          async () => page.keyboard.press('ArrowDown'),
          async () => page.mouse.wheel({ deltaY: Math.max(700, (await page.evaluate(() => innerHeight)) * 0.9) }),
          async () => page.keyboard.press('PageDown')
        ];
        for (let index = 0; index < gestures.length; index++) {
          await gestures[index]();
          for (let poll = 0; poll < 8; poll++) {
            await this.sleep(400);
            const after = await readObservation();
            if (after && after.identity !== beforeIdentity) {
              await this.sleep(400);
              return ['keyboard-arrow-down', 'mouse-wheel', 'keyboard-page-down'][index];
            }
          }
        }
        return 'right-rail-unchanged-after-retries';
      };

      const items: RecommendedFeedItem[] = [];
      const frames: RecommendedFeedFrame[] = [];
      const transitionModes: string[] = [];
      const seenIdentities = new Set<string>();
      let stoppedReason = '';
      let lastVisible: FeedObservation | null = null;
      for (let index = 0; index < limits.count; index++) {
        lastVisible = null;
        for (let attempt = 0; attempt < 6; attempt++) {
          lastVisible = await readObservation();
          if (lastVisible) break;
          await this.sleep(500);
        }
        if (!lastVisible) break;
        if (seenIdentities.has(lastVisible.identity)) {
          stoppedReason = 'feed-did-not-advance';
          break;
        }
        seenIdentities.add(lastVisible.identity);
        const visibleText = new Set<string>();
        if (lastVisible.text) visibleText.add(lastVisible.text);
        for (const text of lastVisible.context) visibleText.add(text);
        const samples = Math.max(2, Math.min(8, Math.ceil(limits.dwellSeconds * 2)));
        let frameNumber: number | undefined;
        for (let sample = 0; sample < samples; sample++) {
          for (const text of await readVisibleContext()) visibleText.add(text);
          if (captureFrames && sample === Math.floor(samples / 2)) {
            const screenshot = await page.screenshot({ type: 'jpeg', quality: 65 });
            frames.push({ index: items.length + 1, data: Buffer.from(screenshot).toString('base64'), mimeType: 'image/jpeg' });
            frameNumber = frames.length;
          }
          await this.sleep(Math.max(250, Math.round(limits.dwellSeconds * 1_000 / samples)));
        }
        items.push({
          index: items.length + 1,
          url: lastVisible.url,
          text: lastVisible.text,
          author: lastVisible.author || lastVisible.context.find((text) => /^@/.test(text)) || '',
          playing: lastVisible.playing,
          visibleText: Array.from(visibleText).slice(0, 30),
          ...(frameNumber ? { frameNumber } : {})
        });
        if (index >= limits.count - 1) break;

        const transition = await advanceFeed(lastVisible.identity);
        transitionModes.push(transition);
        if (transition === 'right-rail-unchanged-after-retries') {
          stoppedReason = 'feed-did-not-advance';
          break;
        }
      }

      if (items.length === 0) {
        const diagnostics = await page.evaluate(() => ({ url: location.href, title: document.title, body: (document.body.innerText || '').slice(0, 500) }));
        throw new Error(`No visible recommended work could be identified; diagnostics=${JSON.stringify(diagnostics)}`);
      }
      if (!headless) await this.sleep(1_000);
      return {
        requestedCount: limits.count,
        count: items.length,
        dwellSeconds: limits.dwellSeconds,
        feedUrl: page.url(),
        items,
        transitionModes,
        frames,
        complete: items.length === limits.count,
        stoppedReason: stoppedReason || undefined
      };
    });
  }

  async searchWorks(keyword: string, limit = 10, headless = true): Promise<WorkSummary[]> {
    return this.withAuthenticatedPage(headless, async (page) => {
      const encoded = encodeURIComponent(keyword);
      const apiCollected = new Map<string, string>();
      const pendingResponses = new Set<Promise<void>>();
      page.on('response', (response) => {
        if (!/search/i.test(response.url())) return;
        const task = (async () => {
          try {
            const contentType = response.headers()['content-type'] || '';
            if (!/json|javascript/i.test(contentType)) return;
            const payload = await response.json();
            const seen = new Set<unknown>();
            const walk = (value: unknown, depth = 0) => {
              if (!value || typeof value !== 'object' || depth > 12 || seen.has(value)) return;
              seen.add(value);
              if (Array.isArray(value)) {
                for (const item of value) walk(item, depth + 1);
                return;
              }
              const record = value as Record<string, unknown>;
              const nested = record.aweme_info && typeof record.aweme_info === 'object'
                ? record.aweme_info as Record<string, unknown>
                : record;
              const id = String(nested.aweme_id || nested.item_id || nested.video_id || '');
              if (/^\d{15,25}$/.test(id)) {
                const author = nested.author && typeof nested.author === 'object'
                  ? String((nested.author as Record<string, unknown>).nickname || '')
                  : '';
                const description = String(nested.desc || nested.title || '');
                apiCollected.set(`https://www.douyin.com/video/${id}`, [author, description].filter(Boolean).join(' '));
              }
              for (const child of Object.values(record)) walk(child, depth + 1);
            };
            walk(payload);
          } catch {
            // Tracking/search endpoints can be aborted during navigation.
          }
        })();
        pendingResponses.add(task);
        void task.finally(() => pendingResponses.delete(task));
      });
      const routes = [
        `https://www.douyin.com/search/${encoded}`,
        `https://www.douyin.com/search/${encoded}?type=video`
      ];
      for (const route of routes) {
        await this.navigate(page, route);
        await page.evaluate(() => {
          const visible = (node: HTMLElement) => {
            const rect = node.getBoundingClientRect();
            const style = getComputedStyle(node);
            return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
          };
          const videoTab = Array.from(document.querySelectorAll<HTMLElement>('a, button, [role="tab"], [role="button"], div, span'))
            .filter(visible)
            .filter((node) => (node.innerText || node.textContent || '').replace(/\s+/g, '') === '视频')
            .sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height)[0];
          videoTab?.click();
        });
        await this.sleep(2_000);
        await Promise.allSettled(Array.from(pendingResponses));
        if (apiCollected.size) {
          return Array.from(apiCollected, ([url, text]) => ({ url, text })).slice(0, limit);
        }

        const collected = new Map<string, string>();
        for (let pass = 0; pass < 6 && collected.size < limit; pass++) {
          const visible = await page.evaluate(() => {
            const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
            const entries = Array.from(document.querySelectorAll<HTMLElement>('a[href], [data-aweme-id], [data-item-id], [data-video-id]'))
              .map((node) => ({
                href: node instanceof HTMLAnchorElement ? (node.href || node.getAttribute('href') || '') : '',
                id: node.getAttribute('data-aweme-id') || node.getAttribute('data-item-id') || node.getAttribute('data-video-id') || '',
                text: normalize(node.getAttribute('aria-label') || node.innerText || node.textContent || '')
              }));

            // Current search cards sometimes keep the work id in a search/modal
            // query rather than a canonical /video/ or /note/ href.
            for (const anchor of Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href]'))) {
              try {
                const url = new URL(anchor.href, location.origin);
                const id = ['modal_id', 'aweme_id', 'item_id', 'video_id']
                  .map((key) => url.searchParams.get(key) || '')
                  .find((value) => /^\d{15,25}$/.test(value));
                if (id) entries.push({ href: anchor.href, id, text: normalize(anchor.getAttribute('aria-label') || anchor.innerText || anchor.textContent || '') });
              } catch {
                // Ignore malformed tracking links.
              }
            }
            return entries;
          });
          for (const item of visible) {
            const canonical = item.href.match(/(?:https?:\/\/(?:www\.)?douyin\.com)?\/(video|note)\/([0-9]{15,25})(?:[/?#]|$)/i);
            const id = canonical?.[2] || (/^\d{15,25}$/.test(item.id) ? item.id : '');
            if (!id) continue;
            const kind = canonical?.[1]?.toLowerCase() || (/note/i.test(item.href) ? 'note' : 'video');
            const url = `https://www.douyin.com/${kind}/${id}`;
            if (!collected.has(url)) collected.set(url, item.text.slice(0, 240));
          }
          // Some current search builds render cards without any work href and
          // keep their ids only in the page's hydration JSON.
          const embedded = await page.evaluate(() => {
            const found = new Set<string>();
            const pattern = /["'](?:aweme_id|item_id|video_id)["']\s*:\s*["'](\d{15,25})["']/g;
            for (const script of Array.from(document.scripts)) {
              const source = script.textContent || '';
              if (!source || source.length > 12_000_000) continue;
              for (const match of source.matchAll(pattern)) found.add(match[1]);
            }
            return Array.from(found).slice(0, 100);
          });
          for (const id of embedded) {
            const url = `https://www.douyin.com/video/${id}`;
            if (!collected.has(url)) collected.set(url, keyword);
          }
          if (collected.size >= limit) break;
          await page.evaluate(() => window.scrollBy(0, Math.max(innerHeight * 0.85, 700)));
          await this.sleep(900);
          await Promise.allSettled(Array.from(pendingResponses));
          for (const [url, text] of apiCollected) if (!collected.has(url)) collected.set(url, text.slice(0, 240));
        }
        if (collected.size) {
          return Array.from(collected, ([url, text]) => ({ url, text })).slice(0, limit);
        }
      }
      return [];
    });
  }

  async listComments(work: string, limit = 20, headless = true): Promise<CommentSummary[]> {
    return this.withAuthenticatedPage(headless, async (page) => {
      await this.openWork(page, work);
      await this.prepareCommentArea(page);

      const results: CommentSummary[] = [];
      const seen = new Set<string>();
      for (let pass = 0; pass < 8 && results.length < limit; pass++) {
        const visible = await page.evaluate(() => {
          const selectors = [
            '[data-e2e="comment-item"]',
            '[class*="comment-item"]',
            '[class*="commentItem"]'
          ];
          const selector = selectors.join(',');
          const nodes = Array.from(document.querySelectorAll<HTMLElement>(selector))
            .filter((node) => !node.parentElement?.closest(selector));
          return nodes.map((node) => (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim());
        });

        for (const text of dedupeCommentTexts(visible)) {
          if (!text || seen.has(text)) continue;
          seen.add(text);
          results.push({ index: results.length + 1, text: text.slice(0, 1_000) });
          if (results.length >= limit) break;
        }

        await page.evaluate(() => window.scrollBy(0, Math.max(window.innerHeight * 0.75, 600)));
        await this.sleep(800);
      }
      return results;
    });
  }

  async setLike(work: string, desiredState: DesiredLikeState, headless = true) {
    return this.withAuthenticatedPage(headless, async (page) => {
      const workUrl = await this.openWork(page, work);
      let selector = await this.markLikeControl(page);

      const before = await this.readLikeState(page, selector);
      const target = desiredState === 'liked';
      if (before === target) {
        return { changed: false, state: desiredState, url: page.url() };
      }

      const loginBarrierBefore = await this.readInteractionLoginBarrier(page);
      if (loginBarrierBefore) {
        throw new Error(`Douyin interaction login is required before liking (${loginBarrierBefore}). Run douyin_login again and finish login on the Douyin window.`);
      }

      // Douyin has shipped several wrappers around the same visible digg icon.
      // Try trusted pointer clicks first and re-resolve the control after every
      // render. Never make another attempt once the requested state is observed.
      const methods: Array<'element' | 'mouse'> = ['element', 'mouse'];
      let after: boolean | null = before;
      for (const method of methods) {
        const control = await page.$(selector);
        if (!control) throw new Error('Like control disappeared before it could be clicked');
        await control.evaluate((element) => element.scrollIntoView({ block: 'center', inline: 'center' }));
        await this.sleep(250);

        if (method === 'element') {
          await control.click({ delay: 80 });
        } else {
          const box = await control.boundingBox();
          if (!box) throw new Error('Like control has no clickable bounding box');
          await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { delay: 100 });
        }

        await this.sleep(WAIT.action + 500);
        selector = await this.markLikeControl(page);
        after = await this.readLikeState(page, selector);
        if (after === target) {
          return { changed: true, state: desiredState, url: workUrl, verified: true, method };
        }

        const loginBarrier = await this.readInteractionLoginBarrier(page);
        if (loginBarrier) {
          throw new Error(`Douyin asked for interaction login after the like click (${loginBarrier}). Run douyin_login again and finish login on the Douyin window.`);
        }
      }

      const diagnostics = await this.describeLikeControl(page, selector);
      throw new Error(`Like action could not be verified as ${desiredState}; final state is ${after === null ? 'unknown' : after ? 'liked' : 'unliked'}; control=${JSON.stringify(diagnostics)}`);
    });
  }

  async setFavorite(work: string, desiredState: DesiredFavoriteState, headless = true) {
    return this.withAuthenticatedPage(headless, async (page) => {
      const workUrl = await this.openWork(page, work);
      let selector = await this.markFavoriteControl(page);
      const before = await this.readFavoriteState(page, selector);
      const target = desiredState === 'favorited';
      if (before === target) {
        return { changed: false, state: desiredState, url: workUrl, verified: true };
      }

      const barrierBefore = await this.readInteractionLoginBarrier(page);
      if (barrierBefore) {
        throw new Error(`Douyin interaction login is required before changing favorite state (${barrierBefore}). Run douyin_login again.`);
      }

      const methods: Array<'element' | 'mouse'> = ['element', 'mouse'];
      let after: boolean | null = before;
      for (const method of methods) {
        const control = await page.$(selector);
        if (!control) throw new Error('Favorite control disappeared before it could be clicked');
        await control.evaluate((element) => element.scrollIntoView({ block: 'center', inline: 'center' }));
        await this.sleep(300);
        if (method === 'element') {
          await control.click({ delay: 80 });
        } else {
          const box = await control.boundingBox();
          if (!box) throw new Error('Favorite control has no clickable bounding box');
          await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2, { delay: 100 });
        }
        // React can update this control several seconds after the native click.
        // Poll the same desired state before considering another click; a
        // premature second click can otherwise undo the first one.
        const deadline = Date.now() + 8_000;
        while (Date.now() < deadline) {
          await this.sleep(500);
          selector = await this.markFavoriteControl(page);
          after = await this.readFavoriteState(page, selector);
          if (after === target) {
            return { changed: true, state: desiredState, url: workUrl, verified: true, method };
          }
        }
        const barrier = await this.readInteractionLoginBarrier(page);
        if (barrier) {
          throw new Error(`Douyin asked for interaction login after the favorite click (${barrier}). Run douyin_login again.`);
        }
      }
      const diagnostics = await this.describeFavoriteControl(page, selector);
      throw new Error(`Favorite action could not be verified as ${desiredState}; final state is ${after === null ? 'unknown' : after ? 'favorited' : 'unfavorited'}; control=${JSON.stringify(diagnostics)}`);
    });
  }

  async publishComment(work: string, text: string, headless = true) {
    if (!text.trim()) throw new Error('Comment text cannot be empty');
    if (text.length > 500) throw new Error('Comment text is too long (maximum 500 characters)');

    return this.withAuthenticatedPage(headless, async (page) => {
      await this.openWork(page, work);
      await this.prepareCommentArea(page);

      const editorSelector = await this.markCommentEditor(page);
      const editor = await page.$(editorSelector);
      if (!editor) throw new Error('The marked comment editor disappeared before typing');
      await this.setEditorText(page, editor, text);

      const typedText = await editor.evaluate((element) => {
        const node = element as HTMLElement;
        if (node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement) {
          return node.value;
        }
        return node.innerText || node.textContent || '';
      });
      if (typedText.trim() !== text.trim()) {
        throw new Error(`The comment editor did not contain the exact confirmed text; comment was not sent (visibleLength=${typedText.trim().length}, expectedLength=${text.trim().length})`);
      }

      // Leave a short human-paced pause after composition before resolving and
      // clicking the send control. This also gives Douyin's editor state time
      // to settle before submission.
      await this.sleep(1_500);

      const sendState = await page.evaluate(() => {
        const visible = (node: HTMLElement) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
        };
        const enabled = (node: HTMLElement) => !node.hasAttribute('disabled') && node.getAttribute('aria-disabled') !== 'true';
        const isDouyinRed = (node: HTMLElement) => {
          const nodes = [node, ...Array.from(node.querySelectorAll<HTMLElement>('*')).slice(0, 12)];
          return nodes.some((candidate) => {
            const style = getComputedStyle(candidate);
            const before = getComputedStyle(candidate, '::before');
            const after = getComputedStyle(candidate, '::after');
            const values = [
              style.backgroundColor,
              style.borderColor,
              style.color,
              style.fill,
              style.stroke,
              before.backgroundColor,
              after.backgroundColor
            ];
            return values.some((value) => {
              const channels = value.match(/[\d.]+/g)?.slice(0, 3).map(Number);
              if (!channels || channels.length < 3) return false;
              const [red, green, blue] = channels;
              return red >= 200 && red >= green + 80 && red >= blue + 40;
            });
          });
        };
        const editor = document.querySelector<HTMLElement>('[data-douyin-mcp-comment-editor="true"]');
        const editorRect = editor?.getBoundingClientRect();
        if (!editor || !editorRect) return { marked: false, matches: 0 };

        const allControls = Array.from(document.querySelectorAll<HTMLElement>(
          '[data-e2e*="comment-send"], [data-e2e*="comment-publish"], button, [role="button"]'
        )).filter((node, index, nodes) => nodes.indexOf(node) === index && visible(node) && enabled(node));
        const controls = allControls.filter((node) => {
          const label = `${node.innerText || node.textContent || ''} ${node.getAttribute('aria-label') || ''} ${node.getAttribute('title') || ''}`
            .replace(/\s+/g, ' ')
            .trim();
          return /^(?:发送|发布|send|publish)$/i.test(label) || /comment-(?:send|publish)/i.test(node.getAttribute('data-e2e') || '');
        });
        const nearby = controls.filter((node) => {
          const rect = node.getBoundingClientRect();
          const verticalDistance = Math.abs((rect.top + rect.height / 2) - (editorRect.top + editorRect.height / 2));
          const horizontalDistance = rect.left - editorRect.right;
          return verticalDistance < 180 && horizontalDistance > -80 && horizontalDistance < 500;
        });
        const candidates = nearby.length ? nearby : controls;
        if (candidates.length === 1) {
          candidates[0].setAttribute('data-douyin-mcp-comment-send', 'true');
          return { marked: true, matches: 1, kind: 'label' };
        }

        // Douyin's current desktop composer uses an unlabeled red circular
        // up-arrow button. Resolve it only by a tight combination of visual
        // state and geometry relative to the already verified editor.
        const visualControls = Array.from(document.querySelectorAll<HTMLElement>(
          'button, [role="button"], a, div, span'
        )).filter((node, index, nodes) => nodes.indexOf(node) === index && visible(node) && enabled(node));
        const redArrowCandidates = visualControls.filter((node) => {
          const rect = node.getBoundingClientRect();
          const verticalDistance = Math.abs((rect.top + rect.height / 2) - (editorRect.top + editorRect.height / 2));
          const horizontalDistance = rect.left - editorRect.right;
          const compact = rect.width >= 18 && rect.width <= 64 && rect.height >= 18 && rect.height <= 64;
          const square = Math.abs(rect.width - rect.height) <= Math.max(rect.width, rect.height) * 0.35;
          const pseudoGraphic = [getComputedStyle(node, '::before').content, getComputedStyle(node, '::after').content]
            .some((content) => Boolean(content && content !== 'none' && content !== 'normal' && content !== '""'));
          const hasArrowGraphic = Boolean(node.querySelector('svg, path, polygon, img')) || pseudoGraphic;
          return compact && square && hasArrowGraphic && isDouyinRed(node)
            && verticalDistance < 160 && horizontalDistance > -180 && horizontalDistance < 240;
        });
        const redArrowLeaves = redArrowCandidates.filter((candidate) =>
          !redArrowCandidates.some((other) => other !== candidate && candidate.contains(other))
        );
        if (redArrowLeaves.length !== 1) {
          const diagnostics = visualControls.map((node) => {
            const rect = node.getBoundingClientRect();
            const verticalDistance = Math.abs((rect.top + rect.height / 2) - (editorRect.top + editorRect.height / 2));
            const horizontalDistance = rect.left - editorRect.right;
            if (verticalDistance >= 180 || horizontalDistance <= -240 || horizontalDistance >= 280) return null;
            const style = getComputedStyle(node);
            return {
              tag: node.tagName.toLowerCase(),
              text: (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 40),
              className: typeof node.className === 'string' ? node.className.slice(0, 80) : '',
              width: Math.round(rect.width),
              height: Math.round(rect.height),
              dx: Math.round(horizontalDistance),
              dy: Math.round(verticalDistance),
              background: style.backgroundColor,
              color: style.color,
              hasSvg: Boolean(node.querySelector('svg, path, polygon, img'))
            };
          }).filter(Boolean).sort((a, b) => Math.abs(a!.dx) - Math.abs(b!.dx)).slice(0, 16);
          return { marked: false, matches: redArrowLeaves.length, kind: 'red-arrow', diagnostics };
        }
        redArrowLeaves[0].setAttribute('data-douyin-mcp-comment-send', 'true');
        return { marked: true, matches: 1, kind: 'red-arrow' };
      });
      if (!sendState.marked) {
        throw new Error(`Expected exactly one visible comment Send button near the editor, found ${sendState.matches}; comment was not sent; diagnostics=${JSON.stringify(sendState)}`);
      }

      const sendButton = await page.$('[data-douyin-mcp-comment-send="true"]');
      if (!sendButton) throw new Error('The marked comment Send button disappeared; comment was not sent');
      try {
        await sendButton.click({ delay: 80 });
      } catch {
        await sendButton.evaluate((element) => (element as HTMLElement).click());
      }

      await this.sleep(2_000);
      let verification = await this.readCommentSubmissionState(page, text);
      const initialChallenge = await this.readVisibleCommentChallenge(page);

      if ((!verification.editorCleared || !verification.commentVisible) && initialChallenge) {
        if (headless) {
          throw new Error(`Douyin opened an interactive verification challenge (${initialChallenge}); rerun with headless=false and complete it in the visible browser`);
        }

        const deadline = Date.now() + 90_000;
        let challenge: string | null = initialChallenge;
        while (Date.now() < deadline) {
          await this.sleep(1_000);
          verification = await this.readCommentSubmissionState(page, text);
          if (verification.editorCleared && verification.commentVisible) {
            return { submitted: true, verified: true, editorCleared: true, text, url: page.url(), verificationChallengeCompleted: true };
          }
          challenge = await this.readVisibleCommentChallenge(page);
          if (!challenge) break;
        }

        if (challenge) {
          throw new Error(`Douyin verification is still open after 90 seconds (${challenge}); comment was not verified and the browser is closing`);
        }

        // Some challenge flows automatically resume the pending comment; give
        // that path a moment before attempting one deliberate resend.
        await this.sleep(1_500);
        verification = await this.readCommentSubmissionState(page, text);
        if (!verification.editorCleared || !verification.commentVisible) {
          const retryButton = await page.$('[data-douyin-mcp-comment-send="true"]');
          if (retryButton) {
            try {
              await retryButton.click({ delay: 80 });
            } catch {
              await retryButton.evaluate((element) => (element as HTMLElement).click());
            }
            await this.sleep(2_000);
            verification = await this.readCommentSubmissionState(page, text);
          }
        }
      }

      if (!verification.editorCleared || !verification.commentVisible) {
        throw new Error(`The comment send action could not be verified (editorCleared=${verification.editorCleared}, commentVisible=${verification.commentVisible}); do not retry until comments are checked`);
      }

      return { submitted: true, verified: true, editorCleared: true, text, url: page.url() };
    });
  }

  async listOwnWorks(headless = true): Promise<OwnWorkSummary[]> {
    return this.withAuthenticatedPage(headless, async (page) => {
      await this.navigate(page, 'https://creator.douyin.com/creator-micro/interactive/comment');
      const opened = await page.evaluate(() => {
        const candidates = Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"]'));
        const trigger = candidates.find((node) => (node.textContent || '').trim().includes('选择作品'));
        trigger?.click();
        return Boolean(trigger);
      });
      if (!opened) throw new Error('Creator Center work selector was not found');

      await page.waitForSelector('.douyin-creator-interactive-sidesheet-body', {
        visible: true,
        timeout: 15_000
      });
      await this.sleep(800);

      return page.$eval('.douyin-creator-interactive-sidesheet-body', (root) => {
        const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
        const nodes = Array.from(root.querySelectorAll<HTMLElement>('*'));
        const candidates = nodes.filter((node) => {
          const lines = (node.innerText || '').split(/\n+/).map(normalize).filter(Boolean);
          if (lines.length < 2 || lines.length > 8) return false;
          if (lines.filter((line) => line.includes('发布于')).length !== 1) return false;
          const rect = node.getBoundingClientRect();
          return rect.width >= 80 && rect.height >= 24;
        });
        const leaves = candidates.filter((candidate) =>
          !candidates.some((other) => other !== candidate && candidate.contains(other))
        );
        const seen = new Set<string>();
        const works: Array<{ index: number; title: string; publishText: string }> = [];
        for (const node of leaves) {
          const lines = (node.innerText || '').split(/\n+/).map(normalize).filter(Boolean);
          const publishText = lines.find((line) => line.includes('发布于')) || '';
          const title = lines.find((line) => !line.includes('发布于')) || '';
          const key = `${title}|${publishText}`;
          if (!title || seen.has(key)) continue;
          seen.add(key);
          works.push({ index: works.length, title: title.replace(/\s+/g, '').slice(0, 30), publishText });
        }
        return works;
      });
    });
  }

  async replyToOwnComment(
    workTitle: string,
    username: string,
    commentText: string | undefined,
    replyText: string,
    headless = true
  ) {
    if (!replyText.trim()) throw new Error('Reply text cannot be empty');
    if (replyText.length > 500) throw new Error('Reply text is too long (maximum 500 characters)');

    return this.withAuthenticatedPage(headless, async (page) => {
      await this.navigate(page, 'https://creator.douyin.com/creator-micro/interactive/comment');
      await page.evaluate(() => {
        const nodes = Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"]'));
        nodes.find((node) => (node.textContent || '').trim().includes('选择作品'))?.click();
      });
      await page.waitForSelector('.douyin-creator-interactive-sidesheet-body', {
        visible: true,
        timeout: 15_000
      });

      const matchedWorks = await page.$eval(
        '.douyin-creator-interactive-sidesheet-body',
        (root, title) => {
          const normalizedTarget = title.replace(/\s+/g, '').toLowerCase();
          const all = Array.from(root.querySelectorAll<HTMLElement>('*'));
          const matches = all.filter((node) => {
            const text = (node.innerText || '').replace(/\s+/g, '');
            if (!text.toLowerCase().includes(normalizedTarget) || !text.includes('发布于')) return false;
            const childMatch = Array.from(node.children).some((child) =>
              (child instanceof HTMLElement) &&
              (child.innerText || '').replace(/\s+/g, '').toLowerCase().includes(normalizedTarget) &&
              (child.innerText || '').includes('发布于')
            );
            return !childMatch;
          });
          matches.forEach((node) => node.removeAttribute('data-douyin-mcp-target-work'));
          if (matches.length === 1) matches[0].setAttribute('data-douyin-mcp-target-work', 'true');
          return matches.length;
        },
        workTitle
      );
      if (matchedWorks !== 1) {
        throw new Error(matchedWorks === 0 ? 'Work was not found by title' : 'Work title is ambiguous');
      }
      await page.click('[data-douyin-mcp-target-work="true"]');
      await this.sleep(1_500);

      const matchedComments = await page.evaluate(({ targetUser, targetText }) => {
        const normalize = (value: string) => value.replace(/\s+/g, ' ').trim().toLowerCase();
        const user = normalize(targetUser);
        const comment = normalize(targetText || '');
        const blocks = Array.from(document.querySelectorAll<HTMLElement>(
          'div.container-sXKyMs, [comment-item]'
        ));
        const matches = blocks.filter((block) => {
          const text = normalize(block.innerText || '');
          return text.includes(user) && (!comment || text.includes(comment));
        });
        blocks.forEach((block) => block.removeAttribute('data-douyin-mcp-target-comment'));
        if (matches.length === 1) matches[0].setAttribute('data-douyin-mcp-target-comment', 'true');
        return matches.length;
      }, { targetUser: username, targetText: commentText });
      if (matchedComments !== 1) {
        throw new Error(matchedComments === 0 ? 'Comment was not found' : 'Comment target is ambiguous');
      }

      const replyClicked = await page.$eval('[data-douyin-mcp-target-comment="true"]', (root) => {
        const controls = Array.from(root.querySelectorAll<HTMLElement>('button, div, span'));
        const reply = controls.find((node) => (node.textContent || '').trim() === '回复');
        reply?.click();
        return Boolean(reply);
      });
      if (!replyClicked) throw new Error('Reply button was not found');

      const editorSelector = '[data-douyin-mcp-target-comment="true"] [contenteditable="true"]';
      await page.waitForSelector(editorSelector, { visible: true, timeout: 10_000 });
      await page.click(editorSelector);
      await page.keyboard.type(replyText, { delay: 60 });

      const sent = await page.$eval('[data-douyin-mcp-target-comment="true"]', (root) => {
        const controls = Array.from(root.querySelectorAll<HTMLElement>('button, div, span'));
        const send = controls.find((node) => (node.textContent || '').trim() === '发送');
        send?.click();
        return Boolean(send);
      });
      if (!sent) throw new Error('Reply send button was not found');
      await this.sleep(1_500);
      return { submitted: true, workTitle, username, commentText, replyText };
    });
  }

  async listConversations(limit = 20, headless = true): Promise<ConversationSummary[]> {
    return this.withAuthenticatedPage(headless, async (page) => {
      await this.openChat(page);
      return page.evaluate((maxItems) => {
        const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
        const visible = (node: HTMLElement) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 120 && rect.height >= 38 && style.display !== 'none' && style.visibility !== 'hidden';
        };
        const selectors = [
          '[data-e2e*="conversation"]', '[data-e2e*="session"]',
          '[class*="conversation-item"]', '[class*="conversationItem"]',
          '[class*="session-item"]', '[class*="sessionItem"]'
        ];
        let nodes = Array.from(document.querySelectorAll<HTMLElement>(selectors.join(','))).filter(visible);
        if (nodes.length === 0) {
          const all = Array.from(document.querySelectorAll<HTMLElement>('div, li, [role="listitem"]'));
          const candidates = all.filter((node) => {
            if (!visible(node)) return false;
            const rect = node.getBoundingClientRect();
            const lines = (node.innerText || '').split(/\n+/).map(normalize).filter(Boolean);
            return rect.left < innerWidth * 0.45 && rect.width < innerWidth * 0.5 &&
              rect.height >= 44 && rect.height <= 140 && lines.length >= 1 && lines.length <= 5;
          });
          nodes = candidates.filter((candidate) =>
            !candidates.some((other) => other !== candidate && candidate.contains(other))
          );
        }

        const seen = new Set<string>();
        const results: Array<{ index: number; username: string; preview: string; time: string; unread: boolean }> = [];
        for (const node of nodes) {
          const lines = (node.innerText || '').split(/\n+/).map(normalize).filter(Boolean);
          const timePattern = /^(?:刚刚|昨天|星期[一二三四五六日天]|\d{1,2}:\d{2}|\d{1,2}[/-]\d{1,2}|\d+分钟前|\d+小时前)$/;
          const time = lines.find((line) => timePattern.test(line)) || '';
          const content = lines.filter((line) => line !== time && !/^\d+$/.test(line));
          const username = content[0] || '';
          const preview = content.slice(1).join(' ').slice(0, 300);
          if (!username || seen.has(username)) continue;
          seen.add(username);
          const unread = Boolean(node.querySelector('[class*="unread"], [data-e2e*="unread"], [class*="badge"]')) ||
            lines.some((line) => /^\d+$/.test(line));
          results.push({ index: results.length + 1, username, preview, time, unread });
          if (results.length >= maxItems) break;
        }
        return results;
      }, limit);
    });
  }

  async readConversation(username: string, limit = 50, headless = true) {
    const target = normalizePrivateMessageRecipient(username);
    return this.withAuthenticatedPage(headless, async (page) => {
      await this.openChat(page);
      await this.selectConversation(page, target);
      await this.sleep(1_500);

      const result = await page.evaluate(({ expectedRecipient, maxItems }) => {
        const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
        const visible = (node: HTMLElement) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
        };
        const headerCandidates = Array.from(document.querySelectorAll<HTMLElement>('header, h1, h2, h3, [class*="header"], [class*="title"]'))
          .filter(visible).map((node) => normalize(node.innerText || '')).filter(Boolean);
        const recipient = headerCandidates.find((value) => value === expectedRecipient) || expectedRecipient;
        const selectors = [
          '[data-e2e*="message-item"]', '[data-e2e*="messageItem"]',
          '[class*="message-item"]', '[class*="messageItem"]',
          '[class*="msg-item"]', '[class*="msgItem"]'
        ];
        const semanticNodes = Array.from(document.querySelectorAll<HTMLElement>(selectors.join(','))).filter(visible);
        const all = Array.from(document.querySelectorAll<HTMLElement>('div, li'));
        const fallbackCandidates = all.filter((node) => {
          if (!visible(node)) return false;
          const rect = node.getBoundingClientRect();
          const text = normalize(node.innerText || '');
          return rect.left > innerWidth * 0.25 && rect.height >= 20 && rect.height <= 240 &&
            text.length > 0 && text.length <= 1_000;
        });
        const fallbackNodes = fallbackCandidates.filter((candidate) =>
          !fallbackCandidates.some((other) => other !== candidate && candidate.contains(other))
        );
        const nodes = Array.from(new Set([...semanticNodes, ...fallbackNodes]));

        const timePattern = /^(?:刚刚|昨天|星期[一二三四五六日天]|\d{1,2}:\d{2}|\d{4}[-/.]\d{1,2}[-/.]\d{1,2}.*)$/;
        const seen = new Set<string>();
        const messages: Array<{ index: number; direction: 'sent' | 'received' | 'unknown'; text: string; time: string }> = [];
        for (const node of nodes) {
          const lines = (node.innerText || '').split(/\n+/).map(normalize).filter(Boolean);
          const time = lines.find((line) => timePattern.test(line)) || '';
          const text = lines.filter((line) => line !== time).join(' ').trim();
          if (!text || text === expectedRecipient || seen.has(`${time}|${text}`)) continue;
          seen.add(`${time}|${text}`);
          const rect = node.getBoundingClientRect();
          const className = typeof node.className === 'string' ? node.className.toLowerCase() : '';
          let direction: 'sent' | 'received' | 'unknown' = 'unknown';
          if (/self|mine|right|send|outgoing/.test(className)) direction = 'sent';
          else if (/other|left|receive|incoming/.test(className)) direction = 'received';
          else if (rect.left + rect.width / 2 > innerWidth * 0.62) direction = 'sent';
          else if (rect.left < innerWidth * 0.56) direction = 'received';
          messages.push({ index: messages.length + 1, direction, text: text.slice(0, 1_000), time });
        }
        return { recipient, messages: messages.slice(-maxItems) };
      }, { expectedRecipient: target, maxItems: limit });

      return { recipient: result.recipient, count: result.messages.length, messages: result.messages };
    });
  }

  async transcribeVoiceFromConversation(
    username: string,
    direction: 'received' | 'sent',
    voiceIndex = 1,
    headless = false
  ) {
    const target = normalizePrivateMessageRecipient(username);
    if (!['received', 'sent'].includes(direction)) throw new Error('direction must be received or sent');
    if (!Number.isInteger(voiceIndex) || voiceIndex < 1 || voiceIndex > 50) {
      throw new Error('voiceIndex must be an integer from 1 to 50');
    }
    return this.withAuthenticatedPage(headless, async (page) => {
      await this.openChat(page);
      await this.selectConversation(page, target);
      await this.sleep(1_500);

      const selected = await page.evaluate(({ wantedDirection, requestedIndex }) => {
        document.querySelectorAll('[data-douyin-mcp-voice-message]').forEach((node) => node.removeAttribute('data-douyin-mcp-voice-message'));
        document.querySelectorAll('[data-douyin-mcp-voice-target]').forEach((node) => node.removeAttribute('data-douyin-mcp-voice-target'));
        const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
        const visible = (node: HTMLElement) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight &&
            style.display !== 'none' && style.visibility !== 'hidden';
        };
        const directionOf = (node: HTMLElement): 'received' | 'sent' | 'unknown' => {
          const rect = node.getBoundingClientRect();
          const className = typeof node.className === 'string' ? node.className.toLowerCase() : '';
          if (/self|mine|right|send|outgoing/.test(className)) return 'sent';
          if (/other|left|receive|incoming/.test(className)) return 'received';
          if (rect.left + rect.width / 2 > innerWidth * 0.62) return 'sent';
          if (rect.left < innerWidth * 0.56) return 'received';
          return 'unknown';
        };
        const shellSelectors = [
          '[data-e2e*="message-item"]', '[data-e2e*="messageItem"]',
          '[class*="message-item"]', '[class*="messageItem"]',
          '[class*="msg-item"]', '[class*="msgItem"]'
        ];
        let shells = Array.from(document.querySelectorAll<HTMLElement>(shellSelectors.join(','))).filter(visible);
        if (shells.length === 0) {
          const all = Array.from(document.querySelectorAll<HTMLElement>('div, li'));
          const candidates = all.filter((node) => {
            if (!visible(node)) return false;
            const rect = node.getBoundingClientRect();
            const text = normalize(node.innerText || node.textContent || '');
            return rect.left > innerWidth * 0.25 && rect.height >= 20 && rect.height <= 240 && text.length > 0 && text.length <= 500;
          });
          shells = candidates.filter((candidate) => !candidates.some((other) => other !== candidate && candidate.contains(other)));
        }
        const durationPattern = /^\d{1,3}\s*(?:["″”]|秒)$/;
        const candidates: Array<{ shell: HTMLElement; target: HTMLElement; duration: string; bottom: number; text: string }> = [];
        for (const shell of shells) {
          if (directionOf(shell) !== wantedDirection) continue;
          const descendants = [shell, ...Array.from(shell.querySelectorAll<HTMLElement>('span, div, button, p'))].filter(visible);
          const durationNode = descendants
            .map((node) => ({ node, text: normalize(node.innerText || node.textContent || ''), area: node.getBoundingClientRect().width * node.getBoundingClientRect().height }))
            .filter(({ text }) => durationPattern.test(text))
            .sort((a, b) => a.area - b.area)[0];
          const descriptor = `${shell.getAttribute('aria-label') || ''} ${shell.getAttribute('data-e2e') || ''} ${typeof shell.className === 'string' ? shell.className : ''}`;
          const hasAudioSignal = Boolean(shell.querySelector('audio, [class*="voice" i], [class*="audio" i], [data-e2e*="voice" i], [aria-label*="语音"]')) || /voice|audio|语音/i.test(descriptor);
          if (!durationNode && !hasAudioSignal) continue;
          const duration = durationNode?.text || '';
          const target = durationNode?.node || shell;
          const rect = shell.getBoundingClientRect();
          candidates.push({ shell, target, duration, bottom: rect.bottom, text: normalize(shell.innerText || shell.textContent || '') });
        }
        candidates.sort((a, b) => b.bottom - a.bottom);
        const chosen = candidates[requestedIndex - 1];
        if (!chosen) return { marked: false, count: candidates.length, diagnostics: candidates.slice(0, 10).map((x) => ({ duration: x.duration, text: x.text })) };
        chosen.shell.setAttribute('data-douyin-mcp-voice-message', 'true');
        chosen.target.setAttribute('data-douyin-mcp-voice-target', 'true');
        chosen.target.scrollIntoView({ block: 'center', inline: 'center' });
        return { marked: true, count: candidates.length, duration: chosen.duration, text: chosen.text };
      }, { wantedDirection: direction, requestedIndex: voiceIndex });

      if (!selected.marked) {
        throw new Error(`Only ${selected.count} ${direction} voice message(s) were visible; voiceIndex ${voiceIndex} was unavailable; diagnostics=${JSON.stringify(selected.diagnostics)}`);
      }
      const targetNode = await page.$('[data-douyin-mcp-voice-target="true"]');
      if (!targetNode) throw new Error('The selected voice message disappeared before it could be opened');
      await targetNode.hover();
      await this.sleep(300);

      const markTranscribeAction = () => page.evaluate(() => {
        document.querySelectorAll('[data-douyin-mcp-voice-transcribe-action]').forEach((node) => node.removeAttribute('data-douyin-mcp-voice-transcribe-action'));
        const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
        const visible = (node: HTMLElement) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight &&
            style.display !== 'none' && style.visibility !== 'hidden' && style.pointerEvents !== 'none';
        };
        const pattern = /^(?:转文字|转成文字|语音转文字|转换为文字)$/;
        const nodes = Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"], [role="menuitem"], li, div, span'))
          .filter(visible)
          .map((node) => ({ node, text: normalize(node.innerText || node.textContent || ''), rect: node.getBoundingClientRect() }))
          .filter(({ text }) => pattern.test(text));
        nodes.sort((a, b) => (a.rect.width * a.rect.height) - (b.rect.width * b.rect.height));
        if (!nodes[0]) return { marked: false, labels: [] as string[] };
        nodes[0].node.setAttribute('data-douyin-mcp-voice-transcribe-action', 'true');
        return { marked: true, labels: nodes.map((x) => x.text) };
      });

      let action = await markTranscribeAction();
      if (!action.marked) {
        const box = await targetNode.boundingBox();
        if (!box) throw new Error('The selected voice message has no interactive bounding box');
        const x = box.x + Math.max(8, Math.min(box.width * 0.55, box.width - 8));
        const y = box.y + Math.max(8, Math.min(box.height * 0.5, box.height - 8));
        await page.mouse.move(x, y);
        await page.mouse.down();
        await this.sleep(900);
        await page.mouse.up();
        await this.sleep(600);
        action = await markTranscribeAction();
        if (!action.marked) {
          await page.mouse.click(x, y, { button: 'right' });
          await this.sleep(600);
          action = await markTranscribeAction();
        }
      }
      if (!action.marked) {
        const menuText = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('[role="menu"], [role="dialog"], [class*="popover" i], [class*="popup" i], [class*="menu" i]'))
          .map((node) => (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim()).filter(Boolean).slice(0, 10));
        throw new Error(`Long-pressing the selected voice message did not expose a “转文字” action; menu=${JSON.stringify(menuText)}`);
      }
      const baselineLocalTexts = await page.evaluate(() => {
        const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
        const shell = document.querySelector<HTMLElement>('[data-douyin-mcp-voice-message="true"]');
        if (!shell) return [] as string[];
        const shellRect = shell.getBoundingClientRect();
        const nearBelow = Array.from(document.querySelectorAll<HTMLElement>('div, span, p'))
          .filter((node) => {
            if (shell.contains(node)) return false;
            const rect = node.getBoundingClientRect();
            const style = getComputedStyle(node);
            if (rect.width <= 0 || rect.height <= 0 || style.display === 'none' || style.visibility === 'hidden') return false;
            const gap = rect.top - shellRect.bottom;
            const overlap = Math.min(shellRect.right, rect.right) - Math.max(shellRect.left, rect.left);
            const centerDistance = Math.abs((rect.left + rect.right) / 2 - (shellRect.left + shellRect.right) / 2);
            return gap >= -4 && gap <= 96 && overlap > 0 && centerDistance <= Math.max(shellRect.width, rect.width);
          });
        const nodes = [
          shell,
          ...Array.from(shell.querySelectorAll<HTMLElement>('div, span, p, button')),
          ...nearBelow,
        ];
        return nodes
          .map((node) => normalize(node.innerText || node.textContent || ''))
          .filter(Boolean)
          .filter((text, index, arr) => arr.indexOf(text) === index);
      });
      const baseline = new Set(baselineLocalTexts);

      const button = await page.$('[data-douyin-mcp-voice-transcribe-action="true"]');
      if (!button) throw new Error('The voice transcription action disappeared');
      try { await button.click({ delay: 80 }); }
      catch { await button.evaluate((element) => (element as HTMLElement).click()); }

      let last = '';
      for (let pass = 0; pass < 20; pass++) {
        await this.sleep(400);
        const state = await page.evaluate(() => {
          const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
          const shell = document.querySelector<HTMLElement>('[data-douyin-mcp-voice-message="true"]');
          if (!shell) return { shellText: '', local: [] as string[] };
          const shellText = normalize(shell.innerText || shell.textContent || '');
          const shellRect = shell.getBoundingClientRect();
          const localNodes: HTMLElement[] = [
            shell,
            ...Array.from(shell.querySelectorAll<HTMLElement>('div, span, p, button')),
          ];
          const belowCandidates = Array.from(document.querySelectorAll<HTMLElement>('div, span, p'))
            .filter((node) => {
              if (shell.contains(node)) return false;
              const rect = node.getBoundingClientRect();
              const style = getComputedStyle(node);
              if (rect.width <= 0 || rect.height <= 0 || style.display === 'none' || style.visibility === 'hidden') return false;
              const gap = rect.top - shellRect.bottom;
              const horizontalOverlap = Math.min(shellRect.right, rect.right) - Math.max(shellRect.left, rect.left);
              const centerDistance = Math.abs((rect.left + rect.right) / 2 - (shellRect.left + shellRect.right) / 2);
              return gap >= -4 && gap <= 96 && horizontalOverlap > 0 && centerDistance <= Math.max(shellRect.width, rect.width);
            })
            .sort((a, b) => {
              const ar = a.getBoundingClientRect();
              const br = b.getBoundingClientRect();
              const ag = Math.max(0, ar.top - shellRect.bottom);
              const bg = Math.max(0, br.top - shellRect.bottom);
              if (ag !== bg) return ag - bg;
              return (ar.width * ar.height) - (br.width * br.height);
            })
            .slice(0, 40);
          localNodes.push(...belowCandidates);
          const local = localNodes
            .map((node) => normalize(node.innerText || node.textContent || ''))
            .filter(Boolean)
            .filter((text, index, arr) => arr.indexOf(text) === index)
            .slice(0, 80);
          return { shellText, local };
        });
        last = state.shellText;
        const durationOnly = /^\d{1,3}\s*(?:["″”]|秒)$/;
        const generic = /^(?:转文字|转成文字|语音转文字|转换为文字|播放|暂停)$/;
        const clean = (text: string) => text.replace(/\d{1,3}\s*(?:["″”]|秒)/g, '').trim();
        const pieces = state.local
          .filter((text) => !baseline.has(text))
          .map(clean)
          .filter((text) => text.length > 0 && !durationOnly.test(text) && !generic.test(text))
          .filter((text, index, arr) => arr.indexOf(text) === index);
        const shellDerived = clean(state.shellText);
        if (shellDerived && !baseline.has(state.shellText) && !pieces.includes(shellDerived)) pieces.unshift(shellDerived);
        const transcript = pieces.find((text) => /[\u4e00-\u9fffA-Za-z]/.test(text) && text !== selected.text);
        if (transcript) {
          return { recipient: target, direction, voiceIndex, duration: selected.duration, transcript, messageText: state.shellText, transcribed: true };
        }
      }
      return { recipient: target, direction, voiceIndex, duration: selected.duration, transcript: '', messageText: last, transcribed: false };
    });
  }

  async readSharedWorkFromConversation(
    username: string,
    direction: SharedWorkDirection,
    workIndex = 1,
    captureFrame = true,
    headless = false
  ): Promise<SharedConversationWork> {
    const target = normalizePrivateMessageRecipient(username);
    const selection = validateSharedWorkSelection(direction, workIndex);
    return this.withAuthenticatedPage(headless, async (page) => {
      await this.openChat(page);
      await this.selectConversation(page, target);
      await this.sleep(1_500);

      const selected = await page.evaluate(({ wantedDirection, requestedIndex }) => {
        document.querySelectorAll('[data-douyin-mcp-shared-work-target]').forEach((node) =>
          node.removeAttribute('data-douyin-mcp-shared-work-target')
        );
        const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
        const visible = (node: HTMLElement) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 &&
            rect.top < innerHeight && rect.left < innerWidth && style.display !== 'none' &&
            style.visibility !== 'hidden' && Number.parseFloat(style.opacity || '1') > 0;
        };
        const directionOf = (node: HTMLElement): 'received' | 'sent' | 'unknown' => {
          const rect = node.getBoundingClientRect();
          const className = typeof node.className === 'string' ? node.className.toLowerCase() : '';
          if (/self|mine|right|send|outgoing/.test(className)) return 'sent';
          if (/other|left|receive|incoming/.test(className)) return 'received';
          if (rect.left + rect.width / 2 > innerWidth * 0.62) return 'sent';
          if (rect.left < innerWidth * 0.56) return 'received';
          return 'unknown';
        };
        const selectors = [
          '[data-e2e*="message-item"]', '[data-e2e*="messageItem"]',
          '[class*="message-item"]', '[class*="messageItem"]',
          '[class*="msg-item"]', '[class*="msgItem"]'
        ];
        let messageNodes = Array.from(document.querySelectorAll<HTMLElement>(selectors.join(','))).filter(visible);
        if (messageNodes.length === 0) {
          const candidates = Array.from(document.querySelectorAll<HTMLElement>('div, li')).filter((node) => {
            if (!visible(node)) return false;
            const rect = node.getBoundingClientRect();
            const text = normalize(node.innerText || node.textContent || '');
            return rect.left > innerWidth * 0.25 && rect.height >= 50 && rect.height <= 360 &&
              text.length > 0 && text.length <= 1_000;
          });
          messageNodes = candidates.filter((candidate) =>
            !candidates.some((other) => other !== candidate && candidate.contains(other))
          );
        }

        const canonicalWorkUrl = (value: string): string => {
          if (!value) return '';
          const variants = [value];
          try {
            const decoded = decodeURIComponent(value);
            if (decoded !== value) variants.push(decoded);
          } catch {
            // Ignore malformed percent escapes in opaque framework state.
          }
          for (const candidate of variants) {
            const canonical = candidate.match(/(?:https?:\/\/(?:www\.)?douyin\.com)?\/(video|note)\/([0-9]{15,25})(?:[/?#]|$)/i);
            if (canonical) return `https://www.douyin.com/${canonical[1].toLowerCase()}/${canonical[2]}`;
            const keyedId = candidate.match(/(?:aweme_id|awemeId|item_id|itemId|group_id|groupId|modal_id|modalId|video_id|videoId|note_id|noteId)["'=:\s%]+([0-9]{15,25})/i);
            if (keyedId) {
              const kind = /note_id|noteId/i.test(keyedId[0]) ? 'note' : 'video';
              return `https://www.douyin.com/${kind}/${keyedId[1]}`;
            }
          }
          return '';
        };
        const urlFromNode = (root: HTMLElement): string => {
          const domNodes = [root, ...Array.from(root.querySelectorAll<HTMLElement>('*')).slice(0, 180)];
          for (const node of domNodes) {
            for (const attribute of Array.from(node.attributes || [])) {
              const found = canonicalWorkUrl(`${attribute.name}=${attribute.value}`);
              if (found) return found;
            }
          }

          const seen = new WeakSet<object>();
          let visited = 0;
          const inspect = (value: unknown, keyHint = '', depth = 0): string => {
            if (visited++ > 2_500 || depth > 7 || value === null || value === undefined) return '';
            if (typeof value === 'string') {
              const direct = canonicalWorkUrl(value);
              if (direct) return direct;
              if (/(?:aweme|item|group|modal|video|note).*(?:id)|(?:id).*(?:aweme|item|group|modal|video|note)/i.test(keyHint) && /^[0-9]{15,25}$/.test(value)) {
                const kind = /note/i.test(keyHint) ? 'note' : 'video';
                return `https://www.douyin.com/${kind}/${value}`;
              }
              return '';
            }
            if (typeof value === 'number' && Number.isSafeInteger(value)) {
              return inspect(String(value), keyHint, depth + 1);
            }
            if ((typeof value !== 'object' && typeof value !== 'function') || seen.has(value as object)) return '';
            seen.add(value as object);
            let entries: Array<[string, unknown]> = [];
            try {
              entries = Object.entries(value as Record<string, unknown>).slice(0, 120);
            } catch {
              return '';
            }
            entries.sort(([left], [right]) => {
              const score = (key: string) => /aweme|item|group|modal|video|note|url|href/i.test(key) ? 1 : 0;
              return score(right) - score(left);
            });
            for (const [key, child] of entries) {
              const found = inspect(child, key, depth + 1);
              if (found) return found;
            }
            return '';
          };

          for (const node of domNodes) {
            const record = node as unknown as Record<string, unknown>;
            for (const key of Object.keys(record)) {
              if (!/^__(?:reactProps|reactFiber|vueParentComponent|vue__)/.test(key)) continue;
              const found = inspect(record[key], key);
              if (found) return found;
            }
          }
          return '';
        };

        type Candidate = {
          card: HTMLElement;
          text: string;
          url: string;
          mediaFingerprint: string;
          left: number;
          right: number;
          bottom: number;
          top: number;
          messageLeft: number;
          messageRight: number;
          messageBottom: number;
          messageTop: number;
        };
        const candidates: Candidate[] = [];
        const seenCards = new Set<HTMLElement>();
        for (const message of messageNodes) {
          if (directionOf(message) !== wantedDirection) continue;
          const directAnchor = Array.from(message.querySelectorAll<HTMLAnchorElement>('a[href*="/video/"], a[href*="/note/"]'))[0];
          let card: HTMLElement | null = directAnchor || null;
          let cardText = directAnchor ? normalize(directAnchor.innerText || directAnchor.textContent || '') : '';
          let url = directAnchor ? canonicalWorkUrl(new URL(directAnchor.href, location.origin).href) : '';
          if (!url) url = urlFromNode(message);

          const messageText = normalize(message.innerText || message.textContent || '');
          const hasShareMarker = /(?:\[分享(?:视频|图文|作品)\]|分享(?:了|的)?(?:视频|图文|作品)|查看(?:视频|图文|作品))/i.test(messageText);
          // A large image alone is not a work card: ordinary photo/emoji
          // messages can be larger than a compact native share card. Require
          // message-local share semantics or a canonical anchor before using
          // any cover image as evidence.
          if (!directAnchor && !hasShareMarker) continue;

          if (!card) {
            const media = Array.from(message.querySelectorAll<HTMLElement>('img, video, [style*="background-image"]'))
              .filter(visible)
              .map((node) => ({ node, rect: node.getBoundingClientRect() }))
              .filter(({ node, rect }) => rect.width >= 70 && rect.height >= 55 && rect.width * rect.height >= 5_000 &&
                !/(?:avatar|head|emoji|icon)/i.test(typeof node.className === 'string' ? node.className : ''))
              .sort((a, b) => b.rect.width * b.rect.height - a.rect.width * a.rect.height)[0]?.node;
            if (!media) {
              // Framework state on a surrounding message list can retain the
              // previous card URL. Never treat URL-only ordinary text as a
              // shared work unless the message itself labels a native share.
              if (!url || !hasShareMarker) continue;
              card = message;
              cardText = normalize(message.innerText || message.textContent || '');
            }
            if (!media) {
              // The URL recovered from framework state is enough for the
              // direct-navigation fallback even when the lazy cover is absent.
            } else {
            let clickTarget: HTMLElement = media;
            let textContainer: HTMLElement | null = null;
            let current: HTMLElement | null = media;
            for (let depth = 0; current && depth < 7 && message.contains(current); depth++, current = current.parentElement) {
              const rect = current.getBoundingClientRect();
              const text = normalize(current.innerText || current.textContent || '');
              if (!textContainer && rect.width >= 80 && rect.width <= 520 && rect.height >= 55 && rect.height <= 420 &&
                  text.length >= 1 && text.length <= 500) {
                // Keep the smallest local wrapper that contains the card label;
                // walking all the way to the message shell selects a inert box.
                textContainer = current;
              }
              if (current.matches('a, button, [role="button"], [role="link"], [tabindex]') ||
                  getComputedStyle(current).cursor === 'pointer' || current.onclick !== null) {
                clickTarget = current;
                break;
              }
              if (current === message) break;
            }
            // Douyin often attaches the card handler through event delegation
            // without a clickable attribute. Clicking the large cover itself
            // reliably bubbles to that handler, unlike clicking the outer
            // message shell.
            card = clickTarget;
            cardText = normalize(textContainer?.innerText || textContainer?.textContent || message.innerText || message.textContent || '');
            }
          }
          if (!card || seenCards.has(card)) continue;
          seenCards.add(card);
          const rect = card.getBoundingClientRect();
          const messageRect = message.getBoundingClientRect();
          const text = normalize(cardText || card.innerText || card.textContent || message.innerText || message.textContent || '').slice(0, 500);
          if (!text) continue;
          const mediaIdentity = Array.from(message.querySelectorAll<HTMLElement>('img, video, [style*="background-image"]'))
            .filter(visible)
            .map((node) => ({ node, rect: node.getBoundingClientRect() }))
            .filter(({ rect: mediaRect }) => mediaRect.width >= 70 && mediaRect.height >= 55 && mediaRect.width * mediaRect.height >= 5_000)
            .sort((a, b) => b.rect.width * b.rect.height - a.rect.width * a.rect.height)[0]?.node;
          let mediaFingerprint = '';
          if (mediaIdentity instanceof HTMLImageElement) mediaFingerprint = mediaIdentity.currentSrc || mediaIdentity.src;
          else if (mediaIdentity instanceof HTMLVideoElement) mediaFingerprint = mediaIdentity.currentSrc || mediaIdentity.src || mediaIdentity.poster;
          else if (mediaIdentity) mediaFingerprint = getComputedStyle(mediaIdentity).backgroundImage || '';
          mediaFingerprint = mediaFingerprint.replace(/[?#].*$/, '');
          const duplicate = candidates.some((item) => {
            const overlapWidth = Math.max(0, Math.min(item.right, rect.right) - Math.max(item.left, rect.left));
            const overlapHeight = Math.max(0, Math.min(item.bottom, rect.bottom) - Math.max(item.top, rect.top));
            const overlapArea = overlapWidth * overlapHeight;
            const itemArea = Math.max(1, (item.right - item.left) * (item.bottom - item.top));
            const rectArea = Math.max(1, rect.width * rect.height);
            const messageOverlapWidth = Math.max(0, Math.min(item.messageRight, messageRect.right) - Math.max(item.messageLeft, messageRect.left));
            const messageOverlapHeight = Math.max(0, Math.min(item.messageBottom, messageRect.bottom) - Math.max(item.messageTop, messageRect.top));
            const messageOverlapArea = messageOverlapWidth * messageOverlapHeight;
            const itemMessageArea = Math.max(1, (item.messageRight - item.messageLeft) * (item.messageBottom - item.messageTop));
            const messageArea = Math.max(1, messageRect.width * messageRect.height);
            const sameIdentity = Boolean(url && item.url === url) ||
              Boolean(mediaFingerprint && item.mediaFingerprint === mediaFingerprint) || item.text === text;
            return sameIdentity && (overlapArea / Math.min(itemArea, rectArea) >= 0.65 ||
              messageOverlapArea / Math.min(itemMessageArea, messageArea) >= 0.65);
          });
          if (duplicate) continue;
          candidates.push({
            card,
            text,
            url,
            mediaFingerprint,
            left: rect.left,
            right: rect.right,
            bottom: rect.bottom,
            top: rect.top,
            messageLeft: messageRect.left,
            messageRight: messageRect.right,
            messageBottom: messageRect.bottom,
            messageTop: messageRect.top
          });
        }

        // Chat messages are visually chronological from top to bottom. Sorting
        // by bottom descending makes workIndex=1 mean the most recent card,
        // independent of Douyin's DOM insertion order.
        candidates.sort((a, b) => b.bottom - a.bottom || b.top - a.top);
        const chosen = candidates[requestedIndex - 1];
        if (!chosen) {
          return { marked: false, count: candidates.length, diagnostics: candidates.slice(0, 12).map((item) => item.text) };
        }
        chosen.card.setAttribute('data-douyin-mcp-shared-work-target', 'true');
        return {
          marked: true,
          count: candidates.length,
          cardText: chosen.text,
          url: chosen.url,
          diagnostics: candidates.slice(0, 12).map((item) => item.text)
        };
      }, { wantedDirection: selection.direction, requestedIndex: selection.workIndex });

      if (!selected.marked) {
        throw new Error(
          `Only ${selected.count} ${selection.direction} shared-work card(s) were visible in the exact conversation; ` +
          `workIndex ${selection.workIndex} was unavailable; diagnostics=${JSON.stringify(selected.diagnostics)}`
        );
      }
      const card = await page.$('[data-douyin-mcp-shared-work-target="true"]');
      if (!card) throw new Error('The selected shared-work card disappeared before it could be opened');
      await card.evaluate((element) => element.scrollIntoView({ block: 'center', inline: 'center' }));
      await this.sleep(500);

      const pagesBefore = new Set(await page.browser().pages());
      const surfaceBefore = await page.evaluate(() => {
        const visible = (node: HTMLElement) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
        };
        const videos = Array.from(document.querySelectorAll<HTMLVideoElement>('video')).filter(visible);
        const dialogs = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"], dialog[open], [aria-modal="true"]')).filter(visible);
        const workLinks = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href*="/video/"], a[href*="/note/"]')).filter(visible);
        const largeMedia = Array.from(document.querySelectorAll<HTMLElement>('img, canvas, [style*="background-image"]')).filter((node) => {
          if (!visible(node)) return false;
          const rect = node.getBoundingClientRect();
          return rect.width >= 180 && rect.height >= 180 && rect.width * rect.height >= 45_000;
        });
        return {
          videos: videos.length,
          playing: videos.filter((video) => !video.paused && !video.ended).length,
          dialogs: dialogs.length,
          workLinks: workLinks.length,
          largeMedia: largeMedia.length
        };
      });

      let observedWorkUrl = '';
      const observeRequest = (request: { url(): string }) => {
        if (observedWorkUrl) return;
        observedWorkUrl = extractSharedWorkUrlHint(request.url()) || '';
      };
      page.on('request', observeRequest);
      try {
        await card.click({ delay: 100 });
      } catch {
        await card.evaluate((element) => (element as HTMLElement).click());
      }

      let openedPage: Page | undefined;
      let openMode: SharedConversationWork['openMode'] | undefined;
      for (let pass = 0; pass < 15; pass++) {
        await this.sleep(400);
        const pages = await page.browser().pages();
        openedPage = pages.find((candidate) => !pagesBefore.has(candidate) && /^https:\/\/(?:www\.)?douyin\.com\/(?:video|note)\//.test(candidate.url()));
        if (!openedPage && /^https:\/\/(?:www\.)?douyin\.com\/(?:video|note)\//.test(page.url())) openedPage = page;
        if (openedPage) {
          openMode = 'work-url';
          break;
        }
        const surface = await page.evaluate(() => {
          const visible = (node: HTMLElement) => {
            const rect = node.getBoundingClientRect();
            const style = getComputedStyle(node);
            return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
          };
          const videos = Array.from(document.querySelectorAll<HTMLVideoElement>('video')).filter(visible);
          const dialogs = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"], dialog[open], [aria-modal="true"]')).filter(visible);
          const workLinks = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href*="/video/"], a[href*="/note/"]')).filter(visible);
          const largeMedia = Array.from(document.querySelectorAll<HTMLElement>('img, canvas, [style*="background-image"]')).filter((node) => {
            if (!visible(node)) return false;
            const rect = node.getBoundingClientRect();
            return rect.width >= 180 && rect.height >= 180 && rect.width * rect.height >= 45_000;
          });
          return {
            videos: videos.length,
            playing: videos.filter((video) => !video.paused && !video.ended).length,
            dialogs: dialogs.length,
            workLinks: workLinks.length,
            largeMedia: largeMedia.length
          };
        });
        if (surface.videos > surfaceBefore.videos || surface.playing > surfaceBefore.playing ||
            surface.workLinks > surfaceBefore.workLinks || surface.largeMedia > surfaceBefore.largeMedia) {
          openedPage = page;
          openMode = 'conversation-modal';
          break;
        }
      }
      page.off('request', observeRequest);

      const fallbackUrl = selected.url || observedWorkUrl;
      if ((!openedPage || !openMode) && fallbackUrl) {
        const attempts = [fallbackUrl];
        if (/\/video\//.test(fallbackUrl)) attempts.push(fallbackUrl.replace('/video/', '/note/'));
        else if (/\/note\//.test(fallbackUrl)) attempts.push(fallbackUrl.replace('/note/', '/video/'));
        for (const attempt of attempts) {
          await this.navigate(page, attempt).catch(() => undefined);
          if (/^https:\/\/(?:www\.)?douyin\.com\/(?:video|note)\//.test(page.url())) {
            openedPage = page;
            openMode = 'direct-url-fallback';
            break;
          }
        }
      }
      if (!openedPage || !openMode) {
        throw new Error(
          `The selected ${selection.direction} shared-work card did not open a work page or visible player, and exposed no canonical work URL; ` +
          `cardText=${JSON.stringify(selected.cardText)}`
        );
      }

      await openedPage.waitForNetworkIdle({ idleTime: 500, timeout: 5_000 }).catch(() => undefined);
      await this.sleep(1_000);
      const detail = await openedPage.evaluate((mode) => {
        const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
        const visible = (node: HTMLElement) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.right > 0 &&
            rect.top < innerHeight && rect.left < innerWidth && style.display !== 'none' &&
            style.visibility !== 'hidden' && Number.parseFloat(style.opacity || '1') > 0;
        };
        const dialogs = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"], dialog[open], [aria-modal="true"]'))
          .filter(visible)
          .sort((a, b) => {
            const ar = a.getBoundingClientRect();
            const br = b.getBoundingClientRect();
            return br.width * br.height - ar.width * ar.height;
          });
        const videos = Array.from(document.querySelectorAll<HTMLVideoElement>('video')).filter(visible)
          .sort((a, b) => {
            const ar = a.getBoundingClientRect();
            const br = b.getBoundingClientRect();
            return br.width * br.height + (!b.paused && !b.ended ? 10_000_000 : 0) -
              (ar.width * ar.height + (!a.paused && !a.ended ? 10_000_000 : 0));
          });
        let surface: HTMLElement = mode === 'conversation-modal' && dialogs[0] ? dialogs[0] : document.body;
        if (surface === document.body && videos[0]) {
          let current: HTMLElement | null = videos[0];
          for (let depth = 0; current && depth < 8; depth++, current = current.parentElement) {
            const rect = current.getBoundingClientRect();
            surface = current;
            if (rect.width >= innerWidth * 0.45 && rect.height >= innerHeight * 0.55) break;
          }
        }
        const workAnchor = Array.from(surface.querySelectorAll<HTMLAnchorElement>('a[href*="/video/"], a[href*="/note/"]'))[0] ||
          Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href*="/video/"], a[href*="/note/"]')).find(visible);
        const currentUrl = /^\/(?:video|note)\//.test(location.pathname) ? location.href.split(/[?#]/)[0] : '';
        const metaUrl = document.querySelector<HTMLMetaElement>('meta[property="og:url"], meta[name="url"]')?.content || '';
        const serializedHint = Array.from(document.querySelectorAll<HTMLScriptElement>('script[type="application/ld+json"], script#__NEXT_DATA__, script[id*="RENDER_DATA"]'))
          .map((script) => script.textContent || '')
          .join(' ')
          .match(/(?:https?:\\?\/\\?\/(?:www\\?\.)?douyin\\?\.com)?\\?\/(?:video|note)\\?\/[0-9]{15,25}/i)?.[0]
          ?.replace(/\\\//g, '/') || '';
        const workUrl = workAnchor ? new URL(workAnchor.href, location.origin).href.split('?')[0] : (currentUrl || metaUrl || serializedHint);
        const authorLink = Array.from(surface.querySelectorAll<HTMLAnchorElement>('a[href*="/user/"]')).find((node) => visible(node) && normalize(node.innerText || node.textContent || '').length > 0);
        const noise = /^(?:精选|推荐|关注|朋友|我的|直播|放映厅|短剧|搜索|下载|播放|暂停|重播|全屏|静音|点赞|评论|收藏|分享|更多)$/i;
        const visibleText: string[] = [];
        for (const node of Array.from(surface.querySelectorAll<HTMLElement>('h1, h2, h3, p, span, [aria-label], [title]'))) {
          if (!visible(node)) continue;
          const text = normalize(node.innerText || node.textContent || node.getAttribute('aria-label') || node.getAttribute('title') || '');
          if (text.length < 2 || text.length > 300 || noise.test(text)) continue;
          if (visibleText.some((seen) => seen === text || seen.includes(text))) continue;
          visibleText.push(text);
          if (visibleText.length >= 30) break;
        }
        const metaDescription = document.querySelector<HTMLMetaElement>('meta[property="og:description"], meta[name="description"]')?.content || '';
        const metaAuthor = document.querySelector<HTMLMetaElement>('meta[name="author"], meta[property="article:author"]')?.content || '';
        const jsonAuthor = Array.from(document.querySelectorAll<HTMLScriptElement>('script[type="application/ld+json"]'))
          .map((script) => script.textContent || '')
          .join(' ')
          .match(/"author"\s*:\s*(?:\{[^{}]*"name"\s*:\s*|)"([^"\\]{1,100})"/i)?.[1] || '';
        const surfaceText = normalize(surface.innerText || surface.textContent || '');
        return {
          workUrl,
          author: normalize(authorLink?.innerText || authorLink?.textContent || metaAuthor || jsonAuthor).slice(0, 100),
          pageTitle: normalize(document.title).slice(0, 240),
          description: normalize(metaDescription || surfaceText).slice(0, 1_000),
          visibleText
        };
      }, openMode);

      const screenshot = captureFrame ? await openedPage.screenshot({ type: 'jpeg', quality: 65 }) : undefined;
      const recoveredWorkUrl = extractSharedWorkUrlHint(detail.workUrl) || extractSharedWorkUrlHint(openedPage.url()) || fallbackUrl || '';
      const fallbackCardText = (selected.cardText || '').replace(/\s+/g, ' ').trim();
      if (!headless) await this.sleep(2_000);
      const recoveredAuthor = recoverSharedWorkAuthor(detail.author, detail.description);
      return {
        recipient: target,
        direction: selection.direction,
        workIndex: selection.workIndex,
        availableCount: selected.count,
        cardText: selected.cardText || '',
        workUrl: recoveredWorkUrl,
        browserUrl: openedPage.url().split('?')[0],
        openMode,
        author: recoveredAuthor,
        pageTitle: detail.pageTitle,
        description: detail.description || fallbackCardText,
        visibleText: detail.visibleText.length ? detail.visibleText : (fallbackCardText ? [fallbackCardText] : []),
        ...(screenshot ? { frame: { data: Buffer.from(screenshot).toString('base64'), mimeType: 'image/jpeg' as const } } : {})
      };
    });
  }

  async readSharedCommentFromConversation(
    username: string,
    direction: SharedWorkDirection,
    commentIndex = 1,
    captureFrame = true,
    headless = false
  ): Promise<SharedConversationComment> {
    const target = normalizePrivateMessageRecipient(username);
    const selection = validateSharedWorkSelection(direction, commentIndex);
    return this.withAuthenticatedPage(headless, async (page) => {
      await this.openChat(page);
      await this.selectConversation(page, target);
      await this.sleep(1_500);

      const selected = await page.evaluate(({ wantedDirection, requestedIndex }) => {
        document.querySelectorAll('[data-douyin-mcp-shared-comment-target]').forEach((node) =>
          node.removeAttribute('data-douyin-mcp-shared-comment-target')
        );
        const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
        const visible = (node: HTMLElement) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
        };
        const directionOf = (node: HTMLElement): 'received' | 'sent' | 'unknown' => {
          const rect = node.getBoundingClientRect();
          const className = typeof node.className === 'string' ? node.className.toLowerCase() : '';
          if (/self|mine|right|send|outgoing/.test(className)) return 'sent';
          if (/other|left|receive|incoming/.test(className)) return 'received';
          if (rect.left + rect.width / 2 > innerWidth * 0.62) return 'sent';
          if (rect.left < innerWidth * 0.56) return 'received';
          return 'unknown';
        };

        const selectors = [
          '[data-e2e*="message-item"]', '[data-e2e*="messageItem"]',
          '[class*="message-item"]', '[class*="messageItem"]',
          '[class*="msg-item"]', '[class*="msgItem"]'
        ];
        const semanticNodes = Array.from(document.querySelectorAll<HTMLElement>(selectors.join(','))).filter(visible);
        const all = Array.from(document.querySelectorAll<HTMLElement>('div, li'));
        const fallbackCandidates = all.filter((node) => {
          if (!visible(node)) return false;
          const rect = node.getBoundingClientRect();
          const text = normalize(node.innerText || '');
          return rect.left > innerWidth * 0.25 && rect.height >= 20 && rect.height <= 240 &&
            text.length > 0 && text.length <= 1_000;
        });
        const fallbackNodes = fallbackCandidates.filter((candidate) =>
          !fallbackCandidates.some((other) => other !== candidate && candidate.contains(other))
        );
        const nodes = Array.from(new Set([...semanticNodes, ...fallbackNodes]));

        const entries: Array<{
          node: HTMLElement;
          text: string;
          direction: 'received' | 'sent' | 'unknown';
          top: number;
          bottom: number;
        }> = [];
        const seenMessages = new Set<string>();
        for (const node of nodes) {
          const text = (node.innerText || '').split(/\n+/).map(normalize).filter(Boolean).join(' ').trim();
          if (!text) continue;
          const rect = node.getBoundingClientRect();
          const direction = directionOf(node);
          const key = `${direction}|${text}|${Math.round(rect.top)}`;
          if (seenMessages.has(key)) continue;
          seenMessages.add(key);
          entries.push({ node, text, direction, top: rect.top, bottom: rect.bottom });
        }
        entries.sort((a, b) => a.top - b.top || a.bottom - b.bottom);
        const candidates: Array<{
          click: HTMLElement;
          text: string;
          commentText: string;
          url: string;
          top: number;
          bottom: number;
        }> = [];
        for (let index = 0; index < entries.length; index++) {
          const label = entries[index];
          if (label.direction !== wantedDirection || !/^分享\s*@.+?\s*的评论$/u.test(label.text)) continue;
          let sourceIndex = -1;
          for (let probe = index + 1; probe < Math.min(entries.length, index + 6); probe++) {
            if (entries[probe].direction !== wantedDirection) continue;
            if (entries[probe].text === '来自视频') {
              sourceIndex = probe;
              break;
            }
            if (/^分享\s*@.+?\s*的评论$/u.test(entries[probe].text)) break;
          }
          if (sourceIndex < 0) continue;
          const source = entries[sourceIndex];
          const commentLines = entries.slice(index + 1, sourceIndex)
            .filter((entry) => entry.direction === wantedDirection)
            .map((entry) => entry.text)
            .filter((text, position, values) => text !== '来自视频' && values.indexOf(text) === position);
          const workLine = entries.slice(sourceIndex + 1, sourceIndex + 4)
            .find((entry) => entry.direction === wantedDirection && !/^分享\s*@.+?\s*的评论$/u.test(entry.text));

          let click: HTMLElement = workLine?.node || source.node;
          let clickable: HTMLElement | null = click;
          for (let depth = 0; clickable && depth < 6; depth++, clickable = clickable.parentElement) {
            if (clickable.matches('a, button, [role="button"], [role="link"], [tabindex]') ||
                getComputedStyle(clickable).cursor === 'pointer' || clickable.onclick !== null) {
              click = clickable;
              break;
            }
          }
          const canonicalWorkUrl = (value: string): string => {
            if (!value) return '';
            const variants = [value];
            try {
              const decoded = decodeURIComponent(value);
              if (decoded !== value) variants.push(decoded);
            } catch {
              // Ignore malformed percent escapes in opaque framework state.
            }
            for (const candidate of variants) {
              const canonical = candidate.match(/(?:https?:\/\/(?:www\.)?douyin\.com)?\/(video|note)\/([0-9]{15,25})(?:[/?#]|$)/i);
              if (canonical) return `https://www.douyin.com/${canonical[1].toLowerCase()}/${canonical[2]}`;
              const keyedId = candidate.match(/(?:aweme_id|awemeId|item_id|itemId|group_id|groupId|modal_id|modalId|video_id|videoId|note_id|noteId)["'=:\s%]+([0-9]{15,25})/i);
              if (keyedId) {
                const kind = /note_id|noteId/i.test(keyedId[0]) ? 'note' : 'video';
                return `https://www.douyin.com/${kind}/${keyedId[1]}`;
              }
            }
            return '';
          };
          const urlFromNode = (root: HTMLElement): string => {
            const domNodes = [root, ...Array.from(root.querySelectorAll<HTMLElement>('*')).slice(0, 220)];
            for (const node of domNodes) {
              for (const attribute of Array.from(node.attributes || [])) {
                const found = canonicalWorkUrl(`${attribute.name}=${attribute.value}`);
                if (found) return found;
              }
            }

            const seen = new WeakSet<object>();
            let visited = 0;
            const inspect = (value: unknown, keyHint = '', depth = 0): string => {
              if (visited++ > 3_000 || depth > 8 || value === null || value === undefined) return '';
              if (typeof value === 'string') {
                const direct = canonicalWorkUrl(value);
                if (direct) return direct;
                if (/(?:aweme|item|group|modal|video|note).*(?:id)|(?:id).*(?:aweme|item|group|modal|video|note)/i.test(keyHint) && /^[0-9]{15,25}$/.test(value)) {
                  const kind = /note/i.test(keyHint) ? 'note' : 'video';
                  return `https://www.douyin.com/${kind}/${value}`;
                }
                return '';
              }
              if (typeof value === 'number' && Number.isSafeInteger(value)) return inspect(String(value), keyHint, depth + 1);
              if ((typeof value !== 'object' && typeof value !== 'function') || seen.has(value as object)) return '';
              seen.add(value as object);
              let entries: Array<[string, unknown]> = [];
              try {
                entries = Object.entries(value as Record<string, unknown>).slice(0, 140);
              } catch {
                return '';
              }
              entries.sort(([left], [right]) => {
                const score = (key: string) => /aweme|item|group|modal|video|note|url|href/i.test(key) ? 1 : 0;
                return score(right) - score(left);
              });
              for (const [key, child] of entries) {
                const found = inspect(child, key, depth + 1);
                if (found) return found;
              }
              return '';
            };

            for (const node of domNodes) {
              const record = node as unknown as Record<string, unknown>;
              for (const key of Object.keys(record)) {
                if (!/^__(?:reactProps|reactFiber|vueParentComponent|vue__)/.test(key)) continue;
                const found = inspect(record[key], key);
                if (found) return found;
              }
            }
            return '';
          };

          // Reuse the same message-shell URL recovery strategy as ordinary shared-work cards.
          // The aweme/note id is often attached to the outer private-message React props rather
          // than the inner "来自视频" / caption nodes, so scanning only the clickable child
          // loses the exact id even though the work itself opens correctly.
          const relatedNodes = [label.node, source.node, ...(workLine ? [workLine.node] : [])];
          let cardRoot: HTMLElement | null = null;

          // Prefer the semantic message item, exactly like readSharedWorkFromConversation.
          const semanticRoot = semanticNodes
            .filter((node) => directionOf(node) === wantedDirection && relatedNodes.every((child) => node.contains(child)))
            .sort((left, right) => {
              const a = left.getBoundingClientRect();
              const b = right.getBoundingClientRect();
              return a.width * a.height - b.width * b.height;
            })[0];
          if (semanticRoot) cardRoot = semanticRoot;

          // Douyin sometimes omits the semantic message-item class. In that case, recover the
          // smallest common ancestor that contains the whole shared-comment card, not merely
          // the caption node. This preserves the same outer React state ordinary work shares use.
          if (!cardRoot) {
            let current: HTMLElement | null = label.node;
            for (let depth = 0; current && depth < 12; depth++, current = current.parentElement) {
              if (!relatedNodes.every((child) => current!.contains(child))) continue;
              const rect = current.getBoundingClientRect();
              const text = normalize(current.innerText || current.textContent || '');
              if (rect.width >= 100 && rect.height >= 45 && rect.height <= 520 && text.length <= 2_500) {
                cardRoot = current;
                break;
              }
            }
          }

          cardRoot ||= click.closest<HTMLElement>('[data-e2e*="message-item"], [class*="message-item"], [class*="messageItem"], [class*="msg-item"], [class*="msgItem"]') || click;
          const cardLines = [label.text, ...commentLines, '来自视频', ...(workLine ? [workLine.text] : [])];
          candidates.push({
            click,
            text: Array.from(new Set(cardLines)).join(' ').slice(0, 2_000),
            commentText: commentLines.join(' ').slice(0, 1_000),
            url: urlFromNode(cardRoot),
            top: label.top,
            bottom: source.bottom
          });
        }

        candidates.sort((a, b) => b.bottom - a.bottom || b.top - a.top);
        const chosen = candidates[requestedIndex - 1];
        if (!chosen) {
          return {
            marked: false,
            count: candidates.length,
            diagnostics: entries.map((entry) => `${entry.direction}:${entry.text}`).slice(-30)
          };
        }
        chosen.click.setAttribute('data-douyin-mcp-shared-comment-target', 'true');
        return {
          marked: true,
          count: candidates.length,
          cardText: chosen.text,
          commentText: chosen.commentText,
          urlHint: chosen.url,
          diagnostics: candidates.map((item) => item.text).slice(0, 12)
        };
      }, { wantedDirection: selection.direction, requestedIndex: selection.workIndex });

      if (!selected.marked) {
        throw new Error(
          `Only ${selected.count} ${selection.direction} shared-comment card(s) were loaded in the exact conversation; ` +
          `commentIndex ${selection.workIndex} was unavailable; diagnostics=${JSON.stringify(selected.diagnostics)}`
        );
      }
      const clickTarget = await page.$('[data-douyin-mcp-shared-comment-target="true"]');
      if (!clickTarget) throw new Error('The selected shared-comment video target disappeared before it could be opened');
      await clickTarget.evaluate((element) => element.scrollIntoView({ block: 'center', inline: 'center' }));
      await this.sleep(500);

      const pagesBefore = new Set(await page.browser().pages());
      const surfaceBefore = await page.evaluate(() => {
        const visible = (node: HTMLElement) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
        };
        return {
          videos: Array.from(document.querySelectorAll<HTMLVideoElement>('video')).filter(visible).length,
          dialogs: Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"], dialog[open], [aria-modal="true"]')).filter(visible).length
        };
      });

      let observedWorkUrl = '';
      const observeRequest = (request: { url(): string }) => {
        if (!observedWorkUrl) observedWorkUrl = extractSharedWorkUrlHint(request.url()) || '';
      };
      page.on('request', observeRequest);
      try {
        await clickTarget.click({ delay: 100 });
      } catch {
        await clickTarget.evaluate((element) => (element as HTMLElement).click());
      }

      let openedPage: Page | undefined;
      let openMode: SharedConversationWork['openMode'] | undefined;
      for (let pass = 0; pass < 18; pass++) {
        await this.sleep(400);
        const pages = await page.browser().pages();
        openedPage = pages.find((candidate) => !pagesBefore.has(candidate) && /^https:\/\/(?:www\.)?douyin\.com\/(?:video|note)\//.test(candidate.url()));
        if (!openedPage && /^https:\/\/(?:www\.)?douyin\.com\/(?:video|note)\//.test(page.url())) openedPage = page;
        if (openedPage) {
          openMode = 'work-url';
          break;
        }
        const surface = await page.evaluate(() => {
          const visible = (node: HTMLElement) => {
            const rect = node.getBoundingClientRect();
            const style = getComputedStyle(node);
            return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
          };
          return {
            videos: Array.from(document.querySelectorAll<HTMLVideoElement>('video')).filter(visible).length,
            dialogs: Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"], dialog[open], [aria-modal="true"]')).filter(visible).length
          };
        });
        if (surface.videos > surfaceBefore.videos || surface.dialogs > surfaceBefore.dialogs) {
          openedPage = page;
          openMode = 'conversation-modal';
          break;
        }
      }
      page.off('request', observeRequest);

      if ((!openedPage || !openMode) && observedWorkUrl) {
        await this.navigate(page, observedWorkUrl).catch(() => undefined);
        if (/^https:\/\/(?:www\.)?douyin\.com\/(?:video|note)\//.test(page.url())) {
          openedPage = page;
          openMode = 'direct-url-fallback';
        }
      }
      if (!openedPage || !openMode) {
        throw new Error(
          `The shared comment was read, but its “来自视频” target did not open a work page or player; ` +
          `comment=${JSON.stringify(selected.commentText || '')}; card=${JSON.stringify(selected.cardText || '')}`
        );
      }

      await openedPage.waitForNetworkIdle({ idleTime: 500, timeout: 5_000 }).catch(() => undefined);
      await this.sleep(1_000);
      const detail = await openedPage.evaluate(() => {
        const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
        const visible = (node: HTMLElement) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight &&
            style.display !== 'none' && style.visibility !== 'hidden';
        };
        const visibleDialogs = Array.from(document.querySelectorAll<HTMLElement>('[role="dialog"], dialog[open], [aria-modal="true"]')).filter(visible);
        const visibleVideos = Array.from(document.querySelectorAll<HTMLVideoElement>('video')).filter(visible);
        const scopeRoots: HTMLElement[] = [];
        const addRoot = (node: HTMLElement | null | undefined) => {
          if (node && !scopeRoots.includes(node)) scopeRoots.push(node);
        };
        for (const dialog of visibleDialogs.slice(-3)) addRoot(dialog);
        for (const video of visibleVideos.slice(-3)) {
          addRoot(video);
          let parent = video.parentElement;
          for (let depth = 0; parent && depth < 6; depth++, parent = parent.parentElement) addRoot(parent);
        }

        const candidateToUrl = (raw: unknown, key = ''): string => {
          if (typeof raw === 'number' && Number.isFinite(raw)) raw = String(Math.trunc(raw));
          if (typeof raw !== 'string') return '';
          const value = raw.trim();
          if (!value) return '';
          const canonical = value.match(/(?:https?:\/\/(?:www\.)?douyin\.com)?\/(video|note)\/([0-9]{15,25})(?:[/?#]|$)/i);
          if (canonical) return `https://www.douyin.com/${canonical[1].toLowerCase()}/${canonical[2]}`;
          if (/^[0-9]{15,25}$/.test(value) && /aweme|item|group|modal|video|note/i.test(key)) {
            const kind = /note/i.test(key) ? 'note' : 'video';
            return `https://www.douyin.com/${kind}/${value}`;
          }
          const keyed = value.match(/(?:aweme_id|awemeId|item_id|itemId|group_id|groupId|modal_id|modalId|video_id|videoId|note_id|noteId)["'=:\s%]+([0-9]{15,25})/i);
          if (keyed) {
            const kind = /note(?:_id|Id)/i.test(keyed[0]) ? 'note' : 'video';
            return `https://www.douyin.com/${kind}/${keyed[1]}`;
          }
          return '';
        };

        const inspectScopedValue = (value: unknown, key = '', depth = 0, seen = new WeakSet<object>()): string => {
          const direct = candidateToUrl(value, key);
          if (direct) return direct;
          if (!value || typeof value !== 'object' || depth > 8) return '';
          if (seen.has(value as object)) return '';
          seen.add(value as object);
          let entries: Array<[string, unknown]> = [];
          try {
            entries = Object.entries(value as Record<string, unknown>).slice(0, 180);
          } catch {
            return '';
          }
          entries.sort(([left], [right]) => {
            const score = (name: string) => /aweme|item|group|modal|video|note|url|href/i.test(name) ? 1 : 0;
            return score(right) - score(left);
          });
          for (const [childKey, child] of entries) {
            const found = inspectScopedValue(child, childKey, depth + 1, seen);
            if (found) return found;
          }
          return '';
        };

        let scopedWorkUrl = '';
        const scopedNodes: HTMLElement[] = [];
        for (const root of scopeRoots) {
          scopedNodes.push(root);
          for (const node of Array.from(root.querySelectorAll<HTMLElement>('[href], [data-id], [data-item-id], [data-aweme-id], [data-modal-id], [data-video-id], [data-note-id]')).slice(0, 350)) {
            scopedNodes.push(node);
          }
        }
        for (const node of scopedNodes) {
          for (const attr of Array.from(node.attributes || [])) {
            scopedWorkUrl = candidateToUrl(attr.value, attr.name);
            if (scopedWorkUrl) break;
          }
          if (scopedWorkUrl) break;
          const record = node as unknown as Record<string, unknown>;
          for (const privateKey of Object.keys(record)) {
            if (!/^__(?:reactProps|reactFiber|vueParentComponent|vue__)/.test(privateKey)) continue;
            scopedWorkUrl = inspectScopedValue(record[privateKey], privateKey);
            if (scopedWorkUrl) break;
          }
          if (scopedWorkUrl) break;
        }

        const workAnchor = scopeRoots
          .flatMap((root) => Array.from(root.querySelectorAll<HTMLAnchorElement>('a[href*="/video/"], a[href*="/note/"]')))
          .find(visible);
        const currentUrl = /^\/(?:video|note)\//.test(location.pathname) ? location.href.split(/[?#]/)[0] : '';
        const authorLink = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href*="/user/"]'))
          .find((node) => visible(node) && normalize(node.innerText || node.textContent || '').length > 0);
        const visibleText: string[] = [];
        for (const node of Array.from(document.querySelectorAll<HTMLElement>('h1, h2, h3, p, span, [aria-label], [title]'))) {
          if (!visible(node)) continue;
          const text = normalize(node.innerText || node.textContent || node.getAttribute('aria-label') || node.getAttribute('title') || '');
          if (text.length < 2 || text.length > 300 || visibleText.includes(text)) continue;
          visibleText.push(text);
          if (visibleText.length >= 30) break;
        }
        const metaDescription = document.querySelector<HTMLMetaElement>('meta[property="og:description"], meta[name="description"]')?.content || '';
        return {
          workUrl: workAnchor ? new URL(workAnchor.href, location.origin).href.split('?')[0] : currentUrl,
          scopedWorkUrl,
          author: normalize(authorLink?.innerText || authorLink?.textContent || '').slice(0, 100),
          pageTitle: normalize(document.title).slice(0, 240),
          description: normalize(metaDescription || document.body.innerText || '').slice(0, 1_000),
          visibleText
        };
      });
      const screenshot = captureFrame ? await openedPage.screenshot({ type: 'jpeg', quality: 65 }) : undefined;
      const postOpenHints = await openedPage.evaluate(() => {
        const hints: string[] = [location.href];
        for (const entry of performance.getEntriesByType('resource').slice(-250)) {
          const name = (entry as PerformanceResourceTiming).name;
          if (/douyin\.com|aweme|item|modal|video|note/i.test(name)) hints.push(name);
        }
        for (const node of Array.from(document.querySelectorAll<HTMLElement>('[data-e2e], [data-id], [data-item-id], [data-aweme-id], [href]')).slice(0, 500)) {
          for (const attribute of Array.from(node.attributes || [])) {
            if (/id|href|url|aweme|item|modal|video|note/i.test(attribute.name)) hints.push(`${attribute.name}=${attribute.value}`);
          }
        }
        for (const script of Array.from(document.scripts).slice(-40)) {
          const text = script.textContent || '';
          if (/awemeId|aweme_id|itemId|item_id|modalId|modal_id|videoId|video_id|noteId|note_id/.test(text)) hints.push(text.slice(0, 200_000));
        }
        return hints;
      }).catch(() => [] as string[]);
      const postOpenWorkUrl = postOpenHints.map((hint) => extractSharedWorkUrlHint(hint)).find(Boolean) || '';
      const workUrl = openMode === 'conversation-modal'
        ? (extractSharedWorkUrlHint(detail.workUrl) || extractSharedWorkUrlHint(detail.scopedWorkUrl || '') || selected.urlHint || '')
        : (extractSharedWorkUrlHint(detail.workUrl) || extractSharedWorkUrlHint(detail.scopedWorkUrl || '') || observedWorkUrl || selected.urlHint || postOpenWorkUrl || '');
      if (!headless) await this.sleep(2_000);
      return {
        recipient: target,
        direction: selection.direction,
        workIndex: selection.workIndex,
        availableCount: selected.count,
        cardText: selected.cardText || '',
        commentText: selected.commentText || extractSharedCommentText(selected.cardText || '') || '',
        commentDetected: Boolean(selected.commentText || extractSharedCommentText(selected.cardText || '')),
        workUrl,
        browserUrl: openedPage.url().split('?')[0],
        openMode,
        author: detail.author,
        pageTitle: detail.pageTitle,
        description: detail.description,
        visibleText: detail.visibleText,
        ...(screenshot ? { frame: { data: Buffer.from(screenshot).toString('base64'), mimeType: 'image/jpeg' as const } } : {})
      };
    });
  }

  async getUserProfile(user: string, limit = 20, headless = true): Promise<UserProfileSummary> {
    if (!user.trim()) throw new Error('User URL or exact conversation username cannot be empty');
    return this.withAuthenticatedPage(headless, async (page) => {
      const profileUrl = await this.openUserProfile(page, user);

      await page.evaluate(() => window.scrollBy(0, Math.max(innerHeight * 0.7, 600)));
      await this.sleep(700);
      const result = await page.evaluate((maxItems) => {
        const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
        const visible = (node: HTMLElement) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
        };
        const headings = Array.from(document.querySelectorAll<HTMLElement>('h1, h2, [data-e2e*="user-title"], [class*="user-title"]'))
          .filter(visible).map((node) => normalize(node.innerText || node.textContent || '')).filter(Boolean);
        const username = headings[0] || '';
        const bodyLines = (document.body.innerText || '').split(/\n+/).map(normalize).filter(Boolean);
        const statsText = bodyLines.find((line) => /(?:粉丝|获赞|关注).*(?:粉丝|获赞|关注)/.test(line)) ||
          bodyLines.filter((line) => /^(?:关注|粉丝|获赞)/.test(line)).slice(0, 3).join(' ');
        const bioSelectors = [
          '[data-e2e="user-desc"]', '[data-e2e*="signature"]',
          '[class*="user-desc"]', '[class*="userDesc"]',
          '[class*="signature"]', '[class*="Signature"]'
        ];
        const bio = Array.from(document.querySelectorAll<HTMLElement>(bioSelectors.join(',')))
          .filter(visible).map((node) => normalize(node.innerText || node.textContent || ''))
          .find((line) => line && line.length <= 300) || '';
        const statNodes = Array.from(document.querySelectorAll<HTMLElement>('div, span, p')).filter(visible);
        const statCandidates = statNodes.map((node) => normalize(node.innerText || node.textContent || ''))
          .filter((line) => /粉丝\s*\S+.*获赞\s*\S+/.test(line) || /关注\s*\S+.*粉丝\s*\S+/.test(line));
        const parsedStats = statCandidates.sort((a, b) => a.length - b.length)[0] || statsText;

        const seen = new Set<string>();
        const works: Array<{ url: string; text: string }> = [];
        for (const anchor of Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href*="/video/"], a[href*="/note/"]'))) {
          const url = new URL(anchor.href, location.origin).href.split('?')[0];
          if (seen.has(url)) continue;
          seen.add(url);
          const text = normalize(anchor.getAttribute('aria-label') || anchor.innerText || anchor.textContent || '').slice(0, 240);
          works.push({ url, text });
          if (works.length >= maxItems) break;
        }
        return { username, bio, statsText: parsedStats, works };
      }, limit);

      return {
        username: result.username || normalizePrivateMessageRecipient(user),
        profileUrl,
        bio: result.bio,
        statsText: result.statsText,
        works: result.works
      };
    });
  }

  async openUserWork(user: string, workIndex: number, headless = false): Promise<OpenedUserWork> {
    if (!user.trim()) throw new Error('User URL or exact conversation username cannot be empty');
    const requestedIndex = validateProfileWorkIndex(workIndex);
    return this.withAuthenticatedPage(headless, async (page) => {
      const profileUrl = await this.openUserProfile(page, user);
      await page.evaluate(() => window.scrollTo(0, 0));
      await this.sleep(700);

      let target: { marked: boolean; count: number; url?: string; text?: string } = { marked: false, count: 0 };
      for (let pass = 0; pass < 12; pass++) {
        target = await page.evaluate((index) => {
          document.querySelectorAll('[data-douyin-mcp-profile-work-target]').forEach((node) =>
            node.removeAttribute('data-douyin-mcp-profile-work-target')
          );
          const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
          const seen = new Set<string>();
          const works: Array<{ anchor: HTMLAnchorElement; url: string; text: string }> = [];
          for (const anchor of Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href*="/video/"], a[href*="/note/"]'))) {
            const rect = anchor.getBoundingClientRect();
            const style = getComputedStyle(anchor);
            if (rect.width <= 0 || rect.height <= 0 || style.display === 'none' || style.visibility === 'hidden') continue;
            const url = new URL(anchor.href, location.origin).href.split('?')[0];
            if (seen.has(url)) continue;
            seen.add(url);
            works.push({
              anchor,
              url,
              text: normalize(anchor.getAttribute('aria-label') || anchor.innerText || anchor.textContent || '').slice(0, 240)
            });
          }
          const selected = works[index - 1];
          if (!selected) return { marked: false, count: works.length };
          selected.anchor.setAttribute('data-douyin-mcp-profile-work-target', 'true');
          return { marked: true, count: works.length, url: selected.url, text: selected.text };
        }, requestedIndex);
        if (target.marked) break;
        await page.evaluate(() => window.scrollBy(0, Math.max(innerHeight * 0.85, 700)));
        await this.sleep(700);
      }

      if (!target.marked || !target.url) {
        throw new Error(`The profile exposed only ${target.count} visible works; workIndex ${requestedIndex} was not available`);
      }

      // The grid URL already proves which 1-based profile item was selected.
      // Open that verified URL directly: current Douyin card clicks can leave
      // Puppeteer waiting on a profile-side animation indefinitely.
      await page.goto(target.url, { waitUntil: 'domcontentloaded', timeout: 15_000 }).catch((error) => {
        if (new URL(page.url()).pathname !== new URL(target.url!).pathname) throw error;
      });
      const openedPage: Page = page;
      const openMode: OpenedUserWork['openMode'] = 'direct-url-fallback';

      await openedPage.waitForNetworkIdle({ idleTime: 500, timeout: 5_000 }).catch(() => undefined);
      await this.sleep(1_000);
      const browserUrl = openedPage.url().split('?')[0];
      const expectedPath = new URL(target.url).pathname;
      if (new URL(browserUrl).pathname !== expectedPath) {
        throw new Error(`The clicked profile card opened a different work; expected=${target.url}; actual=${browserUrl}`);
      }
      const detail = await openedPage.evaluate(() => {
        const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
        const description = document.querySelector<HTMLMetaElement>('meta[property="og:description"], meta[name="description"]')?.content || '';
        return {
          pageTitle: normalize(document.title).slice(0, 240),
          description: normalize(description).slice(0, 500)
        };
      });
      // Keep visible mode open briefly so the selected card-to-detail transition
      // can be observed without turning this into a manual takeover flow.
      if (!headless) await this.sleep(2_000);
      return {
        requestedUser: user.trim(),
        profileUrl,
        workIndex: requestedIndex,
        workUrl: target.url,
        finalUrl: target.url,
        browserUrl,
        openMode,
        text: target.text || '',
        pageTitle: detail.pageTitle,
        description: detail.description
      };
    });
  }

  async setFollow(user: string, desiredState: DesiredFollowState, headless = true) {
    if (!user.trim()) throw new Error('User URL or exact conversation username cannot be empty');
    return this.withAuthenticatedPage(headless, async (page) => {
      const profileUrl = await this.openUserProfile(page, user);
      let selector = await this.markFollowControl(page);
      const before = await this.readFollowState(page, selector);
      const target = desiredState === 'followed';
      if (before === target) {
        return { changed: false, state: desiredState, profileUrl, verified: true };
      }
      if (before === null) {
        const diagnostics = await this.describeFollowControl(page, selector);
        throw new Error(`The current follow state could not be determined; control=${JSON.stringify(diagnostics)}`);
      }

      const loginBarrierBefore = await this.readInteractionLoginBarrier(page);
      if (loginBarrierBefore) {
        throw new Error(`Douyin interaction login is required before changing follow state (${loginBarrierBefore}). Run douyin_login again.`);
      }
      const control = await page.$(selector);
      if (!control) throw new Error('Follow control disappeared before it could be clicked');
      await control.evaluate((element) => element.scrollIntoView({ block: 'center', inline: 'center' }));
      await this.sleep(500);
      await control.click({ delay: 100 });
      await this.sleep(1_200);

      const immediateBarrier = await this.readInteractionLoginBarrier(page);
      if (immediateBarrier) {
        throw new Error(`Douyin asked for interaction login after the follow click (${immediateBarrier}). Run douyin_login again.`);
      }
      if (!/^https:\/\/(?:www\.)?douyin\.com\/user\//.test(page.url())) {
        throw new Error(`The selected follow control navigated away from the target profile instead of changing relationship state; actual=${page.url()}; no retry was attempted`);
      }

      let confirmationClicked = false;
      if (!target) {
        selector = await this.markFollowControl(page).catch(() => selector);
        const interim = await this.readFollowState(page, selector).catch(() => null);
        if (interim !== false) {
          confirmationClicked = await this.clickUnfollowConfirmation(page);
          if (confirmationClicked) await this.sleep(1_200);
        }
      }

      selector = await this.markFollowControl(page);
      const after = await this.readFollowState(page, selector);
      if (after === target) {
        return { changed: true, state: desiredState, profileUrl, verified: true, confirmationClicked };
      }
      const loginBarrier = await this.readInteractionLoginBarrier(page);
      if (loginBarrier) {
        throw new Error(`Douyin asked for interaction login after the follow click (${loginBarrier}). Run douyin_login again.`);
      }
      const diagnostics = await this.describeFollowControl(page, selector);
      throw new Error(`Follow action could not be verified as ${desiredState}; final state is ${after === null ? 'unknown' : after ? 'followed' : 'unfollowed'}; control=${JSON.stringify(diagnostics)}`);
    });
  }

  async sendPrivateMessage(username: string, text: string, headless = false) {
    const target = normalizePrivateMessageRecipient(username);
    const message = validatePrivateMessageText(text);
    return this.withAuthenticatedPage(headless, async (page) => {
      let lastFailure: DeliveryError | undefined;
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          const result = await this.sendPrivateMessageOnPage(page, target, message);
          return {
            ...result,
            delivery: {
              ...result.delivery,
              attempts: attempt,
              retried: attempt > 1
            } satisfies DeliveryReceipt
          };
        } catch (error) {
          const failure = error instanceof DeliveryError
            ? new DeliveryError(error.message, error.stage, error.deliveryState, error.retrySafe, attempt)
            : new DeliveryError(
              error instanceof Error ? error.message : String(error),
              'open-conversation',
              'not-sent',
              true,
              attempt
            );
          lastFailure = failure;
          if (attempt === 1 && failure.retrySafe && failure.deliveryState === 'not-sent') {
            await page.goto('about:blank').catch(() => undefined);
            await this.sleep(600);
            continue;
          }
          throw failure;
        }
      }
      throw lastFailure || new DeliveryError('Private-message delivery failed before an attempt completed', 'open-conversation', 'not-sent', true, 2);
    });
  }

  async shareWorkToConversation(work: string, username: string, note: string | undefined, headless = true) {
    const target = normalizePrivateMessageRecipient(username);
    const shareNote = note === undefined ? undefined : validatePrivateMessageText(note);
    return this.withAuthenticatedPage(headless, async (page) => {
      const workUrl = await this.openWork(page, work);
      await this.openNativeSharePanel(page, target);
      const recipientState = await this.selectNativeShareRecipient(page, target);

      // Selecting a recipient can either expose one final Send control or send
      // immediately in some Douyin layouts. Only click a final control when it
      // can be tied to the active share surface.
      const sendState = { clicked: recipientState.sentDirectly, matches: 1, direct: true };
      let verification = await this.readNativeShareSubmissionState(page, target, 2_500);

      if (verification.verified) {
        const noteSent = shareNote ? await this.sendNativeShareNote(page, target, shareNote) : false;
        return {
          submitted: true,
          verified: true,
          recipient: target,
          workUrl,
          shareMethod: 'native-share-panel' as const,
          sendClicked: sendState.clicked,
          noteSent,
          successText: verification.successText,
          delivery: this.nativeShareReceipt(verification.successText)
        };
      }

      const initialChallenge = await this.readVisibleCommentChallenge(page);
      if (initialChallenge) {
        if (headless) {
          throw new Error(`Douyin opened an interactive verification challenge (${initialChallenge}); rerun with headless=false and complete it in the visible browser`);
        }
        const deadline = Date.now() + 90_000;
        let challenge: string | null = initialChallenge;
        while (Date.now() < deadline) {
          await this.sleep(1_000);
          challenge = await this.readVisibleCommentChallenge(page);
          if (!challenge) break;
        }
        if (challenge) {
          throw new Error(`Douyin verification is still open after 90 seconds (${challenge}); native share was not verified and the browser is closing`);
        }
        await this.sleep(1_500);
      }

      verification = await this.readNativeShareSubmissionState(page, target);
      if (!verification.verified) {
        throw new DeliveryError(
          `The native Douyin share could not be verified; do not retry until the conversation is checked ` +
          `(recipientSelected=${recipientState.selected}, sendClicked=${sendState.clicked}, ` +
          `successText=${verification.successText || 'none'}, recipientSentState=${verification.recipientSentState})`,
          'native-share',
          'uncertain',
          false
        );
      }

      const noteSent = shareNote ? await this.sendNativeShareNote(page, target, shareNote) : false;
      return {
        submitted: true,
        verified: true,
        recipient: target,
        workUrl,
        shareMethod: 'native-share-panel' as const,
        sendClicked: sendState.clicked,
        noteSent,
        successText: verification.successText,
        delivery: this.nativeShareReceipt(verification.successText)
      };
    });
  }

  async shareCommentToConversation(
    work: string,
    commentIndex: number | undefined,
    commentText: string | undefined,
    username: string,
    note: string | undefined,
    headless = false
  ) {
    const target = normalizePrivateMessageRecipient(username);
    const selection = validateCommentSelection(commentIndex, commentText);
    const shareNote = note === undefined ? undefined : validatePrivateMessageText(note);
    return this.withAuthenticatedPage(headless, async (page) => {
      const workUrl = await this.openWork(page, work);
      await this.prepareCommentArea(page);
      const selectedComment = await this.markCommentForSharing(page, selection.commentIndex, selection.commentText);
      await this.openCommentSharePanel(page, selectedComment.text);
      const recipientState = await this.selectNativeShareRecipient(page, target);

      let verification = await this.readNativeShareSubmissionState(page, target, 2_500);
      const challenge = await this.readVisibleCommentChallenge(page);
      if (!verification.verified && challenge) {
        if (headless) {
          throw new Error(`Douyin opened an interactive verification challenge (${challenge}); rerun with headless=false`);
        }
        const deadline = Date.now() + 90_000;
        while (Date.now() < deadline && await this.readVisibleCommentChallenge(page)) await this.sleep(1_000);
        await this.sleep(1_500);
        verification = await this.readNativeShareSubmissionState(page, target);
      }
      if (!verification.verified) {
        throw new DeliveryError(
          `The native comment share could not be verified; do not retry until the conversation is checked ` +
          `(recipient=${target}, comment=${JSON.stringify(selectedComment.text)})`,
          'native-share',
          'uncertain',
          false
        );
      }

      const noteSent = shareNote ? await this.sendNativeShareNote(page, target, shareNote) : false;
      return {
        submitted: true,
        verified: true,
        recipient: target,
        workUrl,
        commentIndex: selectedComment.index,
        commentText: selectedComment.text,
        shareMethod: 'native-comment-share' as const,
        sendClicked: recipientState.sentDirectly,
        noteSent,
        successText: verification.successText,
        delivery: this.nativeShareReceipt(verification.successText)
      };
    });
  }

  private async markCommentForSharing(page: Page, requestedIndex?: number, requestedText?: string) {
    const seen: string[] = [];
    for (let pass = 0; pass < 10; pass++) {
      const visible = await page.evaluate(() => {
        const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
        const isVisible = (node: HTMLElement) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight &&
            style.display !== 'none' && style.visibility !== 'hidden';
        };
        return Array.from(document.querySelectorAll<HTMLElement>(
          '[data-e2e="comment-item"], [class*="comment-item"], [class*="commentItem"]'
        )).filter(isVisible).map((node) => normalize(node.innerText || node.textContent || '')).filter(Boolean);
      });
      for (const text of visible) if (!seen.includes(text)) seen.push(text);
      const wanted = requestedText
        ? seen.find((text) => text === requestedText || text.includes(requestedText))
        : requestedIndex ? seen[requestedIndex - 1] : undefined;
      if (wanted) {
        const marked = await page.evaluate(({ expected, requested }) => {
          document.querySelectorAll('[data-douyin-mcp-comment-share-target]').forEach((node) =>
            node.removeAttribute('data-douyin-mcp-comment-share-target')
          );
          document.querySelectorAll('[data-douyin-mcp-comment-share-container]').forEach((node) =>
            node.removeAttribute('data-douyin-mcp-comment-share-container')
          );
          const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
          const nodes = Array.from(document.querySelectorAll<HTMLElement>(
            '[data-e2e="comment-item"], [class*="comment-item"], [class*="commentItem"]'
          ));
          const container = nodes.find((candidate) => normalize(candidate.innerText || candidate.textContent || '') === expected);
          if (!container) return false;

          // The outer comment item can also contain the author's reply and an
          // "expand replies" control. Long-pressing that large wrapper does not
          // open Douyin's comment actions. Prefer the smallest visible descendant
          // whose text is exactly the requested comment, while keeping the outer
          // item available for locating the adjacent native Share control.
          const desired = normalize(requested || '');
          const descendants = Array.from(container.querySelectorAll<HTMLElement>('p, span, div'));
          const visible = (candidate: HTMLElement) => {
            const rect = candidate.getBoundingClientRect();
            const style = getComputedStyle(candidate);
            return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
          };
          const ranked = descendants
            .filter(visible)
            .map((candidate) => ({
              candidate,
              text: normalize(candidate.innerText || candidate.textContent || ''),
              area: candidate.getBoundingClientRect().width * candidate.getBoundingClientRect().height
            }))
            .filter(({ text }) => desired ? text === desired : text === expected)
            .sort((a, b) => a.area - b.area);
          const target = ranked[0]?.candidate || container;
          target.setAttribute('data-douyin-mcp-comment-share-target', 'true');
          container.setAttribute('data-douyin-mcp-comment-share-container', 'true');
          target.scrollIntoView({ block: 'center', inline: 'nearest' });
          return true;
        }, { expected: wanted, requested: requestedText || '' });
        if (marked) return {
          index: seen.indexOf(wanted) + 1,
          text: (requestedText || wanted).slice(0, 1_000)
        };
      }
      await page.evaluate(() => window.scrollBy(0, Math.max(window.innerHeight * 0.72, 560)));
      await this.sleep(700);
    }
    throw new Error(
      requestedText
        ? `The requested comment text was not found among ${seen.length} loaded comments`
        : `Only ${seen.length} comments were loaded; commentIndex ${requestedIndex} was unavailable`
    );
  }

  private async openCommentSharePanel(page: Page, selectedText: string) {
    const target = await page.$('[data-douyin-mcp-comment-share-target="true"]');
    if (!target) throw new Error('The selected comment disappeared before it could be shared');
    await target.hover();
    await this.sleep(500);

    const markAction = () => page.evaluate(() => {
      document.querySelectorAll('[data-douyin-mcp-comment-share-action]').forEach((node) =>
        node.removeAttribute('data-douyin-mcp-comment-share-action')
      );
      const targetNode = document.querySelector<HTMLElement>('[data-douyin-mcp-comment-share-target="true"]');
      if (!targetNode) return { marked: false, matches: 0 };
      const commentContainer = document.querySelector<HTMLElement>('[data-douyin-mcp-comment-share-container="true"]') ||
        targetNode.closest<HTMLElement>('[data-e2e="comment-item"], [class*="comment-item"], [class*="commentItem"]');
      const targetRect = targetNode.getBoundingClientRect();
      const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
      const visible = (node: HTMLElement) => {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight &&
          style.display !== 'none' && style.visibility !== 'hidden';
      };
      const raw = Array.from(document.querySelectorAll<HTMLElement>(
        'button, [role="button"], [role="menuitem"], li, div, span'
      )).filter(visible).filter((node) => {
        // When commentIndex is used, the marked target can be the whole
        // comment item. Its native Share control is then a descendant and must
        // remain eligible. Only exclude descendants of a narrower text target.
        if (targetNode !== commentContainer && targetNode.contains(node)) return false;
        const text = normalize(node.innerText || node.textContent || '');
        const descriptor = `${text} ${node.getAttribute('aria-label') || ''} ${node.getAttribute('title') || ''} ${node.getAttribute('data-e2e') || ''}`;
        return /^(?:\d+(?:\.\d+)?万?\s*)?(?:分享|转发)(?:\s*\d+(?:\.\d+)?万?)?$/i.test(text) ||
          /comment.{0,20}(?:share|forward)|(?:share|forward).{0,20}comment/i.test(descriptor);
      });
      const textLeaves = raw.filter((candidate) => !raw.some((other) => other !== candidate && candidate.contains(other)));
      const leaves = Array.from(new Set(textLeaves.map((candidate) => {
        let current: HTMLElement | null = candidate;
        for (let depth = 0; current && depth < 6; depth++, current = current.parentElement) {
          const style = getComputedStyle(current);
          const rect = current.getBoundingClientRect();
          if (style.pointerEvents !== 'none' && rect.width > 0 && rect.height > 0 && rect.height < 180) {
            return current;
          }
          if (current === commentContainer) break;
        }
        return candidate;
      })));
      const scored = leaves.map((node) => {
        const rect = node.getBoundingClientRect();
        let score = 0;
        const shell = node.closest('[role="menu"], [role="dialog"], [class*="popover" i], [class*="popup" i], [class*="menu" i]');
        if (shell) score += 1_000;
        // On current Douyin web builds the per-comment Share control is often
        // a plain span/div rather than a semantic button. Being inside the
        // exact selected comment container is therefore the strongest signal.
        if (commentContainer?.contains(node)) score += 900;
        if (node.matches('button, [role="button"], [role="menuitem"]')) score += 500;
        const dx = Math.max(0, Math.max(targetRect.left - rect.right, rect.left - targetRect.right));
        const dy = Math.max(0, Math.max(targetRect.top - rect.bottom, rect.top - targetRect.bottom));
        score -= Math.hypot(dx, dy);
        return { node, score };
      }).sort((a, b) => b.score - a.score);
      if (!scored[0] || scored[0].score < 200) return { marked: false, matches: scored.length };
      scored[0].node.setAttribute('data-douyin-mcp-comment-share-action', 'true');
      return { marked: true, matches: scored.length };
    });

    let action = await markAction();
    if (!action.marked) {
      // Some builds paint the per-comment Share label inside a pointer-
      // transparent action row. DOM element clicking cannot resolve that
      // control, but the text node still has an exact client rectangle.
      const sharePoint = await page.evaluate(() => {
        const container = document.querySelector<HTMLElement>('[data-douyin-mcp-comment-share-container="true"]');
        if (!container) return null;
        const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
        const points: Array<{ x: number; y: number; area: number }> = [];
        for (let node = walker.nextNode(); node; node = walker.nextNode()) {
          const raw = node.nodeValue || '';
          const match = /分享|转发/.exec(raw);
          if (!match) continue;
          const range = document.createRange();
          range.setStart(node, match.index);
          range.setEnd(node, match.index + match[0].length);
          const rect = range.getBoundingClientRect();
          if (rect.width <= 0 || rect.height <= 0 || rect.bottom <= 0 || rect.top >= innerHeight) continue;
          points.push({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, area: rect.width * rect.height });
        }
        return points.sort((a, b) => a.area - b.area)[0] || null;
      });
      if (sharePoint) {
        await page.mouse.click(sharePoint.x, sharePoint.y, { delay: 100 });
        await this.sleep(900);
        const pickerOpened = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('div, span, p, button'))
          .some((node) => {
            const rect = node.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) return false;
            const text = (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim();
            return /(?:分享给朋友|发送给朋友|复制链接)/.test(text);
          }));
        if (pickerOpened) return;
      }

      const box = await target.boundingBox();
      if (!box) throw new Error('The selected comment has no interactive bounding box');
      const x = box.x + Math.min(Math.max(box.width * 0.55, 24), box.width - 12);
      const y = box.y + Math.min(Math.max(box.height * 0.5, 16), box.height - 8);
      await page.mouse.move(x, y);
      await page.mouse.down();
      await this.sleep(850);
      await page.mouse.up();
      await this.sleep(600);
      action = await markAction();
      if (!action.marked) {
        await page.mouse.click(x, y, { button: 'right' });
        await this.sleep(600);
        action = await markAction();
      }
    }
    if (!action.marked) {
      throw new Error(`Long-pressing the selected comment did not expose a comment share action; nothing was sent; comment=${JSON.stringify(selectedText)}`);
    }
    const share = await page.$('[data-douyin-mcp-comment-share-action="true"]');
    if (!share) throw new Error('The comment share action disappeared; nothing was sent');
    try {
      await share.click({ delay: 80 });
    } catch {
      await share.evaluate((element) => (element as HTMLElement).click());
    }
    await this.sleep(1_000);
  }

  async shareRecommendedItemToConversation(workIndex: number, username: string, note: string | undefined, headless = false) {
    const target = normalizePrivateMessageRecipient(username);
    const shareNote = note === undefined ? undefined : validatePrivateMessageText(note);
    if (!Number.isInteger(workIndex) || workIndex < 1 || workIndex > 10) {
      throw new Error('workIndex must be an integer from 1 to 10');
    }
    return this.withAuthenticatedPage(headless, async (page) => {
      await this.navigate(page, 'https://www.douyin.com/?recommend=1');
      const recommendationEntry = await page.evaluate(() => {
        const visible = (node: HTMLElement) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
        };
        const candidates = Array.from(document.querySelectorAll<HTMLElement>('a, button, [role="link"], [role="button"], div, span'))
          .filter((node) => visible(node) && (node.innerText || node.textContent || '').replace(/\s+/g, '') === '推荐')
          .map((node) => {
            const rect = node.getBoundingClientRect();
            let score = 0;
            if (node instanceof HTMLAnchorElement && node.href) score += 500;
            if (node.tagName === 'BUTTON' || node.getAttribute('role') === 'button' || node.getAttribute('role') === 'link') score += 300;
            if (rect.left < Math.min(260, innerWidth * 0.25)) score += 500;
            return { node, score, area: rect.width * rect.height };
          }).sort((a, b) => b.score - a.score || a.area - b.area);
        if (!candidates[0]) return false;
        candidates[0].node.click();
        return true;
      });
      if (recommendationEntry) await this.sleep(3_500);
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());

      for (let index = 1; index < workIndex; index++) {
        const point = await page.evaluate(() => {
          const candidates = Array.from(document.querySelectorAll<SVGElement>('svg')).map((node) => {
            const rect = node.getBoundingClientRect();
            const style = getComputedStyle(node);
            if (style.display === 'none' || style.visibility === 'hidden') return null;
            if (rect.left < innerWidth * 0.93 || rect.width < 8 || rect.width > 80 || rect.height < 8 || rect.height > 80) return null;
            if (rect.top < innerHeight * 0.25 || rect.bottom > innerHeight * 0.72) return null;
            return { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 };
          }).filter((value): value is { x: number; y: number } => Boolean(value));
          const paired = candidates.filter((candidate) => candidates.some((other) =>
            other !== candidate && Math.abs(other.x - candidate.x) <= 24 && Math.abs(other.y - candidate.y) >= 20
          ));
          return paired.sort((a, b) => b.y - a.y)[0] || null;
        });
        if (!point) throw new Error(`The recommendation next control was not found before item ${index + 1}; nothing was shared`);
        await page.mouse.click(point.x, point.y);
        await this.sleep(2_500);
      }

      const selected = await page.evaluate((position) => {
        const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
        const visible = (node: HTMLElement) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight && style.display !== 'none' && style.visibility !== 'hidden';
        };
        const video = Array.from(document.querySelectorAll<HTMLVideoElement>('video')).filter(visible)
          .sort((a, b) => b.getBoundingClientRect().width * b.getBoundingClientRect().height - a.getBoundingClientRect().width * a.getBoundingClientRect().height)[0];
        let container: HTMLElement | null = video || null;
        let localSurface: HTMLElement | null = video || null;
        for (let depth = 0; container?.parentElement && depth < 8; depth++) {
          const parent: HTMLElement = container.parentElement;
          const rect = parent.getBoundingClientRect();
          if (rect.width > innerWidth * 0.96 || rect.height > innerHeight * 1.15) break;
          container = parent;
          const text = normalize(parent.innerText || parent.textContent || '');
          if (text.length >= 10 && text.length <= 1_200) localSurface = parent;
        }
        const surface = localSurface || container || document.body;
        const surfaceRect = surface.getBoundingClientRect();
        const authorCandidates = Array.from(document.querySelectorAll<HTMLElement>('a[href*="/user/"], span, p, div'))
          .filter(visible)
          .map((node) => ({ node, rect: node.getBoundingClientRect(), text: normalize(node.innerText || node.textContent || '') }))
          .filter(({ rect, text }) => /^@[^·\s]{1,100}(?:\s|$)/.test(text) && rect.right >= surfaceRect.left - 80 && rect.left <= surfaceRect.right + 160 && rect.bottom >= surfaceRect.top && rect.top <= surfaceRect.bottom)
          .sort((a, b) => a.rect.width * a.rect.height - b.rect.width * b.rect.height);
        const authorNode = authorCandidates[0]?.node;
        let metadataBlock: HTMLElement | null = authorNode || null;
        for (let current = authorNode?.parentElement || null, depth = 0; current && depth < 6; current = current.parentElement, depth++) {
          const text = normalize(current.innerText || current.textContent || '');
          const rect = current.getBoundingClientRect();
          if (text.length > 500 || rect.width > innerWidth * 0.9 || rect.height > innerHeight * 0.55) break;
          if (text.length >= 4) metadataBlock = current;
        }
        const localText = normalize(metadataBlock?.innerText || metadataBlock?.textContent || authorCandidates[0]?.text || '');
        return {
          workIndex: position,
          author: authorCandidates[0]?.text.match(/^@[^·\s]+/)?.[0] || '',
          text: localText.slice(0, 500)
        };
      }, workIndex);

      await this.openNativeSharePanel(page, target);
      const recipientState = await this.selectNativeShareRecipient(page, target);
      let verification = await this.readNativeShareSubmissionState(page, target, 2_500);
      const initialChallenge = await this.readVisibleCommentChallenge(page);
      if (!verification.verified && initialChallenge) {
        if (headless) throw new Error(`Douyin opened an interactive verification challenge (${initialChallenge}); rerun with headless=false`);
        const deadline = Date.now() + 90_000;
        let challenge: string | null = initialChallenge;
        while (Date.now() < deadline) {
          await this.sleep(1_000);
          challenge = await this.readVisibleCommentChallenge(page);
          if (!challenge) break;
        }
        if (challenge) throw new Error(`Douyin verification is still open after 90 seconds (${challenge}); recommendation share was not verified`);
        await this.sleep(1_500);
        verification = await this.readNativeShareSubmissionState(page, target);
      }
      if (!verification.verified) {
        throw new DeliveryError(
          `The native recommendation share could not be verified; do not retry until the conversation is checked (recipient=${target})`,
          'native-share',
          'uncertain',
          false
        );
      }
      const noteSent = shareNote ? await this.sendNativeShareNote(page, target, shareNote) : false;
      return {
        submitted: true,
        verified: true,
        recipient: target,
        ...selected,
        shareMethod: 'native-recommendation-share' as const,
        sendClicked: recipientState.sentDirectly,
        noteSent,
        successText: verification.successText,
        delivery: this.nativeShareReceipt(verification.successText)
      };
    });
  }

  private nativeShareReceipt(successText: string): DeliveryReceipt {
    return {
      status: 'verified',
      stage: 'native-success-indicator',
      attempts: 1,
      retried: false,
      duplicateProtected: true,
      recipientVerified: true,
      method: 'native-share-panel',
      successText
    };
  }

  private async openNativeSharePanel(page: Page, target: string) {
    const marked = await page.evaluate(() => {
      document.querySelectorAll('[data-douyin-mcp-native-share-trigger]').forEach((node) =>
        node.removeAttribute('data-douyin-mcp-native-share-trigger')
      );
      const visible = (node: HTMLElement) => {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' &&
          style.visibility !== 'hidden' && style.pointerEvents !== 'none';
      };
      const controls = Array.from(document.querySelectorAll<HTMLElement>([
        '[data-e2e*="share" i]', '[data-e2e*="forward" i]',
        '[aria-label*="分享"]', '[aria-label*="转发"]',
        '[title*="分享"]', '[title*="转发"]',
        'button', '[role="button"]', 'div', 'span'
      ].join(','))).filter((node, index, nodes) => nodes.indexOf(node) === index && visible(node))
        .filter((node) => !node.closest('[data-e2e="comment-item"], [class*="comment-item"], [class*="commentItem"]'));

      const videoRect = Array.from(document.querySelectorAll<HTMLVideoElement>('video'))
        .filter((video) => visible(video))
        .map((video) => video.getBoundingClientRect())
        .sort((a, b) => b.width * b.height - a.width * a.height)[0];

      const scored = controls.map((node) => {
        const rect = node.getBoundingClientRect();
        if (rect.width > 180 || rect.height > 140 || rect.width < 18 || rect.height < 18) return null;
        const text = (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim();
        const aria = node.getAttribute('aria-label') || '';
        const title = node.getAttribute('title') || '';
        const dataE2e = node.getAttribute('data-e2e') || '';
        const className = typeof node.className === 'string' ? node.className : '';
        const descriptor = `${text} ${aria} ${title} ${dataE2e} ${className}`;
        if (/(?:关注|follow)/i.test(`${text} ${aria} ${title} ${dataE2e}`)) return null;
        if (!/(?:分享|转发|share|forward)/i.test(descriptor)) return null;
        let score = 0;
        if (/(?:share|forward)/i.test(dataE2e)) score += 1_500;
        if (/(?:分享|转发|share|forward)/i.test(`${aria} ${title}`)) score += 1_000;
        if (/^(?:分享|转发)(?:\s*[\d.]+(?:万|w)?)?$/i.test(text)) score += 700;
        if (node.matches('button, [role="button"]')) score += 300;
        if (node.querySelector('svg, img')) score += 150;
        // Search/work-detail pages place like, comment, favorite and share in
        // one toolbar directly below the video. Prefer the share control in
        // that bar over unrelated page-level Share buttons.
        if (videoRect && rect.top >= videoRect.bottom - 90 && rect.top <= videoRect.bottom + 180 &&
          rect.left >= videoRect.left - 40 && rect.right <= videoRect.right + 80) score += 1_600;
        if (rect.left >= innerWidth * 0.45) score += 200;
        if (rect.top >= innerHeight * 0.25) score += 100;
        return { node, score, area: rect.width * rect.height, text: text.slice(0, 40) };
      }).filter((value): value is { node: HTMLElement; score: number; area: number; text: string } => Boolean(value));

      scored.sort((a, b) => b.score - a.score || a.area - b.area);
      const best = scored[0];
      if (!best || best.score < 700) {
        return { marked: false, candidates: scored.slice(0, 8).map(({ score, text }) => ({ score, text })) };
      }
      best.node.setAttribute('data-douyin-mcp-native-share-trigger', 'true');
      return { marked: true, candidates: scored.slice(0, 8).map(({ score, text }) => ({ score, text })) };
    });
    if (!marked.marked) {
      throw new Error(`A native Douyin share/forward control was not found; nothing was sent; diagnostics=${JSON.stringify(marked.candidates)}`);
    }
    const trigger = await page.$('[data-douyin-mcp-native-share-trigger="true"]');
    if (!trigger) throw new Error('The marked native share control disappeared; nothing was sent');
    const hoverOnlyWorkPage = await page.evaluate(() => /^\/(?:video|note)\//.test(location.pathname));
    const isOpened = () => page.evaluate((expected) => {
        const visible = (node: HTMLElement) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
        };
        const normalize = (value: string) => value
          .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
          .replace(/\s+/g, ' ')
          .trim();
        const recipientBase = normalize(expected).replace(/\s+\d+$/, '').trim();
        return Array.from(document.querySelectorAll<HTMLElement>('div, span, p, button, [role="dialog"], [role="menu"]'))
          .filter(visible)
          .some((node) => {
            const text = normalize(node.innerText || node.textContent || '');
            if (/(?:分享给朋友|发送给朋友|复制链接)/.test(text)) return true;
            // Some work-detail layouts show no stable share-panel heading.
            // The requested recipient appearing after the click is sufficient
            // proof that the native recipient picker opened.
            if (recipientBase && text.includes(recipientBase) && text.length <= recipientBase.length + 24) return true;
            if (text !== '私信') return false;
            let current: HTMLElement | null = node;
            for (let depth = 0; current && depth < 7; depth++, current = current.parentElement) {
              const descriptor = `${current.getAttribute('role') || ''} ${typeof current.className === 'string' ? current.className : ''}`;
              if (/(?:dialog|menu|modal|popover|popup|share|forward)/i.test(descriptor)) return true;
            }
            return false;
          });
      }, target);
    const waitForOpen = async (timeoutMs: number) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (await isOpened()) return true;
        await this.sleep(250);
      }
      return isOpened();
    };

    // Work-detail pages open the native share picker when the pointer hovers
    // over the share control. Clicking after that can immediately close or
    // replace the picker, so preserve the hover-opened state when possible.
    try {
      await trigger.hover();
      if (await waitForOpen(2_000)) return;
      // Direct work pages use a hover picker. Even when its outer shell has no
      // stable heading yet, clicking the same control would close that picker.
      // Let the recipient selector wait for its asynchronously rendered rows.
      if (hoverOnlyWorkPage) return;
    } catch {
      // Recommendation layouts may not support hover; click remains the safe
      // fallback for those pages.
      if (hoverOnlyWorkPage) {
        throw new Error('The native Douyin work-page share control could not be hovered; nothing was sent');
      }
    }

    try {
      await trigger.click({ delay: 80 });
    } catch {
      await trigger.evaluate((element) => (element as HTMLElement).click());
    }
    if (await waitForOpen(12_000)) return;
    throw new Error('The native Douyin share panel did not open; nothing was sent');
  }

  private async selectNativeShareRecipient(page: Page, target: string) {
    const markDirectShare = async () => page.evaluate((expected) => {
      document.querySelectorAll('[data-douyin-mcp-native-share-direct-send]').forEach((node) =>
        node.removeAttribute('data-douyin-mcp-native-share-direct-send')
      );
      const normalize = (value: string) => value
        .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
      const compact = (value: string) => normalize(value).replace(/\s+/g, '');
      const recipientCore = (value: string) => normalize(value)
        // Douyin appends relationship streak badges such as "🔥38",
        // "🪽38" or another emoji plus a day count to a contact name.
        // Strip that UI-only suffix without stripping digits that are genuinely
        // part of an ordinary username.
        .replace(/(?:\s+|(?:\s*[\p{Extended_Pictographic}\p{Emoji_Presentation}\p{Emoji_Modifier}\p{So}\uFE0F\u200D])+\s*)\d+\s*$/u, '')
        .replace(/\s+/g, '');
      const wanted = normalize(expected);
      const wantedCompact = compact(expected);
      const wantedCore = recipientCore(expected);
      const visible = (node: HTMLElement) => {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight &&
          rect.right > 0 && rect.left < innerWidth && style.display !== 'none' && style.visibility !== 'hidden' &&
          style.opacity !== '0';
      };
      const actionPattern = /^(?:分享|发送)$/i;
      const panelCandidates = Array.from(document.querySelectorAll<HTMLElement>(
        'div, section, aside, [role="dialog"], [role="menu"]'
      )).filter(visible).filter((node) => {
        const rect = node.getBoundingClientRect();
        if (rect.width < 180 || rect.width > 820 || rect.height < 100 || rect.height > innerHeight) return false;
        const text = normalize(node.innerText || node.textContent || '');
        if (!/(?:分享给朋友|发送给朋友)/.test(text)) return false;
        if (wantedCore && !compact(text).includes(wantedCore)) return false;
        return Array.from(node.querySelectorAll<HTMLElement>('a, button, [role="button"], li, p, div, span'))
          .some((candidate) => visible(candidate) && actionPattern.test(normalize(candidate.innerText || candidate.textContent || '')));
      }).sort((a, b) => {
        const aRect = a.getBoundingClientRect();
        const bRect = b.getBoundingClientRect();
        return aRect.width * aRect.height - bRect.width * bRect.height;
      });
      const shareScope = panelCandidates[0] || null;
      const actionNodes = shareScope
        ? Array.from(shareScope.querySelectorAll<HTMLElement>('a, button, [role="button"], li, p, div, span'))
        : Array.from(document.querySelectorAll<HTMLElement>('a, button, [role="button"], li, p, div, span'));
      const rawActions = actionNodes
        .filter(visible)
        .filter((node) => actionPattern.test(normalize(node.innerText || node.textContent || '')));
      const actionLeaves = rawActions.filter((candidate) =>
        !rawActions.some((other) => other !== candidate && candidate.contains(other))
      );
      const matchedRows: Array<{ row: HTMLElement; button: HTMLElement }> = [];
      const diagnostics: Array<{ rowText: string; action: string }> = [];

      for (const actionLeaf of actionLeaves) {
        if (actionLeaf.closest('[data-e2e="comment-item"], [class*="comment-item"], [class*="commentItem"]')) continue;
        let row: HTMLElement | null = actionLeaf.parentElement;
        for (let depth = 0; row && depth < 8; depth++, row = row.parentElement) {
          const rect = row.getBoundingClientRect();
          if (rect.width > 760 || rect.height > 240 || rect.width < 80 || rect.height < 24) continue;
          const rowText = normalize(row.innerText || row.textContent || '');
          const rowCompact = compact(rowText);
          const lines = (row.innerText || row.textContent || '').split(/\n+/).map(normalize).filter(Boolean);
          const withoutAction = rowCompact.replace(/(?:分享|发送|已发送)$/i, '');
          const withoutActionText = rowText.replace(/\s*(?:分享|发送|已发送)$/i, '');
          const exactRecipientRow = lines.includes(wanted) || withoutAction === wantedCompact ||
            (wantedCore.length > 0 && recipientCore(withoutActionText) === wantedCore);
          if (diagnostics.length < 12 && rowText.length > 0 && rowText.length <= 120) {
            diagnostics.push({ rowText: rowText.slice(0, 120), action: normalize(actionLeaf.innerText || actionLeaf.textContent || '') });
          }
          if (!exactRecipientRow) continue;
          const containedActionLeaves = actionLeaves.filter((candidate) => row!.contains(candidate));
          if (containedActionLeaves.length !== 1 || containedActionLeaves[0] !== actionLeaf) continue;
          let clickable = actionLeaf;
          const clickableAncestor = clickable.closest<HTMLElement>('a, button, [role="button"]');
          if (clickableAncestor && row.contains(clickableAncestor)) {
            clickable = clickableAncestor;
          } else {
            let current = clickable.parentElement;
            for (let clickableDepth = 0; current && current !== row && clickableDepth < 4; clickableDepth++, current = current.parentElement) {
              const style = getComputedStyle(current);
              const text = normalize(current.innerText || current.textContent || '');
              if (style.pointerEvents !== 'none' && actionPattern.test(text)) {
                clickable = current;
                break;
              }
            }
          }
          matchedRows.push({ row, button: clickable });
          break;
        }
      }

      const physicalRows: Array<Array<{ row: HTMLElement; button: HTMLElement }>> = [];
      for (const match of matchedRows) {
        const rect = match.button.getBoundingClientRect();
        const existing = physicalRows.find((group) => {
          const other = group[0].button.getBoundingClientRect();
          const centerX = rect.left + rect.width / 2;
          const centerY = rect.top + rect.height / 2;
          const otherCenterX = other.left + other.width / 2;
          const otherCenterY = other.top + other.height / 2;
          const overlapWidth = Math.max(0, Math.min(rect.right, other.right) - Math.max(rect.left, other.left));
          const overlapHeight = Math.max(0, Math.min(rect.bottom, other.bottom) - Math.max(rect.top, other.top));
          const overlapArea = overlapWidth * overlapHeight;
          const smallerArea = Math.min(rect.width * rect.height, other.width * other.height);
          const substantiallyOverlapping = smallerArea > 0 && overlapArea / smallerArea >= 0.55;
          return substantiallyOverlapping ||
            (Math.abs(centerX - otherCenterX) <= 6 && Math.abs(centerY - otherCenterY) <= 6);
        });
        if (existing) existing.push(match);
        else physicalRows.push([match]);
      }

      const hitTestedRows = physicalRows.filter((group) => group.some(({ button }) => {
        const rect = button.getBoundingClientRect();
        const pointX = Math.min(innerWidth - 1, Math.max(0, rect.left + rect.width / 2));
        const pointY = Math.min(innerHeight - 1, Math.max(0, rect.top + rect.height / 2));
        const top = document.elementFromPoint(pointX, pointY);
        return top === button || button.contains(top) || Boolean(top && top.contains(button));
      }));
      const selectableRows = hitTestedRows.length > 0 ? hitTestedRows : physicalRows;

      if (selectableRows.length !== 1) {
        // Current Douyin builds can paint the red Share control as a styled
        // component whose visible label is not represented by a usable text
        // node. Fall back from the exact recipient label to the button in the
        // same compact row, using geometry, red background and hit testing.
        const allNodes = Array.from(document.querySelectorAll<HTMLElement>(
          'a, button, [role="button"], li, p, div, span'
        )).filter(visible);
        const recipientLabels = allNodes.filter((node) => {
          const text = normalize(node.innerText || node.textContent || '');
          return text.length > 0 && text.length <= normalize(expected).length + 18 && recipientCore(text) === wantedCore;
        }).filter((candidate) => !allNodes.some((other) =>
          other !== candidate && candidate.contains(other) && recipientCore(normalize(other.innerText || other.textContent || '')) === wantedCore
        ));
        const fallbackButtons: HTMLElement[] = [];
        const fallbackDiagnostics: Array<{ label: string; row: string; candidates: number }> = [];
        const isRed = (node: HTMLElement) => {
          const color = getComputedStyle(node).backgroundColor;
          const match = color.match(/rgba?\(\s*(\d+)\D+(\d+)\D+(\d+)(?:\D+([\d.]+))?/i);
          if (!match) return false;
          const [, r, g, b, a] = match;
          return Number(r) >= 180 && Number(g) <= 150 && Number(b) <= 180 && (a === undefined || Number(a) > 0.2);
        };

        for (const label of recipientLabels) {
          const labelRect = label.getBoundingClientRect();
          let row = label.parentElement;
          for (let depth = 0; row && depth < 7; depth++, row = row.parentElement) {
            const rowRect = row.getBoundingClientRect();
            if (rowRect.width < 150 || rowRect.width > 620 || rowRect.height < 30 || rowRect.height > 150) continue;
            const rowText = normalize(row.innerText || row.textContent || '');
            if (!compact(rowText).includes(wantedCore)) continue;
            const candidates = Array.from(row.querySelectorAll<HTMLElement>(
              'a, button, [role="button"], li, p, div, span'
            )).filter(visible).filter((node) => {
              if (node === label || node.contains(label) || label.contains(node)) return false;
              const rect = node.getBoundingClientRect();
              if (rect.width < 36 || rect.width > 150 || rect.height < 20 || rect.height > 80) return false;
              if (rect.left < labelRect.right + 8) return false;
              const text = normalize(node.innerText || node.textContent || '');
              const semantic = node.matches('a, button, [role="button"]');
              return actionPattern.test(text) || isRed(node) || (semantic && text.length <= 8);
            });
            const candidateLeaves = candidates.filter((candidate) => !candidates.some((other) =>
              other !== candidate && candidate.contains(other)
            ));
            const scored = candidateLeaves.map((node) => {
              const rect = node.getBoundingClientRect();
              const text = normalize(node.innerText || node.textContent || '');
              let score = 0;
              if (actionPattern.test(text)) score += 1_000;
              if (isRed(node)) score += 700;
              if (node.matches('a, button, [role="button"]')) score += 400;
              if (getComputedStyle(node).pointerEvents !== 'none') score += 100;
              score -= Math.abs((rect.top + rect.bottom) / 2 - (labelRect.top + labelRect.bottom) / 2);
              return { node, score };
            }).sort((a, b) => b.score - a.score);
            if (fallbackDiagnostics.length < 8) {
              fallbackDiagnostics.push({
                label: normalize(label.innerText || label.textContent || '').slice(0, 80),
                row: rowText.slice(0, 120),
                candidates: scored.length,
              });
            }
            if (scored[0] && scored[0].score >= 500 && (!scored[1] || scored[0].score - scored[1].score >= 100)) {
              fallbackButtons.push(scored[0].node);
              break;
            }
          }
        }

        const physicalFallbacks: HTMLElement[] = [];
        for (const button of fallbackButtons) {
          const rect = button.getBoundingClientRect();
          const x = Math.min(innerWidth - 1, Math.max(0, rect.left + rect.width / 2));
          const y = Math.min(innerHeight - 1, Math.max(0, rect.top + rect.height / 2));
          const top = document.elementFromPoint(x, y);
          const hit = top === button || button.contains(top) || Boolean(top && top.contains(button));
          if (!hit) continue;
          if (!physicalFallbacks.some((other) => {
            const otherRect = other.getBoundingClientRect();
            return Math.abs((rect.left + rect.right) / 2 - (otherRect.left + otherRect.right) / 2) <= 6 &&
              Math.abs((rect.top + rect.bottom) / 2 - (otherRect.top + otherRect.bottom) / 2) <= 6;
          })) physicalFallbacks.push(button);
        }
        if (physicalFallbacks.length === 1) {
          physicalFallbacks[0].setAttribute('data-douyin-mcp-native-share-direct-send', 'true');
          return {
            marked: true,
            matches: 1,
            rawMatches: fallbackButtons.length,
            diagnostics: fallbackDiagnostics,
          };
        }
        return {
          marked: false,
          matches: physicalFallbacks.length || selectableRows.length,
          rawMatches: fallbackButtons.length || physicalRows.length,
          diagnostics: fallbackDiagnostics.length > 0 ? fallbackDiagnostics : diagnostics,
        };
      }
      const candidates = Array.from(new Set(selectableRows[0].map(({ button }) => button)));
      const button = candidates.find((candidate) => {
        const rect = candidate.getBoundingClientRect();
        const top = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
        return top === candidate || candidate.contains(top) || Boolean(top && top.contains(candidate));
      }) || candidates[0];
      if (!button) return { marked: false, matches: 0, rawMatches: physicalRows.length, diagnostics };
      button.setAttribute('data-douyin-mcp-native-share-direct-send', 'true');
      return { marked: true, matches: 1, rawMatches: physicalRows.length, diagnostics };
    }, target);

    const directDeadline = Date.now() + 8_000;
    let directShare = await markDirectShare();
    while (!directShare.marked && Date.now() < directDeadline) {
      await this.sleep(400);
      directShare = await markDirectShare();
    }

    if (directShare.marked) {
      const button = await page.$('[data-douyin-mcp-native-share-direct-send="true"]');
      if (!button) throw new Error('The exact-recipient native Share button disappeared; nothing was sent');
      await this.sleep(1_500);
      try {
        await button.click({ delay: 80 });
      } catch {
        await button.evaluate((element) => (element as HTMLElement).click());
      }
      await this.sleep(500);
      return { selected: true, sentDirectly: true };
    }

    throw new Error(
      `No unique native Share button was found in the exact recipient row for ${target}; ` +
      `nothing was sent and no search/private-message fallback was used; physicalMatches=${directShare.matches}; ` +
      `rawPhysicalMatches=${directShare.rawMatches}; ` +
      `diagnostics=${JSON.stringify(directShare.diagnostics)}`
    );
  }

  private async sendNativeShareNote(page: Page, target: string, note: string) {
    const surface = await page.evaluate(() => {
      document.querySelectorAll('[data-douyin-mcp-share-note-trigger], [data-douyin-mcp-share-note-scope], [data-douyin-mcp-share-note-editor], [data-douyin-mcp-share-note-editor-mode]')
        .forEach((node) => {
          node.removeAttribute('data-douyin-mcp-share-note-trigger');
          node.removeAttribute('data-douyin-mcp-share-note-scope');
          node.removeAttribute('data-douyin-mcp-share-note-editor');
          node.removeAttribute('data-douyin-mcp-share-note-editor-mode');
        });
      const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
      const visible = (node: HTMLElement) => {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return rect.width > 0 && rect.height > 0 && rect.bottom > 0 && rect.top < innerHeight &&
          style.display !== 'none' && style.visibility !== 'hidden' && style.pointerEvents !== 'none';
      };
      const descriptor = (node: HTMLElement) => normalize([
        node.getAttribute('placeholder'), node.getAttribute('aria-label'),
        node.getAttribute('data-placeholder'), node.getAttribute('title')
      ].filter(Boolean).join(' '));
      const markScope = (node: HTMLElement) => {
        let scope = node;
        for (let depth = 0; scope.parentElement && depth < 5; depth++) {
          const parent = scope.parentElement;
          const rect = parent.getBoundingClientRect();
          if (rect.width > 760 || rect.height > 260) break;
          scope = parent;
        }
        scope.setAttribute('data-douyin-mcp-share-note-scope', 'true');
      };

      const directEditors = Array.from(document.querySelectorAll<HTMLElement>(
        'input, textarea, [contenteditable="true"], [contenteditable="plaintext-only"]'
      )).filter(visible).filter((node) => /捎句话/.test(descriptor(node)) && !/(?:搜索|search)/i.test(descriptor(node)));
      if (directEditors.length === 1) {
        directEditors[0].setAttribute('data-douyin-mcp-share-note-editor', 'true');
        directEditors[0].setAttribute('data-douyin-mcp-share-note-editor-mode', 'share');
        markScope(directEditors[0]);
        return { editorReady: true, triggerReady: false, matches: 1 };
      }

      const raw = Array.from(document.querySelectorAll<HTMLElement>(
        '[placeholder], [aria-label], [data-placeholder], button, [role="button"], div, span'
      )).filter(visible).filter((node) => {
        const own = normalize([descriptor(node), node.innerText || node.textContent || ''].filter(Boolean).join(' '));
        return own.length <= 60 && /捎句话/.test(own) && !/(?:搜索|search)/i.test(own);
      });
      const leaves = raw.filter((candidate) => !raw.some((other) => other !== candidate && candidate.contains(other)));
      if (leaves.length !== 1) return { editorReady: false, triggerReady: false, matches: leaves.length };
      leaves[0].setAttribute('data-douyin-mcp-share-note-trigger', 'true');
      markScope(leaves[0]);
      return { editorReady: false, triggerReady: true, matches: 1 };
    });

    if (surface.triggerReady) {
      const trigger = await page.$('[data-douyin-mcp-share-note-trigger="true"]');
      if (!trigger) throw new Error('The work card was shared, but the native “捎句话” entry disappeared; the note was not sent');
      try {
        await trigger.click({ delay: 80 });
      } catch {
        await trigger.evaluate((element) => (element as HTMLElement).click());
      }
      await this.sleep(600);
    }

    const deadline = Date.now() + 8_000;
    let marked = surface.editorReady;
    while (!marked && Date.now() < deadline) {
      marked = await page.evaluate(() => {
        document.querySelectorAll('[data-douyin-mcp-share-note-editor]').forEach((node) => {
          node.removeAttribute('data-douyin-mcp-share-note-editor');
          node.removeAttribute('data-douyin-mcp-share-note-editor-mode');
        });
        const scope = document.querySelector<HTMLElement>('[data-douyin-mcp-share-note-scope="true"]');
        const visible = (node: HTMLElement) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width >= 100 && rect.height >= 18 && rect.height <= 180 &&
            rect.bottom > 0 && rect.top < innerHeight && style.display !== 'none' &&
            style.visibility !== 'hidden' && style.pointerEvents !== 'none';
        };
        const raw = Array.from(document.querySelectorAll<HTMLElement>(
          'input, textarea, [contenteditable="true"], [contenteditable="plaintext-only"]'
        )).filter(visible);
        const candidates = raw.map((node) => {
          const rect = node.getBoundingClientRect();
          const descriptor = [node.getAttribute('placeholder'), node.getAttribute('aria-label'),
            node.getAttribute('data-placeholder'), node.getAttribute('title'), node.getAttribute('data-e2e'),
            typeof node.className === 'string' ? node.className : ''].filter(Boolean).join(' ');
          if (/(?:搜索|search)/i.test(descriptor)) return null;
          const chatEditor = /(?:发送消息|发消息|私信|message-input|chat-input)/i.test(descriptor) &&
            rect.left >= innerWidth * 0.45 && rect.top >= innerHeight * 0.45;
          let score = 0;
          if (/捎句话/.test(descriptor)) score += 2_000;
          if (scope && scope.contains(node)) score += 1_000;
          if (chatEditor) score += 1_000;
          if (node instanceof HTMLInputElement) score += 300;
          if (node.getAttribute('contenteditable')) score += 150;
          return { node, score, area: rect.width * rect.height, mode: chatEditor ? 'chat' : 'share' };
        }).filter((value): value is { node: HTMLElement; score: number; area: number; mode: string } => value !== null && value.score >= 1_000)
          .sort((a, b) => b.score - a.score || a.area - b.area);
        if (candidates.length !== 1) return false;
        candidates[0].node.setAttribute('data-douyin-mcp-share-note-editor', 'true');
        candidates[0].node.setAttribute('data-douyin-mcp-share-note-editor-mode', candidates[0].mode);
        return true;
      });
      if (!marked) await this.sleep(400);
    }
    if (!marked) throw new Error('The work card was shared, but the real native “捎句话” editor did not appear; the note was not sent');

    const editor = await page.$('[data-douyin-mcp-share-note-editor="true"]');
    if (!editor) throw new Error('The work card was shared, but the native “捎句话” editor disappeared; the note was not sent');
    await this.setEditorText(page, editor, note);
    const state = await editor.evaluate((element, expected) => {
      const node = element as HTMLElement;
      const value = node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement
        ? node.value : node.innerText || node.textContent || '';
      const normalize = (text: string) => text.normalize('NFC')
        .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      return {
        exact: normalize(value) === normalize(expected),
        tag: node.tagName.toLowerCase(),
        mode: node.getAttribute('data-douyin-mcp-share-note-editor-mode') || 'share'
      };
    }, note);
    if (!state.exact) throw new Error('The work card was shared, but the native note was not entered exactly; the note was not sent');
    if (state.tag === 'textarea' && state.mode !== 'chat') {
      throw new Error('The work card was shared, but the native note editor is multiline; Enter submission was not attempted');
    }

    await editor.focus();
    await page.keyboard.press('Enter');

    const clearDeadline = Date.now() + 2_000;
    let cleared = false;
    while (!cleared && Date.now() < clearDeadline) {
      cleared = await page.evaluate(() => {
        const node = document.querySelector<HTMLElement>('[data-douyin-mcp-share-note-editor="true"]');
        if (!node) return true;
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        if (rect.width <= 0 || rect.height <= 0 || style.display === 'none' || style.visibility === 'hidden') return true;
        const value = node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement
          ? node.value : node.innerText || node.textContent || '';
        return value.trim().length === 0;
      });
      if (!cleared) await this.sleep(400);
    }
    const conversationCandidates = Array.from(new Set([target, target.replace(/\s+\d+$/, '').trim()].filter(Boolean)));
    let conversation = '';
    for (const candidate of conversationCandidates) {
      try {
        await this.openChat(page);
        await this.selectConversation(page, candidate);
        conversation = candidate;
        break;
      } catch {
        conversation = '';
      }
    }
    if (!conversation) {
      if (!cleared) {
        throw new Error('The work card was shared, but Enter did not clear the native “捎句话” editor and the recipient conversation could not be opened; the note is not verified');
      }
      throw new Error('The work card was shared and Enter cleared the note field, but the recipient conversation could not be opened for exact verification');
    }
    await this.sleep(1_000);
    const verifyDeadline = Date.now() + 8_000;
    while (Date.now() < verifyDeadline) {
      const visibleInConversation = await page.evaluate((expected) => {
        const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
        const visible = (node: HTMLElement) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
        };
        const exact = Array.from(document.querySelectorAll<HTMLElement>('div, span, p'))
          .filter(visible).filter((node) => normalize(node.innerText || node.textContent || '') === expected);
        return exact.some((candidate) => !exact.some((other) => other !== candidate && candidate.contains(other)));
      }, note);
      if (visibleInConversation) return true;
      await this.sleep(500);
    }
    if (!cleared) {
      throw new Error('The work card was shared, but Enter did not clear the native “捎句话” editor and the exact text was not visible in the recipient conversation; the note is not verified');
    }
    throw new Error('The work card was shared, but the exact “捎句话” text was not visible in the recipient conversation; the note is not verified');
  }

  private async readNativeShareSubmissionState(page: Page, target: string, timeoutMs = 8_000) {
    const deadline = Date.now() + timeoutMs;
    let last = { verified: false, successText: '', recipientSentState: false };
    while (Date.now() < deadline) {
      last = await page.evaluate((expected) => {
        const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
        const visible = (node: HTMLElement) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
        };
        const texts = Array.from(document.querySelectorAll<HTMLElement>('div, span, p, button'))
          .filter(visible)
          .map((node) => normalize(node.innerText || node.textContent || ''))
          .filter((value) => value.length > 0 && value.length <= 100);
        const successText = texts.find((value) => /^(?:已发送|发送成功|分享成功)(?:[！!]?)$/.test(value)) || '';
        const recipientSentState = texts.some((value) => value.includes(expected) && /(?:已发送|发送成功|分享成功)/.test(value));
        return { verified: Boolean(successText || recipientSentState), successText, recipientSentState };
      }, target);
      if (last.verified) return last;
      await this.sleep(400);
    }
    return last;
  }

  private async sendPrivateMessageOnPage(page: Page, target: string, message: string) {
    let stage: DeliveryStage = 'open-conversation';
    let sendActionStarted = false;
    try {
      await this.openChat(page);
      await this.selectConversation(page, target);
      await this.sleep(500);

      stage = 'verify-recipient';
      const recipientConfirmed = await page.evaluate((expected) => {
        const normalize = (value: string) => value.replace(/\s+/g, ' ').trim().toLowerCase();
        const wanted = normalize(expected);
        return Array.from(document.querySelectorAll<HTMLElement>('header, h1, h2, h3, [class*="header"], [class*="title"]'))
          .some((node) => normalize(node.innerText || '') === wanted);
      }, target);
      if (!recipientConfirmed) {
        throw new Error('The open chat header did not exactly match the requested recipient; message was not sent');
      }

      stage = 'compose-message';
      const editorSelector = [
        '[data-e2e*="message-input"] [contenteditable="true"]',
        '[data-e2e*="chat-input"] [contenteditable="true"]',
        '[class*="message-input"] [contenteditable="true"]',
        '[class*="chat-input"] [contenteditable="true"]',
        'textarea[placeholder*="消息"]', 'textarea[placeholder*="私信"]', '[contenteditable="true"]'
      ].join(',');
      await page.waitForSelector(editorSelector, { visible: true, timeout: 6_000 });
      const editorMarked = await page.evaluate((selector) => {
        document.querySelectorAll('[data-douyin-mcp-message-editor]').forEach((node) => node.removeAttribute('data-douyin-mcp-message-editor'));
        const visible = (node: HTMLElement) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
        };
        const candidates = Array.from(document.querySelectorAll<HTMLElement>(selector)).filter(visible)
          .filter((node) => {
            const rect = node.getBoundingClientRect();
            return rect.width >= 120 && rect.height >= 18 && rect.height <= 260 &&
              rect.left >= innerWidth * 0.18 && rect.top >= innerHeight * 0.45;
          });
        const score = (node: HTMLElement) => {
          const rect = node.getBoundingClientRect();
          const descriptor = `${node.getAttribute('data-e2e') || ''} ${typeof node.className === 'string' ? node.className : ''}`;
          let value = rect.top / Math.max(innerHeight, 1) * 200;
          if (node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement) value += 1_000;
          if (/message-input|chat-input/i.test(descriptor)) value += 700;
          if (node.getAttribute('contenteditable') === 'true') value += 300;
          if (rect.width > innerWidth * 0.8) value -= 500;
          if (rect.height > 180) value -= 250;
          return value;
        };
        candidates.sort((a, b) => score(b) - score(a));
        const chosen = candidates[0];
        if (!chosen) return false;
        chosen.setAttribute('data-douyin-mcp-message-editor', 'true');
        return true;
      }, editorSelector);
      if (!editorMarked) throw new Error('A focused private-message editor candidate was not found');
      const editor = await page.$('[data-douyin-mcp-message-editor="true"]');
      if (!editor) throw new Error('Private-message editor was not found');
      await this.setEditorText(page, editor, message);

      const typedState = await editor.evaluate((element, expected) => {
        const editor = element as HTMLElement;
        if (editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement) {
          const value = editor.value.trim();
          return { exact: value === expected, visibleLength: value.length, occurrences: value === expected ? 1 : 0 };
        }
        const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
        const overall = normalize(editor.innerText || editor.textContent || '');
        const occurrences = expected ? overall.split(expected).length - 1 : 0;
        const nodes = [editor, ...Array.from(editor.querySelectorAll<HTMLElement>('p, span, div, [contenteditable="true"]'))];
        const exactNodes = nodes.filter((node) => normalize(node.innerText || node.textContent || '') === expected);
        const leafExactNodes = exactNodes.filter((node) =>
          !exactNodes.some((other) => other !== node && node.contains(other))
        );
        const selection = getSelection();
        let focusedNode = selection?.focusNode instanceof HTMLElement
          ? selection.focusNode
          : selection?.focusNode?.parentElement || null;
        let focusedExact = false;
        while (focusedNode && editor.contains(focusedNode)) {
          if (normalize(focusedNode.innerText || focusedNode.textContent || '') === expected) {
            focusedExact = true;
            break;
          }
          if (focusedNode === editor) break;
          focusedNode = focusedNode.parentElement;
        }
        return {
          exact: leafExactNodes.length === 1,
          visibleLength: overall.length,
          occurrences,
          focusedExact,
          leafExactCount: leafExactNodes.length
        };
      }, message);
      if (!typedState.exact) {
        const diagnostics = await editor.evaluate((element) => {
          const node = element as HTMLElement;
          const rect = node.getBoundingClientRect();
          return {
            tag: node.tagName.toLowerCase(),
            className: typeof node.className === 'string' ? node.className.slice(0, 160) : '',
            visibleTextLength: (node.innerText || '').length,
            domTextLength: (node.textContent || '').length,
            childCount: node.querySelectorAll('*').length,
            rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) }
          };
        });
        throw new Error(`The private-message editor did not contain exactly one exact ${message.length}-character body leaf node (visible=${typedState.visibleLength}, occurrences=${typedState.occurrences}, focusedExact=${typedState.focusedExact ?? false}, leafExact=${typedState.leafExactCount ?? 0}); message was not sent; editor=${JSON.stringify(diagnostics)}`);
      }

      const exactCountBefore = await this.countVisibleExactMessages(page, message);

      stage = 'activate-send';
      const sent = await page.evaluate(() => {
        const visible = (node: HTMLElement) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
        };
        const activeEditor = document.querySelector<HTMLElement>('[data-douyin-mcp-message-editor="true"]');
        const editorRect = activeEditor?.getBoundingClientRect();
        const controls = Array.from(document.querySelectorAll<HTMLElement>('[data-e2e*="send"], button, [role="button"]')).filter(visible);
        const exact = controls.filter((node) => {
          const label = `${node.innerText || node.textContent || ''} ${node.getAttribute('aria-label') || ''} ${node.getAttribute('title') || ''}`.trim();
          return /^(?:发送|发送消息|send)$/i.test(label.replace(/\s+/g, ' '));
        });
        const nearby = editorRect ? exact.filter((node) => {
          const rect = node.getBoundingClientRect();
          return Math.abs(rect.top - editorRect.top) < 180 && rect.left >= editorRect.left;
        }) : exact;
        const candidates = nearby.length ? nearby : exact;
        if (candidates.length !== 1) return { clicked: false, matches: candidates.length };
        candidates[0].setAttribute('data-douyin-mcp-message-send', 'true');
        return { clicked: true, matches: 1 };
      });
      if (!sent.clicked && sent.matches > 0) {
        throw new Error(`Expected exactly one visible Send button, found ${sent.matches}; message was not sent`);
      }

      if (sent.clicked) {
        const sendButton = await page.$('[data-douyin-mcp-message-send="true"]');
        if (!sendButton) throw new Error('Send button disappeared; message was not sent');
        sendActionStarted = true;
        try {
          await sendButton.click();
        } catch {
          await sendButton.evaluate((element) => (element as HTMLElement).click());
        }
      } else {
        // Douyin currently renders no textual send button in some chat layouts;
        // Enter is the native send action. Post-action verification below must
        // still prove that the draft left the editor and appeared in chat.
        await editor.click();
        sendActionStarted = true;
        await page.keyboard.press('Enter');
      }

      stage = 'verify-delivery';
      const verification = await this.waitForPrivateMessageDelivery(page, editor, message, exactCountBefore);
      const classified = classifyPrivateMessageVerification(exactCountBefore, verification.exactCountAfter, verification.editorCleared);
      if (classified !== 'verified') {
        throw new DeliveryError(
          classified === 'not-sent'
            ? 'The send action left the exact draft in the editor and no new matching message appeared; one safe retry is allowed'
            : 'The draft cleared but no new matching message appeared; delivery is uncertain, so no automatic retry was attempted',
          'verify-delivery',
          classified,
          classified === 'not-sent'
        );
      }
      return {
        submitted: true,
        verified: true,
        recipient: target,
        text: message,
        editorCleared: verification.editorCleared,
        method: sent.clicked ? 'button' : 'enter',
        delivery: {
          status: 'verified',
          stage: 'conversation-message',
          attempts: 1,
          retried: false,
          duplicateProtected: true,
          recipientVerified: true,
          method: sent.clicked ? 'button' : 'enter',
          editorCleared: verification.editorCleared,
          exactNewMessageCount: verification.exactCountAfter - exactCountBefore
        } satisfies DeliveryReceipt
      };
    } catch (error) {
      if (error instanceof DeliveryError) throw error;
      throw new DeliveryError(
        error instanceof Error ? error.message : String(error),
        stage,
        sendActionStarted ? 'uncertain' : 'not-sent',
        !sendActionStarted
      );
    }
  }

  private async countVisibleExactMessages(page: Page, expected: string) {
    return page.evaluate((text) => {
      const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
      const activeEditor = document.querySelector<HTMLElement>('[data-douyin-mcp-message-editor="true"]');
      const candidates = Array.from(document.querySelectorAll<HTMLElement>('div, span, p'))
        .filter((node) => !activeEditor?.contains(node) && normalize(node.innerText || node.textContent || '') === text)
        .filter((node) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
        });
      return candidates.filter((node) => !candidates.some((other) => other !== node && node.contains(other))).length;
    }, expected);
  }

  private async waitForPrivateMessageDelivery(
    page: Page,
    editor: ElementHandle<Element>,
    message: string,
    exactCountBefore: number
  ) {
    const deadline = Date.now() + 7_000;
    let state = { editorCleared: false, exactCountAfter: exactCountBefore };
    while (Date.now() < deadline) {
      const editorCleared = await editor.evaluate((element, expected) => {
        const node = element as HTMLElement;
        if (node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement) return !node.value.includes(expected);
        return !(node.innerText || node.textContent || '').includes(expected);
      }, message).catch(() => true);
      const exactCountAfter = await this.countVisibleExactMessages(page, message);
      state = { editorCleared, exactCountAfter };
      if (exactCountAfter > exactCountBefore) return state;
      await this.sleep(400);
    }
    return state;
  }

  private async withAuthenticatedPage<T>(headless: boolean, action: (page: Page) => Promise<T>): Promise<T> {
    const previous = globalBrowserTaskTail;
    let release!: () => void;
    globalBrowserTaskTail = new Promise<void>((resolve) => { release = resolve; });
    await previous.catch(() => undefined);
    let browser: Browser | undefined;
    try {
      const cookies = JSON.parse(await fs.readFile(this.cookiesPath, 'utf8'));
      if (!Array.isArray(cookies) || cookies.length === 0) {
        throw new Error('No Douyin login cookies found. Run douyin_login first.');
      }
      browser = await this.launchBrowser(headless);
      const page = await browser.newPage();
      await page.setCookie(...cookies);
      const result = await action(page);
      await page.close();
      return result;
    } finally {
      if (browser) {
        await Promise.race([
          browser.close(),
          this.sleep(2_000).then(() => browser?.process()?.kill('SIGKILL'))
        ]).catch(() => undefined);
      }
      release();
    }
  }

  private async navigate(page: Page, url: string) {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: WAIT.navigation });
    await this.sleep(WAIT.render);
    if (page.url().includes('/passport/') || page.url().includes('/login')) {
      throw new Error('Douyin login expired. Run douyin_login again.');
    }
  }

  private async openWork(page: Page, work: string): Promise<string> {
    const initialUrl = normalizeWorkUrl(work);
    await this.navigate(page, initialUrl);
    const finalUrl = page.url();
    const parsed = new URL(finalUrl);
    if (!['www.douyin.com', 'douyin.com'].includes(parsed.hostname) || !/^\/(video|note)\/[A-Za-z0-9_-]+/.test(parsed.pathname)) {
      throw new Error('The Douyin share link did not resolve to a video or note');
    }
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  }

  private async prepareCommentArea(page: Page) {
    await page.evaluate(() => {
      const visible = (node: HTMLElement) => {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      };

      // On desktop note pages the real composer is mounted only after the
      // right-hand "评论" tab is selected. Prefer that tab over the comment
      // icon beside the work; the icon can expose the comment list without
      // mounting the footer composer.
      const exactCommentTabPattern = /^评论(?:\s*[（(]?\s*[\d.]+(?:万|w)?\s*[）)]?)?$/i;
      const tabCandidates = Array.from(document.querySelectorAll<HTMLElement>(
        '[role="tab"], button, [role="button"], div, span'
      )).filter((node) => {
        if (!visible(node) || node.closest('[data-e2e="comment-item"], [class*="comment-item"], [class*="commentItem"]')) return false;
        const label = (node.innerText || node.textContent || '')
          .replace(/\s+/g, ' ')
          .trim();
        return label.length <= 30 && exactCommentTabPattern.test(label);
      });
      const exactTab = tabCandidates.map((node) => {
        const rect = node.getBoundingClientRect();
        const e2e = node.getAttribute('data-e2e') || '';
        let score = 0;
        if (rect.left >= innerWidth * 0.45) score += 600;
        if (node.getAttribute('role') === 'tab') score += 500;
        if (/(?:comment.*tab|tab.*comment)/i.test(e2e)) score += 400;
        if (node.tagName === 'BUTTON' || node.getAttribute('role') === 'button') score += 120;
        return { node, score, area: rect.width * rect.height };
      }).sort((a, b) => b.score - a.score || a.area - b.area)[0];

      if (exactTab) {
        exactTab.node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
        exactTab.node.click();
        return;
      }

      const controls = Array.from(document.querySelectorAll<HTMLElement>(
        '[data-e2e*="comment"], [aria-label*="评论"], [title*="评论"], button, [role="button"], [role="tab"]'
      )).filter((node) => {
        if (!visible(node) || node.closest('[data-e2e="comment-item"], [class*="comment-item"], [class*="commentItem"]')) return false;
        const label = `${node.innerText || node.textContent || ''} ${node.getAttribute('aria-label') || ''} ${node.getAttribute('title') || ''}`
          .replace(/\s+/g, ' ')
          .trim();
        return label.length <= 60 && /评论/.test(label);
      });
      const scored = controls.map((node) => {
        const text = (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim();
        const e2e = node.getAttribute('data-e2e') || '';
        const aria = `${node.getAttribute('aria-label') || ''} ${node.getAttribute('title') || ''}`;
        let score = 0;
        if (/(?:comment-icon|comment-button|video-player-comment|note-comment)/i.test(e2e)) score += 320;
        if (/评论/.test(aria)) score += 240;
        if (/^评论(?:\s*[\d.]+(?:万|w)?)?$/.test(text)) score += 180;
        if (node.getAttribute('role') === 'tab' && /^评论/.test(text)) score += 160;
        return { node, score };
      }).sort((a, b) => b.score - a.score);
      const trigger = scored[0];
      if (trigger && trigger.score > 0) {
        trigger.node.scrollIntoView({ block: 'center', inline: 'center' });
        trigger.node.click();
      }
    });
    await this.sleep(1_000);

    const openedComposer = await page.evaluate(() => {
      const visible = (node: HTMLElement) => {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return rect.width >= 80 && rect.height >= 16 && style.display !== 'none' && style.visibility !== 'hidden';
      };
      const composerPattern = /(?:写(?:条)?评论|发表评论|输入评论|说点什么|留下.{0,12}评论|友善.{0,8}(?:评论|发言)|发条.{0,8}评论)/;
      const raw = Array.from(document.querySelectorAll<HTMLElement>(
        '[placeholder], [data-placeholder], [aria-label], button, [role="button"], [tabindex], div, span'
      ));
      const candidates = raw.filter((node) => {
        if (!visible(node) || node.closest('header, nav, [role="navigation"], [data-e2e="comment-item"], [class*="comment-item"], [class*="commentItem"]')) return false;
        const label = `${node.getAttribute('placeholder') || ''} ${node.getAttribute('data-placeholder') || ''} ${node.getAttribute('aria-label') || ''} ${node.innerText || node.textContent || ''}`
          .replace(/\s+/g, ' ')
          .trim();
        return label.length <= 100 && composerPattern.test(label) && !/(?:搜索|私信|消息)/.test(label);
      });
      const scored = candidates.map((node) => {
        const rect = node.getBoundingClientRect();
        const attributes = `${node.getAttribute('placeholder') || ''} ${node.getAttribute('data-placeholder') || ''} ${node.getAttribute('aria-label') || ''}`;
        let score = 0;
        if (composerPattern.test(attributes)) score += 300;
        if (node.closest('[class*="comment"], [class*="Comment"], [data-e2e*="comment"]')) score += 100;
        if (getComputedStyle(node).cursor === 'text') score += 60;
        if (getComputedStyle(node).cursor === 'pointer') score += 30;
        return { node, score, area: rect.width * rect.height };
      }).sort((a, b) => b.score - a.score || a.area - b.area);
      const trigger = scored[0];
      if (!trigger) return false;
      trigger.node.scrollIntoView({ block: 'center', inline: 'center' });
      trigger.node.click();
      return true;
    });
    if (openedComposer) await this.sleep(800);
  }

  private async markCommentEditor(page: Page): Promise<string> {
    const marker = '[data-douyin-mcp-comment-editor="true"]';
    for (let attempt = 0; attempt < 2; attempt++) {
      const marked = await page.evaluate(() => {
        document.querySelectorAll('[data-douyin-mcp-comment-editor]').forEach((node) => node.removeAttribute('data-douyin-mcp-comment-editor'));
        const visible = (node: HTMLElement) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width >= 120 && rect.height >= 18 && style.display !== 'none' && style.visibility !== 'hidden';
        };
        const raw = Array.from(document.querySelectorAll<HTMLElement>([
          'textarea[placeholder*="评论"]',
          'textarea[placeholder*="说点"]',
          'input[placeholder*="评论"]',
          '[contenteditable="true"][data-placeholder*="评论"]',
          '[contenteditable="true"][aria-label*="评论"]',
          '.public-DraftEditor-content[contenteditable="true"]',
          '[role="textbox"][contenteditable="true"]',
          '[role="textbox"]',
          '[contenteditable]:not([contenteditable="false"])'
        ].join(',')));
        const candidates = raw.filter((node, index) => raw.indexOf(node) === index).filter((node) => {
          if (!visible(node) || node.hasAttribute('disabled') || node.getAttribute('aria-disabled') === 'true') return false;
          const label = `${node.getAttribute('placeholder') || ''} ${node.getAttribute('data-placeholder') || ''} ${node.getAttribute('aria-label') || ''} ${typeof node.className === 'string' ? node.className : ''}`;
          return !/(?:搜索|search|私信|消息|message)/i.test(label) && !node.closest('header, nav, [role="navigation"]');
        });
        const scored = candidates.map((node) => {
          const rect = node.getBoundingClientRect();
          const label = `${node.getAttribute('placeholder') || ''} ${node.getAttribute('data-placeholder') || ''} ${node.getAttribute('aria-label') || ''} ${typeof node.className === 'string' ? node.className : ''}`;
          const context = (node.parentElement?.innerText || node.parentElement?.textContent || '').slice(0, 300);
          let score = 0;
          if (/(?:评论|说点什么|友善发言|留下.*评论)/.test(label)) score += 220;
          if (/(?:comment|Comment)/.test(label)) score += 100;
          if (/(?:评论|发送|发布)/.test(context)) score += 60;
          if (node instanceof HTMLTextAreaElement) score += 40;
          if (node.getAttribute('role') === 'textbox') score += 30;
          if (node.isContentEditable) score += 20;
          if (rect.top > innerHeight * 0.15) score += 10;
          return { node, score, area: rect.width * rect.height };
        }).sort((a, b) => b.score - a.score || a.area - b.area);
        const best = scored[0];
        if (!best || best.score < 30) return false;
        best.node.setAttribute('data-douyin-mcp-comment-editor', 'true');
        return true;
      });
      if (marked) return marker;

      if (attempt === 0) {
        const opened = await page.evaluate(() => {
          const visible = (node: HTMLElement) => {
            const rect = node.getBoundingClientRect();
            const style = getComputedStyle(node);
            return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
          };
          const nodes = Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"], textarea, input, span, div'))
            .filter(visible);
          const trigger = nodes.find((node) => {
            const label = `${node.innerText || node.textContent || ''} ${node.getAttribute('placeholder') || ''} ${node.getAttribute('aria-label') || ''}`
              .replace(/\s+/g, ' ')
              .trim();
            return label.length <= 100 && /(?:写(?:条)?评论|发表评论|输入评论|说点什么|留下.{0,12}评论|友善.{0,8}(?:评论|发言)|发条.{0,8}评论)/.test(label) && !/(?:搜索|私信|消息)/.test(label);
          });
          trigger?.click();
          return Boolean(trigger);
        });
        if (opened) await this.sleep(800);
      }
    }

    const diagnostics = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>(
      'textarea, input, [role="textbox"], [contenteditable]:not([contenteditable="false"])'
    )).filter((node) => {
      const rect = node.getBoundingClientRect();
      const style = getComputedStyle(node);
      return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
    }).slice(0, 20).map((node) => ({
      tag: node.tagName.toLowerCase(),
      placeholder: node.getAttribute('placeholder') || node.getAttribute('data-placeholder') || '',
      aria: node.getAttribute('aria-label') || '',
      role: node.getAttribute('role') || '',
      className: typeof node.className === 'string' ? node.className.slice(0, 120) : ''
    })));
    throw new Error(`A visible comment editor was not found; comment was not sent. Visible editables: ${JSON.stringify(diagnostics)}`);
  }

  private async openChat(page: Page) {
    await this.navigate(page, 'https://www.douyin.com/chat');
    const bodyText = await page.evaluate(() => (document.body.innerText || '').slice(0, 5_000));
    if (/扫码登录|验证码登录|登录后/.test(bodyText) && !/消息|私信|聊天/.test(bodyText)) {
      throw new Error('Douyin chat is not logged in. Run douyin_login again.');
    }
  }

  private async selectConversation(page: Page, username: string) {
    const matchCount = await page.evaluate((target) => {
      const normalize = (value: string) => value.replace(/\s+/g, ' ').trim().toLowerCase();
      const wanted = normalize(target);
      const visible = (node: HTMLElement) => {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return rect.width > 100 && rect.height >= 36 && style.display !== 'none' && style.visibility !== 'hidden';
      };
      const selectors = [
        '[data-e2e*="conversation"]', '[data-e2e*="session"]',
        '[class*="conversation-item"]', '[class*="conversationItem"]',
        '[class*="session-item"]', '[class*="sessionItem"]', '[role="listitem"]'
      ];
      let candidates = Array.from(document.querySelectorAll<HTMLElement>(selectors.join(','))).filter(visible);
      if (candidates.length === 0) {
        candidates = Array.from(document.querySelectorAll<HTMLElement>('div, li')).filter((node) => {
          if (!visible(node)) return false;
          const rect = node.getBoundingClientRect();
          return rect.left < innerWidth * 0.45 && rect.width < innerWidth * 0.5 && rect.height <= 150;
        });
      }
      const matches = candidates.filter((node) => {
        const lines = (node.innerText || '').split(/\n+/).map(normalize).filter(Boolean);
        return lines.includes(wanted);
      });
      const leaves = matches.filter((candidate) =>
        !matches.some((other) => other !== candidate && candidate.contains(other))
      );
      document.querySelectorAll('[data-douyin-mcp-target-conversation]').forEach((node) =>
        node.removeAttribute('data-douyin-mcp-target-conversation')
      );
      if (leaves.length === 1) leaves[0].setAttribute('data-douyin-mcp-target-conversation', 'true');
      return leaves.length;
    }, username);
    if (matchCount !== 1) {
      throw new Error(matchCount === 0
        ? 'No existing conversation exactly matched that username'
        : 'More than one conversation matched that username; message was not sent');
    }
    await page.click('[data-douyin-mcp-target-conversation="true"]');
  }

  private async openUserProfile(page: Page, user: string): Promise<string> {
    let stage = 'resolve-profile-url';
    const operation = (async () => {
      const profileUrl = await this.resolveUserProfileUrl(page, user);
      stage = 'navigate-profile';
      await page.goto(profileUrl, { waitUntil: 'domcontentloaded', timeout: 15_000 }).catch((error) => {
        if (!/^https:\/\/(?:www\.)?douyin\.com\/user\//.test(page.url())) throw error;
      });
      await this.sleep(1_500);
      stage = 'verify-profile';
      if (!/^https:\/\/(?:www\.)?douyin\.com\/user\//.test(page.url())) {
        throw new Error('The resolved page is not a Douyin user profile');
      }
      return page.url().split('?')[0];
    })();
    const deadline = new Promise<never>((_, reject) => {
      setTimeout(() => reject(new Error(`User profile resolution exceeded 25 seconds; stage=${stage}`)), 25_000);
    });
    return Promise.race([operation, deadline]);
  }

  private async resolveUserProfileUrl(page: Page, user: string): Promise<string> {
    const sharedUrl = extractDouyinUrl(user);
    if (sharedUrl) {
      const parsed = new URL(sharedUrl);
      if (!['www.douyin.com', 'douyin.com', 'v.douyin.com'].includes(parsed.hostname)) {
        throw new Error('Only Douyin user URLs are allowed');
      }
      if (parsed.hostname !== 'v.douyin.com' && !/^\/user\//.test(parsed.pathname)) {
        throw new Error('URL must point to a Douyin user profile');
      }
      if (parsed.hostname === 'v.douyin.com') {
        await this.navigate(page, parsed.toString());
        return page.url();
      }
      parsed.search = '';
      parsed.hash = '';
      return parsed.toString();
    }

    const target = normalizePrivateMessageRecipient(user);
    await page.goto('https://www.douyin.com/chat', { waitUntil: 'domcontentloaded', timeout: 18_000 }).catch((error) => {
      if (!page.url().includes('/chat')) throw error;
    });
    await this.sleep(2_500);
    try {
      await this.selectConversation(page, target);
    } catch (error) {
      // Conversation rows hydrate after the chat shell. One bounded retry is
      // enough for the observed desktop build without reviving long hangs.
      await this.sleep(2_000);
      await this.selectConversation(page, target).catch(() => { throw error; });
    }
    await this.sleep(900);

    // The desktop chat has two separate avatar areas: the conversation list
    // on the far left and the selected conversation header at the top-left of
    // the large middle chat pane. Wait for the latter's title to render before
    // trying to locate its adjacent avatar.
    await page.waitForFunction((expected) => {
      const normalize = (value: string) => value
        .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
      const wanted = normalize(expected);
      const selected = document.querySelector<HTMLElement>('[data-douyin-mcp-target-conversation="true"]');
      const paneLeft = selected?.getBoundingClientRect().right || innerWidth * 0.22;
      return Array.from(document.querySelectorAll<HTMLElement>('span, div, p, strong, h1, h2, [aria-label]')).some((node) => {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        if (rect.width <= 0 || rect.height <= 0 || style.display === 'none' || style.visibility === 'hidden') return false;
        if (rect.left <= paneLeft + 4 || rect.top > 220 || rect.height > 90) return false;
        const text = normalize(node.innerText || node.textContent || node.getAttribute('aria-label') || '');
        return text.length <= wanted.length + 16 && (text === wanted || text.startsWith(wanted));
      });
    }, { timeout: 5_000 }, target).catch(() => undefined);

    const readVisibleProfileLink = async () => page.evaluate((expected) => {
      const normalize = (value: string) => value.replace(/\s+/g, ' ').trim().toLowerCase();
      const wanted = normalize(expected);
      const links = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href*="/user/"]'));
      const visible = links.filter((link) => {
        const rect = link.getBoundingClientRect();
        const style = getComputedStyle(link);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      });
      const exact = visible.filter((link) => normalize(link.innerText || link.textContent || link.getAttribute('aria-label') || '') === wanted);
      const candidate = exact[0] || links.find((link) => {
        const rect = link.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0 && rect.left > innerWidth * 0.25;
      });
      return candidate?.href || '';
    }, target);

    const initialLink = await readVisibleProfileLink();
    if (initialLink) return initialLink;

    // Fast path for current desktop chat: the exact nickname and avatar share
    // one compact header wrapper. Restrict the search to that local wrapper
    // instead of scoring every styled div on the page.
    const quickTrigger = await page.evaluate((expected) => {
      document.querySelectorAll('[data-douyin-mcp-quick-profile-trigger]').forEach((node) =>
        node.removeAttribute('data-douyin-mcp-quick-profile-trigger')
      );
      const normalize = (value: string) => value.replace(/[\u200B-\u200D\u2060\uFEFF]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
      const wanted = normalize(expected);
      const selected = document.querySelector<HTMLElement>('[data-douyin-mcp-target-conversation="true"]');
      const paneLeft = selected?.getBoundingClientRect().right || innerWidth * 0.22;
      const visible = (node: HTMLElement) => {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return rect.width > 0 && rect.height > 0 && rect.left > paneLeft + 4 && rect.top < 220 &&
          style.display !== 'none' && style.visibility !== 'hidden';
      };
      const names = Array.from(document.querySelectorAll<HTMLElement>('span, p, strong, h1, h2, [aria-label]'))
        .filter(visible)
        .filter((node) => normalize(node.innerText || node.textContent || node.getAttribute('aria-label') || '') === wanted)
        .sort((a, b) => a.getBoundingClientRect().width * a.getBoundingClientRect().height - b.getBoundingClientRect().width * b.getBoundingClientRect().height);
      const name = names[0];
      if (!name) return false;
      let candidate: HTMLElement | null = name.closest<HTMLElement>('a, button, [role="button"], [tabindex]');
      for (let container: HTMLElement | null = name.parentElement, depth = 0; !candidate && container && depth < 5; depth++, container = container.parentElement) {
        const rect = container.getBoundingClientRect();
        if (rect.width > 460 || rect.height > 180) break;
        const avatar = Array.from(container.querySelectorAll<HTMLElement>('img, [class*="avatar" i], [style*="background-image"]'))
          .filter(visible)[0];
        candidate = avatar?.closest<HTMLElement>('a, button, [role="button"], [tabindex]') || avatar || null;
        if (!candidate && (container.onclick !== null || getComputedStyle(container).cursor === 'pointer')) candidate = container;
      }
      candidate ||= name;
      candidate.setAttribute('data-douyin-mcp-quick-profile-trigger', 'true');
      return true;
    }, target);

    if (quickTrigger) {
      const quick = await page.$('[data-douyin-mcp-quick-profile-trigger="true"]');
      if (quick) {
        try {
          await quick.click({ delay: 80 });
        } catch {
          await quick.evaluate((element) => (element as HTMLElement).click());
        }
        for (let pass = 0; pass < 8; pass++) {
          await this.sleep(400);
          if (/^https:\/\/(?:www\.)?douyin\.com\/user\//.test(page.url())) return page.url();
          const link = await readVisibleProfileLink();
          if (link) return link;
        }
      }
    }

    const triggerState = await page.evaluate((expected) => {
      document.querySelectorAll('[data-douyin-mcp-profile-trigger]').forEach((node) =>
        node.removeAttribute('data-douyin-mcp-profile-trigger')
      );
      const normalize = (value: string) => value
        .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
      const wanted = normalize(expected);
      const visible = (node: HTMLElement) => {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      };
      const selectedConversation = document.querySelector<HTMLElement>('[data-douyin-mcp-target-conversation="true"]');
      const paneLeft = selectedConversation?.getBoundingClientRect().right || innerWidth * 0.22;

      const headerNames = Array.from(document.querySelectorAll<HTMLElement>(
        'span, div, p, strong, h1, h2, [aria-label]'
      )).filter(visible).map((node) => {
        const rect = node.getBoundingClientRect();
        const text = normalize(node.innerText || node.textContent || node.getAttribute('aria-label') || '');
        let score = 0;
        if (text === wanted) score += 2_000;
        else if (text.startsWith(wanted) && text.length <= wanted.length + 16) score += 1_400;
        if (rect.left > paneLeft + 4) score += 900;
        if (rect.top <= 160) score += 700;
        if (rect.height <= 60 && rect.width <= 260) score += 400;
        if (rect.left > innerWidth * 0.9) score -= 2_000;
        return { node, rect, text, score };
      }).filter(({ rect, text, score }) =>
        score > 0 && text.length <= wanted.length + 16 && rect.left > paneLeft + 4 && rect.top <= 220 && rect.height <= 90
      ).sort((a, b) => b.score - a.score || a.rect.width * a.rect.height - b.rect.width * b.rect.height);
      const headerName = headerNames[0];

      const rawSet = new Set<HTMLElement>();
      document.querySelectorAll<HTMLElement>(
        'img, [data-e2e*="avatar" i], [class*="avatar" i], [aria-label*="头像"], [title*="头像"]'
      ).forEach((node) => rawSet.add(node));
      // Douyin sometimes renders this avatar as an unlabelled div with a CSS
      // background image, so also inspect the small header container around
      // the exact nickname rather than relying on avatar class names.
      if (headerName) {
        let container: HTMLElement | null = headerName.node;
        for (let depth = 0; container && depth < 6; depth++, container = container.parentElement) {
          const rect = container.getBoundingClientRect();
          if (rect.width > 520 || rect.height > 180) break;
          rawSet.add(container);
          container.querySelectorAll<HTMLElement>('*').forEach((node) => rawSet.add(node));
        }
      }
      document.querySelectorAll<HTMLElement>('div, span').forEach((node) => {
        const rect = node.getBoundingClientRect();
        if (rect.left > paneLeft + 4 && rect.top <= 220 && rect.width >= 20 && rect.width <= 100 && rect.height >= 20 && rect.height <= 100 &&
            getComputedStyle(node).backgroundImage !== 'none') rawSet.add(node);
      });
      const raw = Array.from(rawSet).filter(visible);
      const scored = raw.map((node) => {
        const rect = node.getBoundingClientRect();
        const ratio = rect.width / Math.max(rect.height, 1);
        if (rect.left <= paneLeft + 4 || rect.top > 220 || rect.width < 22 || rect.height < 22 ||
            rect.width > 130 || rect.height > 130 || ratio < 0.65 || ratio > 1.55) return null;
        const descriptor = normalize([
          node.getAttribute('alt') || '', node.getAttribute('aria-label') || '', node.getAttribute('title') || '',
          node.getAttribute('data-e2e') || '', typeof node.className === 'string' ? node.className : ''
        ].join(' '));
        const backgroundImage = getComputedStyle(node).backgroundImage;
        const besideHeaderName = Boolean(headerName &&
          rect.right <= headerName.rect.left + 18 &&
          rect.right >= headerName.rect.left - 130 &&
          Math.abs((rect.top + rect.height / 2) - (headerName.rect.top + headerName.rect.height / 2)) <= 45);
        let nearTarget = false;
        let current: HTMLElement | null = node;
        for (let depth = 0; current && depth < 6; depth++, current = current.parentElement) {
          const currentRect = current.getBoundingClientRect();
          if (currentRect.width > 620 || currentRect.height > 220 || currentRect.top > 300) break;
          const lines = (current.innerText || current.textContent || '').split(/\n+/).map(normalize).filter(Boolean);
          if (lines.some((line) => line === wanted || (line.startsWith(wanted) && line.length <= wanted.length + 16)) ||
              normalize(current.getAttribute('aria-label') || '') === wanted) {
            nearTarget = true;
            break;
          }
        }
        let clickable = node;
        current = node;
        for (let depth = 0; current && depth < 5; depth++, current = current.parentElement) {
          const currentRect = current.getBoundingClientRect();
          if (currentRect.width > 220 || currentRect.height > 160 || currentRect.top > 300) break;
          if (current.matches('a, button, [role="button"]') || getComputedStyle(current).cursor === 'pointer') {
            clickable = current;
            break;
          }
        }
        let score = 0;
        if (descriptor.includes(wanted)) score += 2_000;
        if (besideHeaderName) score += 3_000;
        if (nearTarget) score += 1_400;
        if (/(?:avatar|头像)/i.test(descriptor)) score += 700;
        if (node instanceof HTMLImageElement) score += 300;
        if (backgroundImage !== 'none') score += 450;
        if (rect.top <= 160) score += 600;
        if (rect.left > paneLeft + 4 && rect.left <= innerWidth * 0.88) score += 500;
        if (rect.left > innerWidth * 0.9) score -= 1_200;
        if (clickable !== node || getComputedStyle(node).cursor === 'pointer') score += 250;
        return {
          clickable,
          score,
          besideHeaderName,
          nearTarget,
          descriptor: descriptor.slice(0, 100),
          rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) }
        };
      }).filter((value): value is { clickable: HTMLElement; score: number; besideHeaderName: boolean; nearTarget: boolean; descriptor: string; rect: { x: number; y: number; width: number; height: number } } => Boolean(value));
      const byClickable = new Map<HTMLElement, typeof scored[number]>();
      for (const candidate of scored) {
        const current = byClickable.get(candidate.clickable);
        if (!current || candidate.score > current.score) byClickable.set(candidate.clickable, candidate);
      }
      const unique = Array.from(byClickable.values()).sort((a, b) => b.score - a.score);
      const best = unique[0];
      const second = unique[1];
      const context = {
        paneLeft: Math.round(paneLeft),
        headerName: headerName ? { text: headerName.text, rect: { x: Math.round(headerName.rect.x), y: Math.round(headerName.rect.y), width: Math.round(headerName.rect.width), height: Math.round(headerName.rect.height) } } : null
      };
      if (!best || best.score < 900 || (second && best.score === second.score && !best.besideHeaderName && !best.nearTarget)) {
        return { marked: false, matches: unique.length, context, diagnostics: unique.slice(0, 10).map(({ score, besideHeaderName, nearTarget, descriptor, rect }) => ({ score, besideHeaderName, nearTarget, descriptor, rect })) };
      }
      best.clickable.setAttribute('data-douyin-mcp-profile-trigger', 'true');
      return { marked: true, matches: unique.length, context, diagnostics: unique.slice(0, 10).map(({ score, besideHeaderName, nearTarget, descriptor, rect }) => ({ score, besideHeaderName, nearTarget, descriptor, rect })) };
    }, target);

    if (!triggerState.marked) {
      throw new Error(`A unique clickable middle-chat header avatar was not found for ${target}; diagnostics=${JSON.stringify({ context: triggerState.context, candidates: triggerState.diagnostics })}`);
    }

    const trigger = await page.$('[data-douyin-mcp-profile-trigger="true"]');
    if (!trigger) throw new Error('The marked conversation profile trigger disappeared');
    try {
      await trigger.click({ delay: 80 });
    } catch {
      await trigger.evaluate((element) => (element as HTMLElement).click());
    }

    const readOpenedProfileUrl = async () => {
      if (/^https:\/\/(?:www\.)?douyin\.com\/user\//.test(page.url())) return page.url();
      const pages = await page.browser().pages();
      const opened = pages.find((candidate) => /^https:\/\/(?:www\.)?douyin\.com\/user\//.test(candidate.url()));
      if (opened) return opened.url();
      return readVisibleProfileLink();
    };

    for (let pass = 0; pass < 10; pass++) {
      await this.sleep(400);
      const opened = await readOpenedProfileUrl();
      if (opened) return opened;
    }

    const cardEntry = await page.evaluate(() => {
      document.querySelectorAll('[data-douyin-mcp-profile-card-entry]').forEach((node) =>
        node.removeAttribute('data-douyin-mcp-profile-card-entry')
      );
      const visible = (node: HTMLElement) => {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      };
      const controls = Array.from(document.querySelectorAll<HTMLElement>('a, button, [role="button"], div, span'))
        .filter(visible)
        .filter((node) => /^(?:进入主页|查看主页|个人主页)$/i.test((node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim()));
      const leaves = controls.filter((candidate) => !controls.some((other) => other !== candidate && candidate.contains(other)));
      if (leaves.length !== 1) return { marked: false, matches: leaves.length };
      let clickable = leaves[0];
      const ancestor = clickable.closest<HTMLElement>('a, button, [role="button"]');
      if (ancestor) clickable = ancestor;
      clickable.setAttribute('data-douyin-mcp-profile-card-entry', 'true');
      return { marked: true, matches: 1 };
    });

    if (cardEntry.marked) {
      const entry = await page.$('[data-douyin-mcp-profile-card-entry="true"]');
      if (entry) {
        try {
          await entry.click({ delay: 80 });
        } catch {
          await entry.evaluate((element) => (element as HTMLElement).click());
        }
        for (let pass = 0; pass < 10; pass++) {
          await this.sleep(400);
          const opened = await readOpenedProfileUrl();
          if (opened) return opened;
        }
      }
    }

    throw new Error(`Clicking the exact conversation header for ${target} did not open a verified Douyin user profile; profile-card entries=${cardEntry.matches}`);
  }

  private async markFollowControl(page: Page): Promise<string> {
    const state = await page.evaluate(() => {
      document.querySelectorAll('[data-douyin-mcp-follow-control]').forEach((node) =>
        node.removeAttribute('data-douyin-mcp-follow-control')
      );
      const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
      const visible = (node: HTMLElement) => {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      };
      const headings = Array.from(document.querySelectorAll<HTMLElement>('h1, h2, [data-e2e*="user-title"], [class*="user-title"]'))
        .filter(visible)
        .map((node) => node.getBoundingClientRect());
      const workLefts = Array.from(document.querySelectorAll<HTMLAnchorElement>('a[href*="/video/"], a[href*="/note/"]'))
        .filter(visible)
        .map((anchor) => anchor.getBoundingClientRect().left)
        .filter((left) => left > 0);
      const gridLeft = workLefts.length ? Math.min(...workLefts) : innerWidth * 0.25;
      const safeLeft = Math.max(180, innerWidth * 0.18, gridLeft - 80);
      const privateMessageRects = Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"], a, div, span'))
        .filter(visible)
        .filter((node) => normalize(node.innerText || node.textContent || '') === '私信')
        .map((node) => node.getBoundingClientRect())
        .filter((rect) => rect.left >= safeLeft && rect.top <= 520 && rect.width >= 20 && rect.width <= 260 && rect.height >= 14 && rect.height <= 100);
      const peerDistance = (rect: DOMRect) => privateMessageRects.reduce((best, peer) => {
        const dx = Math.max(0, Math.max(peer.left - rect.right, rect.left - peer.right));
        const dy = Math.max(0, Math.max(peer.top - rect.bottom, rect.top - peer.bottom));
        return Math.min(best, Math.hypot(dx, dy));
      }, Number.POSITIVE_INFINITY);
      const raw = Array.from(document.querySelectorAll<HTMLElement>(
        'button, [role="button"], a, [data-e2e*="follow" i], [class*="follow" i], div, span'
      )).filter(visible).filter((node) => {
        const rect = node.getBoundingClientRect();
        if (rect.left < safeLeft || rect.top > 520 || rect.width < 20 || rect.width > 260 || rect.height < 14 || rect.height > 100) return false;
        if (node.closest('a[href*="/video/"], a[href*="/note/"], nav, [role="navigation"], aside, [class*="sidebar" i]')) return false;
        const enclosingLink = node.closest<HTMLAnchorElement>('a[href]');
        if (enclosingLink) {
          const linkPath = new URL(enclosingLink.href, location.origin).pathname;
          if (linkPath !== location.pathname) return false;
        }
        const labels = [node.innerText || node.textContent || '', node.getAttribute('aria-label') || '', node.getAttribute('title') || '']
          .map(normalize).filter(Boolean);
        if (!labels.some((label) => /^(?:关注|已关注|互相关注|相互关注|回关)$/.test(label))) return false;
        const semanticallyClickable = node.matches('button, [role="button"], a') ||
          Boolean(node.closest('button, [role="button"], a')) || getComputedStyle(node).cursor === 'pointer';
        const pairedWithPrivateMessage = peerDistance(rect) <= 120;
        return pairedWithPrivateMessage || semanticallyClickable || rect.left >= innerWidth * 0.6;
      });
      const leaves = raw.filter((candidate) => !raw.some((other) => other !== candidate && candidate.contains(other)));
      const scored = leaves.map((node) => {
        const rect = node.getBoundingClientRect();
        const labels = [node.innerText || node.textContent || '', node.getAttribute('aria-label') || '', node.getAttribute('title') || '']
          .map(normalize).filter(Boolean);
        const label = labels.find((value) => /^(?:关注|已关注|互相关注|相互关注|回关)$/.test(value)) || labels.join(' ');
        const descriptor = `${node.getAttribute('data-e2e') || ''} ${typeof node.className === 'string' ? node.className : ''}`;
        let clickable = node;
        let current: HTMLElement | null = node;
        for (let depth = 0; current && depth < 5; depth++, current = current.parentElement) {
          const currentRect = current.getBoundingClientRect();
          if (currentRect.width > 280 || currentRect.height > 110) break;
          if (current.matches('button, [role="button"], a') || getComputedStyle(current).cursor === 'pointer') {
            clickable = current;
            break;
          }
        }
        const privateMessageDistance = peerDistance(rect);
        const pairedWithPrivateMessage = privateMessageDistance <= 120;
        let score = 0;
        if (/^(?:关注|已关注|互相关注|相互关注|回关)$/.test(label)) score += 1_000;
        if (node.matches('button, [role="button"]') || clickable !== node) score += 500;
        if (/follow/i.test(descriptor)) score += 500;
        if (rect.top <= 360) score += 400;
        if (rect.left >= innerWidth * 0.6) score += 600;
        if (pairedWithPrivateMessage) score += 2_200;
        const nearestHeading = headings.reduce((best, heading) => {
          const dx = Math.max(0, Math.max(heading.left - rect.right, rect.left - heading.right));
          const dy = Math.max(0, Math.max(heading.top - rect.bottom, rect.top - heading.bottom));
          return Math.min(best, Math.hypot(dx, dy));
        }, Number.POSITIVE_INFINITY);
        if (nearestHeading <= 360) score += Math.max(0, 600 - Math.round(nearestHeading));
        return {
          clickable,
          label,
          score,
          pairedWithPrivateMessage,
          privateMessageDistance: Number.isFinite(privateMessageDistance) ? Math.round(privateMessageDistance) : -1,
          distance: Number.isFinite(nearestHeading) ? Math.round(nearestHeading) : -1,
          rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) }
        };
      });
      const byClickable = new Map<HTMLElement, typeof scored[number]>();
      for (const candidate of scored) {
        const current = byClickable.get(candidate.clickable);
        if (!current || candidate.score > current.score) byClickable.set(candidate.clickable, candidate);
      }
      const unique = Array.from(byClickable.values()).sort((a, b) => b.score - a.score || a.rect.y - b.rect.y);
      const best = unique[0];
      const second = unique[1];
      const privateMessageDiagnostics = privateMessageRects.slice(0, 10).map((rect) => ({
        x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height)
      }));
      if (!best || best.score < 2_000 || (second && best.score === second.score && !best.pairedWithPrivateMessage)) {
        return { marked: false, safeLeft: Math.round(safeLeft), privateMessageDiagnostics, diagnostics: unique.slice(0, 10).map(({ label, score, pairedWithPrivateMessage, privateMessageDistance, distance, rect }) => ({ label, score, pairedWithPrivateMessage, privateMessageDistance, distance, rect })) };
      }
      best.clickable.setAttribute('data-douyin-mcp-follow-control', 'true');
      return { marked: true, safeLeft: Math.round(safeLeft), privateMessageDiagnostics, diagnostics: unique.slice(0, 10).map(({ label, score, pairedWithPrivateMessage, privateMessageDistance, distance, rect }) => ({ label, score, pairedWithPrivateMessage, privateMessageDistance, distance, rect })) };
    });
    if (!state.marked) {
      throw new Error(`A unique profile-header follow control was not found; diagnostics=${JSON.stringify({ safeLeft: state.safeLeft, privateMessage: state.privateMessageDiagnostics, candidates: state.diagnostics })}`);
    }
    return '[data-douyin-mcp-follow-control="true"]';
  }

  private async readFollowState(page: Page, selector: string): Promise<boolean | null> {
    return page.$eval(selector, (element) => {
      const node = element as HTMLElement;
      const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
      const labels = [node.innerText || node.textContent || '', node.getAttribute('aria-label') || '', node.getAttribute('title') || '']
        .map(normalize).filter(Boolean);
      const label = labels.find((value) => /^(?:关注|已关注|互相关注|相互关注|回关)$/.test(value)) || labels.join(' ');
      if (/^(?:已关注|互相关注|相互关注)$/.test(label)) return true;
      if (/^(?:关注|回关)$/.test(label)) return false;
      const pressed = node.getAttribute('aria-pressed');
      if (pressed === 'true') return true;
      if (pressed === 'false') return false;
      return null;
    });
  }

  private async describeFollowControl(page: Page, selector: string) {
    return page.$eval(selector, (element) => {
      const node = element as HTMLElement;
      const rect = node.getBoundingClientRect();
      return {
        text: (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim(),
        ariaLabel: node.getAttribute('aria-label') || '',
        title: node.getAttribute('title') || '',
        ariaPressed: node.getAttribute('aria-pressed'),
        className: typeof node.className === 'string' ? node.className.slice(0, 160) : '',
        rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) }
      };
    });
  }

  private async clickUnfollowConfirmation(page: Page): Promise<boolean> {
    const state = await page.evaluate(() => {
      document.querySelectorAll('[data-douyin-mcp-unfollow-confirm]').forEach((node) =>
        node.removeAttribute('data-douyin-mcp-unfollow-confirm')
      );
      const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
      const visible = (node: HTMLElement) => {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      };
      const raw = Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"], div, span'))
        .filter(visible)
        .filter((node) => normalize(node.innerText || node.textContent || '') === '取消关注');
      const leaves = raw.filter((candidate) => !raw.some((other) => other !== candidate && candidate.contains(other)));
      const clickables = new Set<HTMLElement>();
      for (const leaf of leaves) {
        const clickable = leaf.closest<HTMLElement>('button, [role="button"]') || leaf;
        const rect = clickable.getBoundingClientRect();
        if (rect.width >= 40 && rect.width <= 360 && rect.height >= 24 && rect.height <= 140) clickables.add(clickable);
      }
      if (clickables.size !== 1) return { marked: false, matches: clickables.size };
      const target = Array.from(clickables)[0];
      target.setAttribute('data-douyin-mcp-unfollow-confirm', 'true');
      return { marked: true, matches: 1 };
    });
    if (!state.marked) return false;
    const control = await page.$('[data-douyin-mcp-unfollow-confirm="true"]');
    if (!control) return false;
    await control.click({ delay: 100 });
    return true;
  }

  private async markLikeControl(page: Page): Promise<string> {
    const rawSelector = [
      '[data-e2e="video-player-digg"]', '[data-e2e="note-digg"]',
      '[data-e2e*="digg"]', '[aria-label*="点赞"]', '[title*="点赞"]'
    ].join(',');
    await page.waitForSelector(rawSelector, { timeout: 8_000 });
    const marked = await page.evaluate((selector) => {
      document.querySelectorAll('[data-douyin-mcp-like-control]').forEach((node) => node.removeAttribute('data-douyin-mcp-like-control'));
      const visible = (node: Element) => {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      };
      let candidates = Array.from(document.querySelectorAll(selector)).filter(visible);
      if (candidates.length === 0) {
        const clickable = Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"], [tabindex], div, span'))
          .filter((node) => {
            if (!visible(node)) return false;
            const text = (node.innerText || node.textContent || '').replace(/\s+/g, '').trim();
            const style = getComputedStyle(node);
            return /^(?:\d+(?:\.\d+)?(?:万|w)?|点赞)$/.test(text) &&
              (style.cursor === 'pointer' || Boolean(node.closest('button, [role="button"], [tabindex]')));
          });
        const leaves = clickable.filter((candidate) =>
          !clickable.some((other) => other !== candidate && candidate.contains(other))
        );
        const grouped = leaves.filter((candidate) => {
          const group = candidate.parentElement?.parentElement || candidate.parentElement;
          if (!group) return false;
          return leaves.filter((other) => group.contains(other)).length >= 3;
        });
        candidates = grouped.length ? [grouped[0]] : leaves.slice(0, 1);
      }
      const score = (node: Element) => {
        const rect = node.getBoundingClientRect();
        const e2e = node.getAttribute('data-e2e') || '';
        const label = `${node.getAttribute('aria-label') || ''} ${node.getAttribute('title') || ''}`;
        let value = 0;
        if (e2e === 'video-player-digg' || e2e === 'note-digg') value += 1_000;
        else if (/digg/i.test(e2e)) value += 400;
        if (/点赞/.test(label)) value += 250;
        if (rect.top >= 0 && rect.bottom <= innerHeight) value += 100;
        if (rect.left >= innerWidth * 0.45) value += 40;
        if (node.closest('[class*="recommend"], [class*="related"], [data-e2e*="recommend"]')) value -= 500;
        return value;
      };
      candidates.sort((a, b) => score(b) - score(a));
      for (const candidate of candidates) {
        // Keep the exact data-e2e node when possible. A broad closest() can
        // accidentally select a carousel/card wrapper instead of its digg icon.
        let fallbackControl: HTMLElement | null = candidate instanceof HTMLElement ? candidate : candidate.parentElement;
        if (fallbackControl && !fallbackControl.closest('button, [role="button"], [tabindex]')) {
          // The current Douyin detail page exposes the count as a leaf span
          // (for example "139") and puts the click handler on an unlabelled
          // div above it. Walk only the local action-control ancestry so we do
          // not accidentally mark the whole player/card.
          let current: HTMLElement | null = fallbackControl.parentElement;
          for (let depth = 0; current && depth < 5; depth++, current = current.parentElement) {
            const currentStyle = getComputedStyle(current);
            const currentRect = current.getBoundingClientRect();
            const containsFewNodes = current.querySelectorAll('*').length <= 16;
            const containsIcon = Boolean(current.querySelector('svg, [class*="icon"], [class*="Icon"]'));
            const isSmallActionControl = currentRect.width <= 120 && currentRect.height <= 140;
            const hasExplicitClickSignal = currentStyle.cursor === 'pointer' || current.onclick !== null;
            if (isSmallActionControl && (hasExplicitClickSignal || (containsFewNodes && containsIcon))) {
              fallbackControl = current;
              break;
            }
          }
        }
        const control = candidate instanceof HTMLElement && candidate.hasAttribute('data-e2e')
          ? candidate
          : candidate.closest<HTMLElement>('button, [role="button"], [tabindex]') || fallbackControl;
        if (!control || !visible(control)) continue;
        control.setAttribute('data-douyin-mcp-like-control', 'true');
        return true;
      }
      return false;
    }, rawSelector);
    if (!marked) {
      const diagnostics = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLElement>('button, [role="button"], [tabindex], [data-e2e]'))
        .filter((node) => {
          const rect = node.getBoundingClientRect();
          const style = getComputedStyle(node);
          return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
        })
        .slice(0, 24)
        .map((node) => ({
          tag: node.tagName.toLowerCase(),
          text: (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 60),
          aria: node.getAttribute('aria-label') || '',
          e2e: node.getAttribute('data-e2e') || '',
          role: node.getAttribute('role') || ''
        })));
      throw new Error(`A visible clickable like control was not found. Visible controls: ${JSON.stringify(diagnostics)}`);
    }
    return '[data-douyin-mcp-like-control="true"]';
  }

  private async readLikeState(page: Page, selector: string): Promise<boolean | null> {
    return page.$eval(selector, (element) => {
      const nodes = [element, ...Array.from(element.querySelectorAll('*'))];
      const attr = (name: string) => nodes.map((node) => node.getAttribute(name) || '').join(' ').toLowerCase();
      const state = `${attr('data-e2e-state')} ${attr('data-state')} ${attr('class')} ${attr('aria-label')} ${attr('title')}`;
      const pressed = nodes.map((node) => node.getAttribute('aria-pressed')).find((value) => value !== null);
      if (pressed === 'true') return true;
      if (pressed === 'false') return false;
      if (/(?:no[-_ ]?digg|unliked|未点赞|取消点赞)/.test(state)) return false;
      if (/(?:digged|liked|is-active|active|已点赞)/.test(state)) return true;
      const colors = nodes.flatMap((node) => [getComputedStyle(node).color, getComputedStyle(node).fill]);
      const rgb = colors.map((color) => color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/))
        .filter((match): match is RegExpMatchArray => Boolean(match));
      if (rgb.some((match) => Number(match[1]) > 180 && Number(match[2]) < 130 && Number(match[3]) < 150)) return true;
      if (rgb.some((match) => {
        const [r, g, b] = [Number(match[1]), Number(match[2]), Number(match[3])];
        return Math.max(r, g, b) - Math.min(r, g, b) < 35;
      })) return false;
      return null;
    });
  }

  private async readInteractionLoginBarrier(page: Page): Promise<string | null> {
    return page.evaluate(() => {
      const visible = (node: Element) => {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      };
      const nodes = Array.from(document.querySelectorAll<HTMLElement>(
        '[role="dialog"], [class*="login"], [class*="Login"], [class*="passport"], [class*="Passport"]'
      )).filter(visible);
      const text = nodes.map((node) => (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim())
        .find((value) => /扫码登录|验证码登录|密码登录|登录后(?:即可|才能)|请先登录/.test(value));
      return text ? text.slice(0, 120) : null;
    });
  }

  private async describeLikeControl(page: Page, selector: string) {
    return page.$eval(selector, (element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return {
        tag: element.tagName.toLowerCase(),
        e2e: element.getAttribute('data-e2e') || '',
        aria: element.getAttribute('aria-label') || '',
        title: element.getAttribute('title') || '',
        className: typeof element.className === 'string' ? element.className.slice(0, 240) : '',
        text: (element.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80),
        rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
        pointerEvents: style.pointerEvents,
        color: style.color,
        fill: style.fill
        ,ancestors: Array.from({ length: 5 }, (_, index) => {
          let node: HTMLElement | null = element instanceof HTMLElement ? element : element.parentElement;
          for (let depth = 0; depth <= index && node; depth++) node = node.parentElement;
          if (!node) return null;
          const nodeRect = node.getBoundingClientRect();
          return {
            tag: node.tagName.toLowerCase(),
            className: typeof node.className === 'string' ? node.className.slice(0, 120) : '',
            childCount: node.querySelectorAll('*').length,
            hasSvg: Boolean(node.querySelector('svg')),
            rect: { width: Math.round(nodeRect.width), height: Math.round(nodeRect.height) },
            cursor: getComputedStyle(node).cursor
          };
        }).filter(Boolean)
      };
    });
  }

  private async markFavoriteControl(page: Page): Promise<string> {
    const marked = await page.evaluate(() => {
      document.querySelectorAll('[data-douyin-mcp-favorite-control]').forEach((node) => node.removeAttribute('data-douyin-mcp-favorite-control'));
      const visible = (node: HTMLElement) => {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return rect.width >= 18 && rect.height >= 18 && rect.bottom > 0 && rect.top < innerHeight &&
          style.display !== 'none' && style.visibility !== 'hidden' && style.pointerEvents !== 'none';
      };
      const raw = Array.from(document.querySelectorAll<HTMLElement>([
        '[data-e2e*="collect" i]', '[data-e2e*="favorite" i]',
        '[aria-label*="收藏"]', '[title*="收藏"]',
        '[class*="collect" i]', '[class*="favorite" i]', '[class*="star" i]', '[class*="fav" i]',
        'button', '[role="button"]', '[tabindex]', 'div', 'span'
      ].join(','))).filter((node, index, nodes) => nodes.indexOf(node) === index && visible(node));
      const scored = raw.map((node) => {
        const rect = node.getBoundingClientRect();
        if (rect.width > 150 || rect.height > 150) return null;
        const text = (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim();
        const e2e = node.getAttribute('data-e2e') || '';
        const aria = node.getAttribute('aria-label') || '';
        const title = node.getAttribute('title') || '';
        const descendants = Array.from(node.querySelectorAll<HTMLElement>('[data-e2e], [aria-label], [title], [class]'))
          .slice(0, 12)
          .map((child) => `${child.getAttribute('data-e2e') || ''} ${child.getAttribute('aria-label') || ''} ${child.getAttribute('title') || ''} ${typeof child.className === 'string' ? child.className : ''}`)
          .join(' ');
        const descriptor = `${text} ${e2e} ${aria} ${title} ${typeof node.className === 'string' ? node.className : ''} ${descendants}`;
        if (!/(?:收藏|取消收藏|collect|favorite)/i.test(descriptor)) return null;
        let score = 0;
        if (/^(?:video-player-|note-)?(?:collect|favorite)$/i.test(e2e)) score += 1_500;
        else if (/(?:collect|favorite)/i.test(e2e)) score += 900;
        if (/(?:收藏|取消收藏)/.test(`${aria} ${title}`)) score += 700;
        if (/^(?:收藏|取消收藏)(?:\s*[\d.]+(?:万|w)?)?$/i.test(text)) score += 500;
        if (node.matches('button, [role="button"], [tabindex]')) score += 200;
        if (node.querySelector('svg, img')) score += 120;
        if (rect.left > innerWidth * 0.65) score += 120;
        if (node.closest('[class*="recommend"], [class*="related"], [data-e2e*="recommend"]')) score -= 600;
        return { node, score, area: rect.width * rect.height };
      }).filter((value): value is { node: HTMLElement; score: number; area: number } => Boolean(value));
      scored.sort((a, b) => b.score - a.score || a.area - b.area);
      let bestNode = scored[0]?.score >= 500 ? scored[0].node : undefined;

      // New Douyin builds sometimes ship the star without any semantic label.
      // In that case infer only from a compact horizontal action rail: like,
      // comment, favorite, share. Requiring four aligned SVG controls avoids
      // guessing among navigation or profile buttons.
      if (!bestNode) {
        const controls = raw
          .map((node) => node.closest<HTMLElement>('button, [role="button"], [tabindex]') || node)
          .filter((node, index, nodes) => nodes.indexOf(node) === index && visible(node) && Boolean(node.querySelector('svg')))
          .filter((node) => {
            const rect = node.getBoundingClientRect();
            const descriptor = `${node.innerText || ''} ${node.getAttribute('aria-label') || ''} ${node.getAttribute('title') || ''}`;
            return rect.width >= 18 && rect.width <= 120 && rect.height >= 18 && rect.height <= 120 &&
              rect.top > innerHeight * 0.35 && rect.bottom < innerHeight * 0.95 &&
              !/(?:返回|关闭|搜索|更多|关注|头像|播放|暂停)/.test(descriptor);
          });
        const rows = new Map<number, HTMLElement[]>();
        for (const control of controls) {
          const rect = control.getBoundingClientRect();
          const key = Math.round((rect.top + rect.height / 2) / 24);
          rows.set(key, [...(rows.get(key) || []), control]);
        }
        const row = Array.from(rows.values())
          .map((nodes) => nodes.sort((a, b) => a.getBoundingClientRect().left - b.getBoundingClientRect().left))
          .filter((nodes) => nodes.length >= 4 && nodes[nodes.length - 1].getBoundingClientRect().right - nodes[0].getBoundingClientRect().left >= 180)
          .sort((a, b) => b.length - a.length)[0];
        if (row) bestNode = row[row.length - 2];
      }
      if (!bestNode) return false;
      let control = bestNode.closest<HTMLElement>('button, [role="button"], [tabindex]') || bestNode;
      if (!visible(control)) control = bestNode;
      control.setAttribute('data-douyin-mcp-favorite-control', 'true');
      return true;
    });
    if (!marked) throw new Error('A visible clickable favorite control was not found');
    return '[data-douyin-mcp-favorite-control="true"]';
  }

  private async readFavoriteState(page: Page, selector: string): Promise<boolean | null> {
    return page.$eval(selector, (element) => {
      const nodes = [element, ...Array.from(element.querySelectorAll('*'))];
      const values = (name: string) => nodes.map((node) => node.getAttribute(name) || '').join(' ').toLowerCase();
      const descriptor = `${values('data-e2e-state')} ${values('data-state')} ${values('class')} ${values('aria-label')} ${values('title')}`;
      const pressed = nodes.map((node) => node.getAttribute('aria-pressed')).find((value) => value !== null);
      if (pressed === 'true') return true;
      if (pressed === 'false') return false;
      if (/(?:unfavorite|uncollected|not[-_ ]?collect|未收藏|收藏)/.test(descriptor) && !/(?:取消收藏|已收藏|favorited|collected|is-active)/.test(descriptor)) return false;
      if (/(?:取消收藏|已收藏|favorited|collected|is-active|active)/.test(descriptor)) return true;
      const colors = nodes.flatMap((node) => [getComputedStyle(node).color, getComputedStyle(node).fill]);
      const rgb = colors.map((color) => color.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/)).filter((match): match is RegExpMatchArray => Boolean(match));
      if (rgb.some((match) => Number(match[1]) > 180 && Number(match[2]) > 130 && Number(match[3]) < 120)) return true;
      if (rgb.some((match) => {
        const [r, g, b] = [Number(match[1]), Number(match[2]), Number(match[3])];
        return Math.max(r, g, b) - Math.min(r, g, b) < 35;
      })) return false;
      return null;
    });
  }

  private async describeFavoriteControl(page: Page, selector: string) {
    return page.$eval(selector, (element) => {
      const rect = element.getBoundingClientRect();
      return {
        tag: element.tagName.toLowerCase(),
        e2e: element.getAttribute('data-e2e') || '',
        aria: element.getAttribute('aria-label') || '',
        title: element.getAttribute('title') || '',
        className: typeof element.className === 'string' ? element.className.slice(0, 240) : '',
        text: (element.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 80),
        rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) }
      };
    });
  }

  private async setEditorText(page: Page, editor: ElementHandle<Element>, text: string) {
    await editor.click();
    await editor.evaluate((element) => (element as HTMLElement).focus());

    // Use the browser's native editing path so Editor-kit updates its internal
    // draft model. Direct DOM/execCommand writes can leave hidden draft copies
    // behind, which later get concatenated when Enter sends the message.
    await page.keyboard.down('Meta');
    await page.keyboard.press('A');
    await page.keyboard.up('Meta');
    await page.keyboard.press('Backspace');
    await this.sleep(200);
    await page.keyboard.sendCharacter(text);
    await this.sleep(300);
  }

  private async readCommentSubmissionState(page: Page, expected: string) {
    return page.evaluate((expectedText) => {
      const normalize = (value: string) => value.replace(/\s+/g, ' ').trim();
      const editor = document.querySelector<HTMLElement>('[data-douyin-mcp-comment-editor="true"]');
      const editorText = editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement
        ? editor.value
        : editor?.innerText || editor?.textContent || '';
      const editorCleared = !normalize(editorText).includes(normalize(expectedText));
      const commentNodes = Array.from(document.querySelectorAll<HTMLElement>(
        '[data-e2e="comment-item"], [class*="comment-item"], [class*="commentItem"]'
      ));
      const commentVisible = commentNodes.some((node) => normalize(node.innerText || node.textContent || '').includes(normalize(expectedText)));
      return { editorCleared, commentVisible };
    }, expected);
  }

  private async readVisibleCommentChallenge(page: Page): Promise<string | null> {
    return page.evaluate(() => {
      const visible = (node: HTMLElement) => {
        const rect = node.getBoundingClientRect();
        const style = getComputedStyle(node);
        return rect.width > 0 && rect.height > 0 && style.display !== 'none' && style.visibility !== 'hidden';
      };
      const frames = Array.from(document.querySelectorAll<HTMLIFrameElement>(
        'iframe[src*="captcha" i], iframe[src*="verify" i], iframe[title*="验证"]'
      )).filter((node) => visible(node));
      if (frames.length > 0) return 'verification iframe';

      const pattern = /(?:滑动.{0,12}验证|拖动.{0,12}滑块|完成.{0,12}拼图|请完成.{0,12}验证|安全验证|人机验证|验证码)/;
      const nodes = Array.from(document.querySelectorAll<HTMLElement>('div, span, p, h1, h2, h3, button'))
        .filter((node) => visible(node))
        .map((node) => (node.innerText || node.textContent || '').replace(/\s+/g, ' ').trim())
        .filter((value) => value.length > 0 && value.length <= 120 && pattern.test(value) && !/(?:验证码登录|获取验证码)/.test(value));
      return nodes[0] || null;
    });
  }

  private async launchBrowser(headless: boolean): Promise<Browser> {
    await fs.mkdir(path.dirname(this.cookiesPath), { recursive: true });
    let lastError: unknown;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        return await puppeteer.launch({
          headless,
          slowMo: headless ? 0 : 50,
          userDataDir: this.userDataDir,
          defaultViewport: headless ? { width: 1400, height: 900 } : null,
          ignoreDefaultArgs: ['--enable-automation'],
          args: [
            '--window-size=1400,900',
            '--no-sandbox',
            '--disable-setuid-sandbox',
            '--disable-blink-features=AutomationControlled',
            '--disable-notifications'
          ]
        });
      } catch (error) {
        lastError = error;
        if (attempt < 2) await this.sleep(800);
      }
    }
    throw lastError instanceof Error ? lastError : new Error('Douyin browser could not be started');
  }

  private sleep(ms: number) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }
}

export function normalizeWorkUrl(work: string): string {
  const value = work.trim();
  if (/^\d{10,25}$/.test(value)) return `https://www.douyin.com/video/${value}`;

  const extracted = /^https?:\/\//i.test(value) ? value : extractDouyinUrl(value);
  if (!extracted) throw new Error('Work must be a Douyin video/note URL, share text, or numeric work ID');
  let parsed: URL;
  try {
    parsed = new URL(extracted);
  } catch {
    throw new Error('Work must be a Douyin video/note URL, share text, or numeric work ID');
  }
  if (!['www.douyin.com', 'douyin.com', 'v.douyin.com'].includes(parsed.hostname)) {
    throw new Error('Only douyin.com work URLs are allowed');
  }
  if (parsed.hostname === 'v.douyin.com') {
    parsed.search = '';
    parsed.hash = '';
    return parsed.toString();
  }
  if (!/^\/(video|note)\/[A-Za-z0-9_-]+/.test(parsed.pathname)) {
    throw new Error('URL must point to a Douyin video or note');
  }
  parsed.search = '';
  parsed.hash = '';
  return parsed.toString();
}

export function extractDouyinUrl(value: string): string | undefined {
  return value.match(/https?:\/\/(?:www\.)?(?:v\.)?douyin\.com\/[^\s]+/i)?.[0]
    .replace(/[，。；;：:！!？?）)】\]}>'"]+$/g, '');
}

export function normalizePrivateMessageRecipient(username: string): string {
  const value = username.replace(/\s+/g, ' ').trim();
  if (!value) throw new Error('Private-message recipient cannot be empty');
  if (value.length > 100) throw new Error('Private-message recipient is too long');
  return value;
}

export function validatePrivateMessageText(text: string): string {
  const value = text.trim();
  if (!value) throw new Error('Private-message text cannot be empty');
  if (value.length > 500) throw new Error('Private-message text is too long (maximum 500 characters)');
  return value;
}
