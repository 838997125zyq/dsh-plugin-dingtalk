/**
 * Session bridge: maps DingTalk conversations to DSH Agent sessions.
 *
 * Each DingTalk conversation (group or private) gets its own long-lived
 * DSH agent. Messages from the same conversation continue the same
 * multi-turn context. Agents are created lazily on first message and
 * disposed after an idle timeout.
 *
 * Session ID strategy (following dingtalk-openclaw-connector pattern):
 *   - Private chat:  dingtalk-dm-<senderStaffId>
 *   - Group chat:    dingtalk-grp-<sha256(conversationId)[:16]>
 *
 * This avoids special characters (+, /, =) in DingTalk's base64
 * conversationId that cause filesystem and persistence issues.
 *
 * Response strategy (matching dsh-headless runner pattern):
 *   1. agent.followup(message)  — queue the user message
 *   2. await agent.whenIdle()   — wait for the agent to finish all turns
 *   3. Read assistant/message + turn/end from agent.session.events
 *   4. Send the final text back to DingTalk
 */

import { createHash } from 'node:crypto';
import { createUserMessage } from '@deepseek-ai/dsh-llm';
import { SessionId } from '@deepseek-ai/dsh-session';
import { DingTalkApi } from './dingtalk-api.js';

const IDLE_TIMEOUT_MS = 30 * 60 * 1000; // 30 minutes

/**
 * @typedef {Object} ConversationContext
 * @property {string} conversationId    - DingTalk raw conversationId
 * @property {string} senderStaffId     - DingTalk staffId of the sender
 * @property {string} senderNick        - Sender display name
 * @property {string} conversationType  - '1' private | '2' group
 * @property {string} [conversationTitle] - Group name (if available)
 * @property {string} sessionWebhook    - Short-lived reply webhook URL
 * @property {number} webhookExpireAt   - Webhook expiry timestamp (ms)
 * @property {string} [chatbotUserId]   - Bot's userId in the conversation
 */

/**
 * Produce a filesystem-safe session ID from a DingTalk conversation.
 * Private chats keyed by sender; group chats by a hash of conversationId.
 */
function makeSessionId(convo) {
  if (convo.conversationType === '1') {
    return SessionId(`dingtalk-dm-${convo.senderStaffId || 'unknown'}`);
  }
  const hash = createHash('sha256')
    .update(convo.conversationId)
    .digest('hex')
    .slice(0, 16);
  return SessionId(`dingtalk-grp-${hash}`);
}

/** Build a human-readable session title for the DSH session list. */
function makeSessionTitle(convo) {
  if (convo.conversationType === '1') {
    return `💬 ${convo.senderNick || '钉钉用户'}`;
  }
  const groupName = convo.conversationTitle || '群聊';
  return `👥 ${groupName} · ${convo.senderNick || '未知'}`;
}

export class SessionBridge {
  /**
   * @param {Object} opts
   * @param {import('@deepseek-ai/cordis').Context} opts.ctx
   * @param {DingTalkApi} opts.api
   * @param {(level: string, msg: string, err?: Error) => void} [opts.log]
   * @param {number} [opts.idleTimeoutMs]
   * @param {boolean} [opts.thinkingIndicator]
   * @param {string} [opts.presetId] - Agent preset to mount (default: 'standard')
   */
  constructor(opts) {
    this.ctx = opts.ctx;
    this.api = opts.api;
    this.log = opts.log || (() => {});
    this.idleTimeoutMs = opts.idleTimeoutMs ?? IDLE_TIMEOUT_MS;
    this.thinkingIndicator = opts.thinkingIndicator ?? true;
    this.presetId = opts.presetId || 'standard';

    /** key → { handle, agent, timer, busy, sessionId } */
    this._sessions = new Map();
  }

  /**
   * Handle an incoming DingTalk message event.
   */
  async handleMessage(convo, text) {
    const trimmed = text?.trim();
    if (!trimmed) return;

    const key = this._key(convo);
    this.log('info', `[${key}] ${convo.senderNick}: ${trimmed.slice(0, 100)}`);

    const session = await this._getOrCreateSession(convo);

    if (session.busy) {
      await this._reply(convo, '⏳ 正在处理上一条消息，请稍候…');
      return;
    }

    session.busy = true;
    try {
      if (this.thinkingIndicator && convo.conversationType === '2') {
        this._reply(convo, '🤔 正在思考…').catch(() => {});
      }

      const message = createUserMessage({
        content: [{ type: 'text', text: trimmed }],
        source: { kind: 'user' },
      });

      const firstSeq = session.agent.session.seq;
      session.agent.followup(message);

      await session.agent.whenIdle();

      const response = this._extractResponse(session.agent.session.events, firstSeq);

      if (response.text) {
        this.log('info', `[${key}] reply: ${response.text.slice(0, 100)}`);
        await this._reply(convo, response.text);
      } else if (response.error) {
        await this._reply(convo, `⚠️ 处理出错: ${response.error}`);
      } else {
        await this._reply(convo, '（没有生成回复）');
      }
    } catch (err) {
      this.log('error', `turn failed for ${key}`, err);
      await this._reply(convo, `⚠️ 处理失败: ${err.message || err}`).catch(() => {});
    } finally {
      session.busy = false;
      this._resetIdleTimer(key, session);
    }
  }

  async dispose() {
    for (const [key, session] of this._sessions) {
      clearTimeout(session.timer);
      try {
        await session.handle.dispose();
      } catch (err) {
        this.log('warn', `error disposing session ${key}`, err);
      }
    }
    this._sessions.clear();
  }

  // ---- internal ----

