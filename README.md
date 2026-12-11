# FINTRAC-Guard: Automated AML & Audit Compliance Suite

**What It Is:** A TypeScript and Express compliance automation suite and audit dashboard built for Canadian retail banking operations (targeting TD Bank) to detect money-laundering structuring patterns and enforce data-retention rules.

**The Challenge It Addresses:** Under Canada's Proceeds of Crime (Money Laundering) and Terrorist Financing Act (PCMLTFA), banks must detect and report cash transactions totaling $10,000+ CAD within any 24-hour window and enforce strict 5-year record-retention limits. Manual log reviews across fragmented branch exports create missed deadlines and multimillion-dollar regulatory penalty risks.

**What It Does:**
* **24-Hour Rolling Structuring Detection (`npm run scan`):** Parses raw branch/ATM CSV exports to catch split cash deposits ("smurfing") under $10,000 that cross the $10,000 CAD threshold within any 24-hour window.
* **Automated PII Retention & Purge (`npm run enforce-retention`):** Scans MySQL records for expired retention dates, anonymizes sensitive customer fields, and writes an immutable audit log.
* **Compliance Triage Dashboard:** An Express web interface displaying flagged alerts, statutory FINTRAC filing countdowns (15-day LCTR deadlines), and one-click audit report exports.

**How to Run It:**
1. Clone and install dependencies:
   ```bash
   git clone https://github.com/GabrielBassoi/fintrac-guard.git && cd fintrac-guard
   npm install
   ```
2. Configure environment and initialize MySQL:
   ```bash
   cp .env.example .env
   npx prisma migrate dev && npx prisma db seed
   ```
3. Run the automated compliance scripts:
   ```bash
   npm run scan -- --file=./sample_data/daily_transactions.csv
   npm run enforce-retention
   ```
4. Launch the dashboard and open `http://localhost:3000`:
   ```bash
   npm run dev
   ```

---

## Tech Stack
* **Runtime & Language:** Node.js, TypeScript (`tsx`)
* **Web Framework:** Express, EJS / Tailwind CSS
* **Database & ORM:** MySQL, Prisma ORM

## Data Model Overview (`prisma/schema.prisma`)
* **`Transaction`:** Stores branch, ATM, and wire transaction logs along with `retentionExpiresAt` (5-year PCMLTFA boundary) and `isAnonymized` status.
* **`ComplianceFlag`:** Tracks deduplicated AML alerts (`LCTR_24H_STRUCTURING`, `EFTR_WIRE`) via a unique `windowHash`, aggregated CAD total, transaction count, 15-day statutory `filingDeadline`, and triage status (`PENDING`, `FILED`, `DISMISSED`).
* **`AuditLog`:** Immutable compliance event ledger recording `SCAN_COMPLETED`, `FLAG_CREATED`, `FLAG_STATUS_UPDATED`, `PII_ANONYMIZED`, and `REPORT_EXPORTED` actions.
