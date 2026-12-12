import { describe, expect, it } from 'vitest';
import {
  classifyPrivateMessageVerification,
  dedupeCommentTexts,
  recoverSharedWorkAuthor,
  extractDouyinUrl,
  extractSharedCommentText,
  extractSharedWorkUrlHint,
  normalizePrivateMessageRecipient,
  normalizeWorkUrl,
  validateProfileWorkIndex,
  validateRecommendationBrowse,
  validateCommentSelection,
  validateSharedWorkSelection,
  validatePrivateMessageText
} from '../douyin-interactions.js';

describe('comment DOM normalization', () => {
  it('keeps one complete comment and removes nested author/action fragments', () => {
    expect(dedupeCommentTexts([
      'Arthur 此人很会剪辑 4天前 广西 回复 分享 3.2万',
      'Arthur',
      '回复 分享 3.2万',
      '另一位用户 好可爱 2天前 回复'
    ])).toEqual([
      'Arthur 此人很会剪辑 4天前 广西 回复 分享 3.2万',
      '另一位用户 好可爱 2天前 回复'
    ]);
  });

  it('deduplicates exact repeated comment nodes', () => {
    expect(dedupeCommentTexts(['同一条评论', ' 同一条评论 ', '第二条评论'])).toEqual(['同一条评论', '第二条评论']);
  });
});

describe('shared work author recovery', () => {
  it('rejects navigation noise and recovers the publisher from metadata description', () => {
    expect(recoverSharedWorkAuthor(
      '我的',
      '我爱上一张脸 失去所有底线 #小猫 - 我的小猫很可爱＞𐋣＜于20261128发布在抖音'
    )).toBe('我的小猫很可爱＞𐋣＜');
  });

  it('keeps a real visible author unchanged', () => {
    expect(recoverSharedWorkAuthor('思绪TvT', 'anything')).toBe('思绪TvT');
  });
});

describe('private-message delivery verification', () => {
  it('requires a newly visible exact message instead of trusting an old duplicate', () => {
    expect(classifyPrivateMessageVerification(2, 3, true)).toBe('verified');
    expect(classifyPrivateMessageVerification(2, 2, true)).toBe('uncertain');
  });

  it('allows one safe retry only while the draft remains and no new message appears', () => {
    expect(classifyPrivateMessageVerification(0, 0, false)).toBe('not-sent');
    expect(classifyPrivateMessageVerification(0, 0, true)).toBe('uncertain');
  });
});

describe('normalizeWorkUrl', () => {
  it('converts a numeric work id to a video URL', () => {
    expect(normalizeWorkUrl('7612631899479648866')).toBe(
      'https://www.douyin.com/video/7612631899479648866'
    );
  });

  it('keeps video and note URLs while removing query and hash', () => {
    expect(normalizeWorkUrl('https://www.douyin.com/note/abc_123?foo=bar#x')).toBe(
      'https://www.douyin.com/note/abc_123'
    );
  });

  it('accepts a v.douyin.com share link for browser resolution', () => {
    expect(normalizeWorkUrl('https://v.douyin.com/oGwxc2mrhyo/')).toBe(
      'https://v.douyin.com/oGwxc2mrhyo/'
    );
  });

  it('extracts a short link from full Douyin share text', () => {
    expect(normalizeWorkUrl('6.43 复制打开抖音，看看作品 https://v.douyin.com/oGwxc2mrhyo/ :6pm')).toBe(
      'https://v.douyin.com/oGwxc2mrhyo/'
    );
  });

  it('rejects non-Douyin hosts', () => {
    expect(() => normalizeWorkUrl('https://example.com/video/7612631899479648866')).toThrow(
      'Only douyin.com work URLs are allowed'
    );
  });

  it('rejects unrelated Douyin paths', () => {
    expect(() => normalizeWorkUrl('https://www.douyin.com/user/example')).toThrow(
      'URL must point to a Douyin video or note'
    );
  });
});

describe('extractDouyinUrl', () => {
  it('removes Chinese sentence punctuation after a URL', () => {
    expect(extractDouyinUrl('主页在 https://www.douyin.com/user/example。')).toBe(
      'https://www.douyin.com/user/example'
    );
  });

  it('returns undefined when no Douyin URL exists', () => {
    expect(extractDouyinUrl('没有链接')).toBeUndefined();
  });
});

describe('private-message validation', () => {
  it('normalizes an exact visible recipient name', () => {
    expect(normalizePrivateMessageRecipient('  猫语蜜桃   Peachiest ')).toBe('猫语蜜桃 Peachiest');
  });

  it('rejects empty recipients and messages', () => {
    expect(() => normalizePrivateMessageRecipient('   ')).toThrow('recipient cannot be empty');
    expect(() => validatePrivateMessageText('\n\t')).toThrow('text cannot be empty');
  });

  it('trims but otherwise preserves exact message text', () => {
    expect(validatePrivateMessageText('  晚安。  ')).toBe('晚安。');
  });

  it('rejects messages longer than 500 characters', () => {
    expect(() => validatePrivateMessageText('a'.repeat(501))).toThrow('maximum 500 characters');
  });
});

