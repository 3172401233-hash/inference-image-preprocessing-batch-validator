# inference-image-preprocessing-batch-validator

多租户图像预处理**动态 batch 运行时 + 确定性校验器 + 性能/隔离验收台**（Node.js ≥ 24.16，零第三方依赖，纯 ESM，`node:test`）。

题目要求的四条硬不变量与三条 SLA 门都由代码结构保证，并由 `npm test` 与 `npm run acceptance` 实际运行混合尺寸、多租户、取消风暴和异常负载来验证：

| 要求 | 保证方式 | 验收断言 |
| --- | --- | --- |
| 跨请求尺寸/宽高比污染为零 | `planResize(metadata, spec)` 纯函数，每请求独立冻结 spec/plan；批画布按各自 ROI 融合写入；校验器用规范几何逐请求重算 | 240 请求×10 种尺寸矩阵×8 租户，`mismatch=0 / wrongSizes=0` |
| 错误缓存命中为零 | key 绑定 `tenant + contentHash + 全参数指纹`（默认再含 requestId）；缓存只存 padding 前内容张量；命中前校验 owner 身份；仅完全成功才写缓存 | `cachePollution=0`；legacy batch key 负对照必被检出（40 条 finding） |
| 取消后后台资源泄漏为零 | 阶段边界 + 内核逐行 AbortSignal 检查；可取消延迟定时器登记到 `ResourceRegistry` 并在 abort 时清除；batcher 立即摘除排队请求；worker 池可终止 | 三轮取消风暴后 `registry.idle`、`pendingTimers=0`、`unhandledRejections=0`、缓存无中毒条目 |
| 租户隔离 | key/缓存 owner/队列按租户命名空间；窗口按租户轮询公平聚合，单租户洪泛不能占满批次 | 洪泛租户 60 请求 + 4 租户各 4 请求全部正确结算，窗口混合多租户 |
| 批处理吞吐 ≥ 逐请求 +10% | 时间窗/最大批聚合 + 共享 BCHW 融合装配 + 可选 `WorkerKernelPool` 并行批内核（Transferable） | 全量实测中位加速 **≈1.78×**；`npm test` 并行负载下仍 ≥1.26×（门限 1.10） |
| 峰值内存 ≤ 1.5× | 融合单缓冲、有界缓存、worker 数量受限；子进程 VmHWM 对比 | 实测比值 **≈1.22–1.33**（门限 1.5） |
| 正常请求 P99 不因异常请求显著恶化 | 租户轮询窗口 + 窗口内最短作业优先（重几何/慢故障排末尾）+ 分块协作让出 + 取消即时释放 | 对抗混合 vs 纯正常基线 P99 比值 **≈1.2–1.6**（门限 2.0），正常请求 100% 成功 |

> 所有像素都是由 `contentHash` 种子生成的确定性合成张量（最近邻重采样 + 中心/左上裁剪 + 可选 normalize + 常量 padding），**不解码真实图片、不调用视觉模型**，因此结果可复现、可逐字节断言，测试零网络。

## 快速运行

```bash
node --version          # v24.16.0（使用内置 node:test / node:crypto / node:worker_threads）
npm test                # 43 个用例：30 个正确性/恢复用例 + 内核一致性 + batcher + 性能门
npm run acceptance      # 完整 SLA 验收（240 请求/5 轮/3 worker/子进程内存探针），写 reports/acceptance-report.json
npm run acceptance:fast # 快速 SLA 验收（96 请求/4 轮/2 worker），写 reports/acceptance-fast-report.json
npm run demo            # 3 个声明式场景：正常混排+脚本失败+恢复、aspect 泄漏检测自愈、batch-key 污染闭环
npm run validate:happy
npm run validate:aspect-leak
npm run validate:cache-pollution
npm run test:unit       # 仅原有正确性/恢复套件
npm run test:runtime    # 内核一致性 + 动态 batcher + 性能门
```

`npm test` 中的 `test/performance-gates.test.js` 会以 fast profile 运行整套门并断言全部通过；`npm run acceptance` 是可独立执行、带 JSON 报告和退出码的验收台（任何门失败 `exit code 1`）。

代表性全量结果（本机 16 核 WSL2，且与其他评测任务并行时测得；数值随负载波动，门使用多轮中位数与配对交替测量留有余量）：

```
correctness   requests=240 fulfilled=240 mismatches=0 wrongSizes=0 pollution=0 cacheSize=240
              negative control detected=true (pollution findings 40)
cancellation  stormA preAborted=160 cache=0; stormB 160 settled; stormC worker-pool 48 settled
              registry idle=true activeOps=0 workerJobs=0 timers=0 pendingTimeouts=0 unhandled=0
p99-fairness  ratio=1.62 (limit 2.0); normal 128/128 in both runs; adversaries heavy=24 slow=8 cancel=16 other=0
throughput    per-request median=592ms (405 req/s); batch workers=3 median=334ms (720 req/s); speedup=1.776x (gate>=1.10)
peak-memory   per-request peakRSS=306MB; batch peakRSS=372MB; ratio=1.216 (limit 1.5)
```

