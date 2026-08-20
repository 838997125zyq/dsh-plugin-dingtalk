/**
 * dsh-plugin-dingtalk — DSH 钉钉机器人通道插件
 *
 * 在 DSH 中启动钉钉 Stream 模式机器人，将钉钉群聊/单聊消息
 * 桥接到 DSH Agent，实现多轮对话与工具调用。
 *
 * 架构：
 *   DingTalk Stream SDK (WebSocket, gRPC-Web binary protocol)
 *     → 接收 /v1.0/im/bot/messages/get 回调
 *     → SessionBridge 维护 钉钉会话 ↔ DSH Agent 映射
 *     → Agent.followup() 投递消息
 *     → await agent.whenIdle() 等待完成
 *     → 读取 assistant/message 事件
 *     → sessionWebhook 回复钉钉
 *
 * 配置通过 cordis.patch.yml 的 config 字段或环境变量：
 *   DINGTALK_APP_KEY, DINGTALK_APP_SECRET, DINGTALK_ROBOT_CODE
 */

import z from '@deepseek-ai/schemastery';
import { WebSocket as WSWebSocket } from 'ws';
import { DingTalkApi } from './dingtalk-api.js';
import { SessionBridge } from './session-bridge.js';

// The dingtalk-stream SDK uses `new WebSocket(...)` from the global scope.
// Node.js 21+ ships a built-in undici WebSocket that connects but fails to
// receive DingTalk Stream frames. Force the `ws` npm package instead.
if (globalThis.WebSocket !== WSWebSocket) {
  globalThis.WebSocket = WSWebSocket;
}

export const name = 'dsh-plugin-dingtalk';

export const inject = ['agents', 'sessions', 'agentDefaultModel'];

export const Config = z.object({
  /** 钉钉应用 AppKey（也可通过 DINGTALK_APP_KEY 环境变量设置） */
  appKey: z.string().default(() => process.env.DINGTALK_APP_KEY || ''),
  /** 钉钉应用 AppSecret（也可通过 DINGTALK_APP_SECRET 环境变量设置） */
  appSecret: z.string().default(() => process.env.DINGTALK_APP_SECRET || ''),
  /** 机器人 robotCode，默认等于 appKey（也可通过 DINGTALK_ROBOT_CODE 设置） */
  robotCode: z.string().default(() => process.env.DINGTALK_ROBOT_CODE || ''),
  /** 会话空闲超时（毫秒），超时后释放 Agent；默认 30 分钟 */
  idleTimeoutMs: z.number().default(30 * 60 * 1000),
  /** 是否启用 "正在思考…" 提示（仅群聊） */
  thinkingIndicator: z.boolean().default(true),
  /** 群聊中是否需要 @机器人 才响应；默认 true */
  requireMentionInGroup: z.boolean().default(true),
  /** Agent preset to mount for DingTalk sessions; default 'standard' */
  presetId: z.string().default('standard'),
});

/**
 * Strip leading @mentions from DingTalk message text.
 * In group chats, text.content looks like "@机器人名 你好" or
 * "@机器人名 @其他人 你好".
 */
function stripMentions(text) {
  if (!text) return '';
  // Remove all leading @name tokens (names may contain spaces in rare cases,
  // but DingTalk uses \u00a0 or regular spaces after @mentions).
  return text.replace(/^@\S+\s*/g, '').trim();
}

/**
 * Check whether the bot was @mentioned in a group message.
 */
function isBotMentioned(event) {
  if (event?.isInAtList === true) return true;
  const atUsers = event?.atUsers;
  return Array.isArray(atUsers) && atUsers.length > 0;
}

