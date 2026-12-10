import "dotenv/config";
import fs from "node:fs";
import path from "node:path";
import { AuditAction, FlagStatus, PrismaClient } from "@prisma/client";
import {
  DetectedComplianceFlag,
  REQUIRED_CSV_COLUMNS,
  RawCsvTransactionRow,
  ValidatedTransactionRecord,
  evaluateRolling24HourWindow,
  validateCsvTransactionRow,
} from "../services/complianceEngine";

const prisma = new PrismaClient();

const DEFAULT_CSV_PATH = "./sample_data/daily_transactions.csv";
const SCANNER_ACTOR = "CLI:auditScanner";

interface PersistedFlagSummary {
  flag: DetectedComplianceFlag;
  status: FlagStatus;
  persistenceState: "CREATED" | "UPDATED" | "UNCHANGED";
}

function parseFileArg(argv: string[]): string {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith("--file=")) {
      return arg.slice("--file=".length);
    }
    if (arg === "--file" && argv[i + 1]) {
      return argv[i + 1];
    }
  }
  return DEFAULT_CSV_PATH;
}

/**
 * Parses a single RFC-4180 CSV line while handling quoted fields and escaped quotes.
 */
function parseCsvLine(line: string): string[] {
  const fields: string[] = [];
  let current = "";
  let inQuotes = false;

  for (let i = 0; i < line.length; i += 1) {
    const char = line[i];

    if (inQuotes) {
      if (char === '"') {
        if (line[i + 1] === '"') {
          current += '"';
          i += 1;
        } else {
          inQuotes = false;
        }
      } else {
        current += char;
      }
    } else if (char === '"') {
      inQuotes = true;
    } else if (char === ",") {
      fields.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }

  fields.push(current.trim());
  return fields;
}

function loadAndValidateCsv(filePath: string): {
  records: ValidatedTransactionRecord[];
  validationErrors: string[];
} {
  const rawContent = fs.readFileSync(filePath, "utf-8").replace(/^\uFEFF/, "");
  const lines = rawContent
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length < 2) {
    throw new Error("CSV file must include a header row and at least one transaction row.");
  }

  const headers = parseCsvLine(lines[0]);
  const missingColumns = REQUIRED_CSV_COLUMNS.filter(
    (col) => !headers.includes(col)
  );

  if (missingColumns.length > 0) {
    throw new Error(
      `CSV header missing required column(s): ${missingColumns.join(", ")}`
    );
  }

  const records: ValidatedTransactionRecord[] = [];
  const validationErrors: string[] = [];

  for (let i = 1; i < lines.length; i += 1) {
    const values = parseCsvLine(lines[i]);
    const rowObject: Partial<Record<keyof RawCsvTransactionRow, string>> = {};

    headers.forEach((header, idx) => {
      rowObject[header as keyof RawCsvTransactionRow] = values[idx] ?? "";
    });

    try {
      records.push(validateCsvTransactionRow(rowObject, i + 1));
    } catch (error) {
      validationErrors.push(
        error instanceof Error ? error.message : String(error)
      );
    }
  }

  return { records, validationErrors };
}

