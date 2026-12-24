import type { DriverId, DriverTypeMeta } from '@shared/types';
import {
  buildR2Capabilities,
  R2DriverV2,
  TELEGRAM_CAPABILITIES_V2,
  TelegramDriverV2,
} from './adapters';
import { FEISHU_DRIVE_CAPABILITIES, FeishuDriveDriver } from './feishuDrive';
import { GITHUB_CAPABILITIES, GitHubReleaseDriver } from './github';
import { HF_CAPABILITIES, HuggingFaceDriver } from './huggingface';
import { MODELSCOPE_CAPABILITIES, ModelScopeDriver } from './modelscope';
import type { DriverCapabilitiesV2, DriverContext, StorageDriverV2 } from './types';

export interface DriverRegistryEntry extends Omit<DriverTypeMeta, 'capabilities'> {
  capabilities: DriverCapabilitiesV2;
  create(ctx: DriverContext): StorageDriverV2;
}

export const DRIVER_REGISTRY: Partial<Record<DriverId, DriverRegistryEntry>> = {
  r2: {
    type: 'r2',
    label: 'Cloudflare R2',
    description: 'Cloudflare 对象存储（免费 10 GB，零出站流量费，支持浏览器直传与预签名直链下载）',
    riskVerdict: '主力推荐',
    riskNote: '官方对象存储服务，支持 8.5 GiB 软上限 / 9.5 GiB 硬上限熔断，防止超额扣费。',
    safeLimitHint: '免费额度 10 GB，建议软上限 8.5 GiB、硬上限 9.5 GiB',
    chinaFriendly: false,
    availableOn: { workers: true, selfhost: true },
    configSchema: [],
    secretFields: [],
    capabilities: buildR2Capabilities(false),
    create: (ctx) => new R2DriverV2(ctx, false),
  },
  local: {
    type: 'local',
    label: '本地磁盘（自部署）',
    description: '自部署模式本地文件系统存储，零外部依赖，适合个人服务器 / NAS / Docker。',
    riskVerdict: '主力推荐',
    riskNote: '数据完全保存在自有服务器磁盘，无第三方平台风控。',
    safeLimitHint: '受本机磁盘剩余空间约束',
    chinaFriendly: true,
    availableOn: { workers: false, selfhost: true },
    configSchema: [],
    secretFields: [],
    capabilities: buildR2Capabilities(true),
    create: (ctx) => new R2DriverV2(ctx, true),
  },
  telegram: {
    type: 'telegram',
    label: 'Telegram 私有频道',
    description: '基于 Telegram Bot API 的 19 MiB 分片存储，支持多 Bot 池轮询并发上传。',
    riskVerdict: '主力推荐',
    riskNote: '作为 R2 的大容量扩展层，所有下载均经 Worker 代理，绝不向浏览器暴露 Bot Token。',
    safeLimitHint: '单分片 19 MiB，受单群约 20 条/分钟频控限制，可配置多 Bot 池提速',
    chinaFriendly: false,
    availableOn: { workers: true, selfhost: true },
    configSchema: [
      {
        key: 'channelId',
        label: '频道 ID（留空则使用默认 TG_CHANNEL_ID）',
        type: 'text',
        placeholder: '-1001234567890',
      },
    ],
    secretFields: [
      {
        field: 'botToken',
        label: 'Bot Token（留空使用默认环境）',
        defaultEnvName: 'TG_BOT_TOKEN',
        required: false,
      },
    ],
    capabilities: TELEGRAM_CAPABILITIES_V2,
    create: (ctx) => new TelegramDriverV2(ctx),
  },
  huggingface: {
    type: 'huggingface',
    label: 'Hugging Face 私有数据集',
    description: '通过纯 HTTP Git LFS 协议写入 Hugging Face 私有 Dataset 仓库，免费私有空间 100 GB。',
    riskVerdict: '可用但限量',
    riskNote:
      '风控判定：可用但限量。HF 免费账号私有存储 100 GB，但内容政策将“在仓库中托管过量或无关数据”列为滥用；国内直连不稳定。仅适合作为补充层存放非唯一副本，仓库必须为 Private。',
    safeLimitHint: '建议单账号 ≤ 80 GB，控制上传频率，勿作唯一存储',
    chinaFriendly: false,
    availableOn: { workers: true, selfhost: true },
    configSchema: [
      {
        key: 'repo',
        label: '私有数据集 ID（owner/dataset）',
        type: 'text',
        required: true,
        placeholder: 'username/opendrive-store',
        helpText: '必须为 Private 私有数据集，健康检查会拒绝公开仓库',
      },
      {
        key: 'revision',
        label: '分支名',
        type: 'text',
        defaultValue: 'main',
        placeholder: 'main',
      },
      {
        key: 'pathPrefix',
        label: '仓库内路径前缀',
        type: 'text',
        defaultValue: 'f',
        placeholder: 'f',
      },
    ],
    secretFields: [
      {
        field: 'token',
        label: 'HF Access Token（Fine-grained Write）',
        defaultEnvName: 'HF_TOKEN',
        required: true,
        helpText: '推荐仅授权目标私有数据集的读写权限',
      },
    ],
    capabilities: HF_CAPABILITIES,
    create: (ctx) => new HuggingFaceDriver(ctx),
  },
  modelscope: {
    type: 'modelscope',
    label: 'ModelScope 魔搭私有数据集（国内）',
    description: '国内平台私有数据集仓库（LFS + HTTP Commit），国内上传下载速度快。',
    riskVerdict: '可用但限量',
    riskNote:
      '风控判定：可用但限量。国内访问速度最佳，单文件 ≤ 50 GB；但免费总容量无公开数字，且 HTTP 接口来自官方 SDK 未公开文档化，平台定位为模型/数据集社区，建议限量、私有、低频使用。',
    safeLimitHint: '建议单实例 ≤ 50 GB，设为私有数据集，国内线路补充用',
    chinaFriendly: true,
    availableOn: { workers: true, selfhost: true },
    configSchema: [
      {
        key: 'repo',
        label: '私有数据集 ID（owner/dataset）',
        type: 'text',
        required: true,
        placeholder: 'username/opendrive-store',
      },
      {
        key: 'revision',
        label: '分支名',
        type: 'text',
        defaultValue: 'master',
        placeholder: 'master',
      },
      {
        key: 'pathPrefix',
        label: '仓库内路径前缀',
        type: 'text',
        defaultValue: 'f',
        placeholder: 'f',
      },
    ],
    secretFields: [
      {
        field: 'token',
        label: 'ModelScope 访问令牌',
        defaultEnvName: 'MODELSCOPE_TOKEN',
        required: true,
        helpText: '注意：魔搭令牌为账号级权限，请妥善保管并优先使用环境变量引用',
      },
    ],
    capabilities: MODELSCOPE_CAPABILITIES,
    create: (ctx) => new ModelScopeDriver(ctx),
  },
  feishu_drive: {
    type: 'feishu_drive',
    label: '飞书云空间文件夹',
    description: '通过企业自建应用将文件分片（4 MiB/片）存入飞书云空间文件夹，可共享给飞书群（替代有 30 MB 限制且刷屏的群消息接口）。',
    riskVerdict: '可用但限量',
    riskNote:
      '风控判定：可用但限量。正规开放平台 API，国内访问好、支持 Range；但上传限频 5 QPS，容量与月度 API 调用量受租户套餐限制，自动按月分子目录以避开单层 1500 项限制。',
    safeLimitHint: '上传 5 QPS，适合中小文件，具体容量请以飞书管理后台为准',
    chinaFriendly: true,
    availableOn: { workers: true, selfhost: true },
    configSchema: [
      {
        key: 'folderToken',
        label: '目标文件夹 folder_token',
        type: 'text',
        required: true,
        placeholder: 'fldcnXXXXXXXXXXXX',
        helpText: '从飞书云空间文件夹 URL 获取，并确保已将应用添加为该文件夹可编辑协作者',
      },
    ],
    secretFields: [
      {
        field: 'appId',
        label: '飞书应用 App ID',
        defaultEnvName: 'FEISHU_APP_ID',
        required: true,
      },
      {
        field: 'appSecret',
        label: '飞书应用 App Secret',
        defaultEnvName: 'FEISHU_APP_SECRET',
        required: true,
      },
    ],
    capabilities: FEISHU_DRIVE_CAPABILITIES,
    create: (ctx) => new FeishuDriveDriver(ctx),
  },
  github: {
    type: 'github',
    label: 'GitHub Release 附件',
    description: '将文件分片作为私有仓库 Release 附件存储（≤ 90 MiB/片，单 Release 满 900 片自动轮转）。',
    riskVerdict: '可用但限量',
    riskNote:
      '风控判定：可用但限量。GitHub 明确表示 Git 不适合做备份/通用网盘，AUP 允许对过度使用限流或封号；国内访问差且必须经 Worker 代理。禁止使用公开仓库，请勿用主力账号存唯一副本。',
    safeLimitHint: '建议单实例 ≤ 50–100 GB、每日上传 ≤ 数百个附件',
    chinaFriendly: false,
    availableOn: { workers: true, selfhost: true },
    configSchema: [
      {
        key: 'owner',
        label: '仓库所有者（用户名或组织名）',
        type: 'text',
        required: true,
        placeholder: 'your-username',
      },
      {
        key: 'repo',
        label: '私有仓库名',
        type: 'text',
        required: true,
        placeholder: 'opendrive-store',
        helpText: '必须为 Private 私有仓库，健康检查会拒绝公开仓库',
      },
      {
        key: 'tagPrefix',
        label: 'Release 标签前缀',
        type: 'text',
        defaultValue: 'opendrive',
        placeholder: 'opendrive',
      },
      {
        key: 'assetsPerRelease',
        label: '单 Release 最大附件数（自动轮转）',
        type: 'number',
        defaultValue: 900,
        placeholder: '900',
      },
    ],
    secretFields: [
      {
        field: 'token',
        label: 'Fine-grained PAT（仅授权该仓库 Contents: Read & Write）',
        defaultEnvName: 'GITHUB_DRIVE_TOKEN',
        required: true,
      },
    ],
    capabilities: GITHUB_CAPABILITIES,
    create: (ctx) => new GitHubReleaseDriver(ctx),
  },
};

