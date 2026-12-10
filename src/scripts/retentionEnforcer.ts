import "dotenv/config";
import { AuditAction, PrismaClient } from "@prisma/client";
import {
  RETENTION_PERIOD_YEARS,
  maskAccountNumber,
  redactCustomerName,
} from "../services/complianceEngine";

const prisma = new PrismaClient();

const ENFORCER_ACTOR = "CLI:retentionEnforcer";

interface AnonymizedRowDisplay {
  externalTxId: string;
  customerId: string;
  occurredAt: Date;
  retentionExpiresAt: Date;
  customerName: string;
  accountNumber: string;
  isAnonymized: boolean;
}

function formatIsoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

function printMaskedRecordsTable(rows: AnonymizedRowDisplay[]): void {
  if (rows.length === 0) {
    console.log("  No anonymized records in database.");
    return;
  }

  const headers = [
    "External Tx ID",
    "Customer ID",
    "Occurred On",
    "Expired On",
    "Masked Customer Name",
    "Masked Account",
    "Anonymized",
  ];

  const tableRows = rows.map((row) => [
    row.externalTxId,
    row.customerId,
    formatIsoDate(row.occurredAt),
    formatIsoDate(row.retentionExpiresAt),
    row.customerName,
    row.accountNumber,
    String(row.isAnonymized),
  ]);

  const colWidths = headers.map((header, idx) =>
    Math.max(header.length, ...tableRows.map((row) => row[idx].length))
  );

  const separator = `+${colWidths.map((w) => "-".repeat(w + 2)).join("+")}+`;
  const formatRow = (cells: string[]): string =>
    `| ${cells.map((cell, idx) => cell.padEnd(colWidths[idx])).join(" | ")} |`;

  console.log(separator);
  console.log(formatRow(headers));
  console.log(separator);
  for (const row of tableRows) {
    console.log(formatRow(row));
  }
  console.log(separator);
}

async function runRetentionEnforcer(): Promise<void> {
  const isDryRun = process.argv.includes("--dry-run");
  const executionTimestamp = new Date();

  console.log("======================================================================");
  console.log("  FINTRAC-Guard | Automated PII Retention & Purge Enforcer");
  console.log("======================================================================");
  console.log(`Execution Time  : ${executionTimestamp.toISOString()}`);
  console.log(`Policy Rule     : PCMLTFA ${RETENTION_PERIOD_YEARS}-Year Record Retention Boundary`);
  console.log(`Mode            : ${isDryRun ? "DRY RUN (no database changes)" : "ENFORCE"}`);

  // 1. Query expired, unmasked Transaction records
  const expiredRecords = await prisma.transaction.findMany({
    where: {
      retentionExpiresAt: { lte: executionTimestamp },
      isAnonymized: false,
    },
    orderBy: [{ retentionExpiresAt: "asc" }, { externalTxId: "asc" }],
  });

  console.log(`Expired Found   : ${expiredRecords.length} unmasked record(s)`);

  if (isDryRun) {
    const previewRows: AnonymizedRowDisplay[] = expiredRecords.map((tx) => ({
      externalTxId: tx.externalTxId,
      customerId: tx.customerId,
      occurredAt: tx.occurredAt,
      retentionExpiresAt: tx.retentionExpiresAt,
      customerName: redactCustomerName(tx.customerId),
      accountNumber: maskAccountNumber(tx.accountNumber),
      isAnonymized: true,
    }));

    console.log("\nPreview of records that would be anonymized:\n");
    printMaskedRecordsTable(previewRows);
    return;
  }

  // 2. Atomically mask expired PII and append an immutable AuditLog entry
  const { updatedRows, auditEntry } = await prisma.$transaction(async (tx) => {
    const masked: AnonymizedRowDisplay[] = [];

    for (const record of expiredRecords) {
      const redactedName = redactCustomerName(record.customerId);
      const maskedAccount = maskAccountNumber(record.accountNumber);

      const updated = await tx.transaction.update({
        where: { id: record.id },
        data: {
          customerName: redactedName,
          accountNumber: maskedAccount,
          isAnonymized: true,
        },
        select: {
          externalTxId: true,
          customerId: true,
          occurredAt: true,
          retentionExpiresAt: true,
          customerName: true,
          accountNumber: true,
          isAnonymized: true,
        },
      });

      masked.push(updated);
    }

    const txIdSummary =
      masked.length > 0
        ? ` Affected transactions: ${masked.map((r) => r.externalTxId).join(", ")}.`
        : " No expired unmasked records required action.";

    const audit = await tx.auditLog.create({
      data: {
        action: AuditAction.PII_ANONYMIZED,
        actor: ENFORCER_ACTOR,
        details:
          `Retention enforcement executed at ${executionTimestamp.toISOString()}: ` +
          `${masked.length} expired transaction record(s) anonymized.${txIdSummary}`,
      },
    });

    return { updatedRows: masked, auditEntry: audit };
  });

  console.log(`Anonymized Now  : ${updatedRows.length} record(s)\n`);

  if (updatedRows.length > 0) {
    console.log("Masked PII Records Updated in MySQL:");
    printMaskedRecordsTable(updatedRows);
  } else {
    console.log("No new expired unmasked records found. Current anonymized records in MySQL:");
    const existingAnonymized = await prisma.transaction.findMany({
      where: { isAnonymized: true },
      orderBy: [{ retentionExpiresAt: "asc" }, { externalTxId: "asc" }],
      select: {
        externalTxId: true,
        customerId: true,
        occurredAt: true,
        retentionExpiresAt: true,
        customerName: true,
        accountNumber: true,
        isAnonymized: true,
      },
    });
    printMaskedRecordsTable(existingAnonymized);
  }

  console.log("\nImmutable AuditLog Entry Recorded:");
  console.log(`  ID        : ${auditEntry.id}`);
  console.log(`  Action    : ${auditEntry.action}`);
  console.log(`  Actor     : ${auditEntry.actor}`);
  console.log(`  Timestamp : ${auditEntry.createdAt.toISOString()}`);
  console.log(`  Details   : ${auditEntry.details}`);
}

runRetentionEnforcer()
  .catch((error: unknown) => {
    console.error(
      "\n[FINTRAC-Guard Retention Enforcer Error]:",
      error instanceof Error ? error.message : String(error)
    );
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
