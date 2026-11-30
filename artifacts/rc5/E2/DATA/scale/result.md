# RC5-DATA-009-SCALE · ≥50 并发 24h + 每 2h 全库 integrity

- 依据：48 §4.5（macOS bind/FUSE 门禁）
- 窗口：2026-11-20T07:37:17.784Z → 2026-11-21T07:37:17.784Z（86400s）；实际 86400s
- 并发：50 个持久会话；读每 60s、写每 300s、全库 integrity 每 7200s
- 容器：`eterna-rc5-scale`，镜像 `sha256:22fe8acb436f2ce24ea7a6b790b08462b9b769e10b98acb096590352b739bcfb`，数据根 `/Users/sunny/eterna-data/test-rc5/scale`

## 结论

**PASS**。windowComplete=true；读失败=0、写失败=0；integrity 失败=0；SQLITE_BUSY/locked 命中=0。

## 明细

- 读写总量：读 71500 成功 / 0 失败；写 14300 成功 / 0 失败
- 末次 integrity：access/users.db=ok；.eterna/memory.sqlite3=ok；knowledge-admin/access.sqlite3=ok
- 采样：`/Users/sunny/code/agent-basis-rc5/artifacts/rc5/E2/DATA/scale/ticks.jsonl`（2859 ticks）、运行日志 `/Users/sunny/code/agent-basis-rc5/artifacts/rc5/E2/DATA/scale/run.log`

## 判定

- PASS 条件：窗口满 + 0 读写失败 + 0 integrity 失败 + 0 SQLITE_BUSY/locked。
- 未满窗口一律 NOTRUN（不得用短时采样冒充 24h）。