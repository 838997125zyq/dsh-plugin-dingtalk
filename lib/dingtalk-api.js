/**
 * DingTalk REST API helper — used only for proactive messages
 * when a sessionWebhook is not available (e.g. error recovery).
 *
 * Primary reply path is the sessionWebhook included in each
 * received message (no access token required).
 *
 * All replies use DingTalk markdown format (msgtype: markdown /
 * msgKey: sampleMarkdown) for rich rendering.
 */

const TOKEN_URL = 'https://api.dingtalk.com/v1.0/oauth2/accessToken';
const OTO_SEND_URL = 'https://api.dingtalk.com/v1.0/robot/oToMessages/batchSend';
const GROUP_SEND_URL = 'https://api.dingtalk.com/v1.0/robot/groupMessages/send';

/**
 * Convert agent markdown to DingTalk-friendly markdown.
 *
 * DingTalk markdown supports: headers, bold, italic, links, images,
 * ordered/unordered lists, inline code, code blocks, blockquotes.
 * It does NOT support: tables, strikethrough, task lists, HTML,
 * syntax-highlighted code blocks, or footnotes.
 *
 * This function:
 *  1. Extracts a title (first heading, or first non-empty line)
 *  2. Converts unsupported elements to plain text
 *  3. Normalizes code fences (DingTalk renders ``` without language)
 *  4. Wraps long content appropriately
 */
export function formatMarkdown(raw) {
  if (!raw || typeof raw !== 'string') return { title: '回复', text: '' };

  let text = raw;

  // 1. Extract title from first heading
  let title = 'DSH 助手';
  const headingMatch = text.match(/^#{1,6}\s+(.+)$/m);
  if (headingMatch) {
    title = headingMatch[1].replace(/[*_`~]/g, '').trim().slice(0, 50);
  } else {
    // Use first non-empty line as title (strip markdown)
    const firstLine = text.split('\n').find((l) => l.trim());
    if (firstLine) {
      title = firstLine.replace(/[*_`#~\[\]]/g, '').trim().slice(0, 50) || 'DSH 助手';
    }
  }

  // 2. Convert GitHub-style tables to text (DingTalk doesn't support tables)
  text = convertTables(text);

  // 3. Convert task lists (- [x] / - [ ]) to plain bullets
  text = text.replace(/^[\s]*[-*]\s+\[[xX]\]\s+/gm, '✅ ');
  text = text.replace(/^[\s]*[-*]\s+\[[ ]\]\s+/gm, '⬜ ');

  // 4. Remove language identifiers from code fences (DingTalk ignores them)
  text = text.replace(/```[\w-+]*\n/g, '```\n');

  // 5. Convert strikethrough (~~text~~) to plain text (not supported)
  text = text.replace(/~~([^~]+)~~/g, '$1');

  // 6. Convert horizontal rules
  text = text.replace(/^[-*_]{3,}$/gm, '---');

  // 7. Remove HTML tags (DingTalk doesn't render them)
  text = text.replace(/<br\s*\/?>/gi, '\n');
  text = text.replace(/<\/?(div|span|p|details|summary|sub|sup)[^>]*>/gi, '');

  // 8. Ensure text ends with newline (avoids rendering quirks)
  text = text.trim();

  // 9. DingTalk markdown limit: ~20KB for text field
  const MAX = 18000;
  if (text.length > MAX) {
    text = text.slice(0, MAX) + '\n\n…（消息过长，已截断）';
  }

  return { title, text };
}

/**
 * Convert GitHub markdown tables to indented text.
 * DingTalk doesn't support table rendering.
 */
function convertTables(md) {
  const lines = md.split('\n');
  const result = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    // Detect table start: a line with | followed by separator line
    if (
      line.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?[-:\s|]+\|[-:\s|]+\s*$/.test(lines[i + 1])
    ) {
      // Parse table rows
      const tableRows = [];
      while (i < lines.length && lines[i].includes('|')) {
        tableRows.push(lines[i]);
        i++;
      }
      // First row = header, second = separator (skip), rest = data
      if (tableRows.length >= 2) {
        const parseRow = (row) =>
          row.replace(/^\s*\|/, '').replace(/\|\s*$/, '').split('|').map((c) => c.trim());

        const headers = parseRow(tableRows[0]);
        const dataRows = tableRows.slice(2).map(parseRow);

        // Convert to bold header + bullet list
        result.push('**' + headers.join(' | ') + '**');
        for (const row of dataRows) {
          result.push('- ' + row.join(' — '));
        }
        result.push('');
      }
      continue;
    }
    result.push(line);
    i++;
  }

  return result.join('\n');
}

export class DingTalkApi {
  /**
   * @param {Object} config
   * @param {string} config.appKey
   * @param {string} config.appSecret
   * @param {string} [config.robotCode]
   */
  constructor(config) {
    this.appKey = config.appKey;
    this.appSecret = config.appSecret;
    this.robotCode = config.robotCode || config.appKey;
    this._token = null;
    this._tokenExpireAt = 0;
  }

  async getAccessToken() {
    const now = Date.now();
    if (this._token && now < this._tokenExpireAt - 60_000) {
      return this._token;
    }
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ appKey: this.appKey, appSecret: this.appSecret }),
    });
    if (!res.ok) {
      throw new Error(`DingTalk token request failed: ${res.status}`);
    }
    const data = await res.json();
    this._token = data.accessToken;
    this._tokenExpireAt = now + (data.expireIn ?? 7200) * 1000;
    return this._token;
  }

  async _authHeaders() {
    return {
      'Content-Type': 'application/json',
      'x-acs-dingtalk-access-token': await this.getAccessToken(),
    };
  }

  /**
   * Reply via the short-lived sessionWebhook included in the received message.
   * Uses markdown format for rich rendering.
   *
   * @param {string} webhookUrl - sessionWebhook from the incoming event
   * @param {string} markdown   - Markdown content to send
   */
  static async replyViaWebhook(webhookUrl, markdown) {
    if (!webhookUrl) throw new Error('sessionWebhook is empty');
    const { title, text } = formatMarkdown(markdown);

    const res = await fetch(webhookUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        msgtype: 'markdown',
        markdown: { title, text },
      }),
    });
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`sessionWebhook reply failed: ${res.status} ${errText}`);
    }
    return res.json().catch(() => ({}));
  }

  /** Fallback: send a 1-on-1 markdown message via REST API. */
  async sendPrivateMessage({ userIds, markdown }) {
    const headers = await this._authHeaders();
    const { title, text } = formatMarkdown(markdown);
    const res = await fetch(OTO_SEND_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        robotCode: this.robotCode,
        userIds,
        msgKey: 'sampleMarkdown',
        msgParam: JSON.stringify({ title, text }),
      }),
    });
    if (!res.ok) {
      throw new Error(`DingTalk private send failed: ${res.status}`);
    }
    return res.json();
  }

  /** Fallback: send a group markdown message via REST API. */
  async sendGroupMessage({ openConversationId, markdown }) {
    const headers = await this._authHeaders();
    const { title, text } = formatMarkdown(markdown);
    const res = await fetch(GROUP_SEND_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        robotCode: this.robotCode,
        openConversationId,
        msgKey: 'sampleMarkdown',
        msgParam: JSON.stringify({ title, text }),
      }),
    });
    if (!res.ok) {
      throw new Error(`DingTalk group send failed: ${res.status}`);
    }
    return res.json();
  }
}