function formatCad(amount: number): string {
  return `$${amount.toLocaleString("en-CA", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function formatDurationHours(start: Date, end: Date): string {
  const diffMs = Math.max(0, end.getTime() - start.getTime());
  const totalMinutes = Math.round(diffMs / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  return `${hours}h ${String(minutes).padStart(2, "0")}m`;
}

function formatIsoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function printSummaryTable(results: PersistedFlagSummary[]): void {
  if (results.length === 0) {
    console.log("  No compliance alerts triggered.");
    return;
  }

  const headers = [
    "Customer ID",
    "Customer Name",
    "Rule Triggered",
    "Total (CAD)",
    "Txns",
    "Span",
    "Filing Deadline",
    "Status",
    "Result",
  ];

  const rows = results.map(({ flag, status, persistenceState }) => [
    flag.customerId,
    flag.customerName,
    flag.ruleTriggered,
    formatCad(flag.totalAmountCad),
    String(flag.transactionCount),
    formatDurationHours(flag.windowStart, flag.windowEnd),
    formatIsoDate(flag.filingDeadline),
    status,
    persistenceState,
  ]);

  const colWidths = headers.map((header, idx) =>
    Math.max(header.length, ...rows.map((row) => row[idx].length))
  );

  const separator = `+${colWidths.map((w) => "-".repeat(w + 2)).join("+")}+`;
  const formatRow = (cells: string[]): string =>
    `| ${cells.map((cell, idx) => cell.padEnd(colWidths[idx])).join(" | ")} |`;

  console.log(separator);
  console.log(formatRow(headers));
  console.log(separator);
  for (const row of rows) {
    console.log(formatRow(row));
  }
  console.log(separator);

  console.log("\nFlagged Window Breakdown:");
  for (const { flag, persistenceState } of results) {
    console.log(
      `  • [${persistenceState}] ${flag.customerId} (${flag.customerName}) -> ${flag.ruleTriggered}` +
        ` | ${formatCad(flag.totalAmountCad)} across ${flag.transactionCount} txn(s)` +
        ` | Hash: ${flag.windowHash}` +
        ` | Txns: ${flag.contributingTxIds.join(", ")}`
    );
  }
}

async function runAuditScanner(): Promise<void> {
  const inputFileArg = parseFileArg(process.argv.slice(2));
  const resolvedPath = path.resolve(process.cwd(), inputFileArg);

  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`CSV file not found at path: ${resolvedPath}`);
  }

  console.log("======================================================================");
  console.log("  FINTRAC-Guard | Automated AML & 24-Hour Structuring Log Scanner");
  console.log("======================================================================");
  console.log(`Source File : ${inputFileArg}`);

  // 1. Parse and validate CSV rows
  const { records, validationErrors } = loadAndValidateCsv(resolvedPath);

  if (validationErrors.length > 0) {
    console.warn(`\nValidation warnings (${validationErrors.length} row(s) skipped):`);
    for (const err of validationErrors) {
      console.warn(`  - ${err}`);
    }
  }

  // 2. Insert new transactions into MySQL (idempotent by externalTxId)
  const externalIds = records.map((r) => r.externalTxId);
  const existingTxRows = await prisma.transaction.findMany({
    where: { externalTxId: { in: externalIds } },
    select: { externalTxId: true },
  });
  const existingIdSet = new Set(existingTxRows.map((row) => row.externalTxId));

  const newRecords = records.filter((r) => !existingIdSet.has(r.externalTxId));
  let insertedCount = 0;

  if (newRecords.length > 0) {
    const createResult = await prisma.transaction.createMany({
      data: newRecords.map((record) => ({
        externalTxId: record.externalTxId,
        customerId: record.customerId,
        customerName: record.customerName,
        accountNumber: record.accountNumber,
        amountCad: record.amountCad,
        channel: record.channel,
        occurredAt: record.occurredAt,
        retentionExpiresAt: record.retentionExpiresAt,
        isAnonymized: false,
      })),
      skipDuplicates: true,
    });
    insertedCount = createResult.count;
  }

  const duplicatesSkipped = records.length - insertedCount;

  // 3. Evaluate rolling 24-hour AML rules across all active (non-anonymized) transactions
  const activeTransactions = await prisma.transaction.findMany({
    where: { isAnonymized: false },
    orderBy: [{ occurredAt: "asc" }, { externalTxId: "asc" }],
  });

  const transactionsByCustomer = new Map<string, typeof activeTransactions>();
  for (const tx of activeTransactions) {
    const existingList = transactionsByCustomer.get(tx.customerId);
    if (existingList) {
      existingList.push(tx);
    } else {
      transactionsByCustomer.set(tx.customerId, [tx]);
    }
  }

  const detectedFlags: DetectedComplianceFlag[] = [];
  for (const [customerId, customerTxs] of transactionsByCustomer.entries()) {
    const customerFlags = evaluateRolling24HourWindow(customerId, customerTxs);
    detectedFlags.push(...customerFlags);
  }

  // 4. Upsert detected compliance flags using deterministic windowHash
  const persistedSummaries: PersistedFlagSummary[] = [];
  let createdFlagCount = 0;
  let updatedFlagCount = 0;

  for (const flag of detectedFlags) {
    const existingFlag = await prisma.complianceFlag.findUnique({
      where: { windowHash: flag.windowHash },
    });

    const totalFormatted = flag.totalAmountCad.toFixed(2);
    const upserted = await prisma.complianceFlag.upsert({
      where: { windowHash: flag.windowHash },
      create: {
        windowHash: flag.windowHash,
        customerId: flag.customerId,
        ruleTriggered: flag.ruleTriggered,
        totalAmountCad: totalFormatted,
        transactionCount: flag.transactionCount,
        filingDeadline: flag.filingDeadline,
        status: FlagStatus.PENDING,
      },
      update: {
        totalAmountCad: totalFormatted,
        transactionCount: flag.transactionCount,
        filingDeadline: flag.filingDeadline,
      },
    });

    let persistenceState: "CREATED" | "UPDATED" | "UNCHANGED";
    if (!existingFlag) {
      persistenceState = "CREATED";
      createdFlagCount += 1;

      await prisma.auditLog.create({
        data: {
          action: AuditAction.FLAG_CREATED,
          actor: SCANNER_ACTOR,
          details:
            `Flag created for ${flag.customerId} (${flag.customerName}): ` +
            `${flag.ruleTriggered}, total=${formatCad(flag.totalAmountCad)}, ` +
            `txns=${flag.transactionCount}, deadline=${formatIsoDate(flag.filingDeadline)}, ` +
            `windowHash=${flag.windowHash}`,
        },
      });
    } else {
      const changed =
        Number(existingFlag.totalAmountCad.toString()) !== flag.totalAmountCad ||
        existingFlag.transactionCount !== flag.transactionCount ||
        existingFlag.filingDeadline.getTime() !== flag.filingDeadline.getTime();

      if (changed) {
        persistenceState = "UPDATED";
        updatedFlagCount += 1;
      } else {
        persistenceState = "UNCHANGED";
      }
    }

    persistedSummaries.push({
      flag,
      status: upserted.status,
      persistenceState,
    });
  }

  // 5. Write scan completion entry to immutable AuditLog
  await prisma.auditLog.create({
    data: {
      action: AuditAction.SCAN_COMPLETED,
      actor: SCANNER_ACTOR,
      details:
        `Scanned ${path.basename(resolvedPath)}: ${records.length} valid row(s), ` +
        `${insertedCount} inserted, ${duplicatesSkipped} duplicate(s) skipped, ` +
        `${transactionsByCustomer.size} customer(s) evaluated, ` +
        `${createdFlagCount} flag(s) created, ${updatedFlagCount} flag(s) updated.`,
    },
  });

  // 6. Print terminal summary
  console.log(`Rows Validated      : ${records.length}`);
  console.log(`New Txns Inserted   : ${insertedCount}`);
  console.log(`Duplicates Skipped  : ${duplicatesSkipped}`);
  console.log(`Customers Evaluated : ${transactionsByCustomer.size}`);
  console.log(
    `Compliance Alerts   : ${persistedSummaries.length} detected (${createdFlagCount} new, ${updatedFlagCount} updated)\n`
  );

  printSummaryTable(persistedSummaries);

  console.log("\nAuditLog updated with SCAN_COMPLETED event.");
}

runAuditScanner()
  .catch((error: unknown) => {
    console.error(
      "\n[FINTRAC-Guard Scanner Error]:",
      error instanceof Error ? error.message : String(error)
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