export function getDriverRegistryEntry(type: DriverId): DriverRegistryEntry {
  const entry = DRIVER_REGISTRY[type];
  if (!entry) {
    throw new Error(`不支持的存储驱动类型: ${type}`);
  }
  return entry;
}

export function listDriverTypeMetas(isSelfhost: boolean): DriverTypeMeta[] {
  const out: DriverTypeMeta[] = [];
  for (const entry of Object.values(DRIVER_REGISTRY)) {
    if (!entry) continue;
    if (isSelfhost ? !entry.availableOn.selfhost : !entry.availableOn.workers) {
      // Still include 'local' only on selfhost
      if (entry.type === 'local' && !isSelfhost) continue;
    }
    out.push({
      type: entry.type,
      label: entry.label,
      description: entry.description,
      riskVerdict: entry.riskVerdict,
      riskNote: entry.riskNote,
      safeLimitHint: entry.safeLimitHint,
      chinaFriendly: entry.chinaFriendly,
      availableOn: entry.availableOn,
      configSchema: entry.configSchema,
      secretFields: entry.secretFields,
      capabilities: {
        uploadMode: entry.capabilities.uploadMode,
        defaultChunkSize: entry.capabilities.defaultChunkSize,
        maxChunkSize: entry.capabilities.maxChunkSize,
        maxObjectSize: entry.capabilities.maxObjectSize,
        chunked: entry.capabilities.chunked,
        requiresClientSha256: entry.capabilities.requiresClientSha256,
        recommendedConcurrency: entry.capabilities.recommendedConcurrency,
        browserDirectChunkRead: entry.capabilities.browserDirectChunkRead,
      },
    });
  }
  return out;
}
