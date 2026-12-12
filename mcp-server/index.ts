#!/usr/bin/env node
import { randomUUID } from 'node:crypto';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { createMcpExpressApp } from '@modelcontextprotocol/sdk/server/express.js';
import {
  CallToolRequestSchema,
  isInitializeRequest,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import type { Request, Response, NextFunction } from 'express';
import { DouyinUploader } from './douyin-uploader.js';
import { DeliveryError, DouyinInteractions } from './douyin-interactions.js';
import { oauthChallengeHeader, registerOAuthRoutes } from './oauth.js';
import { z } from 'zod';

// 参数验证模式
const LoginArgsSchema = z.object({
  headless: z.boolean().optional().default(false).describe('Run browser in headless mode'),
  timeout: z.number().optional().default(180000).describe('Login timeout in milliseconds')
});

const UploadVideoArgsSchema = z.object({
  videoPath: z.string().describe('Path to the video file to upload'),
  title: z.string().describe('Title of the video'),
  description: z.string().optional().describe('Description of the video'),
  tags: z.array(z.string()).optional().describe('Tags for the video'),
  headless: z.boolean().optional().default(false).describe('Run browser in headless mode'),
  autoPublish: z.boolean().optional().default(false).describe('Explicitly publish the video; defaults to saving a draft')
});

const CheckLoginArgsSchema = z.object({
  headless: z.boolean().optional().default(true).describe('Run browser in headless mode')
});

const SearchWorksArgsSchema = z.object({
  keyword: z.string().min(1).max(100),
  limit: z.number().int().min(1).max(20).optional().default(10),
  headless: z.boolean().optional().default(true)
});

const BrowseRecommendedFeedArgsSchema = z.object({
  count: z.number().int().min(1).max(10).optional().default(5),
  dwellSeconds: z.number().min(1).max(8).optional().default(3),
  headless: z.boolean().optional().default(false),
  captureFrames: z.boolean().optional().default(true)
}).refine((value) => value.count * value.dwellSeconds <= 40, {
  message: 'count × dwellSeconds must not exceed 40 seconds'
}).refine((value) => !value.captureFrames || value.count <= 5, {
  message: 'count must not exceed 5 when captureFrames is enabled'
});

const ListCommentsArgsSchema = z.object({
  work: z.string().min(1).describe('Douyin video/note URL or numeric work ID'),
  limit: z.number().int().min(1).max(100).optional().default(20),
  headless: z.boolean().optional().default(true)
});

const SetLikeArgsSchema = z.object({
  work: z.string().min(1).describe('Douyin video/note URL or numeric work ID'),
  state: z.enum(['liked', 'unliked']).describe('Desired final like state'),
  confirm: z.literal(true).describe('Must be true after the user confirms this write action'),
  headless: z.boolean().optional().default(true)
});

const SetFavoriteArgsSchema = z.object({
  work: z.string().min(1).describe('Douyin video/note URL or numeric work ID'),
  state: z.enum(['favorited', 'unfavorited']).describe('Desired final favorite state'),
  confirm: z.literal(true).describe('Must be true after the user confirms this write action'),
  headless: z.boolean().optional().default(true)
});

const PublishCommentArgsSchema = z.object({
  work: z.string().min(1).describe('Douyin video/note URL or numeric work ID'),
  text: z.string().min(1).max(500),
  confirm: z.literal(true).describe('Must be true after the user confirms the exact comment text'),
  headless: z.boolean().optional().default(true)
});

const ListOwnWorksArgsSchema = z.object({
  headless: z.boolean().optional().default(true)
});

const ReplyOwnCommentArgsSchema = z.object({
  workTitle: z.string().min(1).max(100),
  username: z.string().min(1).max(100),
  commentText: z.string().max(500).optional(),
  replyText: z.string().min(1).max(500),
  confirm: z.literal(true).describe('Must be true after the user confirms the exact reply text'),
  headless: z.boolean().optional().default(true)
});

const ListConversationsArgsSchema = z.object({
  limit: z.number().int().min(1).max(30).optional().default(20),
  headless: z.boolean().optional().default(true)
});

const ReadConversationArgsSchema = z.object({
  username: z.string().min(1).max(100),
  limit: z.number().int().min(1).max(100).optional().default(50),
  headless: z.boolean().optional().default(true)
});

const TranscribeVoiceArgsSchema = z.object({
  username: z.string().min(1).max(100),
  direction: z.enum(['received', 'sent']).describe('received = the other person sent the voice message; sent = the logged-in account sent it'),
  voiceIndex: z.number().int().min(1).max(50).optional().default(1).describe('1-based voice-message position in the selected direction, newest first'),
  headless: z.boolean().optional().default(false)
});

const ReadSharedWorkArgsSchema = z.object({
  username: z.string().min(1).max(100),
  direction: z.enum(['received', 'sent']).describe('received = the other person sent it to the logged-in account; sent = the logged-in account sent it to the other person'),
  workIndex: z.number().int().min(1).max(50).optional().default(1).describe('1-based position within the selected direction, newest first'),
  captureFrame: z.boolean().optional().default(true),
  headless: z.boolean().optional().default(false)
});

const ReadSharedCommentArgsSchema = z.object({
  username: z.string().min(1).max(100),
  direction: z.enum(['received', 'sent']).describe('received = sent by the other person; sent = sent by the logged-in account'),
  commentIndex: z.number().int().min(1).max(50).optional().default(1).describe('1-based shared-comment card position in the selected direction, newest first'),
  captureFrame: z.boolean().optional().default(true),
  headless: z.boolean().optional().default(false)
});

const SendPrivateMessageArgsSchema = z.object({
  username: z.string().min(1).max(100),
  text: z.string().min(1).max(500),
  confirm: z.literal(true).describe('Must be true after the user confirms the exact recipient and message text'),
  headless: z.boolean().optional().default(false)
});

const GetUserProfileArgsSchema = z.object({
  user: z.string().min(1).max(500).describe('Douyin user URL/share text or exact username from an existing conversation'),
  limit: z.number().int().min(1).max(50).optional().default(20),
  headless: z.boolean().optional().default(true)
});

const OpenUserWorkArgsSchema = z.object({
  user: z.string().min(1).max(500).describe('Douyin user URL/share text or exact username from an existing conversation'),
  workIndex: z.number().int().min(1).max(50).describe('1-based profile-grid position, ordered left-to-right then top-to-bottom'),
  headless: z.boolean().optional().default(false)
});

const SetFollowArgsSchema = z.object({
  user: z.string().min(1).max(500).describe('Douyin user URL/share text or exact username from an existing conversation'),
  state: z.enum(['followed', 'unfollowed']).describe('Desired final follow state'),
  confirm: z.literal(true).describe('Must be true after the user confirms the exact account and desired state'),
  headless: z.boolean().optional().default(true)
});

const ShareWorkArgsSchema = z.object({
  work: z.string().min(1).max(2_000).describe('Douyin work URL, share text, or numeric work ID'),
  username: z.string().min(1).max(100).describe('Exact visible username from douyin_list_conversations'),
  note: z.string().min(1).max(500).optional().describe('Optional exact text for the native “捎句话” field'),
  confirm: z.literal(true).describe('Must be true after the user confirms the exact recipient and work'),
  headless: z.boolean().optional().default(true)
});

const ShareCommentArgsSchema = z.object({
  work: z.string().min(1).max(2_000).describe('Douyin work URL, share text, or numeric work ID'),
  commentIndex: z.number().int().min(1).max(100).optional().describe('1-based visible comment position'),
  commentText: z.string().min(1).max(1_000).optional().describe('Exact or identifying visible comment text'),
  username: z.string().min(1).max(100).describe('Exact visible username from douyin_list_conversations'),
  note: z.string().min(1).max(500).optional().describe('Optional exact text for the native “捎句话” field'),
  confirm: z.literal(true).describe('Must be true after the user confirms the exact recipient, work, and comment'),
  headless: z.boolean().optional().default(false)
}).refine((value) => value.commentIndex !== undefined || Boolean(value.commentText?.trim()), {
  message: 'Provide commentIndex or commentText'
});

const ShareRecommendedItemArgsSchema = z.object({
  workIndex: z.number().int().min(1).max(10).optional().default(1).describe('1-based recommendation position to reach before sharing'),
  username: z.string().min(1).max(100).describe('Exact visible username from douyin_list_conversations'),
  note: z.string().min(1).max(500).optional().describe('Optional exact text for the native “捎句话” field'),
  confirm: z.literal(true).describe('Must be true after the user confirms the exact recipient and recommendation position'),
  headless: z.boolean().optional().default(false)
});

class DouyinMCPServer {
  private server: Server;
  private uploader: DouyinUploader;
  private interactions: DouyinInteractions;

  constructor() {
    this.server = new Server(
      {
        name: 'douyin-mcp-server',
        version: '2.9.35',
      },
      {
        capabilities: {
          tools: {},
        },
      }
    );

    this.uploader = new DouyinUploader();
    this.interactions = new DouyinInteractions();
    this.setupHandlers();
  }

  private setupHandlers() {
    this.server.setRequestHandler(ListToolsRequestSchema, async () => {
      return {
        tools: [
          {
            name: 'douyin_login',
            description: 'Login to Douyin Creator Platform and save cookies. Opens browser for manual login.',
            annotations: {
              readOnlyHint: false,
              destructiveHint: false,
              openWorldHint: true
            },
            inputSchema: {
              type: 'object',
              properties: {
                headless: {
                  type: 'boolean',
                  description: 'Run browser in headless mode (default: false)'
                },
                timeout: {
                  type: 'number',
                  description: 'Login timeout in milliseconds (default: 180000)'
                }
              }
            }
          },
          {
            name: 'douyin_check_login',
            description: 'Check if saved cookies are valid and can auto-login',
            annotations: {
              readOnlyHint: true,
              destructiveHint: false,
              openWorldHint: true
            },
            inputSchema: {
              type: 'object',
              properties: {
                headless: {
                  type: 'boolean',
                  description: 'Run browser in headless mode (default: true)'
                }
              }
            }
          },
          {
            name: 'douyin_upload_video',
            description: 'Upload a video to Douyin. Saves as a draft unless autoPublish is explicitly true.',
            annotations: {
              readOnlyHint: false,
              destructiveHint: true,
              openWorldHint: true
            },
            inputSchema: {
              type: 'object',
              properties: {
                videoPath: {
                  type: 'string',
                  description: 'Path to the video file'
                },
                title: {
                  type: 'string',
                  description: 'Video title'
                },
                description: {
                  type: 'string',
                  description: 'Video description'
                },
                tags: {
                  type: 'array',
                  items: { type: 'string' },
                  description: 'Video tags/hashtags'
                },
                headless: {
                  type: 'boolean',
                  description: 'Run browser in headless mode (default: false)'
                },
                autoPublish: {
                  type: 'boolean',
                  description: 'Explicitly publish instead of saving a draft (default: false)'
                }
              },
              required: ['videoPath', 'title']
            }
          },
          {
            name: 'douyin_get_cookies',
            description: 'Get non-secret metadata about the saved login cookies; never returns cookie values',
            annotations: {
              readOnlyHint: true,
              destructiveHint: false,
              openWorldHint: false
            },
            inputSchema: {
              type: 'object',
              properties: {}
            }
          },
          {
            name: 'douyin_clear_cookies',
            description: 'Clear saved cookies and browser data',
            annotations: {
              readOnlyHint: false,
              destructiveHint: true,
              openWorldHint: false
            },
            inputSchema: {
              type: 'object',
              properties: {}
            }
          },
          {
            name: 'douyin_search_works',
            description: 'Search Douyin works by keyword and return video/note URLs visible in the web results.',
            annotations: {
              readOnlyHint: true,
              destructiveHint: false,
              openWorldHint: true
            },
            inputSchema: {
              type: 'object',
              properties: {
                keyword: { type: 'string', description: 'Search keyword' },
                limit: { type: 'number', minimum: 1, maximum: 20, description: 'Maximum results (default: 10)' },
                headless: { type: 'boolean', description: 'Run browser in headless mode (default: true)' }
              },
              required: ['keyword']
            }
          },
          {
            name: 'douyin_browse_recommended_feed',
            description: 'Browse and understand the logged-in account Douyin recommendation feed at a human-paced interval. Returns visible captions/page text, canonical work URLs when available, and optionally one JPEG frame per work. Browsing itself remains read-only; returned work URLs can be passed to the separate like, favorite, comment, or native-share tools.',
            annotations: {
              readOnlyHint: true,
              destructiveHint: false,
              openWorldHint: true
            },
            inputSchema: {
              type: 'object',
              properties: {
                count: { type: 'number', minimum: 1, maximum: 10, description: 'Number of recommended works to browse (default: 5)' },
                dwellSeconds: { type: 'number', minimum: 1, maximum: 8, description: 'Seconds to remain on each work (default: 3); count × dwellSeconds must not exceed 40' },
                headless: { type: 'boolean', description: 'Run browser in headless mode (default: false)' },
                captureFrames: { type: 'boolean', description: 'Return one JPEG key frame per work for visual understanding (default: true; count must be 5 or fewer when enabled)' }
              }
            }
          },
          {
            name: 'douyin_list_comments',
            description: 'Read visible comments from a Douyin video or image-note page.',
            annotations: {
              readOnlyHint: true,
              destructiveHint: false,
              openWorldHint: true
            },
            inputSchema: {
              type: 'object',
              properties: {
                work: { type: 'string', description: 'Douyin video/note URL or numeric work ID' },
                limit: { type: 'number', minimum: 1, maximum: 100, description: 'Maximum comments (default: 20)' },
                headless: { type: 'boolean', description: 'Run browser in headless mode (default: true)' }
              },
              required: ['work']
            }
          },
          {
            name: 'douyin_set_like',
            description: 'Set a Douyin work to liked or unliked. This changes the account and requires explicit user confirmation.',
            annotations: {
              readOnlyHint: false,
              destructiveHint: false,
              idempotentHint: true,
              openWorldHint: true
            },
            inputSchema: {
              type: 'object',
              properties: {
                work: { type: 'string', description: 'Douyin video/note URL or numeric work ID' },
                state: { type: 'string', enum: ['liked', 'unliked'], description: 'Desired final state' },
                confirm: { type: 'boolean', const: true, description: 'True only after the user confirms' },
                headless: { type: 'boolean', description: 'Run browser in headless mode (default: true)' }
              },
              required: ['work', 'state', 'confirm']
            }
          },
          {
            name: 'douyin_set_favorite',
            description: 'Set a Douyin work to favorited or unfavorited. This changes the account and requires explicit user confirmation.',
            annotations: {
              readOnlyHint: false,
              destructiveHint: false,
              idempotentHint: true,
              openWorldHint: true
            },
            inputSchema: {
              type: 'object',
              properties: {
                work: { type: 'string', description: 'Douyin video/note URL or numeric work ID, including a canonical URL returned by recommendation browsing' },
                state: { type: 'string', enum: ['favorited', 'unfavorited'], description: 'Desired final state' },
                confirm: { type: 'boolean', const: true, description: 'True only after the user confirms' },
                headless: { type: 'boolean', description: 'Run browser in headless mode (default: true)' }
              },
              required: ['work', 'state', 'confirm']
            }
          },
          {
            name: 'douyin_publish_comment',
            description: 'Publish an exact comment on a Douyin video or image note. Requires explicit user confirmation.',
            annotations: {
              readOnlyHint: false,
              destructiveHint: false,
              idempotentHint: false,
              openWorldHint: true
            },
            inputSchema: {
              type: 'object',
              properties: {
                work: { type: 'string', description: 'Douyin video/note URL or numeric work ID' },
                text: { type: 'string', maxLength: 500, description: 'Exact comment text to publish' },
                confirm: { type: 'boolean', const: true, description: 'True only after the user confirms the exact text' },
                headless: { type: 'boolean', description: 'Run browser in headless mode (default: true)' }
              },
              required: ['work', 'text', 'confirm']
            }
          },
          {
            name: 'douyin_list_own_works',
            description: 'List works visible in the logged-in account Creator Center.',
            annotations: {
              readOnlyHint: true,
              destructiveHint: false,
              openWorldHint: true
            },
            inputSchema: {
              type: 'object',
              properties: {
                headless: { type: 'boolean', description: 'Run browser in headless mode (default: true)' }
              }
            }
          },
          {
            name: 'douyin_reply_own_comment',
            description: 'Reply to a specific comment on one of the logged-in account works. Requires exact reply text and explicit confirmation.',
            annotations: {
              readOnlyHint: false,
              destructiveHint: false,
              idempotentHint: false,
              openWorldHint: true
            },
            inputSchema: {
              type: 'object',
              properties: {
                workTitle: { type: 'string', description: 'Work title as returned by douyin_list_own_works' },
                username: { type: 'string', description: 'Comment author username' },
                commentText: { type: 'string', description: 'Original comment text; recommended when the user has multiple comments' },
                replyText: { type: 'string', maxLength: 500, description: 'Exact reply text to publish' },
                confirm: { type: 'boolean', const: true, description: 'True only after the user confirms the exact reply' },
                headless: { type: 'boolean', description: 'Run browser in headless mode (default: true)' }
              },
              required: ['workTitle', 'username', 'replyText', 'confirm']
            }
          },
          {
            name: 'douyin_list_conversations',
            description: 'List existing Douyin private-message conversations visible to the logged-in account.',
            annotations: {
              readOnlyHint: true,
              destructiveHint: false,
              openWorldHint: true
            },
            inputSchema: {
              type: 'object',
              properties: {
                limit: { type: 'number', minimum: 1, maximum: 30, description: 'Maximum conversations (default: 20)' },
                headless: { type: 'boolean', description: 'Run browser in headless mode (default: true)' }
              }
            }
          },
          {
            name: 'douyin_read_conversation',
            description: 'Read recent messages from one existing conversation selected by exact visible username.',
            annotations: {
              readOnlyHint: true,
              destructiveHint: false,
              openWorldHint: true
            },
            inputSchema: {
              type: 'object',
              properties: {
                username: { type: 'string', description: 'Exact visible username from douyin_list_conversations' },
                limit: { type: 'number', minimum: 1, maximum: 100, description: 'Maximum recent messages (default: 50)' },
                headless: { type: 'boolean', description: 'Run browser in headless mode (default: true)' }
              },
              required: ['username']
            }
          },
          {
            name: 'douyin_transcribe_voice_from_conversation',
            description: 'Long-press the Nth newest Douyin voice message in one exact private-message conversation, use Douyin’s native “转文字” action when available, and return the visible transcript.',
            annotations: {
              readOnlyHint: true,
              destructiveHint: false,
              openWorldHint: true
            },
            inputSchema: {
              type: 'object',
              properties: {
                username: { type: 'string', description: 'Exact visible username from douyin_list_conversations' },
                direction: { type: 'string', enum: ['received', 'sent'], description: 'received = they sent the voice message; sent = this account sent it' },
                voiceIndex: { type: 'number', minimum: 1, maximum: 50, description: '1-based voice-message position in the selected direction, newest first (default: 1)' },
                headless: { type: 'boolean', description: 'Run browser in visible mode by default for long-press interaction' }
              },
              required: ['username', 'direction']
            }
          },
          {
            name: 'douyin_read_shared_work_from_conversation',
            description: 'Open and understand the Nth newest Douyin work card in one exact private-message conversation, explicitly separated by direction. received means the other person sent the work to the logged-in account; sent means the logged-in account sent it to the other person. Returns card text, work URL when available, author/caption/visible subtitles, and an optional JPEG key frame.',
            annotations: {
              readOnlyHint: true,
              destructiveHint: false,
              openWorldHint: true
            },
            inputSchema: {
              type: 'object',
              properties: {
                username: { type: 'string', description: 'Exact visible username from douyin_list_conversations' },
                direction: { type: 'string', enum: ['received', 'sent'], description: 'received = they sent it to this account; sent = this account sent it to them' },
                workIndex: { type: 'number', minimum: 1, maximum: 50, description: '1-based card position within that direction, newest first (default: 1)' },
                captureFrame: { type: 'boolean', description: 'Return one JPEG key frame for visual understanding (default: true)' },
                headless: { type: 'boolean', description: 'Run browser in headless mode (default: false)' }
              },
              required: ['username', 'direction']
            }
          },
          {
            name: 'douyin_read_shared_comment_from_conversation',
            description: 'Open and understand the Nth newest shared-comment card in one exact private-message conversation. Returns the comment share-card text, recovered comment text when Douyin exposes it, the linked work details, and an optional JPEG frame.',
            annotations: {
              readOnlyHint: true,
              destructiveHint: false,
              openWorldHint: true
            },
            inputSchema: {
              type: 'object',
              properties: {
                username: { type: 'string', description: 'Exact visible username from douyin_list_conversations' },
                direction: { type: 'string', enum: ['received', 'sent'], description: 'received = they sent it to this account; sent = this account sent it to them' },
                commentIndex: { type: 'number', minimum: 1, maximum: 50, description: '1-based shared-comment position within that direction, newest first (default: 1)' },
                captureFrame: { type: 'boolean', description: 'Return one JPEG key frame of the linked work (default: true)' },
                headless: { type: 'boolean', description: 'Run browser in headless mode (default: false)' }
              },
              required: ['username', 'direction']
            }
          },
          {
            name: 'douyin_send_private_message',
            description: 'Send an exact text message to one existing conversation. Requires an exact username match and explicit confirmation of recipient and text.',
            annotations: {
              readOnlyHint: false,
              destructiveHint: false,
              idempotentHint: false,
              openWorldHint: true
            },
            inputSchema: {
              type: 'object',
              properties: {
                username: { type: 'string', description: 'Exact visible username from douyin_list_conversations' },
                text: { type: 'string', maxLength: 500, description: 'Exact private-message text to send' },
                confirm: { type: 'boolean', const: true, description: 'True only after the user confirms the exact recipient and text' },
                headless: { type: 'boolean', description: 'Run browser in headless mode (default: false)' }
              },
              required: ['username', 'text', 'confirm']
            }
          },
          {
            name: 'douyin_get_user_profile',
            description: 'Read a Douyin user profile and visible works from a user URL/share text or an exact existing-conversation username.',
            annotations: {
              readOnlyHint: true,
              destructiveHint: false,
              openWorldHint: true
            },
            inputSchema: {
              type: 'object',
              properties: {
                user: { type: 'string', description: 'Douyin user URL/share text or exact username from an existing conversation' },
                limit: { type: 'number', minimum: 1, maximum: 50, description: 'Maximum visible works (default: 20)' },
                headless: { type: 'boolean', description: 'Run browser in headless mode (default: true)' }
              },
              required: ['user']
            }
          },
          {
            name: 'douyin_open_user_work',
            description: 'Open the Nth visible work from any Douyin user profile by clicking its profile-grid card. Positions are 1-based, left-to-right then top-to-bottom.',
            annotations: {
              readOnlyHint: true,
              destructiveHint: false,
              openWorldHint: true
            },
            inputSchema: {
              type: 'object',
              properties: {
                user: { type: 'string', description: 'Douyin user URL/share text or exact username from an existing conversation' },
                workIndex: { type: 'number', minimum: 1, maximum: 50, description: '1-based profile-grid position' },
                headless: { type: 'boolean', description: 'Run browser in headless mode (default: false)' }
              },
              required: ['user', 'workIndex']
            }
          },
          {
            name: 'douyin_set_follow',
            description: 'Set any Douyin profile to followed or unfollowed. Reads the current state first and requires explicit confirmation of the account and desired final state.',
            annotations: {
              readOnlyHint: false,
              destructiveHint: false,
              idempotentHint: true,
              openWorldHint: true
            },
            inputSchema: {
              type: 'object',
              properties: {
                user: { type: 'string', description: 'Douyin user URL/share text or exact username from an existing conversation' },
                state: { type: 'string', enum: ['followed', 'unfollowed'], description: 'Desired final state' },
                confirm: { type: 'boolean', const: true, description: 'True only after the user confirms the exact account and desired state' },
                headless: { type: 'boolean', description: 'Run browser in headless mode (default: true)' }
              },
              required: ['user', 'state', 'confirm']
            }
          },
          {
            name: 'douyin_share_work_to_conversation',
            description: 'Share a Douyin work to one exact existing conversation through Douyin\'s native share panel, producing a work card instead of a text URL. Requires explicit confirmation.',
            annotations: {
              readOnlyHint: false,
              destructiveHint: false,
              idempotentHint: false,
              openWorldHint: true
            },
            inputSchema: {
              type: 'object',
              properties: {
                work: { type: 'string', description: 'Douyin work URL, share text, or numeric work ID' },
                username: { type: 'string', description: 'Exact visible username from douyin_list_conversations' },
                note: { type: 'string', description: 'Optional exact text to send through the native “捎句话” field after sharing' },
                confirm: { type: 'boolean', const: true, description: 'True only after the user confirms the exact recipient and work' },
                headless: { type: 'boolean', description: 'Run browser in headless mode (default: true)' }
              },
              required: ['work', 'username', 'confirm']
            }
          },
          {
            name: 'douyin_share_comment_to_conversation',
            description: 'Long-press one visible Douyin comment and share that comment together with its original video/note to one exact existing private-message conversation through Douyin’s native share flow. Requires explicit confirmation.',
            annotations: {
              readOnlyHint: false,
              destructiveHint: false,
              idempotentHint: false,
              openWorldHint: true
            },
            inputSchema: {
              type: 'object',
              properties: {
                work: { type: 'string', description: 'Douyin work URL, share text, or numeric work ID' },
                commentIndex: { type: 'number', minimum: 1, maximum: 100, description: '1-based visible comment position; provide this or commentText' },
                commentText: { type: 'string', maxLength: 1000, description: 'Exact or identifying visible comment text; provide this or commentIndex' },
                username: { type: 'string', description: 'Exact visible username from douyin_list_conversations' },
                note: { type: 'string', description: 'Optional exact text to send through the native “捎句话” field after sharing' },
                confirm: { type: 'boolean', const: true, description: 'True only after the user confirms the recipient, work, and comment' },
                headless: { type: 'boolean', description: 'Run browser in visible mode by default so long-press verification can be completed' }
              },
              required: ['work', 'username', 'confirm']
            }
          },
          {
            name: 'douyin_share_recommended_item_to_conversation',
            description: 'Open the recommendation feed, reach the requested 1-based item, and share that currently visible item through Douyin\'s native share panel without requiring a canonical work URL. Requires explicit confirmation of the recipient and position.',
            annotations: {
              readOnlyHint: false,
              destructiveHint: false,
              idempotentHint: false,
              openWorldHint: true
            },
            inputSchema: {
              type: 'object',
              properties: {
                workIndex: { type: 'number', minimum: 1, maximum: 10, description: '1-based recommendation position to share (default: 1)' },
                username: { type: 'string', description: 'Exact visible username from douyin_list_conversations' },
                note: { type: 'string', description: 'Optional exact text to send through the native “捎句话” field after sharing' },
                confirm: { type: 'boolean', const: true, description: 'True only after the user confirms the exact recipient and recommendation position' },
                headless: { type: 'boolean', description: 'Run browser in headless mode (default: false)' }
              },
              required: ['username', 'confirm']
            }
          }
        ].map((tool) => ({
          ...tool,
          securitySchemes: [{ type: 'oauth2' as const, scopes: ['douyin:read', 'douyin:write'] }]
        })),
      };
    });

    this.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: args } = request.params;

      try {
        switch (name) {
          case 'douyin_login': {
            const { headless, timeout } = LoginArgsSchema.parse(args);
            const result = await this.uploader.login(headless, timeout);
            return {
              content: [
                {
                  type: 'text',
                  text: result.success 
                    ? `✅ Login successful!\nUser: ${result.user}\nCookies saved: ${result.cookieCount}`
                    : `❌ Login failed: ${result.error}`
                }
              ]
            };
          }

          case 'douyin_check_login': {
            const { headless } = CheckLoginArgsSchema.parse(args);
            const result = await this.uploader.checkLogin(headless);
            return {
              content: [
                {
                  type: 'text',
                  text: result.isValid
                    ? `✅ Cookies are valid. Can auto-login as: ${result.user}`
                    : '❌ Cookies are invalid or expired. Please login again.'
                }
              ]
            };
          }

          case 'douyin_upload_video': {
            const params = UploadVideoArgsSchema.parse(args);
            const result = await this.uploader.uploadVideo(params);
            return {
              content: [
                {
                  type: 'text',
                  text: result.success
                    ? `✅ Video upload ${result.published ? 'and publish' : ''} successful!\nTitle: ${result.title}\nStatus: ${result.status}`
                    : `❌ Upload failed: ${result.error}`
                }
              ]
            };
          }

          case 'douyin_get_cookies': {
            const info = await this.uploader.getCookiesInfo();
            return {
              content: [
                {
                  type: 'text',
                  text: info.exists
                    ? `Cookies found:\n- Count: ${info.count}\n- User: ${info.user || 'Unknown'}\n- Created: ${info.created}`
                    : 'No saved cookies found.'
                }
              ]
            };
          }

          case 'douyin_clear_cookies': {
            await this.uploader.clearData();
            return {
              content: [
                {
                  type: 'text',
                  text: '✅ Cookies and browser data cleared successfully.'
                }
              ]
            };
          }

          case 'douyin_search_works': {
            const params = SearchWorksArgsSchema.parse(args);
            const works = await this.interactions.searchWorks(params.keyword, params.limit, params.headless);
            return {
              content: [{ type: 'text', text: JSON.stringify({ keyword: params.keyword, count: works.length, works }, null, 2) }],
              structuredContent: { keyword: params.keyword, count: works.length, works }
            };
          }

          case 'douyin_browse_recommended_feed': {
            const params = BrowseRecommendedFeedArgsSchema.parse(args);
            const result = await this.interactions.browseRecommendedFeed(params.count, params.dwellSeconds, params.headless, params.captureFrames);
            const { frames, ...summary } = result;
            return {
              content: [
                { type: 'text' as const, text: JSON.stringify(summary, null, 2) },
                ...frames.map((frame) => ({ type: 'image' as const, data: frame.data, mimeType: frame.mimeType }))
              ],
              structuredContent: summary
            };
          }

          case 'douyin_list_comments': {
            const params = ListCommentsArgsSchema.parse(args);
            const comments = await this.interactions.listComments(params.work, params.limit, params.headless);
            return {
              content: [{ type: 'text', text: JSON.stringify({ count: comments.length, comments }, null, 2) }],
              structuredContent: { count: comments.length, comments }
            };
          }

          case 'douyin_set_like': {
            const params = SetLikeArgsSchema.parse(args);
            const result = await this.interactions.setLike(params.work, params.state, params.headless);
            return {
              content: [{ type: 'text', text: result.changed ? `Like state changed to ${result.state}.` : `Already ${result.state}; no action taken.` }],
              structuredContent: result
            };
          }

          case 'douyin_set_favorite': {
            const params = SetFavoriteArgsSchema.parse(args);
            const result = await this.interactions.setFavorite(params.work, params.state, params.headless);
            return {
              content: [{ type: 'text', text: result.changed ? `Favorite state changed to ${result.state}.` : `Already ${result.state}; no action taken.` }],
              structuredContent: result
            };
          }

          case 'douyin_publish_comment': {
            const params = PublishCommentArgsSchema.parse(args);
            const result = await this.interactions.publishComment(params.work, params.text, params.headless);
            return {
              content: [{ type: 'text', text: `Comment submitted: ${params.text}` }],
              structuredContent: result
            };
          }

          case 'douyin_list_own_works': {
            const params = ListOwnWorksArgsSchema.parse(args);
            const works = await this.interactions.listOwnWorks(params.headless);
            return {
              content: [{ type: 'text', text: JSON.stringify({ count: works.length, works }, null, 2) }],
              structuredContent: { count: works.length, works }
            };
          }

          case 'douyin_reply_own_comment': {
            const params = ReplyOwnCommentArgsSchema.parse(args);
            const result = await this.interactions.replyToOwnComment(
              params.workTitle,
              params.username,
              params.commentText,
              params.replyText,
              params.headless
            );
            return {
              content: [{ type: 'text', text: `Reply submitted to ${params.username}: ${params.replyText}` }],
              structuredContent: result
            };
          }

          case 'douyin_list_conversations': {
            const params = ListConversationsArgsSchema.parse(args);
            const conversations = await this.interactions.listConversations(params.limit, params.headless);
            return {
              content: [{ type: 'text', text: JSON.stringify({ count: conversations.length, conversations }, null, 2) }],
              structuredContent: { count: conversations.length, conversations }
            };
          }

          case 'douyin_read_conversation': {
            const params = ReadConversationArgsSchema.parse(args);
            const result = await this.interactions.readConversation(params.username, params.limit, params.headless);
            return {
              content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
              structuredContent: result
            };
          }

          case 'douyin_transcribe_voice_from_conversation': {
            const params = TranscribeVoiceArgsSchema.parse(args);
            const result = await this.interactions.transcribeVoiceFromConversation(
              params.username,
              params.direction,
              params.voiceIndex,
              params.headless
            );
            return {
              content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
              structuredContent: result
            };
          }

          case 'douyin_read_shared_work_from_conversation': {
            const params = ReadSharedWorkArgsSchema.parse(args);
            const result = await this.interactions.readSharedWorkFromConversation(
              params.username,
              params.direction,
              params.workIndex,
              params.captureFrame,
              params.headless
            );
            const { frame, ...summary } = result;
            return {
              content: [
                { type: 'text' as const, text: JSON.stringify(summary, null, 2) },
                ...(frame ? [{ type: 'image' as const, data: frame.data, mimeType: frame.mimeType }] : [])
              ],
              structuredContent: summary
            };
          }

          case 'douyin_read_shared_comment_from_conversation': {
            const params = ReadSharedCommentArgsSchema.parse(args);
            const result = await this.interactions.readSharedCommentFromConversation(
              params.username,
              params.direction,
              params.commentIndex,
              params.captureFrame,
              params.headless
            );
            const { frame, ...summary } = result;
            return {
              content: [
                { type: 'text' as const, text: JSON.stringify(summary, null, 2) },
                ...(frame ? [{ type: 'image' as const, data: frame.data, mimeType: frame.mimeType }] : [])
              ],
              structuredContent: summary
            };
          }

          case 'douyin_send_private_message': {
            const params = SendPrivateMessageArgsSchema.parse(args);
            const result = await this.interactions.sendPrivateMessage(params.username, params.text, params.headless);
            return {
              content: [{ type: 'text', text: `Private message submitted to ${result.recipient}: ${result.text}` }],
              structuredContent: result
            };
          }

          case 'douyin_get_user_profile': {
            const params = GetUserProfileArgsSchema.parse(args);
            const result = await this.interactions.getUserProfile(params.user, params.limit, params.headless);
            return {
              content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
              structuredContent: result
            };
          }

          case 'douyin_open_user_work': {
            const params = OpenUserWorkArgsSchema.parse(args);
            const result = await this.interactions.openUserWork(params.user, params.workIndex, params.headless);
            return {
              content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
              structuredContent: result
            };
          }

          case 'douyin_set_follow': {
            const params = SetFollowArgsSchema.parse(args);
            const result = await this.interactions.setFollow(params.user, params.state, params.headless);
            return {
              content: [{ type: 'text', text: result.changed ? `Follow state changed to ${result.state}.` : `Already ${result.state}; no action taken.` }],
              structuredContent: result
            };
          }

          case 'douyin_share_work_to_conversation': {
            const params = ShareWorkArgsSchema.parse(args);
            const result = await this.interactions.shareWorkToConversation(params.work, params.username, params.note, params.headless);
            return {
              content: [{ type: 'text', text: `Work shared to ${result.recipient}: ${result.workUrl}${result.noteSent ? ' with note.' : '.'}` }],
              structuredContent: result
            };
          }

          case 'douyin_share_comment_to_conversation': {
            const params = ShareCommentArgsSchema.parse(args);
            const result = await this.interactions.shareCommentToConversation(
              params.work,
              params.commentIndex,
              params.commentText,
              params.username,
              params.note,
              params.headless
            );
            return {
              content: [{ type: 'text', text: `Comment ${result.commentIndex} shared with its work to ${result.recipient}${result.noteSent ? ' with note.' : '.'}` }],
              structuredContent: result
            };
          }

          case 'douyin_share_recommended_item_to_conversation': {
            const params = ShareRecommendedItemArgsSchema.parse(args);
            const result = await this.interactions.shareRecommendedItemToConversation(params.workIndex, params.username, params.note, params.headless);
            return {
              content: [{ type: 'text', text: `Recommended item ${result.workIndex} shared to ${result.recipient}${result.author ? ` (${result.author})` : ''}${result.noteSent ? ' with note.' : '.'}` }],
              structuredContent: result
            };
          }

          default:
            throw new Error(`Unknown tool: ${name}`);
        }
      } catch (error) {
        const deliveryFailure = error instanceof DeliveryError ? error.toJSON() : undefined;
        return {
          content: [
            {
              type: 'text',
              text: deliveryFailure
                ? `❌ Delivery failed at ${deliveryFailure.stage}: ${deliveryFailure.message} (state=${deliveryFailure.deliveryState}, attempts=${deliveryFailure.attempts}, retrySafe=${deliveryFailure.retrySafe})`
                : `❌ Error: ${error instanceof Error ? error.message : String(error)}`
            }
          ],
          ...(deliveryFailure ? { structuredContent: deliveryFailure, isError: true } : {})
        };
      }
    });
  }

  async connect(transport: StdioServerTransport | StreamableHTTPServerTransport) {
    await this.server.connect(transport);
  }

  async runStdio() {
    const transport = new StdioServerTransport();
    await this.connect(transport);
    console.error('Douyin MCP Server v2.9.35 running');
  }
}