export function apply(ctx, config) {
  const logger = ctx.logger('dingtalk');

  // Validate required config
  if (!config.appKey || !config.appSecret) {
    logger.warn('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    logger.warn('  钉钉机器人未配置：appKey/appSecret 为空');
    logger.warn('  请在 cordis.patch.yml 中设置 config:');
    logger.warn('    appKey: "dingxxxxx"');
    logger.warn('    appSecret: "xxxxx"');
    logger.warn('  或设置环境变量 DINGTALK_APP_KEY / DINGTALK_APP_SECRET');
    logger.warn('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━');
    return;
  }

  const robotCode = config.robotCode || config.appKey;

  logger.info('正在启动钉钉机器人插件…');

  const api = new DingTalkApi({
    appKey: config.appKey,
    appSecret: config.appSecret,
    robotCode,
  });

  const bridge = new SessionBridge({
    ctx,
    api,
    log: (level, msg, err) => {
      if (err) logger[level]?.(`${msg}: ${err.stack || err.message || err}`);
      else logger[level]?.(msg);
    },
    idleTimeoutMs: config.idleTimeoutMs,
    thinkingIndicator: config.thinkingIndicator,
    presetId: config.presetId,
  });

  // Use an IIFE to allow async initialization without blocking apply()
  let client = null;
  let disposed = false;

  ctx.effect(() => {
    return () => {
      disposed = true;
      logger.info('正在关闭钉钉机器人插件…');
      if (client) {
        try { client.disconnect(); } catch { /* ignore */ }
      }
      bridge.dispose().catch((err) => {
        logger.warn(`error during bridge dispose: ${err.message}`);
      });
      logger.info('钉钉机器人插件已关闭。');
    };
  }, 'dsh-plugin-dingtalk: lifecycle');

  ;(async () => {
    try {
      // Dynamic import of the official SDK — it handles the gRPC-Web binary
      // protocol, heartbeat, ACK, and reconnection automatically.
      const { DWClient } = await import('dingtalk-stream');

      client = new DWClient({
        clientId: config.appKey,
        clientSecret: config.appSecret,
        keepAlive: true,
        autoReconnect: true,
        debug: false,
      });

      // Register the bot message callback handler.
      // The SDK parses binary frames and delivers the decoded message.
      // For CALLBACK type, we MUST call socketCallBackResponse() to ACK,
      // otherwise DingTalk redelivers after ~60s.
      client.registerCallbackListener(
        '/v1.0/im/bot/messages/get',
        async (message) => {
          // Always ACK immediately to prevent redelivery.
          // The actual reply is sent async via sessionWebhook.
          try {
            client.socketCallBackResponse(message.headers.messageId, 'OK');
          } catch (ackErr) {
            logger.warn(`ACK failed: ${ackErr.message}`);
          }

          if (disposed) return;

          let event;
          try {
            event = JSON.parse(message.data);
          } catch (err) {
            logger.error(`failed to parse DingTalk message: ${err.message}`);
            return;
          }

          // Process asynchronously — reply goes through sessionWebhook.
          handleDingTalkEvent(event).catch((err) => {
            logger.error(`event handler error: ${err.stack || err.message}`);
          });
        },
      );

      // connect() awaits the initial WebSocket connection.
      // On failure it auto-reconnects via setTimeout.
      await client.connect();

      if (disposed) {
        client.disconnect();
        return;
      }

      logger.info('✅ 钉钉机器人已连接，等待消息…');
      logger.info(`   AppKey: ${config.appKey.slice(0, 8)}…`);
      logger.info(`   群聊@响应: ${config.requireMentionInGroup ? '开启' : '关闭'}`);
      logger.info(`   会话超时: ${Math.round(config.idleTimeoutMs / 60000)} 分钟`);

    } catch (err) {
      logger.error(`钉钉机器人启动失败: ${err.stack || err.message || err}`);
      logger.error('请检查：1) AppKey/AppSecret 是否正确  2) 应用是否已发布并安装  3) 机器人是否选择了 Stream 模式');
    }
  })();

  /**
   * Process one DingTalk bot message event.
   */
  async function handleDingTalkEvent(event) {
    try {
      const msgType = event?.msgtype;
      if (msgType !== 'text') {
        logger.info(`收到非文本消息 (msgtype=${msgType})，忽略`);
        // Reply that we only handle text
        if (event?.sessionWebhook) {
          await DingTalkApi.replyViaWebhook(
            event.sessionWebhook,
            '目前仅支持文本消息，请发送文字内容。',
          );
        }
        return;
      }

      const rawContent = event?.text?.content ?? '';
      const conversationType = event.conversationType || '1'; // 1=private, 2=group

      // Group chat: check @mention requirement
      if (
        config.requireMentionInGroup
        && conversationType === '2'
        && !isBotMentioned(event)
      ) {
        return; // Silently ignore — bot wasn't mentioned
      }

      // Strip @mentions from the message text
      const text = stripMentions(rawContent);
      if (!text) return;

      // Build conversation context
      const convo = {
        conversationId: event.conversationId || event.openConversationId || '',
        senderStaffId: event.senderStaffId || event.senderId || '',
        senderNick: event.senderNick || '未知用户',
        conversationType,
        conversationTitle: event.conversationTitle || '',
        sessionWebhook: event.sessionWebhook || '',
        webhookExpireAt: event.sessionWebhookExpiredTime
          ? Number(event.sessionWebhookExpiredTime)
          : Date.now() + 3600_000,
        chatbotUserId: event.chatbotUserId || '',
      };

      if (!convo.conversationId) {
        logger.warn('收到消息但缺少 conversationId，忽略');
        return;
      }

      await bridge.handleMessage(convo, text);

    } catch (err) {
      logger.error(`处理钉钉消息失败: ${err.stack || err.message || err}`);
      // Try to send an error reply via webhook
      if (event?.sessionWebhook) {
        try {
          await DingTalkApi.replyViaWebhook(
            event.sessionWebhook,
            `⚠️ 消息处理异常: ${err.message || err}`,
          );
        } catch { /* last resort */ }
      }
    }
  }
}
