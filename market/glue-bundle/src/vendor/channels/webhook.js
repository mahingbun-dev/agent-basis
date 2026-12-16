import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
class WebhookGateway {
  options;
  maxBodyBytes;
  pathPrefix;
  server;
  constructor(options) {
    this.options = options;
    this.maxBodyBytes = options.maxBodyBytes ?? 1024 * 1024;
    const prefix = options.pathPrefix ?? "";
    this.pathPrefix = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
  }
  /** HMAC-SHA256 验签(timing-safe 比对;长度不等直接否决)。 */
  verifySignature(channelType, rawBody, headerValue) {
    const config = this.options.secrets[channelType];
    if (config === void 0 || headerValue === void 0) return false;
    if (headerValue.length === 0) return false;
    const scheme = config.scheme ?? "sha256=";
    const providedHex = headerValue.toLowerCase().startsWith(scheme) ? headerValue.slice(scheme.length) : headerValue;
    const expected = createHmac("sha256", config.secret).update(rawBody).digest();
    const provided = Buffer.from(providedHex, "hex");
    if (provided.length !== expected.length || !/^[0-9a-f]+$/i.test(providedHex)) return false;
    return timingSafeEqual(provided, expected);
  }
  /** 返回本网关对某 raw body 的期望签名(测试/运维对拍用)。 */
  sign(channelType, rawBody) {
    const config = this.options.secrets[channelType];
    if (config === void 0) throw new Error(`[channels] \u672A\u914D\u7F6E\u6E20\u9053\u5BC6\u94A5: ${channelType}`);
    const scheme = config.scheme ?? "sha256=";
    return scheme + createHmac("sha256", config.secret).update(rawBody).digest("hex");
  }
  /** 启动 http server;返回 url 与配逆 close。 */
  async start() {
    const server = createServer((req, res) => {
      this.handle(req, res).catch((error) => {
        this.respond(res, 500, { error: "internal" }, error instanceof Error ? error.message : String(error));
      });
    });
    this.server = server;
    const host = this.options.host ?? "127.0.0.1";
    const port = this.options.port ?? 0;
    await new Promise((resolve, reject) => {
      const onError = (error) => {
        reject(error);
      };
      server.once("error", onError);
      server.listen(port, host, () => {
        server.off("error", onError);
        resolve();
      });
    });
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("[channels] \u65E0\u6CD5\u83B7\u53D6\u76D1\u542C\u5730\u5740");
    }
    const url = new URL(`http://${host}:${address.port}${this.pathPrefix}`);
    return {
      url,
      close: async () => {
        await new Promise((resolve, reject) => {
          server.closeAllConnections();
          server.close((error) => {
            if (error !== void 0 && error.message !== "Server is not running") reject(error);
            else resolve();
          });
        });
      }
    };
  }
  /** 供测试直连的当前 server(未启动时 false)。 */
  get listening() {
    return this.server?.listening ?? false;
  }
  /**
   * 请求管线(39 号 §3-E8 宿主挂载 seam):按 pathPrefix 切前缀后路由两条路径。
   * 公开给组合层把网关挂上宿主 webServer 的 prefix 路由(glue channels-plugin:
   * POST {prefix}/webhook/:channelType 与 GET|POST {prefix}/approval/:token)——
   * 验签/路由/状态码契约仍由本方法单一实现,glue 不复制语义。start() 的自起
   * server 也走同一方法(createServer 回调),两条挂载形态行为逐字节一致。
   */
  async handle(req, res) {
    const url = new URL(req.url ?? "/", "http://gateway.local");
    const path = url.pathname;
    const approvalMatch = /^\/approval\/([A-Za-z0-9_-]+)$/.exec(path.slice(this.pathPrefix.length));
    if (approvalMatch !== null) {
      if (req.method !== "GET" && req.method !== "POST") {
        this.respond(res, 405, { error: "method-not-allowed" });
        return;
      }
      const token = approvalMatch[1] ?? "";
      await this.handleApprovalToken(token, res);
      return;
    }
    const webhookMatch = /^\/webhook\/([a-z0-9_-]+)$/.exec(path.slice(this.pathPrefix.length));
    if (webhookMatch !== null) {
      const channelType = webhookMatch[1] ?? "";
      if (req.method !== "POST") {
        this.respond(res, 405, { error: "method-not-allowed" });
        return;
      }
      await this.handleWebhook(channelType, req, res);
      return;
    }
    this.respond(res, 404, { error: "not-found" });
  }
  async handleWebhook(channelType, req, res) {
    if (this.options.secrets[channelType] === void 0) {
      this.respond(res, 404, { error: "unknown-channel" });
      return;
    }
    const raw = await this.readBody(req, res);
    if (raw === void 0) return;
    const headerName = this.options.secrets[channelType].header ?? "x-dsh-signature";
    const headerValue = req.headers[headerName];
    const signature = Array.isArray(headerValue) ? headerValue[0] : headerValue;
    if (!this.verifySignature(channelType, raw, signature)) {
      this.respond(res, 401, { error: "invalid-signature" });
      return;
    }
    let envelope;
    try {
      envelope = this.parseEnvelope(raw);
    } catch (error) {
      this.respond(res, 400, { error: "bad-envelope" }, error instanceof Error ? error.message : void 0);
      return;
    }
    if (envelope.type === "approval_click") {
      const redemption = this.redeemToken(envelope.token);
      if (!redemption.ok) {
        this.respond(res, 410, { error: redemption.reason });
        return;
      }
      await this.options.sessionPort.answerApproval({
        approvalRequestId: redemption.approvalRequestId,
        sessionId: redemption.sessionId,
        decision: redemption.decision,
        via: this.channelTypeOf(channelType)
      });
      this.respond(res, 202, { accepted: true, approvalRequestId: redemption.approvalRequestId });
      return;
    }
    const target = this.options.bindings.resolveThread(channelType, envelope.channelUserId);
    if (target === void 0) {
      this.respond(res, 404, { error: "unknown-binding" });
      return;
    }
    const sources = this.options.sources;
    if (target.threadKey !== void 0 && sources !== void 0) {
      const disposition = sources.registry.deliverMessage(
        sources.kindId ?? "webhook",
        {
          channelType: this.channelTypeOf(channelType),
          channelUserId: envelope.channelUserId,
          text: envelope.text,
          ...envelope.messageId !== void 0 && { messageId: envelope.messageId },
          occurredAt: (/* @__PURE__ */ new Date()).toISOString()
        },
        target,
        sources.sink
      );
      this.respond(res, 202, { accepted: true, disposition });
      return;
    }
    const sessionId = target.sessionId;
    if (sessionId === void 0) {
      this.respond(res, 404, { error: "unknown-binding" });
      return;
    }
    await this.options.sessionPort.deliverInbound({
      channelType: this.channelTypeOf(channelType),
      channelUserId: envelope.channelUserId,
      sessionId,
      text: envelope.text,
      ...envelope.messageId !== void 0 && { messageId: envelope.messageId },
      occurredAt: (/* @__PURE__ */ new Date()).toISOString()
    });
    this.respond(res, 202, { accepted: true, sessionId });
  }
  async handleApprovalToken(token, res) {
    const redemption = this.redeemToken(token);
    if (!redemption.ok) {
      const status = redemption.reason === "unknown-token" ? 404 : 410;
      this.respond(res, status, { error: redemption.reason });
      return;
    }
    await this.options.sessionPort.answerApproval({
      approvalRequestId: redemption.approvalRequestId,
      sessionId: redemption.sessionId,
      decision: redemption.decision,
      via: "email"
    });
    this.respond(res, 202, { accepted: true, approvalRequestId: redemption.approvalRequestId });
  }
  redeemToken(token) {
    const tokens = this.options.tokens;
    if (tokens === void 0) return { ok: false, reason: "no-token-service" };
    return tokens.redeem(token);
  }
  channelTypeOf(channelType) {
    switch (channelType) {
      case "email":
      case "wechat":
      case "wecom":
      case "feishu":
      case "dingtalk":
        return channelType;
      default:
        return "webhook";
    }
  }
  parseEnvelope(raw) {
    let parsed;
    try {
      parsed = JSON.parse(raw.toString("utf8"));
    } catch {
      throw new Error("body \u4E0D\u662F\u5408\u6CD5 JSON");
    }
    if (typeof parsed !== "object" || parsed === null) throw new Error("\u4FE1\u5C01\u5FC5\u987B\u662F\u5BF9\u8C61");
    const envelope = parsed;
    if (envelope.type === "message") {
      if (typeof envelope.channelUserId !== "string" || envelope.channelUserId.length === 0) {
        throw new Error("message \u4FE1\u5C01\u7F3A channelUserId");
      }
      if (typeof envelope.text !== "string") throw new Error("message \u4FE1\u5C01\u7F3A text");
      const messageId = envelope.messageId;
      return {
        type: "message",
        channelUserId: envelope.channelUserId,
        text: envelope.text,
        ...typeof messageId === "string" && messageId.length > 0 && { messageId }
      };
    }
    if (envelope.type === "approval_click") {
      if (typeof envelope.token !== "string" || envelope.token.length === 0) {
        throw new Error("approval_click \u4FE1\u5C01\u7F3A token");
      }
      return { type: "approval_click", token: envelope.token };
    }
    throw new Error("\u672A\u77E5\u4FE1\u5C01 type");
  }
  async readBody(req, res) {
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > this.maxBodyBytes) {
        this.respond(res, 413, { error: "payload-too-large" });
        return void 0;
      }
      chunks.push(buf);
    }
    return Buffer.concat(chunks);
  }
  respond(res, status, body, detail) {
    const payload = detail === void 0 ? body : { ...body, detail };
    res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(payload));
  }
}
export {
  WebhookGateway
};
