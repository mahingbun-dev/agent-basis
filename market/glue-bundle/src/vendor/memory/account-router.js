import { join } from "node:path";
import { MEMORY_SERVICE_ID, createMemory } from "./memory.js";
import { NotesStore } from "./notes.js";
import { BuiltinPiiGuard } from "./pii.js";
import { MEMORY_BEHAVIOR_HEADER } from "./index-builder.js";
class MemoryAccountDeniedError extends Error {
  constructor() {
    super("[memory] \u8BB0\u5FC6\u5F52\u5C5E\u8D26\u53F7\u89E3\u6790\u5931\u8D25(\u591A\u79DF\u6237 fail-closed):\u672C\u6B21\u4E0D\u843D\u5E93;\u8BF7\u4ECE\u5DE5\u4F5C\u533A\u5185\u53D1\u8D77\u4F1A\u8BDD\u540E\u91CD\u8BD5");
    this.name = "MemoryAccountDeniedError";
  }
}
function isMemoryAccountDeniedError(error) {
  return error instanceof MemoryAccountDeniedError;
}
function createDeniedMemory(reason = "\u8D26\u53F7\u89E3\u6790\u5931\u8D25") {
  const denied = new MemoryAccountDeniedError();
  const piiGuard = new BuiltinPiiGuard();
  const notes = new NotesStore(join(".eterna-denied", "NOTES"), piiGuard);
  const deniedMemory = {
    id: MEMORY_SERVICE_ID,
    notes,
    entities: void 0,
    piiGuard,
    writeEntity(_input) {
      throw new MemoryAccountDeniedError();
    },
    writeNote() {
      throw denied;
    },
    appendNote() {
      throw denied;
    },
    readEntity() {
      return null;
    },
    search() {
      return Promise.resolve([]);
    },
    forget(subject, key) {
      void subject;
      void key;
      return { forgotten: 0, records: [] };
    },
    review() {
      return null;
    },
    listForReview() {
      return [];
    },
    prunePending() {
      return { expired: 0, overflow: 0, expiredIds: [], overflowIds: [] };
    },
    touch() {
      return 0;
    },
    supersede() {
      return null;
    },
    buildIndex(options = {}) {
      const header = options.behaviorHeader ?? MEMORY_BEHAVIOR_HEADER;
      const text = `${header}
## \u8BB0\u5FC6\u7D22\u5F15
(\u5F53\u524D\u4F1A\u8BDD\u7684\u8BB0\u5FC6\u5F52\u5C5E\u4E0D\u53EF\u7528:\u591A\u79DF\u6237\u9694\u79BB\u751F\u6548\u4E2D,\u672C\u6B21\u4E0D\u8BFB\u5199\u8BB0\u5FC6)`;
      return { text, total: 0, included: 0, omitted: 0, estimatedTokens: 0 };
    },
    recordDomainResolve(_entry) {
    },
    recordCorrection(_entry) {
    },
    metrics() {
      return {
        reviews: { approved: 0, rejected: 0, acceptanceRate: null },
        reviewLatencyMs: { count: 0, medianMs: null, maxMs: null },
        corrections: { count: 0, portraitEntries: 0, correctionRate: null },
        domainResolves: { total: 0, bound: 0, workspace: 0, merged: 0, promoted: 0, candidate: 0, none: 0 }
      };
    },
    dispose() {
    }
  };
  void reason;
  void denied;
  return deniedMemory;
}
class MemoryAccountRouter {
  #dirOf;
  #create;
  #maxInstances;
  #idleMs;
  #now;
  #pool = /* @__PURE__ */ new Map();
  #disposed = false;
  constructor(options) {
    this.#dirOf = options.dirOf;
    this.#create = options.create;
    this.#maxInstances = options.maxInstances ?? 8;
    this.#idleMs = options.idleMs ?? 6e5;
    this.#now = options.now ?? (() => Date.now());
  }
  /**
   * 账号 → Memory(池内复用或新建)。目录解析失败/已 dispose 返回 undefined
   * (调用方 fail-closed:换 createDeniedMemory 或拒绝服务,不隐式建目录)。
   * 每次调用先做一轮惰性回收(闲置超时的实例 close 出池)。
   */
  forAccount(account) {
    if (this.#disposed) return void 0;
    this.#reapIdle();
    const existing = this.#pool.get(account);
    if (existing !== void 0) {
      existing.lastUsedAt = this.#now();
      this.#pool.delete(account);
      this.#pool.set(account, existing);
      return existing.memory;
    }
    const dir = this.#dirOf(account);
    if (dir === void 0) return void 0;
    const memory = this.#create(dir, account);
    this.#pool.set(account, { memory, lastUsedAt: this.#now() });
    this.#evictOverCap();
    return memory;
  }
  /** 池内当前实例数(测试/巡检面)。 */
  get size() {
    return this.#pool.size;
  }
  /** 全关(插件配逆;幂等)。 */
  dispose() {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const entry of this.#pool.values()) entry.memory.dispose();
    this.#pool.clear();
  }
  #reapIdle() {
    const now = this.#now();
    for (const [account, entry] of this.#pool) {
      if (now - entry.lastUsedAt > this.#idleMs) {
        entry.memory.dispose();
        this.#pool.delete(account);
      }
    }
  }
  #evictOverCap() {
    while (this.#pool.size > this.#maxInstances) {
      const oldest = this.#pool.keys().next();
      if (oldest.done === true) break;
      const entry = this.#pool.get(oldest.value);
      entry?.memory.dispose();
      this.#pool.delete(oldest.value);
    }
  }
}
function createDefaultAccountMemory(dir, pii) {
  return createMemory({
    workspaceDir: join(dir, "NOTES"),
    dbPath: join(dir, ".eterna", "memory.sqlite3"),
    ...pii !== void 0 ? { pii } : {}
  });
}
export {
  MemoryAccountDeniedError,
  MemoryAccountRouter,
  createDefaultAccountMemory,
  createDeniedMemory,
  isMemoryAccountDeniedError
};