function requireBearerToken(req: Request, res: Response, next: NextFunction) {
  const expected = process.env.MCP_BEARER_TOKEN;
  if (!expected) {
    next();
    return;
  }

  if (req.headers.authorization !== `Bearer ${expected}`) {
    res.setHeader('WWW-Authenticate', oauthChallengeHeader());
    res.status(401).json({ error: 'Unauthorized' });
    return;
  }

  next();
}

async function runHttp() {
  const host = process.env.MCP_HOST || '127.0.0.1';
  const port = Number.parseInt(process.env.MCP_PORT || '18070', 10);
  const publicHostname = (() => {
    try {
      return process.env.MCP_PUBLIC_URL ? new URL(process.env.MCP_PUBLIC_URL).hostname : undefined;
    } catch {
      return undefined;
    }
  })();
  const allowedHosts = ['127.0.0.1', 'localhost', ...(publicHostname ? [publicHostname] : [])];
  const app = createMcpExpressApp({ host, allowedHosts });
  const transports = new Map<string, StreamableHTTPServerTransport>();

  registerOAuthRoutes(app);

  app.get('/', (_req, res) => {
    res.json({ status: 'ok', service: 'douyin-mcp-server', mcp: '/mcp' });
  });

  app.get('/health', (_req, res) => {
    res.json({ status: 'ok', service: 'douyin-mcp-server' });
  });

  app.post('/mcp', requireBearerToken, async (req, res) => {
    try {
      const sessionId = req.headers['mcp-session-id'] as string | undefined;
      let transport = sessionId ? transports.get(sessionId) : undefined;

      if (!transport && !sessionId && isInitializeRequest(req.body)) {
        transport = new StreamableHTTPServerTransport({
          sessionIdGenerator: () => randomUUID(),
          enableJsonResponse: true,
          onsessioninitialized: (initializedSessionId) => {
            transports.set(initializedSessionId, transport!);
          }
        });

        transport.onclose = () => {
          const initializedSessionId = transport?.sessionId;
          if (initializedSessionId) transports.delete(initializedSessionId);
        };

        const server = new DouyinMCPServer();
        await server.connect(transport);
      }

      if (!transport) {
        res.status(404).json({
          jsonrpc: '2.0',
          error: { code: -32001, message: 'MCP session not found; initialize a new session' },
          id: null
        });
        return;
      }

      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error('MCP request failed:', error);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Internal server error' },
          id: null
        });
      }
    }
  });

  const handleExistingSession = async (req: Request, res: Response) => {
    const sessionId = req.headers['mcp-session-id'] as string | undefined;
    const transport = sessionId ? transports.get(sessionId) : undefined;
    if (!transport) {
      res.status(404).send('MCP session not found; initialize a new session');
      return;
    }
    await transport.handleRequest(req, res);
  };

  app.get('/mcp', requireBearerToken, handleExistingSession);
  app.delete('/mcp', requireBearerToken, handleExistingSession);

  const listener = app.listen(port, host, () => {
    console.error(`Douyin MCP HTTP server listening at http://${host}:${port}/mcp`);
    if (!process.env.MCP_BEARER_TOKEN) {
      console.error('Warning: MCP_BEARER_TOKEN is unset; only use this mode on localhost.');
    }
  });

  const shutdown = async () => {
    for (const transport of transports.values()) await transport.close();
    listener.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

const useHttp = process.argv.includes('--http') || process.env.MCP_TRANSPORT === 'http';
if (useHttp) {
  runHttp().catch(console.error);
} else {
  const server = new DouyinMCPServer();
  server.runStdio().catch(console.error);
}
