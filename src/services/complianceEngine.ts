import crypto from "node:crypto";
import { ComplianceRule, TransactionChannel } from "@prisma/client";

export const LCTR_THRESHOLD_CAD = 10_000;
export const EFTR_THRESHOLD_CAD = 10_000;
export const ROLLING_WINDOW_HOURS = 24;
export const ROLLING_WINDOW_MS = ROLLING_WINDOW_HOURS * 60 * 60 * 1000;
export const LCTR_FILING_DEADLINE_DAYS = 15;
export const EFTR_FILING_DEADLINE_BUSINESS_DAYS = 5;
export const RETENTION_PERIOD_YEARS = 5;

const CASH_CHANNELS: ReadonlySet<TransactionChannel> = new Set([
  TransactionChannel.BRANCH,
  TransactionChannel.ATM,
]);

export interface ComplianceTransactionInput {
  externalTxId: string;
  customerId: string;
  customerName: string;
  accountNumber: string;
  amountCad: number | string | { toString(): string };
  channel: TransactionChannel;
  occurredAt: Date;
}

export interface DetectedComplianceFlag {
  windowHash: string;
  customerId: string;
  customerName: string;
  ruleTriggered: ComplianceRule;
  totalAmountCad: number;
  transactionCount: number;
  windowStart: Date;
  windowEnd: Date;
  filingDeadline: Date;
  contributingTxIds: string[];
}

export interface RawCsvTransactionRow {
  externalTxId: string;
  customerId: string;
  customerName: string;
  accountNumber: string;
  amountCad: string;
  channel: string;
  occurredAt: string;
}

export interface ValidatedTransactionRecord {
  externalTxId: string;
  customerId: string;
  customerName: string;
  accountNumber: string;
  amountCad: string;
  channel: TransactionChannel;
  occurredAt: Date;
  retentionExpiresAt: Date;
}

export const REQUIRED_CSV_COLUMNS = [
  "externalTxId",
  "customerId",
  "customerName",
  "accountNumber",
  "amountCad",
  "channel",
  "occurredAt",
] as const;

/**
 * Converts a currency amount to integer cents to avoid floating-point drift.
 */
export function toCents(amount: number | string | { toString(): string }): number {
  const numeric = typeof amount === "number" ? amount : Number(amount.toString());
  if (!Number.isFinite(numeric)) {
    throw new Error(`Invalid CAD amount: ${String(amount)}`);
  }
  return Math.round(numeric * 100);
}

/**
 * Converts integer cents back to a two-decimal CAD number.
 */
export function centsToCad(cents: number): number {
  return Number((cents / 100).toFixed(2));
}

/**
 * Calculates the 5-year PCMLTFA record-retention expiration date.
 */
export function calculateRetentionExpiry(occurredAt: Date): Date {
  const expiry = new Date(occurredAt.getTime());
  expiry.setUTCFullYear(expiry.getUTCFullYear() + RETENTION_PERIOD_YEARS);
  return expiry;
}

/**
 * Adds calendar days in UTC (used for 15-calendar-day LCTR filing deadlines).
 */
export function addCalendarDays(date: Date, days: number): Date {
  const result = new Date(date.getTime());
  result.setUTCDate(result.getUTCDate() + days);
  return result;
}

/**
 * Adds business days (Mon-Fri) in UTC (used for 5-business-day EFTR filing deadlines).
 */
export function addBusinessDays(date: Date, businessDays: number): Date {
  const result = new Date(date.getTime());
  let remaining = businessDays;

  while (remaining > 0) {
    result.setUTCDate(result.getUTCDate() + 1);
    const dayOfWeek = result.getUTCDay();
    if (dayOfWeek !== 0 && dayOfWeek !== 6) {
      remaining -= 1;
    }
  }

  return result;
}

/**
 * Calculates the statutory FINTRAC filing deadline for a triggered compliance rule.
 * - LCTR_24H_STRUCTURING: occurredAt + 15 calendar days
 * - EFTR_WIRE: occurredAt + 5 business days
 */
export function calculateFilingDeadline(
  occurredAt: Date,
  rule: ComplianceRule
): Date {
  if (rule === ComplianceRule.EFTR_WIRE) {
    return addBusinessDays(occurredAt, EFTR_FILING_DEADLINE_BUSINESS_DAYS);
  }
  return addCalendarDays(occurredAt, LCTR_FILING_DEADLINE_DAYS);
}

/**
 * Builds a deterministic hash key for a 24-hour rolling compliance window so
 * re-running the scanner updates existing flags instead of creating duplicates.
 */
export function generateWindowHash(
  customerId: string,
  anchorTimestamp: Date | string,
  rule: ComplianceRule = ComplianceRule.LCTR_24H_STRUCTURING
): string {
  const isoAnchor =
    anchorTimestamp instanceof Date
      ? anchorTimestamp.toISOString()
      : anchorTimestamp;

  if (rule === ComplianceRule.EFTR_WIRE) {
    return `${customerId}_EFTR_${isoAnchor}`;
  }

  return `${customerId}_${isoAnchor}`;
}

/**
 * Generates a deterministic redacted customer placeholder (`REDACTED-<8-char-hash>`)
 * so expired PII is removed while preserving audit linkability across records.
 */
export function redactCustomerName(customerId: string): string {
  const digest = crypto
    .createHash("sha256")
    .update(`fintrac-guard:pii:${customerId}`)
    .digest("hex")
    .slice(0, 8)
    .toUpperCase();

  return `REDACTED-${digest}`;
}

/**
 * Masks an account number to retain only the final 4 characters (e.g., `****1234`).
 */
export function maskAccountNumber(accountNumber: string): string {
  const cleaned = accountNumber.trim();
  if (cleaned.length <= 4) {
    return "****";
  }
  return `****${cleaned.slice(-4)}`;
}

