/**
 * One-time reconciliation script for stock silently restored when
 * Delivery Orders OTL-PL-2026-1071, OTL-PL-2026-1074, and OTL-PL-2026-1075
 * were deleted on 2026-11-19 after already being picked/shipped on 2026-11-18.
 *
 * Usage:
 *   npx tsx src/scripts/reconcile-deleted-dos.ts           # Dry-run (12 confirmed products)
 *   npx tsx src/scripts/reconcile-deleted-dos.ts --apply   # Apply changes (12 confirmed products)
 *   npx tsx src/scripts/reconcile-deleted-dos.ts --all     # Include all 19 affected products
 */
import { PrismaClient } from "@prisma/client";
import { roundFloat } from "../lib/utils";

const prisma = new PrismaClient();

const DELETED_DOS: Record<string, string> = {
  cmwlwfmx300tcj28wegwzuxnd: "OTL-PL-2026-1071",
  cmwlwi0iu00uoj28w2d7jokla: "OTL-PL-2026-1074",
  cmwlwite400v8j28w84z4lni9: "OTL-PL-2026-1075",
};

// The 12 products confirmed against the warehouse spreadsheet
const CONFIRMED_12_CODES = new Set([
  "2Y1001WVA", // MAJESTIC PRIMER 20L (+1)
  "2BW001WVA", // JOTUN ULTRA PRIMER 20L (+3)
  "6R8MAWUVA", // MAJESTIC SENSE A -BASE 18L (+3)
  "2GXMAWUVA", // JOTASHIELD AF COLOURS BASE A 18L (+3)
  "2AJ001WVA", // JOTASHIELD PRIMER 20L (+2)
  "2HL001UVA", // JOTAPLAST (ID) New White 18L (+4)
  "6Y8MAWUVA", // MAJESTIC PURE COLOR BASE A 18L (+7)
  "6ZJMBSCMF", // JOTASHIELD INFINITY BASE B 2.25L (+6)
  "6Y8MBSCMF", // MAJESTIC PURE COLOR BASE B 2.25L (+6)
  "6Y8MCNCMF", // MAJESTIC PURE COLOR BASE C 2.25L (+6)
  "6SSMCNDLF", // TOUGH SHIELD (MATT)[ID]BASE C 3.15 L (+12)
  "2BW001CQA", // JOTUN ULTRA PRIMER 2.5L (+12)
]);

interface PlannedDeduction {
  productId: string;
  productCode: string;
  productName: string;
  sizeLiter: number;
  doId: string;
  doNumber: string;
  preferredPositionId: string | null;
  deductQty: number;
}

