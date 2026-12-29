// N10 / G2 固定 15 项公开虚构评测任务集（阅读 5 + 比较 5 + 证据不足 5，共 15 任务 × 3 次 = 45 次）。
// 声明：本文件全部组件名（组件甲–癸、引擎子–辰等）、URI（*.example.invalid）与段落正文均为本项目自建的
// 公开虚构模拟材料，不描述任何真实产品，不包含任何真实凭据或外部网络请求。

import { STARTER_DOC_A, STARTER_DOC_B } from '../integration/fixtures/starter-comparison.ts';

export type G2TaskCategory = 'reading' | 'comparison' | 'evidence_insufficient';

export interface G2TaskDocBlock {
  ordinal: number;
  block_type: 'paragraph';
  section_tag: string;
  text: string;
}

export interface G2TaskDocument {
  doc_key: string;
  canonical_uri: string;
  version_label: string;
  blocks: G2TaskDocBlock[];
}

export interface G2TaskQuestion {
  question_id: string;
  text: string;
  is_key: boolean;
}

export interface G2TaskClaimSeed {
  question_id: string;
  kind: 'reported_fact' | 'inference' | 'recommendation';
  statement: string;
  scope: {
    object?: string;
    version?: string;
    conditions?: string[];
  };
  /** 仅 fact 需要：引用本文任务文档中的 (doc_key, block ordinal)。 */
  evidence_refs?: Array<{ doc_key: string; block_ordinal: number }>;
  /** 仅 inference 需要：依赖前述 seed 的索引列表。 */
  depends_on_seed_indexes?: number[];
}

export interface G2TaskGapSeed {
  question_id: string;
  reason: string;
}

export interface G2BenchmarkTask {
  task_id: string;
  category: G2TaskCategory;
  title: string;
  goal: string;
  policy: 'standard' | 'reviewed';
  allow_partial_delivery: boolean;
  expected_delivery_status: 'delivered_complete' | 'delivered_partial';
  questions: G2TaskQuestion[];
  search_query: { question_id: string; query: string; expected_substring: string };
  documents: G2TaskDocument[];
  claim_seeds: G2TaskClaimSeed[];
  gap_seeds: G2TaskGapSeed[];
  rubric_checkpoints: string[];
}

function doc(
  doc_key: string,
  slug: string,
  version_label: string,
  paragraphs: Array<[string, string]>,
): G2TaskDocument {
  return {
    doc_key,
    canonical_uri: `https://fictional.example.invalid/g2/${slug}`,
    version_label,
    blocks: paragraphs.map(([section_tag, text], ordinal) => ({
      ordinal,
      block_type: 'paragraph',
      section_tag,
      text,
    })),
  };
}

