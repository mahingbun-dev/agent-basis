import { DatabaseSync } from "node:sqlite";
const MIGRATION = `
CREATE TABLE IF NOT EXISTS channel_bindings (
  channel_type TEXT NOT NULL,
  channel_user_id TEXT NOT NULL,
  session_id TEXT,
  thread_key TEXT,
  ticket_id TEXT,
  bound_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY (channel_type, channel_user_id)
);
CREATE INDEX IF NOT EXISTS idx_channel_bindings_session ON channel_bindings(session_id);
`;
function rowToRecord(row) {
  return {
    channelType: row.channel_type,
    channelUserId: row.channel_user_id,
    ...row.session_id !== null && { sessionId: row.session_id },
    ...row.thread_key !== null && { threadKey: row.thread_key },
    ...row.ticket_id !== null && { ticketId: row.ticket_id },
    boundAt: row.bound_at,
    updatedAt: row.updated_at
  };
}
function bindingKey(channelType, channelUserId) {
  return `${channelType}:${channelUserId}`;
}
class ChannelBindingStore {
  db;
  now;
  constructor(db, options = {}) {
    this.db = db;
    this.now = options.now ?? (() => /* @__PURE__ */ new Date());
    this.db.exec(MIGRATION);
    this.ensureColumns();
  }
  /**
   * 旧库补列与增补索引(CREATE TABLE IF NOT EXISTS 对已建库不补列,39 §3-E1):
   * 幂等 ALTER TABLE … ADD COLUMN,带存在性检查;thread 索引在补列之后建
   * (对旧库,索引先于列会因列不存在而失败)。已由旧版建出的库 session_id 仍带
   * NOT NULL 约束——其上的 thread-only 插入会显式报错而非静默降级(本仓 0.0.0 预发布,
   * 不做表重建;新库 session_id 可空)。
   */
  ensureColumns() {
    const columns = new Set(
      this.db.prepare("PRAGMA table_info(channel_bindings)").all().map((column) => column.name)
    );
    if (!columns.has("thread_key")) this.db.exec("ALTER TABLE channel_bindings ADD COLUMN thread_key TEXT");
    if (!columns.has("ticket_id")) this.db.exec("ALTER TABLE channel_bindings ADD COLUMN ticket_id TEXT");
    this.db.exec("CREATE INDEX IF NOT EXISTS idx_channel_bindings_thread ON channel_bindings(thread_key)");
  }
  /** 打开(或创建)一个 sqlite 库文件;':memory:' 供测试。 */
  static open(path, options) {
    return new ChannelBindingStore(new DatabaseSync(path), options);
  }
  /** 绑定或移绑(upsert):同一渠道身份永远只指向一个会话。 */
  bind(channelType, channelUserId, sessionId) {
    if (channelType.length === 0 || channelUserId.length === 0 || sessionId.length === 0) {
      throw new Error("[channels] bind \u53C2\u6570\u4E0D\u80FD\u4E3A\u7A7A");
    }
    const existing = this.resolveSession(channelType, channelUserId);
    const now = this.now().toISOString();
    if (existing === void 0) {
      this.db.prepare("INSERT INTO channel_bindings (channel_type, channel_user_id, session_id, bound_at, updated_at) VALUES (?, ?, ?, ?, ?)").run(channelType, channelUserId, sessionId, now, now);
      return { sessionId, created: true };
    }
    this.db.prepare("UPDATE channel_bindings SET session_id = ?, updated_at = ? WHERE channel_type = ? AND channel_user_id = ?").run(sessionId, now, channelType, channelUserId);
    return { sessionId, created: false, ...existing !== sessionId && { previousSessionId: existing } };
  }
  /** 不抢已有绑定:身份已绑定时返回原会话(用于"续接优先于移绑"的场景)。 */
  bindIfAbsent(channelType, channelUserId, sessionId) {
    const existing = this.resolveSession(channelType, channelUserId);
    if (existing !== void 0) return { sessionId: existing, created: false };
    return this.bind(channelType, channelUserId, sessionId);
  }
  resolveSession(channelType, channelUserId) {
    const stmt = this.db.prepare("SELECT session_id FROM channel_bindings WHERE channel_type = ? AND channel_user_id = ?");
    const row = stmt.get(channelType, channelUserId);
    return row?.session_id ?? void 0;
  }
  /**
   * 绑定或移绑 thread 维度(upsert,39 §3-E1):同一渠道身份永远只指向一个 thread;
   * session 维度不动(bind 与 bindThread 是同一条绑定行上的两个正交目标维度)。
   * thread 绑定不因工单结束而解绑(只有显式 re-bind/unbind 才变化)。
   */
  bindThread(channelType, channelUserId, threadKey) {
    if (channelType.length === 0 || channelUserId.length === 0 || threadKey.length === 0) {
      throw new Error("[channels] bindThread \u53C2\u6570\u4E0D\u80FD\u4E3A\u7A7A");
    }
    const existing = this.resolveThread(channelType, channelUserId);
    const now = this.now().toISOString();
    if (existing === void 0) {
      this.db.prepare("INSERT INTO channel_bindings (channel_type, channel_user_id, session_id, thread_key, bound_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?)").run(channelType, channelUserId, threadKey, now, now);
      return { threadKey, created: true };
    }
    this.db.prepare("UPDATE channel_bindings SET thread_key = ?, updated_at = ? WHERE channel_type = ? AND channel_user_id = ?").run(threadKey, now, channelType, channelUserId);
    return {
      threadKey,
      created: false,
      ...existing.threadKey !== void 0 && existing.threadKey !== threadKey && { previousThreadKey: existing.threadKey }
    };
  }
  /** 解析该渠道身份当前的全部目标维度(thread/ticket/session);无绑定时 undefined。 */
  resolveThread(channelType, channelUserId) {
    const stmt = this.db.prepare("SELECT session_id, thread_key, ticket_id FROM channel_bindings WHERE channel_type = ? AND channel_user_id = ?");
    const row = stmt.get(channelType, channelUserId);
    if (row === void 0) return void 0;
    return {
      ...row.thread_key !== null && { threadKey: row.thread_key },
      ...row.ticket_id !== null && { ticketId: row.ticket_id },
      ...row.session_id !== null && { sessionId: row.session_id }
    };
  }
  /** 多渠道收敛查询(对称 sessionBindings):某 thread 当前由哪些渠道身份收敛而来。 */
  threadBindings(threadKey) {
    const stmt = this.db.prepare("SELECT channel_type, channel_user_id, session_id, thread_key, ticket_id, bound_at, updated_at FROM channel_bindings WHERE thread_key = ? ORDER BY channel_type, channel_user_id");
    return stmt.all(threadKey).map(rowToRecord);
  }
  /** 多渠道收敛查询:某会话当前由哪些渠道身份收敛而来。 */
  sessionBindings(sessionId) {
    const stmt = this.db.prepare("SELECT channel_type, channel_user_id, session_id, thread_key, ticket_id, bound_at, updated_at FROM channel_bindings WHERE session_id = ? ORDER BY channel_type, channel_user_id");
    return stmt.all(sessionId).map(rowToRecord);
  }
  /** 解绑某渠道身份;返回是否确有绑定被移除。 */
  unbind(channelType, channelUserId) {
    const stmt = this.db.prepare("DELETE FROM channel_bindings WHERE channel_type = ? AND channel_user_id = ?");
    return Number(stmt.run(channelType, channelUserId).changes) > 0;
  }
  /** 当前绑定总数(收敛度观测用)。 */
  get size() {
    const row = this.db.prepare("SELECT COUNT(*) AS n FROM channel_bindings").get();
    return row.n;
  }
  /**
   * storage-domain KV 表视图:key = `${channelType}:${channelUserId}`。
   * 结构上可赋值给 dsh `KvTable<string, ChannelBindingRecord>`
   * (get/put/delete/deleteMany/update/entries/keys/size)。
   */
  asDomainKvTable() {
    const db = this.db;
    const splitKey = (key) => {
      const sep = key.indexOf(":");
      if (sep <= 0 || sep === key.length - 1) throw new Error(`[channels] \u975E\u6CD5\u7ED1\u5B9A\u952E: ${key}`);
      return { channelType: key.slice(0, sep), channelUserId: key.slice(sep + 1) };
    };
    const allRecords = () => db.prepare("SELECT channel_type, channel_user_id, session_id, thread_key, ticket_id, bound_at, updated_at FROM channel_bindings ORDER BY channel_type, channel_user_id").all().map(rowToRecord);
    const selectRow = (channelType, channelUserId) => db.prepare("SELECT channel_type, channel_user_id, session_id, thread_key, ticket_id, bound_at, updated_at FROM channel_bindings WHERE channel_type = ? AND channel_user_id = ?").get(channelType, channelUserId);
    return {
      get(key) {
        const { channelType, channelUserId } = splitKey(key);
        const row = selectRow(channelType, channelUserId);
        return row === void 0 ? void 0 : rowToRecord(row);
      },
      *entries() {
        for (const record of allRecords()) {
          yield [bindingKey(record.channelType, record.channelUserId), record];
        }
      },
      *keys() {
        for (const record of allRecords()) {
          yield bindingKey(record.channelType, record.channelUserId);
        }
      },
      get size() {
        const row = db.prepare("SELECT COUNT(*) AS n FROM channel_bindings").get();
        return row.n;
      },
      put(key, value) {
        const { channelType, channelUserId } = splitKey(key);
        if (value.channelType !== channelType || value.channelUserId !== channelUserId) {
          throw new Error("[channels] put \u8BB0\u5F55\u4E0E\u952E\u4E0D\u4E00\u81F4");
        }
        if (value.threadKey !== void 0 && value.threadKey.length === 0) {
          throw new Error("[channels] put threadKey \u4E0D\u80FD\u4E3A\u7A7A\u5B57\u7B26\u4E32");
        }
        if (value.ticketId !== void 0 && value.ticketId.length === 0) {
          throw new Error("[channels] put ticketId \u4E0D\u80FD\u4E3A\u7A7A\u5B57\u7B26\u4E32");
        }
        if (value.sessionId !== void 0 && value.sessionId.length === 0) {
          throw new Error("[channels] put sessionId \u4E0D\u80FD\u4E3A\u7A7A\u5B57\u7B26\u4E32");
        }
        const nowIso = (/* @__PURE__ */ new Date()).toISOString();
        db.prepare("INSERT INTO channel_bindings (channel_type, channel_user_id, session_id, thread_key, ticket_id, bound_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT(channel_type, channel_user_id) DO UPDATE SET session_id = excluded.session_id, thread_key = excluded.thread_key, ticket_id = excluded.ticket_id, updated_at = excluded.updated_at").run(channelType, channelUserId, value.sessionId ?? null, value.threadKey ?? null, value.ticketId ?? null, nowIso, nowIso);
        return Promise.resolve();
      },
      delete(key) {
        const { channelType, channelUserId } = splitKey(key);
        const removed = Number(db.prepare("DELETE FROM channel_bindings WHERE channel_type = ? AND channel_user_id = ?").run(channelType, channelUserId).changes);
        return Promise.resolve(removed > 0);
      },
      async deleteMany(keys) {
        let removed = 0;
        for (const key of keys) {
          if (await this.delete(key)) removed += 1;
        }
        return removed;
      },
      async update(key, fn) {
        const current = this.get(key);
        if (current === void 0) throw new Error(`[channels] update \u7F3A\u952E: ${key}`);
        const next = fn(current);
        await this.put(key, next);
        return next;
      }
    };
  }
  close() {
    this.db.close();
  }
}
export {
  ChannelBindingStore,
  bindingKey
};