/**
 * Validates and normalizes a raw CSV row into a typed database-ready transaction record.
 */
export function validateCsvTransactionRow(
  row: Partial<Record<keyof RawCsvTransactionRow, string>>,
  rowNumber: number
): ValidatedTransactionRecord {
  const externalTxId = row.externalTxId?.trim() ?? "";
  const customerId = row.customerId?.trim() ?? "";
  const customerName = row.customerName?.trim() ?? "";
  const accountNumber = row.accountNumber?.trim() ?? "";
  const amountRaw = row.amountCad?.trim() ?? "";
  const channelRaw = (row.channel?.trim() ?? "").toUpperCase();
  const occurredAtRaw = row.occurredAt?.trim() ?? "";

  if (!externalTxId || !customerId || !customerName || !accountNumber) {
    throw new Error(`Row ${rowNumber}: Missing required identifier or customer field.`);
  }

  const parsedAmount = Number(amountRaw);
  if (!amountRaw || !Number.isFinite(parsedAmount) || parsedAmount <= 0) {
    throw new Error(`Row ${rowNumber}: Invalid amountCad "${amountRaw}".`);
  }

  if (
    channelRaw !== TransactionChannel.BRANCH &&
    channelRaw !== TransactionChannel.ATM &&
    channelRaw !== TransactionChannel.WIRE
  ) {
    throw new Error(
      `Row ${rowNumber}: Invalid channel "${channelRaw}". Expected BRANCH, ATM, or WIRE.`
    );
  }

  const occurredAt = new Date(occurredAtRaw);
  if (!occurredAtRaw || Number.isNaN(occurredAt.getTime())) {
    throw new Error(`Row ${rowNumber}: Invalid occurredAt timestamp "${occurredAtRaw}".`);
  }

  return {
    externalTxId,
    customerId,
    customerName,
    accountNumber,
    amountCad: parsedAmount.toFixed(2),
    channel: channelRaw,
    occurredAt,
    retentionExpiresAt: calculateRetentionExpiry(occurredAt),
  };
}

function evaluateChannelGroup(
  customerId: string,
  transactions: ComplianceTransactionInput[],
  rule: ComplianceRule,
  thresholdCad: number
): DetectedComplianceFlag[] {
  if (transactions.length === 0) {
    return [];
  }

  const sorted = [...transactions].sort((a, b) => {
    const timeDiff = a.occurredAt.getTime() - b.occurredAt.getTime();
    if (timeDiff !== 0) {
      return timeDiff;
    }
    return a.externalTxId.localeCompare(b.externalTxId);
  });

  const thresholdCents = toCents(thresholdCad);
  const flags: DetectedComplianceFlag[] = [];

  let anchorIdx = 0;
  while (anchorIdx < sorted.length) {
    const anchorTx = sorted[anchorIdx];
    const windowLimitMs = anchorTx.occurredAt.getTime() + ROLLING_WINDOW_MS;

    let cumulativeCents = 0;
    let endIdx = anchorIdx;

    while (
      endIdx < sorted.length &&
      sorted[endIdx].occurredAt.getTime() <= windowLimitMs
    ) {
      cumulativeCents += toCents(sorted[endIdx].amountCad);
      endIdx += 1;
    }

    const lastIdxInWindow = endIdx - 1;

    if (cumulativeCents >= thresholdCents) {
      const windowSlice = sorted.slice(anchorIdx, endIdx);
      const lastTx = sorted[lastIdxInWindow];

      flags.push({
        windowHash: generateWindowHash(customerId, anchorTx.occurredAt, rule),
        customerId,
        customerName: lastTx.customerName,
        ruleTriggered: rule,
        totalAmountCad: centsToCad(cumulativeCents),
        transactionCount: windowSlice.length,
        windowStart: anchorTx.occurredAt,
        windowEnd: lastTx.occurredAt,
        filingDeadline: calculateFilingDeadline(lastTx.occurredAt, rule),
        contributingTxIds: windowSlice.map((tx) => tx.externalTxId),
      });

      // Advance past all transactions consumed by this flagged window to avoid
      // emitting overlapping duplicate alerts for subsets of the same burst.
      anchorIdx = endIdx;
    } else {
      anchorIdx += 1;
    }
  }

  return flags;
}

/**
 * Evaluates a customer's chronological transaction history against FINTRAC's
 * 24-hour rolling aggregation rules:
 *  - LCTR_24H_STRUCTURING: Cash deposits (BRANCH/ATM) totaling >= $10,000 CAD in any 24h window.
 *  - EFTR_WIRE: Electronic wire transfers (WIRE) totaling >= $10,000 CAD in any 24h window.
 */
export function evaluateRolling24HourWindow(
  customerId: string,
  transactions: ComplianceTransactionInput[]
): DetectedComplianceFlag[] {
  const customerTransactions = transactions.filter(
    (tx) => tx.customerId === customerId
  );

  const cashTransactions = customerTransactions.filter((tx) =>
    CASH_CHANNELS.has(tx.channel)
  );
  const wireTransactions = customerTransactions.filter(
    (tx) => tx.channel === TransactionChannel.WIRE
  );

  const cashFlags = evaluateChannelGroup(
    customerId,
    cashTransactions,
    ComplianceRule.LCTR_24H_STRUCTURING,
    LCTR_THRESHOLD_CAD
  );
  const wireFlags = evaluateChannelGroup(
    customerId,
    wireTransactions,
    ComplianceRule.EFTR_WIRE,
    EFTR_THRESHOLD_CAD
  );

  return [...cashFlags, ...wireFlags].sort(
    (a, b) => a.windowStart.getTime() - b.windowStart.getTime()
  );
}