## 架构与根因修复

### 1. 纯函数几何，杜绝尺寸/aspect 串用（`src/geometry.js`、`src/kernel.js`）

- `normalizeResizeSpec` 每请求返回独立冻结的 spec；`planResize(metadata, spec)` 不读不写任何模块级/共享状态，输出 `scale / resized / crop / content / aspectPreservedAtResize`。
- 四种策略 `min_edge | fit | cover | stretch` 与 `center | top-left | none` 裁剪均有确定性坐标；`comparePlans` 供校验器逐字段比对。
- `kernel.js` 的快速内核与 `imaging.js` 参考内核**逐字节一致**（`test/kernel-parity.test.js` 覆盖整个尺寸矩阵），但使用预计算坐标映射、内联像素公式和批量行拷贝；重循环按行检查 `AbortSignal`，并可按行块协作让出。
- `assembleFused` 把每个请求的内容直接写入共享 `BCHW` 缓冲的各自槽位，padding 由零初始化（非零 pad 值按槽填充），mask 行置 1；`item.padded / item.mask` 是共享缓冲上的零拷贝 CHW 视图，布局与 `composePadding + stackBatch` 完全相同（有字节一致性测试）。
- 故障参照 `createAspectLeakPlanner()` 刻意把 `min_edge` 的 aspect 存入闭包并污染后续请求（如 `1080x1920` fit 224 应为 `126x224`，泄漏成 `126x71`），默认路径不使用；校验器与恢复流程证明检测→失效→reset→重算闭环。

### 2. 租户/内容/参数归属的缓存（`src/keys.js`、`src/cache.js`）

- 默认 key：`pp:<tenantId>:<requestId>:<sha256({v,tenant,request,image,content,params})`；参数指纹 `paramsFingerprint(spec, normalize)` 覆盖所有影响内容张量的几何/归一化，**batch 画布与 padding 对齐不进 key**（padding 在命中之后才做）。
- `requestScopedKeyStrategy({ includeRequestId:false })` 提供**内容寻址**模式：同租户+同 contentHash+同参数可跨 requestId 共享，但租户边界仍在 key 内；跨租户同 requestId 绝不碰撞（`test/dynamic-batcher.test.js` 断言）。
- `PreprocessCache` 条目带 `owner {requestId,tenantId,imageId,contentHash,paramsHash}`，记录 `overwrites / collisions / hits`；读取后用 `ownerIdentityMatches` 校验，异主命中产生 `cross-owner-hit` finding，并按 `collisionPolicy: reject | serve | isolate` 处理。
- 只有走完 `cache-write` 阶段的完全成功请求才写缓存；取消/失败不产生条目。`NullCache` 供吞吐基准隔离缓存成本。
- 遗留缺陷策略 `batchScopedKeyStrategy`（所有请求共享 `batch:<batchId>` key）和静态字符串 key 仅作为被审计的故障参照；`runValidation({ cacheKey:'batch' })` 在混合负载上必然产生 `key-collision / cross-owner-hit / cache-overwrite`。

### 3. 取消传播与资源登记（`src/resources.js`、`src/batcher.js`、`src/worker-pool.js`）

- `ResourceRegistry` 计数 `activeOps / activeWorkerJobs / timers`，提供 `trackOp / trackWorkerJob / registerTimer / setTimeoutTracked / whenIdle / clearAllTimers / snapshot`。
- 处理器每个阶段边界 `throwIfAborted`；渲染内核逐行检查；`faults.js` 的 `delayMs + slowOnly` 慢故障通过 `cancellableDelay` 等待，定时器登记且 abort 时立即 `clearTimeout` 并注销。
- `DynamicBatcher.submit(request, { signal })`：预 aborted 直接结算 canceled 且不入队；排队中 abort 立即从租户队列摘除并结算；进入窗口后信号随请求传入处理器，只取消该请求。`close()` 停止接收、清 flush 定时器、`whenDrained` 等待在途窗口，并关闭 worker 池。
- `WorkerKernelPool` 是固定大小（默认 2–3，上限 8）的线程池：worker 运行同一确定性内核，内容 Float32 缓冲以 Transferable 回传；排队/运行中取消有明确语义；worker 异常/退出自动替换；`close()` terminate 全部 worker 并释放登记计数。
- 验收的泄漏门包含三轮风暴（预取消 160、1–6ms 中途取消 160、worker 池取消 48），并用 `process._getActiveHandles()` 交叉核对 Timeout 句柄与 `unhandledRejection` 监听。

### 4. 动态 batch 调度与公平性（`src/batcher.js`）

- 触发：`maxBatchSize`（满即刷）与 `maxWaitMs`（时间窗，低流量不饿死）；`maxInFlightWindows` 限制并发窗口。
- 成批公平：按租户队列 Map 顺序轮询，每轮每租户取一个请求直到批上限，使每个窗口天然混合多租户；单租户洪泛无法占满窗口。
- 窗口内 `shortest-first` 排序：按 `planResize` 的输出像素量估计成本，重几何排后；带 `delayMs` 的慢故障请求强制排末尾，避免其异步等待造成队头阻塞。
- 每个窗口交给 `DynamicBatchPreprocessor.processBatch`：阶段化管线 + 融合装配 + 逐请求失败/取消隔离，返回与 `runValidation` 一致的 item/result 结构。