async function main() {
  const args = process.argv.slice(2);
  const apply = args.includes("--apply");
  const includeAll = args.includes("--all");

  console.log(`Mode: ${apply ? "APPLY (LIVE WRITE)" : "DRY-RUN (READ-ONLY)"}`);
  console.log(`Scope: ${includeAll ? "All 19 affected products" : "12 confirmed spreadsheet products"}\n`);

  const doIds = Object.keys(DELETED_DOS);
  const movements = await prisma.stockMovement.findMany({
    where: {
      referenceType: "delivery_order",
      referenceId: { in: doIds },
      movementType: "outbound",
    },
    include: {
      product: { select: { id: true, productCode: true, productName: true, sizeLiter: true } },
    },
    orderBy: [{ createdAt: "asc" }],
  });

  // Aggregate by (productId, doId, palletPositionId)
  const grouped = new Map<string, PlannedDeduction>();
  for (const m of movements) {
    if (!includeAll && !CONFIRMED_12_CODES.has(m.product.productCode)) {
      continue;
    }
    const doId = m.referenceId!;
    const key = `${m.productId}:${doId}:${m.palletPositionId || ""}`;
    const existing = grouped.get(key);
    if (existing) {
      existing.deductQty += m.quantity;
    } else {
      grouped.set(key, {
        productId: m.productId,
        productCode: m.product.productCode,
        productName: m.product.productName,
        sizeLiter: m.product.sizeLiter || 0,
        doId,
        doNumber: DELETED_DOS[doId],
        preferredPositionId: m.palletPositionId,
        deductQty: m.quantity,
      });
    }
  }

  // Idempotency check: skip any (productId, doId) already reconciled
  const existingReconciliations = await prisma.stockMovement.findMany({
    where: {
      referenceType: "delivery_order_reconciliation",
      referenceId: { in: doIds },
    },
    select: { productId: true, referenceId: true },
  });
  const reconciledKeys = new Set(
    existingReconciliations.map((r) => `${r.productId}:${r.referenceId}`)
  );

  // Summarize per product for display
  const productTotals = new Map<string, { code: string; name: string; currentQty: number; deductQty: number }>();

  const tasks = Array.from(grouped.values()).filter((t) => {
    if (reconciledKeys.has(`${t.productId}:${t.doId}`)) {
      console.log(`[SKIP] ${t.productCode} for ${t.doNumber} already reconciled.`);
      return false;
    }
    return true;
  });

  if (tasks.length === 0) {
    console.log("Nothing to reconcile.");
    return;
  }

  // Pre-compute current stock per product
  const uniqueProductIds = Array.from(new Set(tasks.map((t) => t.productId)));
  for (const pid of uniqueProductIds) {
    const ledgers = await prisma.stockLedger.findMany({
      where: { productId: pid, quantity: { gt: 0 } },
    });
    const sample = tasks.find((t) => t.productId === pid)!;
    const currentQty = ledgers.reduce((s, l) => s + l.quantity, 0);
    const deductQty = tasks.filter((t) => t.productId === pid).reduce((s, t) => s + t.deductQty, 0);
    productTotals.set(pid, {
      code: sample.productCode,
      name: sample.productName,
      currentQty,
      deductQty,
    });
  }

  console.log("Planned Deductions Summary:");
  console.log("Code       | Current | Deduct | New   | Product Name");
  console.log("-----------+---------+--------+-------+--------------------------------------");
  for (const row of productTotals.values()) {
    const newQty = row.currentQty - row.deductQty;
    console.log(
      `${row.code.padEnd(10)} | ${String(row.currentQty).padStart(7)} | ${String(row.deductQty).padStart(6)} | ${String(newQty).padStart(5)} | ${row.name}`
    );
    if (newQty < 0) {
      throw new Error(`Aborting: ${row.code} would become negative (${newQty}).`);
    }
  }

  if (!apply) {
    console.log("\nDry-run complete. Re-run with --apply to commit these changes.");
    return;
  }

  console.log("\nApplying reconciliation in transaction...");
  await prisma.$transaction(async (tx) => {
    for (const task of tasks) {
      let remainingToDeduct = task.deductQty;

      // Prefer the original pallet position first, then oldest inboundDate
      const candidateLedgers = await tx.stockLedger.findMany({
        where: { productId: task.productId, quantity: { gt: 0 } },
        orderBy: [{ inboundDate: "asc" }, { createdAt: "asc" }],
      });

      candidateLedgers.sort((a, b) => {
        const aPref = a.palletPositionId === task.preferredPositionId ? 0 : 1;
        const bPref = b.palletPositionId === task.preferredPositionId ? 0 : 1;
        return aPref - bPref;
      });

      for (const ledger of candidateLedgers) {
        if (remainingToDeduct <= 0) break;

        const available = Math.max(0, ledger.quantity - ledger.reservedQty);
        if (available <= 0) continue;

        const take = Math.min(remainingToDeduct, available);
        const newQty = ledger.quantity - take;
        const newLiter = roundFloat(newQty * task.sizeLiter, 2);

        await tx.stockLedger.update({
          where: { id: ledger.id },
          data: {
            quantity: newQty,
            quantityLiter: newLiter,
          },
        });

        if (newQty === 0) {
          const remainingInPos = await tx.stockLedger.count({
            where: {
              palletPositionId: ledger.palletPositionId,
              quantity: { gt: 0 },
            },
          });
          if (remainingInPos === 0) {
            await tx.palletPosition.update({
              where: { id: ledger.palletPositionId },
              data: { isOccupied: false },
            });
          }
        }

        await tx.stockMovement.create({
          data: {
            productId: task.productId,
            palletPositionId: ledger.palletPositionId,
            movementType: "adjustment",
            quantity: take,
            quantityBefore: ledger.quantity,
            quantityAfter: newQty,
            batchNumber: ledger.batchNumber,
            referenceType: "delivery_order_reconciliation",
            referenceId: task.doId,
            notes: `Reconcile stock erroneously restored when ${task.doNumber} was deleted on 2026-11-19`,
          },
        });

        remainingToDeduct -= take;
      }

      if (remainingToDeduct > 0) {
        throw new Error(
          `Insufficient unreserved stock for ${task.productCode} (${task.doNumber}): ${remainingToDeduct} pcs remaining.`
        );
      }
    }
  }, { maxWait: 10000, timeout: 60000 });

  console.log("Reconciliation applied successfully.");
}

main()
  .catch((e) => {
    console.error("Reconciliation failed:", e);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