  _key(convo) {
    return convo.conversationType === '1'
      ? `dm:${convo.senderStaffId}`
      : `grp:${convo.conversationId}`;
  }

  _extractResponse(events, firstSeq) {
    let started = false;
    let text = '';
    let errorMsg = '';

    for (const event of events) {
      if (event.seq < firstSeq) continue;

      if (event.type === 'turn/start') {
        started = true;
        continue;
      }
      if (!started) continue;

      if (event.type === 'assistant/message') {
        const blocks = event.data.message?.content || [];
        const joined = blocks
          .filter((b) => b.type === 'text')
          .map((b) => b.text)
          .join('');
        if (joined) text = joined;
      }

      if (event.type === 'turn/end') {
        const reason = event.data.reason;
        if (reason?.kind === 'error') {
          errorMsg = reason.error?.message || String(reason.error || 'unknown error');
        }
      }
    }

    return { text, error: errorMsg };
  }

  async _getOrCreateSession(convo) {
    const key = this._key(convo);
    const existing = this._sessions.get(key);
    if (existing) {
      clearTimeout(existing.timer);
      return existing;
    }

    const sessionId = makeSessionId(convo);
    const title = makeSessionTitle(convo);
    this.log('info', `creating agent for ${key} (${sessionId})`);

    const defaultModel = this.ctx.get('agentDefaultModel');
    const selection = defaultModel?.currentSelection?.();

    let handle;

    // 1. Check for an already-live agent (e.g. created by web UI)
    const liveAgent = this.ctx.agents.get(sessionId);
    if (liveAgent) {
      this.log('info', `reusing live agent ${sessionId}`);
      handle = {
        agent: liveAgent,
        dispose: async () => { /* not owned by us */ },
      };
    } else {
      // 2. Try resume from persistence (session may exist from a previous DSH run)
      try {
        handle = await this.ctx.agents.resume({
          resumeSessionId: sessionId,
          ...(selection ? {
            agentOptions: { provider: selection.provider, model: selection.model },
          } : {}),
          setup: (agentCtx) => this._setupAgent(agentCtx, selection),
        });
        this.log('info', `resumed persisted session ${sessionId}`);
      } catch (resumeErr) {
        // 3. Create fresh if resume fails
        this.log('info', `resume skipped (${resumeErr.message?.slice(0, 80)}), creating new`);
        handle = await this.ctx.agents.create({
          sessionId,
          meta: {
            cwd: process.cwd(),
            agentPreset: this.presetId,
            dingtalkConversationId: convo.conversationId,
            dingtalkConversationType: convo.conversationType,
          },
          ...(selection ? {
            agentOptions: { provider: selection.provider, model: selection.model },
          } : {}),
          setup: (agentCtx) => this._setupAgent(agentCtx, selection),
        });
      }
    }

    const session = {
      handle,
      agent: handle.agent,
      timer: null,
      busy: false,
      sessionId,
    };

    // Set/update session title for DSH UI
    try {
      handle.agent.session?.append('session/title', {
        title,
        messageSeqs: [],
        source: { kind: 'user' },
      });
    } catch (titleErr) {
      this.log('warn', `failed to set session title: ${titleErr.message}`);
    }

    this._sessions.set(key, session);
    this._resetIdleTimer(key, session);

    return session;
  }

  async _setupAgent(agentCtx, selection) {
    // Mount the agent preset ("standard" by default) so the agent gets
    // skill-filesystem, tool-skill, fs tools, shell tools, goals, plan mode,
    // subagents, etc. The dsh-web-app bundle disables these at the host
    // plane and expects each agent to join a preset; without this, DingTalk
    // agents have no skill catalog and no skill tool.
    try {
      const presets = this.ctx.get('agentPresets');
      if (presets) {
        await presets.mount(agentCtx, this.presetId);
        this.log('info', `mounted preset "${this.presetId}" for agent`);
      } else {
        this.log('warn', 'agentPresets service not found; running without preset');
      }
    } catch (err) {
      this.log('error', `failed to mount preset "${this.presetId}"`, err);
      throw err;
    }

    if (selection) {
      try {
        const { installModelSelection } = await import('@deepseek-ai/dsh-agent');
        installModelSelection(agentCtx, {
          current: selection,
          assembled: undefined,
        });
      } catch (err) {
        this.log('warn', 'failed to install model selection', err);
      }
    }
  }

  async _reply(convo, markdown) {
    if (!markdown) return;

    const now = Date.now();
    const webhookValid = convo.sessionWebhook
      && convo.webhookExpireAt
      && now < convo.webhookExpireAt - 60_000;

    if (webhookValid) {
      try {
        await DingTalkApi.replyViaWebhook(convo.sessionWebhook, markdown);
        return;
      } catch (err) {
        this.log('warn', `sessionWebhook failed, using REST API: ${err.message}`);
      }
    }

    try {
      if (convo.conversationType === '1' && convo.senderStaffId) {
        await this.api.sendPrivateMessage({
          userIds: [convo.senderStaffId],
          markdown,
        });
      } else {
        await this.api.sendGroupMessage({
          openConversationId: convo.conversationId,
          markdown,
        });
      }
    } catch (err) {
      this.log('error', `all reply methods failed for ${convo.conversationId}`, err);
      throw err;
    }
  }

  _resetIdleTimer(key, session) {
    clearTimeout(session.timer);
    session.timer = setTimeout(async () => {
      this.log('info', `session ${key} idle timeout, disposing`);
      this._sessions.delete(key);
      try {
        await session.handle.dispose();
      } catch (err) {
        this.log('warn', `error disposing idle session ${key}`, err);
      }
    }, this.idleTimeoutMs);
  }
}
