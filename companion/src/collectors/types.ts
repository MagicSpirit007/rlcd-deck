export type WorkPageId = "skills" | "quotas" | "performance" | "terminal";

export const DELIVERED_PAGES: readonly WorkPageId[] = ["skills", "quotas", "performance", "terminal"];

export type HarnessId =
  | "agy"
  | "codex"
  | "claude"
  | "dsh"
  | "pi"
  | "opencode"
  | "cursor"
  | "windsurf";

export type HarnessStatus =
  | "active"
  | "idle"
  | "not_installed"
  | "login_required"
  | "stale"
  | "unavailable";

export interface HarnessSnapshot {
  id: HarnessId;
  label: string;
  shortLabel: string;
  status: HarnessStatus;
  detail: string;
  activeCount: number;
  source: string;
  updatedAt: number; // epoch ms (0 if never updated)
  lastSuccessAt: number;
  stale: boolean;
  error?: string;
}

export interface QuotaWindow {
  remainingPercent: number | null; // 0..100
  resetTime?: string; // ISO string or epoch seconds formatted
  resetsAtMs?: number | null;
}

export interface AgyQuotaGroup {
  id: string;
  displayName: string;
  shortName: string;
  fiveHour: QuotaWindow | null;
  weekly: QuotaWindow | null;
}

export type QuotaDataStatus =
  | "ok"
  | "stale"
  | "not_configured"
  | "login_required"
  | "not_installed"
  | "not_integrated"
  | "unavailable";

export interface AgyQuotaSnapshot {
  status: QuotaDataStatus;
  source: string;
  updatedAt: number;
  stale: boolean;
  groups: AgyQuotaGroup[];
  defaultGroupIndex: number;
  error?: string;
}

export interface CodexQuotaSnapshot {
  status: QuotaDataStatus;
  source: string;
  updatedAt: number;
  stale: boolean;
  shortRemainingPercent: number | null;
  weekRemainingPercent: number | null;
  shortResetsAtMs: number | null;
  weekResetsAtMs: number | null;
  accountHint?: string;
  error?: string;
}

export interface CurrencyBalance {
  currency: string;
  totalBalance: string;
  grantedBalance?: string;
  toppedUpBalance?: string;
}

export interface DeepSeekBalanceSnapshot {
  status: QuotaDataStatus;
  source: string;
  updatedAt: number;
  stale: boolean;
  configured: boolean;
  isAvailable: boolean | null;
  balances: CurrencyBalance[];
  error?: string;
}

export interface MossStatusSnapshot {
  status:
    | "not_configured"
    | "ready"
    | "active"
    | "pending"
    | "unconfirmed"
    | "billing_402"
    | "not_integrated";
  label: string;
  source: string;
  updatedAt: number;
  configured?: boolean;
  billingAlert402?: boolean;
  billingAlertMessage?: string;
  sessionCount?: number;
  confirmedDurationMs?: number;
  localEstimatedDurationMs?: number;
  estimatedCostCny?: number;
  pendingCount?: number;
  unconfirmedCount?: number;
  walletBalanceNote?: string;
}

export interface CustomBalanceAdapterConfig {
  id: string;
  name: string;
  enabled: boolean;
  url: string;
  method?: "GET" | "POST";
  authHeaderName?: string; // default "Authorization"
  authPrefix?: string;     // default "Bearer "
  valueJsonPath: string;   // e.g. "$.data.balance" or "$.balance_infos[?(@.currency=='CNY')].total_balance"
  currencyJsonPath?: string;
  fixedCurrency?: string;
  unitLabel?: string;
  pollMs?: number;
  timeoutMs?: number;
  /** Origin bound at local authorization time (prevents credential redirection to another host!) */
  authorizedOrigin?: string;
}

export interface CustomBalanceItemSnapshot {
  id: string;
  name: string;
  status: QuotaDataStatus;
  source: string;
  urlOrigin: string;
  updatedAt: number;
  stale: boolean;
  configured: boolean;
  value: string | null;
  currency: string;
  unitLabel?: string;
  error?: string;
}

export interface MossMcpUsageSnapshot {
  status: "not_authorized" | "ok" | "stale" | "unavailable";
  source: string;
  endpointUrl: string;
  updatedAt: number;
  stale: boolean;
  authorized: boolean;
  summaryText: string | null;
  rawFields?: Record<string, string | number | boolean | null>;
  error?: string;
}

export interface QuotasBundleSnapshot {
  harnesses: Record<HarnessId, HarnessSnapshot>;
  agyQuota: AgyQuotaSnapshot;
  codexQuota: CodexQuotaSnapshot;
  deepseek: DeepSeekBalanceSnapshot;
  moss: MossStatusSnapshot;
  mossMcp?: MossMcpUsageSnapshot;
  customBalances?: CustomBalanceItemSnapshot[];
}

export interface GpuMetrics {
  status: "ok" | "unavailable";
  name: string;
  utilPercent: number | null;
  memPercent: number | null;
  tempC: number | null;
  source: string;
  error?: string;
}

export interface SystemMetricsSnapshot {
  updatedAt: number;
  cpuPercent: number;
  ramPercent: number;
  ramUsedGb: number;
  ramTotalGb: number;
  diskDrive: string;
  diskPercent: number;
  diskFreeGb: number;
  diskTotalGb: number;
  gpu: GpuMetrics;
  netRxBytesPerSec: number;
  netTxBytesPerSec: number;
  netRxHistory: number[]; // recent samples for sparkline
  netTxHistory: number[];
}

export interface BoardTelemetrySnapshot {
  receivedAt: number;
  shtc3Valid: boolean;
  tempRawC: number | null;
  tempC: number | null;
  shtc3OffsetC: number;
  humidityPct: number | null;
  rtcValid: boolean;
  rtcTime: string | null;
}