### 5. 校验、报告与恢复（`src/validator.js`、`src/recovery.js`、`src/orchestrator.js`、`src/scenario.js`）

- `buildValidationReport(result, batch, { cache })` 产出 `wrongSizes[]`（`aspect-ratio-override / dimension-mismatch / roi-mismatch / tensor-shape-mismatch / cache-content-mismatch / invalid-config`）、`cachePollution[]`（`key-collision / cross-owner-hit / cache-overwrite`）与规范化 `failures`。
- `planRecovery` 按固定顺序生成动作：`switch-key-strategy → invalidate-cache-key → purge-polluted-keys → reset-planner-state → recompute-request / retry-canceled`；`RecoveryManager` 执行并返回每个动作状态与重算结果。**先失效污染 key、再 reset 有状态 planner、最后重算**，否则重算会命中旧错误缓存（有测试覆盖）。
- `runValidation(input)` 是端到端入口，返回 `{ processor, bus, result, report, recoveryActions }`；`runScenario(scenario)` 供 CLI/demo/声明式 JSON 使用。

## 编程接口

```js
import {
  runValidation,            // 单批端到端：处理 + 报告 + 恢复计划
  DynamicBatcher,            // 长期运行的动态批调度器（submit -> Promise<item>）
  DynamicBatchPreprocessor,  // 两阶段批处理器（几何/缓存/取消/融合装配）
  WorkerKernelPool, createWorkerRenderer, // 可选并行内核
  PreprocessCache, requestScopedKeyStrategy, // 缓存与 key 策略
  runAcceptance,             // 五道门验收台（返回结构化 report）
  buildLoadProfile, buildAdversarialProfile, verifyItemAgainstCanonical,
} from './src/index.js';

// 动态 batch 服务
const batcher = new DynamicBatcher({
  maxBatchSize: 16, maxWaitMs: 2, maxInFlightWindows: 4, orderWindow: 'shortest-first',
  processOptions: { padding: { align: 'center', value: 0, canvas: { width: 224, height: 224 } }, cache },
});
const item = await batcher.submit(request, { signal: controller.signal });
// item.status: 'fulfilled' | 'rejected' | 'canceled'；fulfilled 时含 content / padded / mask / roi / plan / cache
await batcher.close();      // 排空并释放全部资源（含 worker 池）

// 性能验收（fast | full 配置）
const report = await runAcceptance({ fast: true });   // report.passed === true
```

`runValidation` 输入覆盖：`batch.requests[].image`（`imageId/tenantId/width/height/channels/contentHash`）、`resize`（`strategy/shortSide|target/crop/normalize`）、`padding`/`batch.padding`（`canvas:'max'|{width,height}`、`align`、`value`；请求级 `pad` 覆盖）、`cacheKey`（`'request'|'batch'|静态串|策略对象|函数`）、`failureEvents[]`（含 `delayMs/slowOnly`）、`signal` 或请求级 `request.signal`。

## 目录

```
src/
  geometry.js        # 纯几何计划/对比（根因修复点）+ 四种策略
  kernel.js          # 快速确定性内核 + 融合装配（与参考实现字节一致）
  imaging.js         # 参考合成像素/最近邻/crop/normalize/padding/stack（校验基准）
  tensor.js hash.js metadata.js errors.js events.js
  keys.js cache.js   # 租户/内容/参数 key 策略 + 带归属/碰撞记录的缓存 + NullCache
  faults.js          # 脚本故障/可取消慢故障 + 故意的 aspect 泄漏 planner
  resources.js       # ResourceRegistry + cancellableDelay + 句柄/ rejection 探测
  worker-pool.js kernel-worker.js # 可选 worker 并行批内核
  batch-processor.js # 阶段化批处理器（可注入 renderer、fused/stack 装配、取消/部分失败）
  batcher.js         # DynamicBatcher：窗口聚合/租户公平/SJF/并发/排空关闭
  validator.js recovery.js orchestrator.js scenario.js cli.js
  load-profile.js    # 确定性混合尺寸×多租户负载 + 对抗负载 + canonical 校验
  acceptance.js      # 五道门验收台（正确性/泄漏/P99/吞吐/内存）+ CLI
  memory-probe.js    # 独立进程峰值 RSS 探针
examples/            # 3 个场景 JSON + demo.js
test/                # 10 个 node:test 文件，43 个用例
reports/             # acceptance 报告产物（运行后生成）
```

## 接入真实服务

把 `kernel.js/imaging.js` 的合成像素替换为真实解码张量、把 `metadata.contentHash` 换成编码图哈希即可；几何、key 归属、缓存所有权、取消登记、batcher 公平调度、校验报告与恢复顺序保持不变。worker 池可替换为 GPU/推理批内核，`DynamicBatcher` 的窗口与隔离语义不变。
