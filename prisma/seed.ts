import "dotenv/config";
import { PrismaClient, TransactionChannel } from "@prisma/client";

const prisma = new PrismaClient();

const FIVE_YEARS_IN_YEARS = 5;

function addYears(date: Date, years: number): Date {
  const result = new Date(date.getTime());
  result.setUTCFullYear(result.getUTCFullYear() + years);
  return result;
}

function utcDateOffset(daysOffset: number, hours: number, minutes: number): Date {
  const now = new Date();
  return new Date(
    Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate() + daysOffset,
      hours,
      minutes,
      0,
      0
    )
  );
}

async function main(): Promise<void> {
  console.log("Seeding FINTRAC-Guard database...");

  // 1. Normal everyday transactions under $10,000 CAD
  const normalTransactions = [
    {
      externalTxId: "TX-SEED-001",
      customerId: "CUST-SEED-101",
      customerName: "Amara Okafor",
      accountNumber: "004-1129403",
      amountCad: "680.00",
      channel: TransactionChannel.ATM,
      occurredAt: utcDateOffset(-2, 10, 15),
    },
    {
      externalTxId: "TX-SEED-002",
      customerId: "CUST-SEED-102",
      customerName: "Daniel Bouchard",
      accountNumber: "004-2285719",
      amountCad: "2450.00",
      channel: TransactionChannel.BRANCH,
      occurredAt: utcDateOffset(-2, 14, 30),
    },
    {
      externalTxId: "TX-SEED-003",
      customerId: "CUST-SEED-103",
      customerName: "Hannah Lindqvist",
      accountNumber: "004-3391042",
      amountCad: "1125.75",
      channel: TransactionChannel.WIRE,
      occurredAt: utcDateOffset(-1, 11, 0),
    },
    {
      externalTxId: "TX-SEED-004",
      customerId: "CUST-SEED-101",
      customerName: "Amara Okafor",
      accountNumber: "004-1129403",
      amountCad: "950.00",
      channel: TransactionChannel.BRANCH,
      occurredAt: utcDateOffset(-1, 15, 45),
    },
  ];

  // 2. Structuring ("smurfing") test case:
  //    Three cash deposits ($3,800 + $4,100 + $2,500 = $10,400 CAD) within 18 hours, crossing midnight
  const structuringTransactions = [
    {
      externalTxId: "TX-SEED-101",
      customerId: "CUST-SEED-201",
      customerName: "Jordan Mercer",
      accountNumber: "004-5920418",
      amountCad: "3800.00",
      channel: TransactionChannel.BRANCH,
      occurredAt: utcDateOffset(-1, 14, 15),
    },
    {
      externalTxId: "TX-SEED-102",
      customerId: "CUST-SEED-201",
      customerName: "Jordan Mercer",
      accountNumber: "004-5920418",
      amountCad: "4100.00",
      channel: TransactionChannel.ATM,
      occurredAt: utcDateOffset(-1, 21, 40),
    },
    {
      externalTxId: "TX-SEED-103",
      customerId: "CUST-SEED-201",
      customerName: "Jordan Mercer",
      accountNumber: "004-5920418",
      amountCad: "2500.00",
      channel: TransactionChannel.BRANCH,
      occurredAt: utcDateOffset(0, 8, 5),
    },
  ];

  // 3. Expired customer records (> 5 years old, retentionExpiresAt in the past) for PII retention testing
  const expiredTransactions = [
    {
      externalTxId: "TX-SEED-EXP-001",
      customerId: "CUST-LEGACY-001",
      customerName: "Margaret Holloway",
      accountNumber: "004-9012345",
      amountCad: "1400.00",
      channel: TransactionChannel.BRANCH,
      occurredAt: new Date("2019-06-14T15:20:00Z"),
    },
    {
      externalTxId: "TX-SEED-EXP-002",
      customerId: "CUST-LEGACY-002",
      customerName: "Robert Castellano",
      accountNumber: "004-8745123",
      amountCad: "3250.00",
      channel: TransactionChannel.ATM,
      occurredAt: new Date("2019-11-03T18:45:00Z"),
    },
    {
      externalTxId: "TX-SEED-EXP-003",
      customerId: "CUST-LEGACY-003",
      customerName: "Sonia Desjardins",
      accountNumber: "004-7639810",
      amountCad: "890.50",
      channel: TransactionChannel.BRANCH,
      occurredAt: new Date("2020-02-19T11:10:00Z"),
    },
    {
      externalTxId: "TX-SEED-EXP-004",
      customerId: "CUST-LEGACY-004",
      customerName: "Kenneth MacLeod",
      accountNumber: "004-6520194",
      amountCad: "4750.00",
      channel: TransactionChannel.WIRE,
      occurredAt: new Date("2020-08-27T13:05:00Z"),
    },
  ];

  const allTransactions = [
    ...normalTransactions,
    ...structuringTransactions,
    ...expiredTransactions,
  ];

  for (const tx of allTransactions) {
    const retentionExpiresAt = addYears(tx.occurredAt, FIVE_YEARS_IN_YEARS);
    await prisma.transaction.upsert({
      where: { externalTxId: tx.externalTxId },
      update: {},
      create: {
        externalTxId: tx.externalTxId,
        customerId: tx.customerId,
        customerName: tx.customerName,
        accountNumber: tx.accountNumber,
        amountCad: tx.amountCad,
        channel: tx.channel,
        occurredAt: tx.occurredAt,
        retentionExpiresAt,
        isAnonymized: false,
      },
    });
  }

  console.log(
    `Seeded ${allTransactions.length} transactions ` +
      `(${normalTransactions.length} normal, ${structuringTransactions.length} structuring, ${expiredTransactions.length} expired retention).`
  );
}

main()
  .catch((error: unknown) => {
    console.error("Failed to seed database:", error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await prisma.$disconnect();
  });
