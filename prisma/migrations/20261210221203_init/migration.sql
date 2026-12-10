-- CreateTable
CREATE TABLE `Transaction` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `externalTxId` VARCHAR(64) NOT NULL,
    `customerId` VARCHAR(64) NOT NULL,
    `customerName` VARCHAR(150) NOT NULL,
    `accountNumber` VARCHAR(32) NOT NULL,
    `amountCad` DECIMAL(12, 2) NOT NULL,
    `channel` ENUM('BRANCH', 'ATM', 'WIRE') NOT NULL,
    `occurredAt` DATETIME(3) NOT NULL,
    `retentionExpiresAt` DATETIME(3) NOT NULL,
    `isAnonymized` BOOLEAN NOT NULL DEFAULT false,

    UNIQUE INDEX `Transaction_externalTxId_key`(`externalTxId`),
    INDEX `Transaction_customerId_occurredAt_idx`(`customerId`, `occurredAt`),
    INDEX `Transaction_retentionExpiresAt_isAnonymized_idx`(`retentionExpiresAt`, `isAnonymized`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `ComplianceFlag` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `windowHash` VARCHAR(128) NOT NULL,
    `customerId` VARCHAR(64) NOT NULL,
    `ruleTriggered` ENUM('LCTR_24H_STRUCTURING', 'EFTR_WIRE') NOT NULL,
    `totalAmountCad` DECIMAL(12, 2) NOT NULL,
    `transactionCount` INTEGER NOT NULL,
    `filingDeadline` DATETIME(3) NOT NULL,
    `status` ENUM('PENDING', 'FILED', 'DISMISSED') NOT NULL DEFAULT 'PENDING',
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `ComplianceFlag_windowHash_key`(`windowHash`),
    INDEX `ComplianceFlag_customerId_idx`(`customerId`),
    INDEX `ComplianceFlag_status_filingDeadline_idx`(`status`, `filingDeadline`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable
CREATE TABLE `AuditLog` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `action` ENUM('SCAN_COMPLETED', 'FLAG_CREATED', 'PII_ANONYMIZED', 'REPORT_EXPORTED') NOT NULL,
    `actor` VARCHAR(100) NOT NULL,
    `details` TEXT NOT NULL,
    `createdAt` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    INDEX `AuditLog_action_createdAt_idx`(`action`, `createdAt`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