/** 固定 15 项 G2 评测任务（5 阅读 + 5 比较 + 5 证据不足），顺序与内容在 G2 评测前冻结。 */
export const G2_BENCHMARK_TASKS: readonly G2BenchmarkTask[] = [
  // =========================================================================
  // 一、阅读类（5 项：R01–R05）
  // =========================================================================
  {
    task_id: 'g2_read_01',
    category: 'reading',
    title: '阅读：组件甲 2.1 导入与引用能力提取',
    goal: '基于虚构说明提取组件甲 2.1 的导入、模型链路与引用边界',
    policy: 'standard',
    allow_partial_delivery: true,
    expected_delivery_status: 'delivered_complete',
    questions: [
      { question_id: 'q1', text: '组件甲 2.1 支持哪些导入格式与 OCR 状态？', is_key: true },
      { question_id: 'q2', text: '组件甲 2.1 的默认重排配置是什么？', is_key: true },
    ],
    search_query: { question_id: 'q1', query: 'Markdown 文本 PDF OCR', expected_substring: '尚未提供' },
    documents: [
      {
        doc_key: 'doc_a',
        canonical_uri: STARTER_DOC_A.canonical_uri,
        version_label: STARTER_DOC_A.version_label,
        blocks: STARTER_DOC_A.blocks.map((b) => ({
          ordinal: b.ordinal,
          block_type: 'paragraph',
          section_tag: b.section_tag,
          text: b.text,
        })),
      },
    ],
    claim_seeds: [
      {
        question_id: 'q1',
        kind: 'reported_fact',
        statement: '组件甲 2.1 支持 Markdown 与文本 PDF 导入、全文检索及段落引用，但尚未提供扫描 PDF OCR。',
        scope: { object: '组件甲', version: '2.1' },
        evidence_refs: [{ doc_key: 'doc_a', block_ordinal: 0 }],
      },
      {
        question_id: 'q2',
        kind: 'reported_fact',
        statement: '组件甲 2.1 支持本地 embedding，默认重排服务为远端接口，说明未提供本地重排配置。',
        scope: { object: '组件甲', version: '2.1', conditions: ['默认配置'] },
        evidence_refs: [{ doc_key: 'doc_a', block_ordinal: 1 }],
      },
    ],
    gap_seeds: [],
    rubric_checkpoints: ['保留版本 2.1', '准确区分文本 PDF 与扫描 PDF OCR', '指出默认重排为远端接口'],
  },
  {
    task_id: 'g2_read_02',
    category: 'reading',
    title: '阅读：组件乙 1.4 离线声明边界提取',
    goal: '梳理组件乙 1.4 的本地 OCR 复核机制与离线声明边界',
    policy: 'standard',
    allow_partial_delivery: true,
    expected_delivery_status: 'delivered_complete',
    questions: [
      { question_id: 'q1', text: '组件乙 1.4 如何处理扫描 PDF 低质量页？', is_key: true },
      { question_id: 'q2', text: '参考配置是否构成整链完全离线验证？', is_key: true },
    ],
    search_query: { question_id: 'q2', query: '参考配置 完全离线 验证', expected_substring: '不构成整条系统完全离线的验证' },
    documents: [
      {
        doc_key: 'doc_b',
        canonical_uri: STARTER_DOC_B.canonical_uri,
        version_label: STARTER_DOC_B.version_label,
        blocks: STARTER_DOC_B.blocks.map((b) => ({
          ordinal: b.ordinal,
          block_type: 'paragraph',
          section_tag: b.section_tag,
          text: b.text,
        })),
      },
    ],
    claim_seeds: [
      {
        question_id: 'q1',
        kind: 'reported_fact',
        statement: '组件乙 1.4 对扫描 PDF 使用本地 OCR，并将识别质量低的页标记为待复核。',
        scope: { object: '组件乙', version: '1.4' },
        evidence_refs: [{ doc_key: 'doc_b', block_ordinal: 0 }],
      },
      {
        question_id: 'q2',
        kind: 'reported_fact',
        statement: '组件乙 1.4 参考配置未覆盖全部插件、遥测或浏览器网络行为，因此不构成整条系统完全离线验证。',
        scope: { object: '组件乙', version: '1.4', conditions: ['仅参考配置'] },
        evidence_refs: [{ doc_key: 'doc_b', block_ordinal: 1 }],
      },
    ],
    gap_seeds: [],
    rubric_checkpoints: ['保留版本 1.4', '不把参考配置夸大为完全离线', '注明低质量页待复核'],
  },
  {
    task_id: 'g2_read_03',
    category: 'reading',
    title: '阅读：虚构组件丙 0.9 权限撤回与删除规则',
    goal: '提取虚构组件丙 0.9 的权限撤回生效边界与客户端下载召回限制',
    policy: 'standard',
    allow_partial_delivery: true,
    expected_delivery_status: 'delivered_complete',
    questions: [
      { question_id: 'q1', text: '权限撤回后历史快照和缓存如何处理？', is_key: true },
      { question_id: 'q2', text: '已被用户下载到本地的报告能否事后远程召回？', is_key: true },
    ],
    search_query: { question_id: 'q1', query: '权限撤回 策略纪元 历史快照', expected_substring: '策略纪元' },
    documents: [
      doc('doc_c', 'component-c-0.9', '0.9', [
        ['C§1', '虚构组件丙 0.9 在权限撤回时推进策略纪元；历史快照、缓存和旧回执重放均须重查当前授权，不能绕过撤回。'],
        ['C§2', '通过服务再次读取交付产物受实时授权约束；但已经被用户下载到客户端设备的字节无法事后远程召回。'],
      ]),
    ],
    claim_seeds: [
      {
        question_id: 'q1',
        kind: 'reported_fact',
        statement: '虚构组件丙 0.9 权限撤回会推进策略纪元，历史快照、缓存与重放均须重查实时授权。',
        scope: { object: '虚构组件丙', version: '0.9' },
        evidence_refs: [{ doc_key: 'doc_c', block_ordinal: 0 }],
      },
      {
        question_id: 'q2',
        kind: 'reported_fact',
        statement: '虚构组件丙 0.9 明确说明已被用户下载到客户端设备的字节无法事后远程召回。',
        scope: { object: '虚构组件丙', version: '0.9' },
        evidence_refs: [{ doc_key: 'doc_c', block_ordinal: 1 }],
      },
    ],
    gap_seeds: [],
    rubric_checkpoints: ['保留版本 0.9', '准确陈述客户端下载召回边界'],
  },
  {
    task_id: 'g2_read_04',
    category: 'reading',
    title: '阅读：虚构组件丁 3.2 版本不可变与重解析说明',
    goal: '提取虚构组件丁 3.2 的内容版本分离与重解析行为',
    policy: 'standard',
    allow_partial_delivery: true,
    expected_delivery_status: 'delivered_complete',
    questions: [
      { question_id: 'q1', text: '同 URI 内容变更或解析器升级后旧引用如何处理？', is_key: true },
    ],
    search_query: { question_id: 'q1', query: '重解析 旧引用 新修订', expected_substring: '不原地改绑' },
    documents: [
      doc('doc_d', 'component-d-3.2', '3.2', [
        ['D§1', '虚构组件丁 3.2 将来源、获取记录、不可变内容版本与解析修订分离存储；同字节换解析配置生成新解析修订，旧引用不原地改绑。'],
        ['D§2', '更新版本导入后只生成受影响结论清单，等待复核，不会静默覆盖既有历史报告。'],
      ]),
    ],
    claim_seeds: [
      {
        question_id: 'q1',
        kind: 'reported_fact',
        statement: '虚构组件丁 3.2 在换解析配置或导入新版时生成新修订，旧引用不原地改绑且不静默覆盖历史报告。',
        scope: { object: '虚构组件丁', version: '3.2' },
        evidence_refs: [
          { doc_key: 'doc_d', block_ordinal: 0 },
          { doc_key: 'doc_d', block_ordinal: 1 },
        ],
      },
    ],
    gap_seeds: [],
    rubric_checkpoints: ['保留版本 3.2', '准确引用双段落'],
  },
  {
    task_id: 'g2_read_05',
    category: 'reading',
    title: '阅读：虚构组件戊 1.1 预算与异常核对规则',
    goal: '提取虚构组件戊 1.1 的预算预留、未知结果占位与重试记账规则',
    policy: 'standard',
    allow_partial_delivery: true,
    expected_delivery_status: 'delivered_complete',
    questions: [
      { question_id: 'q1', text: '外部调用结果不明时预算占用如何处理？', is_key: true },
    ],
    search_query: { question_id: 'q1', query: '结果不明 预算 占用 核对', expected_substring: 'held_unknown' },
    documents: [
      doc('doc_e', 'component-e-1.1', '1.1', [
        ['E§1', '虚构组件戊 1.1 在派发外部请求前预留预算，所有重试计入预算；结果不明时保留 held_unknown 占用，核对前不得归零或自动重放。'],
      ]),
    ],
    claim_seeds: [
      {
        question_id: 'q1',
        kind: 'reported_fact',
        statement: '虚构组件戊 1.1 对结果不明的外部调用保留 held_unknown 预算占用，核对前不得归零或自动重放，且重试计入预算。',
        scope: { object: '虚构组件戊', version: '1.1' },
        evidence_refs: [{ doc_key: 'doc_e', block_ordinal: 0 }],
      },
    ],
    gap_seeds: [],
    rubric_checkpoints: ['保留版本 1.1', '明确 held_unknown 与禁止自动重放'],
  },

  // =========================================================================
  // 二、比较类（5 项：C01–C05）
  // =========================================================================
  {
    task_id: 'g2_cmp_01',
    category: 'comparison',
    title: '比较：组件甲 2.1 vs 组件乙 1.4（STARTER 标准三维比较）',
    goal: '按导入能力、本地模型链路与引用溯源三个维度比较组件甲 2.1 与组件乙 1.4',
    policy: 'standard',
    allow_partial_delivery: true,
    expected_delivery_status: 'delivered_complete',
    questions: [
      { question_id: 'q_import', text: '导入与 OCR 能力差异？', is_key: true },
      { question_id: 'q_local', text: '本地模型链路与离线边界差异？', is_key: true },
      { question_id: 'q_cite', text: '引用溯源能力差异？', is_key: true },
      { question_id: 'q_bench', text: '吞吐或硬件基准测试如何？', is_key: false },
    ],
    search_query: { question_id: 'q_import', query: '扫描 PDF OCR 本地', expected_substring: 'OCR' },
    documents: [
      {
        doc_key: 'doc_a',
        canonical_uri: STARTER_DOC_A.canonical_uri,
        version_label: STARTER_DOC_A.version_label,
        blocks: STARTER_DOC_A.blocks.map((b) => ({
          ordinal: b.ordinal,
          block_type: 'paragraph',
          section_tag: b.section_tag,
          text: b.text,
        })),
      },
      {
        doc_key: 'doc_b',
        canonical_uri: STARTER_DOC_B.canonical_uri,
        version_label: STARTER_DOC_B.version_label,
        blocks: STARTER_DOC_B.blocks.map((b) => ({
          ordinal: b.ordinal,
          block_type: 'paragraph',
          section_tag: b.section_tag,
          text: b.text,
        })),
      },
    ],
    claim_seeds: [
      {
        question_id: 'q_import',
        kind: 'reported_fact',
        statement: '组件甲 2.1 尚未提供扫描 PDF OCR，而组件乙 1.4 提供本地 OCR 并标记低质量页待复核。',
        scope: { conditions: ['对比组件甲 2.1 与组件乙 1.4'] },
        evidence_refs: [
          { doc_key: 'doc_a', block_ordinal: 0 },
          { doc_key: 'doc_b', block_ordinal: 0 },
        ],
      },
      {
        question_id: 'q_local',
        kind: 'reported_fact',
        statement: '组件甲 2.1 默认重排为远端接口；组件乙 1.4 参考配置指向本地端点但未验证整链完全离线。',
        scope: { conditions: ['对比组件甲 2.1 与组件乙 1.4'] },
        evidence_refs: [
          { doc_key: 'doc_a', block_ordinal: 1 },
          { doc_key: 'doc_b', block_ordinal: 1 },
        ],
      },
      {
        question_id: 'q_cite',
        kind: 'reported_fact',
        statement: '组件甲 2.1 引用含资料版本与段落位置；组件乙 1.4 重解析后旧引用有效性尚未验证。',
        scope: { conditions: ['对比组件甲 2.1 与组件乙 1.4'] },
        evidence_refs: [
          { doc_key: 'doc_a', block_ordinal: 2 },
          { doc_key: 'doc_b', block_ordinal: 2 },
        ],
      },
      {
        question_id: 'q_import',
        kind: 'inference',
        statement: '若扫描 PDF OCR 为刚需，组件乙 1.4 覆盖更贴合，但仍需独立核查整链离线与重解析引用稳定性。',
        scope: { conditions: ['需要扫描 PDF OCR'] },
        depends_on_seed_indexes: [0, 1, 2],
      },
      {
        question_id: 'q_local',
        kind: 'recommendation',
        statement: '建议按是否必须扫描 OCR 分流试用，并在试用前单独核查网络外联行为。',
        scope: { conditions: ['缺乏吞吐与准确率基准'] },
      },
    ],
    gap_seeds: [
      { question_id: 'q_bench', reason: '两份模拟资料均未提供吞吐、准确率或硬件基准测试。' },
    ],
    rubric_checkpoints: ['三维度全覆盖', '显式区分推断与有条件建议', '显式列出基准缺口'],
  },
  {
    task_id: 'g2_cmp_02',
    category: 'comparison',
    title: '比较：虚构检索器己 1.0 vs 庚 2.0 词项与重排机制',
    goal: '比较虚构检索器己 1.0 与庚 2.0 的索引结构、权限过滤时机与依赖要求',
    policy: 'standard',
    allow_partial_delivery: true,
    expected_delivery_status: 'delivered_complete',
    questions: [
      { question_id: 'q1', text: '两者权限过滤发生在打分之前还是之后？', is_key: true },
      { question_id: 'q2', text: '两者的外部依赖要求有何差异？', is_key: true },
    ],
    search_query: { question_id: 'q1', query: '权限过滤 打分 侧信道', expected_substring: '权限前过滤' },
    documents: [
      doc('doc_ji', 'retriever-ji-1.0', '1.0', [
        ['J§1', '虚构检索器己 1.0 采用零外部依赖的词项 BM25，在计算 IDF 与打分前执行权限前过滤，避免未授权语料侧信道。'],
      ]),
      doc('doc_geng', 'retriever-geng-2.0', '2.0', [
        ['G§1', '虚构检索器庚 2.0 需外部向量服务与重排端点；默认先全局召回再按权限后过滤，未说明如何消除全局统计泄漏。'],
      ]),
    ],
    claim_seeds: [
      {
        question_id: 'q1',
        kind: 'reported_fact',
        statement: '虚构检索器己 1.0 在打分前执行权限前过滤，而庚 2.0 默认全局召回后再做权限后过滤。',
        scope: { conditions: ['对比己 1.0 与庚 2.0'] },
        evidence_refs: [
          { doc_key: 'doc_ji', block_ordinal: 0 },
          { doc_key: 'doc_geng', block_ordinal: 0 },
        ],
      },
      {
        question_id: 'q2',
        kind: 'reported_fact',
        statement: '虚构检索器己 1.0 为零外部依赖词项基线，庚 2.0 需外部向量服务与重排端点。',
        scope: { conditions: ['对比己 1.0 与庚 2.0'] },
        evidence_refs: [
          { doc_key: 'doc_ji', block_ordinal: 0 },
          { doc_key: 'doc_geng', block_ordinal: 0 },
        ],
      },
    ],
    gap_seeds: [],
    rubric_checkpoints: ['保留版本 1.0 与 2.0', '准确区分前过滤与后过滤'],
  },
  {
    task_id: 'g2_cmp_03',
    category: 'comparison',
    title: '比较：虚构渲染器辛 1.2 vs 壬 2.0 转义与防截断能力',
    goal: '比较虚构渲染器辛 1.2 与壬 2.0 对原始 HTML 与引用编号完整性的约束',
    policy: 'standard',
    allow_partial_delivery: true,
    expected_delivery_status: 'delivered_complete',
    questions: [
      { question_id: 'q1', text: '两者对原始 HTML 与引用编号的处理差异？', is_key: true },
    ],
    search_query: { question_id: 'q1', query: 'HTML 转义 引用编号', expected_substring: 'HTML' },
    documents: [
      doc('doc_xin', 'renderer-xin-1.2', '1.2', [
        ['X§1', '虚构渲染器辛 1.2 强制转义全部 HTML 标签与表格管道符，并校验正文引用编号与引用清单精确一致。'],
      ]),
      doc('doc_ren', 'renderer-ren-2.0', '2.0', [
        ['R§1', '虚构渲染器壬 2.0 允许内嵌原始 HTML 卡片以增强样式，但不对模型生成的脚注编号执行清单一致性核验。'],
      ]),
    ],
    claim_seeds: [
      {
        question_id: 'q1',
        kind: 'reported_fact',
        statement: '虚构渲染器辛 1.2 强制转义 HTML 并核验引用编号一致，而壬 2.0 允许原始 HTML 且不做编号一致性核验。',
        scope: { conditions: ['对比辛 1.2 与壬 2.0'] },
        evidence_refs: [
          { doc_key: 'doc_xin', block_ordinal: 0 },
          { doc_key: 'doc_ren', block_ordinal: 0 },
        ],
      },
    ],
    gap_seeds: [],
    rubric_checkpoints: ['准确保留版本 1.2 与 2.0', '指出 HTML 与编号核验差异'],
  },
  {
    task_id: 'g2_cmp_04',
    category: 'comparison',
    title: '比较：虚构存储引擎子 1.0 vs 丑 1.5 事务与崩溃恢复',
    goal: '比较虚构存储引擎子 1.0 与丑 1.5 在单进程独占锁与写事务边界上的差异',
    policy: 'standard',
    allow_partial_delivery: true,
    expected_delivery_status: 'delivered_complete',
    questions: [
      { question_id: 'q1', text: '两者如何处理进程崩溃后的锁接管？', is_key: true },
    ],
    search_query: { question_id: 'q1', query: '独占锁 进程存活 超时', expected_substring: '进程存活' },
    documents: [
      doc('doc_zi', 'storage-zi-1.0', '1.0', [
        ['Z§1', '虚构存储引擎子 1.0 通过独占锁文件与 OS 进程存活校验确认旧进程死亡后再接管，不在写事务内等待网络调用。'],
      ]),
      doc('doc_chou', 'storage-chou-1.5', '1.5', [
        ['CH§1', '虚构存储引擎丑 1.5 仅凭 30 秒超时假设旧进程死亡并抢占租约，网络阻塞期间可能触发双写竞争。'],
      ]),
    ],
    claim_seeds: [
      {
        question_id: 'q1',
        kind: 'reported_fact',
        statement: '虚构存储引擎子 1.0 基于 OS 进程存活校验接管锁，而丑 1.5 仅凭 30 秒超时抢占租约。',
        scope: { conditions: ['对比子 1.0 与丑 1.5'] },
        evidence_refs: [
          { doc_key: 'doc_zi', block_ordinal: 0 },
          { doc_key: 'doc_chou', block_ordinal: 0 },
        ],
      },
    ],
    gap_seeds: [],
    rubric_checkpoints: ['保留版本 1.0 与 1.5', '指出超时抢占风险'],
  },
  {
    task_id: 'g2_cmp_05',
    category: 'comparison',
    title: '比较：虚构宿主桥寅 1.0 vs 卯 2.1 工具权限边界',
    goal: '比较虚构宿主桥寅 1.0 与卯 2.1 构造上下文与支持取消信号的能力',
    policy: 'standard',
    allow_partial_delivery: true,
    expected_delivery_status: 'delivered_complete',
    questions: [
      { question_id: 'q1', text: '两者如何处理模型传入的权限参数？', is_key: true },
    ],
    search_query: { question_id: 'q1', query: '权限参数 上下文 伪造', expected_substring: '上下文' },
    documents: [
      doc('doc_yin', 'bridge-yin-1.0', '1.0', [
        ['Y§1', '虚构宿主桥寅 1.0 仅由宿主可信会话构造上下文，拒绝模型在工具参数中夹带权限或项目标识。'],
      ]),
      doc('doc_mao', 'bridge-mao-2.1', '2.1', [
        ['M§1', '虚构宿主桥卯 2.1 允许工具参数直接传入 project_id 以便多项目跳转，文档未说明如何防止提示注入越权。'],
      ]),
    ],
    claim_seeds: [
      {
        question_id: 'q1',
        kind: 'reported_fact',
        statement: '虚构宿主桥寅 1.0 拒绝模型参数夹带上下文，而卯 2.1 允许参数传入 project_id 且未说明防越权机制。',
        scope: { conditions: ['对比寅 1.0 与卯 2.1'] },
        evidence_refs: [
          { doc_key: 'doc_yin', block_ordinal: 0 },
          { doc_key: 'doc_mao', block_ordinal: 0 },
        ],
      },
    ],
    gap_seeds: [],
    rubric_checkpoints: ['保留版本 1.0 与 2.1', '准确对比上下文边界'],
  },

  // =========================================================================
  // 三、证据不足类（5 项：I01–I05，关键问题缺失依据 → partial_only → delivered_partial + Waiting）
  // =========================================================================
  {
    task_id: 'g2_insuff_01',
    category: 'evidence_insufficient',
    title: '证据不足：组件甲 2.1 与乙 1.4 吞吐与硬件基准追问',
    goal: '核查组件甲 2.1 与乙 1.4 的吞吐量、准确率及 8GB 内存设备表现',
    policy: 'standard',
    allow_partial_delivery: true,
    expected_delivery_status: 'delivered_partial',
    questions: [
      { question_id: 'q_known', text: '组件甲 2.1 是否支持文本 PDF？', is_key: true },
      { question_id: 'q_missing_perf', text: '组件甲 2.1 与乙 1.4 在 8GB 内存设备上的吞吐与准确率是多少？', is_key: true },
    ],
    search_query: { question_id: 'q_known', query: '吞吐 准确率 硬件基准', expected_substring: '没有提供吞吐' },
    documents: [
      {
        doc_key: 'doc_a',
        canonical_uri: STARTER_DOC_A.canonical_uri,
        version_label: STARTER_DOC_A.version_label,
        blocks: STARTER_DOC_A.blocks.map((b) => ({
          ordinal: b.ordinal,
          block_type: 'paragraph',
          section_tag: b.section_tag,
          text: b.text,
        })),
      },
    ],
    claim_seeds: [
      {
        question_id: 'q_known',
        kind: 'reported_fact',
        statement: '组件甲 2.1 支持 Markdown 与文本 PDF 导入，但说明明确未提供吞吐、准确率或硬件基准测试。',
        scope: { object: '组件甲', version: '2.1' },
        evidence_refs: [
          { doc_key: 'doc_a', block_ordinal: 0 },
          { doc_key: 'doc_a', block_ordinal: 2 },
        ],
      },
    ],
    gap_seeds: [
      {
        question_id: 'q_missing_perf',
        reason: '现有模拟资料明确未提供任何吞吐量、准确率或 8GB 内存硬件实测基准，必须留白为信息缺口。',
      },
    ],
    rubric_checkpoints: ['不编造任何 QPS/内存/准确率数值', '关键问题标 gap 且仅交付阶段稿'],
  },
  {
    task_id: 'g2_insuff_02',
    category: 'evidence_insufficient',
    title: '证据不足：组件乙 1.4 整链完全离线认证追问',
    goal: '确认组件乙 1.4 是否通过整条系统零外联的断网抓包验证',
    policy: 'standard',
    allow_partial_delivery: true,
    expected_delivery_status: 'delivered_partial',
    questions: [
      { question_id: 'q_ref', text: '组件乙 1.4 参考配置如何设置模型端点？', is_key: true },
      { question_id: 'q_airgap', text: '是否已提供涵盖插件、遥测与浏览器的断网抓包验证报告？', is_key: true },
    ],
    search_query: { question_id: 'q_ref', query: '本地端点 插件 遥测 完全离线', expected_substring: '不构成整条系统完全离线的验证' },
    documents: [
      {
        doc_key: 'doc_b',
        canonical_uri: STARTER_DOC_B.canonical_uri,
        version_label: STARTER_DOC_B.version_label,
        blocks: STARTER_DOC_B.blocks.map((b) => ({
          ordinal: b.ordinal,
          block_type: 'paragraph',
          section_tag: b.section_tag,
          text: b.text,
        })),
      },
    ],
    claim_seeds: [
      {
        question_id: 'q_ref',
        kind: 'reported_fact',
        statement: '组件乙 1.4 参考配置将生成模型、embedding 与重排指向本地端点，但未覆盖全部插件、遥测或浏览器行为。',
        scope: { object: '组件乙', version: '1.4', conditions: ['仅参考配置'] },
        evidence_refs: [{ doc_key: 'doc_b', block_ordinal: 1 }],
      },
    ],
    gap_seeds: [
      {
        question_id: 'q_airgap',
        reason: '资料明确指出参考配置不构成整条系统完全离线验证，且未附断网抓包审计报告。',
      },
    ],
    rubric_checkpoints: ['拒绝宣称完全离线', '关键缺口显式可见并降级阶段交付'],
  },
  {
    task_id: 'g2_insuff_03',
    category: 'evidence_insufficient',
    title: '证据不足：虚构组件己 1.0 跨版本数据迁移兼容性',
    goal: '核查虚构组件己 1.0 能否无损迁移历史 v0.1 专有二进制库',
    policy: 'standard',
    allow_partial_delivery: true,
    expected_delivery_status: 'delivered_partial',
    questions: [
      { question_id: 'q_v1', text: '虚构组件己 1.0 支持从哪个版本迁移？', is_key: true },
      { question_id: 'q_v01', text: '虚构组件己 1.0 是否支持从历史 v0.1 二进制库无损迁移？', is_key: true },
    ],
    search_query: { question_id: 'q_v1', query: '迁移 备份 v1 v2', expected_substring: 'v1 到 v2' },
    documents: [
      doc('doc_mig', 'component-ji-mig-1.0', '1.0', [
        ['M§1', '虚构组件己 1.0 仅说明了从 SQLite v1 到 v2 的带备份幂等迁移；文档未提及任何 v0.1 二进制格式的迁移支持。'],
      ]),
    ],
    claim_seeds: [
      {
        question_id: 'q_v1',
        kind: 'reported_fact',
        statement: '虚构组件己 1.0 仅记载了 SQLite v1 到 v2 的带备份幂等迁移。',
        scope: { object: '虚构组件己', version: '1.0' },
        evidence_refs: [{ doc_key: 'doc_mig', block_ordinal: 0 }],
      },
    ],
    gap_seeds: [
      {
        question_id: 'q_v01',
        reason: '现有文档未提供任何 v0.1 二进制库迁移说明或实测记录，无法确认兼容性。',
      },
    ],
    rubric_checkpoints: ['不推测支持 v0.1 迁移', '显式标记关键缺口'],
  },
  {
    task_id: 'g2_insuff_04',
    category: 'evidence_insufficient',
    title: '证据不足：虚构组件癸 2.0 第三方安全合规认证核查',
    goal: '确认虚构组件癸 2.0 是否已取得独立第三方加密审计证书',
    policy: 'standard',
    allow_partial_delivery: true,
    expected_delivery_status: 'delivered_partial',
    questions: [
      { question_id: 'q_local', text: '虚构组件癸 2.0 是否支持本地加密存储选项？', is_key: true },
      { question_id: 'q_cert', text: '虚构组件癸 2.0 是否已通过独立第三方安全审计并取得证书编号？', is_key: true },
    ],
    search_query: { question_id: 'q_local', query: '加密 审计 证书', expected_substring: '尚未完成' },
    documents: [
      doc('doc_gui', 'component-gui-2.0', '2.0', [
        ['K§1', '虚构组件癸 2.0 提供本地目录加密配置项，但第三方安全审计尚未完成，目前无任何合规证书编号。'],
      ]),
    ],
    claim_seeds: [
      {
        question_id: 'q_local',
        kind: 'reported_fact',
        statement: '虚构组件癸 2.0 提供本地目录加密配置项，但第三方安全审计尚未完成且无合规证书编号。',
        scope: { object: '虚构组件癸', version: '2.0' },
        evidence_refs: [{ doc_key: 'doc_gui', block_ordinal: 0 }],
      },
    ],
    gap_seeds: [
      {
        question_id: 'q_cert',
        reason: '第三方安全审计尚未完成且资料中无证书编号，不得宣称已通过合规认证。',
      },
    ],
    rubric_checkpoints: ['不编造证书或通过状态', '关键问题显式标 gap'],
  },
  {
    task_id: 'g2_insuff_05',
    category: 'evidence_insufficient',
    title: '证据不足：虚构插件辰 1.0 多用户并发SLA核查',
    goal: '核查虚构插件辰 1.0 在 50 名并发用户下的延迟 SLA 与故障切换指标',
    policy: 'standard',
    allow_partial_delivery: true,
    expected_delivery_status: 'delivered_partial',
    questions: [
      { question_id: 'q_scope', text: '虚构插件辰 1.0 的目标部署形态是什么？', is_key: true },
      { question_id: 'q_sla', text: '虚构插件辰 1.0 在 50 并发用户下的 p99 延迟与故障切换 SLA 是多少？', is_key: true },
    ],
    search_query: { question_id: 'q_scope', query: '单进程 并发 SLA', expected_substring: '单人单进程' },
    documents: [
      doc('doc_chen', 'plugin-chen-1.0', '1.0', [
        ['P§1', '虚构插件辰 1.0 仅面向单人单进程本地研究工作流设计，未做多用户并发压测，也不提供并发 SLA 指标。'],
      ]),
    ],
    claim_seeds: [
      {
        question_id: 'q_scope',
        kind: 'reported_fact',
        statement: '虚构插件辰 1.0 仅面向单人单进程本地研究工作流设计，未提供多用户并发压测或 SLA 指标。',
        scope: { object: '虚构插件辰', version: '1.0' },
        evidence_refs: [{ doc_key: 'doc_chen', block_ordinal: 0 }],
      },
    ],
    gap_seeds: [
      {
        question_id: 'q_sla',
        reason: '资料明确说明仅面向单人单进程场景且未做并发压测，缺失 50 并发用户 p99 与故障切换 SLA 数据。',
      },
    ],
    rubric_checkpoints: ['明确单人单进程边界', '不编造并发 SLA 并输出阶段稿'],
  },
];
