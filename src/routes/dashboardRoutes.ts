import { Router, Request, Response, NextFunction } from "express";
import {
  AuditAction,
  ComplianceFlag,
  ComplianceRule,
  FlagStatus,
  PrismaClient,
  Transaction,
  TransactionChannel,
} from "@prisma/client";
import { ROLLING_WINDOW_MS } from "../services/complianceEngine";

const OFFICER_ACTOR = "ComplianceOfficer";
const MS_PER_DAY = 24 * 60 * 60 * 1000;

interface ContributingTransactionView {
  externalTxId: string;
  amountCad: number;
  channel: TransactionChannel;
  occurredAtIso: string;
  occurredAtShort: string;
}

interface FlagTriageRow {
  id: number;
  windowHash: string;
  customerId: string;
  customerName: string;
  accountNumber: string;
  ruleTriggered: ComplianceRule;
  totalAmountCad: number;
  transactionCount: number;
  filingDeadlineIso: string;
  daysRemaining: number;
  countdownLabel: string;
  urgency: "OVERDUE" | "URGENT" | "SOON" | "NORMAL" | "CLOSED";
  status: FlagStatus;
  createdAtIso: string;
  contributingTransactions: ContributingTransactionView[];
}

function parseWindowStartFromHash(
  windowHash: string,
  customerId: string,
  rule: ComplianceRule
): Date | null {
  const prefix =
    rule === ComplianceRule.EFTR_WIRE
      ? `${customerId}_EFTR_`
      : `${customerId}_`;

  if (!windowHash.startsWith(prefix)) {
    return null;
  }

  const isoString = windowHash.slice(prefix.length);
  const parsed = new Date(isoString);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function formatShortUtc(date: Date): string {
  return date.toISOString().replace("T", " ").slice(0, 16) + " UTC";
}

function getContributingTransactions(
  flag: ComplianceFlag,
  customerTxs: Transaction[]
): Transaction[] {
  const allowedChannels: ReadonlySet<TransactionChannel> =
    flag.ruleTriggered === ComplianceRule.EFTR_WIRE
      ? new Set([TransactionChannel.WIRE])
      : new Set([TransactionChannel.BRANCH, TransactionChannel.ATM]);

  const channelTxs = customerTxs.filter((tx) => allowedChannels.has(tx.channel));
  const windowStart = parseWindowStartFromHash(
    flag.windowHash,
    flag.customerId,
    flag.ruleTriggered
  );

  if (!windowStart) {
    return channelTxs;
  }

  const startMs = windowStart.getTime();
  const endMs = startMs + ROLLING_WINDOW_MS;

  return channelTxs.filter((tx) => {
    const txMs = tx.occurredAt.getTime();
    return txMs >= startMs && txMs <= endMs;
  });
}

function buildFlagTriageRow(
  flag: ComplianceFlag,
  customerTxs: Transaction[],
  now: Date
): FlagTriageRow {
  const matched = getContributingTransactions(flag, customerTxs);
  const latestTx = matched[matched.length - 1] ?? customerTxs[customerTxs.length - 1];

  const daysRemaining = Math.ceil(
    (flag.filingDeadline.getTime() - now.getTime()) / MS_PER_DAY
  );

  let urgency: FlagTriageRow["urgency"];
  let countdownLabel: string;

  if (flag.status !== FlagStatus.PENDING) {
    urgency = "CLOSED";
    countdownLabel = flag.status === FlagStatus.FILED ? "Filed" : "Dismissed";
  } else if (daysRemaining < 0) {
    urgency = "OVERDUE";
    countdownLabel = `${Math.abs(daysRemaining)}d overdue`;
  } else if (daysRemaining === 0) {
    urgency = "URGENT";
    countdownLabel = "Due today";
  } else if (daysRemaining <= 5) {
    urgency = "URGENT";
    countdownLabel = `${daysRemaining}d left`;
  } else if (daysRemaining <= 10) {
    urgency = "SOON";
    countdownLabel = `${daysRemaining}d left`;
  } else {
    urgency = "NORMAL";
    countdownLabel = `${daysRemaining}d left`;
  }

  return {
    id: flag.id,
    windowHash: flag.windowHash,
    customerId: flag.customerId,
    customerName: latestTx?.customerName ?? flag.customerId,
    accountNumber: latestTx?.accountNumber ?? "N/A",
    ruleTriggered: flag.ruleTriggered,
    totalAmountCad: Number(flag.totalAmountCad.toString()),
    transactionCount: flag.transactionCount,
    filingDeadlineIso: flag.filingDeadline.toISOString().slice(0, 10),
    daysRemaining,
    countdownLabel,
    urgency,
    status: flag.status,
    createdAtIso: flag.createdAt.toISOString(),
    contributingTransactions: matched.map((tx) => ({
      externalTxId: tx.externalTxId,
      amountCad: Number(tx.amountCad.toString()),
      channel: tx.channel,
      occurredAtIso: tx.occurredAt.toISOString(),
      occurredAtShort: formatShortUtc(tx.occurredAt),
    })),
  };
}

function escapeCsvCell(value: string | number): string {
  const raw = String(value);
  const safeValue = /^[=+\-@\t\r]/.test(raw) ? `'${raw}` : raw;
  if (/[",\r\n]/.test(safeValue)) {
    return `"${safeValue.replace(/"/g, '""')}"`;
  }
  return safeValue;
}

function sortTriageRows(rows: FlagTriageRow[]): FlagTriageRow[] {
  const statusPriority: Record<FlagStatus, number> = {
    [FlagStatus.PENDING]: 0,
    [FlagStatus.FILED]: 1,
    [FlagStatus.DISMISSED]: 2,
  };

  return [...rows].sort((a, b) => {
    const statusDiff = statusPriority[a.status] - statusPriority[b.status];
    if (statusDiff !== 0) {
      return statusDiff;
    }
    if (a.daysRemaining !== b.daysRemaining) {
      return a.daysRemaining - b.daysRemaining;
    }
    return b.totalAmountCad - a.totalAmountCad;
  });
}

async function loadFlagTriageRows(prisma: PrismaClient): Promise<FlagTriageRow[]> {
  const now = new Date();
  const flags = await prisma.complianceFlag.findMany({
    orderBy: [{ filingDeadline: "asc" }, { createdAt: "desc" }],
  });

  const customerIds = Array.from(new Set(flags.map((f) => f.customerId)));
  const transactions =
    customerIds.length > 0
      ? await prisma.transaction.findMany({
          where: { customerId: { in: customerIds } },
          orderBy: [{ occurredAt: "asc" }, { externalTxId: "asc" }],
        })
      : [];

  const txByCustomer = new Map<string, Transaction[]>();
  for (const tx of transactions) {
    const existing = txByCustomer.get(tx.customerId);
    if (existing) {
      existing.push(tx);
    } else {
      txByCustomer.set(tx.customerId, [tx]);
    }
  }

  const rows = flags.map((flag) =>
    buildFlagTriageRow(flag, txByCustomer.get(flag.customerId) ?? [], now)
  );

  return sortTriageRows(rows);
}

export function createDashboardRouter(prisma: PrismaClient): Router {
  const router = Router();

  router.get("/health", async (_req: Request, res: Response, next: NextFunction) => {
    try {
      await prisma.$queryRaw`SELECT 1`;
      res.json({ status: "ok", service: "fintrac-guard" });
    } catch (error) {
      next(error);
    }
  });

  router.get("/", async (req: Request, res: Response, next: NextFunction) => {
    try {
      const statusParam = String(req.query.status ?? "ALL").toUpperCase();
      const validStatuses = new Set<string>([
        "ALL",
        FlagStatus.PENDING,
        FlagStatus.FILED,
        FlagStatus.DISMISSED,
      ]);
      const activeStatusFilter = validStatuses.has(statusParam)
        ? statusParam
        : "ALL";

      const [allRows, anonymizedCount, totalTransactions, recentAuditLogs] =
        await Promise.all([
          loadFlagTriageRows(prisma),
          prisma.transaction.count({ where: { isAnonymized: true } }),
          prisma.transaction.count(),
          prisma.auditLog.findMany({
            orderBy: { createdAt: "desc" },
            take: 10,
          }),
        ]);

      const pendingRows = allRows.filter((row) => row.status === FlagStatus.PENDING);
      const pendingLctrCount = pendingRows.filter(
        (row) => row.ruleTriggered === ComplianceRule.LCTR_24H_STRUCTURING
      ).length;
      const pendingEftrCount = pendingRows.filter(
        (row) => row.ruleTriggered === ComplianceRule.EFTR_WIRE
      ).length;

      const totalFlaggedVolumeCad = allRows.reduce(
        (sum, row) => sum + row.totalAmountCad,
        0
      );
      const pendingVolumeCad = pendingRows.reduce(
        (sum, row) => sum + row.totalAmountCad,
        0
      );

      const upcomingDeadlines = pendingRows.filter(
        (row) => row.daysRemaining <= 15
      );
      const nextDeadlineRow = pendingRows[0] ?? null;

      const filteredRows =
        activeStatusFilter === "ALL"
          ? allRows
          : allRows.filter((row) => row.status === activeStatusFilter);

      const statusCounts = {
        ALL: allRows.length,
        PENDING: pendingRows.length,
        FILED: allRows.filter((r) => r.status === FlagStatus.FILED).length,
        DISMISSED: allRows.filter((r) => r.status === FlagStatus.DISMISSED).length,
      };

      const notice =
        typeof req.query.notice === "string" && req.query.notice.trim().length > 0
          ? req.query.notice.trim()
          : null;

      res.render("dashboard", {
        kpis: {
          pendingLctrCount,
          pendingEftrCount,
          totalPendingCount: pendingRows.length,
          totalFlaggedVolumeCad,
          pendingVolumeCad,
          anonymizedCount,
          totalTransactions,
          upcomingDeadlineCount: upcomingDeadlines.length,
          nextDeadlineDate: nextDeadlineRow?.filingDeadlineIso ?? null,
          nextDeadlineLabel: nextDeadlineRow?.countdownLabel ?? "All clear",
        },
        flags: filteredRows,
        activeStatusFilter,
        statusCounts,
        auditLogs: recentAuditLogs.map((log) => ({
          id: log.id,
          action: log.action,
          actor: log.actor,
          details: log.details,
          createdAtShort: formatShortUtc(log.createdAt),
        })),
        notice,
        generatedAtUtc: formatShortUtc(new Date()),
      });
    } catch (error) {
      next(error);
    }
  });

  router.post(
    "/flags/:id/status",
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const flagId = Number(req.params.id);
        if (!Number.isInteger(flagId) || flagId <= 0) {
          res.status(400).send("Invalid compliance flag ID.");
          return;
        }

        const requestedStatus = String(req.body?.status ?? "").toUpperCase();
        if (
          requestedStatus !== FlagStatus.FILED &&
          requestedStatus !== FlagStatus.DISMISSED &&
          requestedStatus !== FlagStatus.PENDING
        ) {
          res
            .status(400)
            .send("Invalid status. Allowed values: FILED, DISMISSED, PENDING.");
          return;
        }

        const actor =
          typeof req.body?.actor === "string" && req.body.actor.trim().length > 0
            ? req.body.actor.trim().slice(0, 100)
            : OFFICER_ACTOR;

        const existing = await prisma.complianceFlag.findUnique({
          where: { id: flagId },
        });

        if (!existing) {
          res.status(404).send(`Compliance flag #${flagId} not found.`);
          return;
        }

        const updatedFlag = await prisma.$transaction(async (tx) => {
          const updated = await tx.complianceFlag.update({
            where: { id: flagId },
            data: { status: requestedStatus },
          });

          await tx.auditLog.create({
            data: {
              action: AuditAction.FLAG_STATUS_UPDATED,
              actor,
              details:
                `Flag #${flagId} (${existing.customerId}, ${existing.ruleTriggered}) ` +
                `status changed from ${existing.status} to ${requestedStatus}. ` +
                `windowHash=${existing.windowHash}`,
            },
          });

          return updated;
        });

        if (req.headers.accept?.includes("application/json")) {
          res.json({ flag: updatedFlag });
          return;
        }

        const filterQuery =
          typeof req.body?.returnStatus === "string" &&
          req.body.returnStatus !== "ALL"
            ? `status=${encodeURIComponent(req.body.returnStatus)}&`
            : "";

        const notice = encodeURIComponent(
          `Case #${flagId} (${existing.customerId}) marked as ${requestedStatus} and recorded in AuditLog.`
        );
        res.redirect(`/?${filterQuery}notice=${notice}`);
      } catch (error) {
        next(error);
      }
    }
  );

  router.get(
    "/export/csv",
    async (req: Request, res: Response, next: NextFunction) => {
      try {
        const statusParam = String(req.query.status ?? "ALL").toUpperCase();
        const allRows = await loadFlagTriageRows(prisma);
        const exportRows =
          statusParam === FlagStatus.PENDING ||
          statusParam === FlagStatus.FILED ||
          statusParam === FlagStatus.DISMISSED
            ? allRows.filter((row) => row.status === statusParam)
            : allRows;

        const headers = [
          "flagId",
          "windowHash",
          "customerId",
          "customerName",
          "accountNumber",
          "ruleTriggered",
          "totalAmountCad",
          "transactionCount",
          "contributingTxIds",
          "filingDeadline",
          "daysRemaining",
          "status",
          "createdAt",
        ];

        const csvLines = [
          headers.join(","),
          ...exportRows.map((row) =>
            [
              row.id,
              row.windowHash,
              row.customerId,
              row.customerName,
              row.accountNumber,
              row.ruleTriggered,
              row.totalAmountCad.toFixed(2),
              row.transactionCount,
              row.contributingTransactions.map((tx) => tx.externalTxId).join("; "),
              row.filingDeadlineIso,
              row.daysRemaining,
              row.status,
              row.createdAtIso,
            ]
              .map(escapeCsvCell)
              .join(",")
          ),
        ];

        const exportDate = new Date().toISOString().slice(0, 10);
        const filename = `fintrac-guard-audit-report-${exportDate}.csv`;

        await prisma.auditLog.create({
          data: {
            action: AuditAction.REPORT_EXPORTED,
            actor: OFFICER_ACTOR,
            details:
              `Exported ${exportRows.length} compliance flag(s) to ${filename}` +
              (statusParam !== "ALL" ? ` (filter=${statusParam}).` : "."),
          },
        });

        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader(
          "Content-Disposition",
          `attachment; filename="${filename}"`
        );
        res.send(csvLines.join("\r\n") + "\r\n");
      } catch (error) {
        next(error);
      }
    }
  );

  return router;
}