describe('profile work selection', () => {
  it('accepts 1-based work positions', () => {
    expect(validateProfileWorkIndex(1)).toBe(1);
    expect(validateProfileWorkIndex(50)).toBe(50);
  });

  it('rejects zero, fractions, and out-of-range positions', () => {
    expect(() => validateProfileWorkIndex(0)).toThrow('workIndex');
    expect(() => validateProfileWorkIndex(1.5)).toThrow('workIndex');
    expect(() => validateProfileWorkIndex(51)).toThrow('workIndex');
  });
});

describe('recommendation browsing limits', () => {
  it('accepts a bounded human-paced browse request', () => {
    expect(validateRecommendationBrowse(5, 3)).toEqual({ count: 5, dwellSeconds: 3 });
  });

  it('rejects invalid counts, delays, and timeout-prone combinations', () => {
    expect(() => validateRecommendationBrowse(0, 3)).toThrow('count');
    expect(() => validateRecommendationBrowse(5, 0.5)).toThrow('dwellSeconds');
    expect(() => validateRecommendationBrowse(10, 5)).toThrow('40 seconds');
  });
});

describe('shared conversation work selection', () => {
  it('keeps sent and received selections explicitly separate', () => {
    expect(validateSharedWorkSelection('received', 1)).toEqual({ direction: 'received', workIndex: 1 });
    expect(validateSharedWorkSelection('sent', 3)).toEqual({ direction: 'sent', workIndex: 3 });
  });

  it('rejects ambiguous directions and invalid positions', () => {
    expect(() => validateSharedWorkSelection('any', 1)).toThrow('direction');
    expect(() => validateSharedWorkSelection('received', 0)).toThrow('workIndex');
    expect(() => validateSharedWorkSelection('sent', 1.5)).toThrow('workIndex');
  });
});

describe('shared conversation work URL recovery', () => {
  it('recovers canonical work links from encoded request URLs', () => {
    expect(extractSharedWorkUrlHint(
      'https://www.douyin.com/aweme/v1/web/aweme/detail/?target=https%3A%2F%2Fwww.douyin.com%2Fnote%2F7612631899479648866%3Ffoo%3D1'
    )).toBe('https://www.douyin.com/note/7612631899479648866');
  });

  it('recovers an aweme id from framework or request data', () => {
    expect(extractSharedWorkUrlHint(
      'https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=7612631899479648866'
    )).toBe('https://www.douyin.com/video/7612631899479648866');
    expect(extractSharedWorkUrlHint('{"groupId":"7612631899479648866"}')).toBe(
      'https://www.douyin.com/video/7612631899479648866'
    );
    expect(extractSharedWorkUrlHint('{"awemeId":"7612631899479648866"}')).toBe(
      'https://www.douyin.com/video/7612631899479648866'
    );
    expect(extractSharedWorkUrlHint('{"noteId":"7612631899479648866"}')).toBe(
      'https://www.douyin.com/note/7612631899479648866'
    );
  });

  it('ignores unrelated numeric ids', () => {
    expect(extractSharedWorkUrlHint('user_id=7612631899479648866')).toBeUndefined();
  });

  it('does not mistake CDN media paths for Douyin work URLs', () => {
    expect(extractSharedWorkUrlHint('https://www.douyin.com/video/tos')).toBeUndefined();
    expect(extractSharedWorkUrlHint('https://v3-web.douyinvod.com/video/tos/cn/tos-cn-ve-15/cover.jpeg')).toBeUndefined();
  });
});

describe('comment sharing selection', () => {
  it('accepts a 1-based index or identifying comment text', () => {
    expect(validateCommentSelection(3)).toEqual({ commentIndex: 3, commentText: undefined });
    expect(validateCommentSelection(undefined, '  好可爱   啊  ')).toEqual({
      commentIndex: undefined,
      commentText: '好可爱 啊'
    });
  });

  it('rejects a missing selector and invalid indices', () => {
    expect(() => validateCommentSelection()).toThrow('commentIndex or commentText');
    expect(() => validateCommentSelection(0)).toThrow('commentIndex');
    expect(() => validateCommentSelection(1.5)).toThrow('commentIndex');
  });
});

describe('shared comment text recovery', () => {
  it('extracts the comment portion from a native shared-comment label', () => {
    expect(extractSharedCommentText('分享了一条评论：“这套好适合你” 来自 视频')).toBe('这套好适合你');
  });

  it('returns undefined for an ordinary shared-work card', () => {
    expect(extractSharedCommentText('作者名 作品标题 点赞 123')).toBeUndefined();
  });
});
