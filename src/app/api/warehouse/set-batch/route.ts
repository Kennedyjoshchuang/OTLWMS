import { NextRequest, NextResponse } from "next/server";
import { getServerSession } from "next-auth";
import { authOptions } from "@/lib/auth";
import { prisma } from "@/lib/prisma";
import { Prisma } from "@prisma/client";
import { hasWriteAccess } from "@/lib/utils";

/**
 * POST /api/warehouse/set-batch
 * Body: { productId, palletPositionId, oldBatch: string | null, newBatch: string }
 *
 * Sets/corrects the batch number of ONE product at ONE rack position (all stock records of that
 * product at that position that currently have `oldBatch`).
 *
 * To keep every report consistent (analytics groups stock + movement history by
 * product + position + batch), the same change is applied in one transaction to:
 *   - StockLedger rows        (product, position, oldBatch)
 *   - StockMovement history   (product, position, oldBatch)
 *   - DOPickingItem lines     that point at those stock rows
 * Quantities are never changed. An audit movement ("batch_update", qty 0) is recorded.
 */
export async function POST(req: NextRequest) {
  try {
    const session = await getServerSession(authOptions);
    if (!session) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    if (!hasWriteAccess(session.user as any, "/dashboard/warehouse")) {
      return NextResponse.json({ error: "You do not have permission to edit the warehouse." }, { status: 403 });
    }

    const body = await req.json().catch(() => ({}));
    const productId = typeof body.productId === "string" ? body.productId : "";
    const palletPositionId = typeof body.palletPositionId === "string" ? body.palletPositionId : "";
    const oldBatchRaw = typeof body.oldBatch === "string" ? body.oldBatch.trim() : "";
    const oldBatch = oldBatchRaw === "" ? null : oldBatchRaw;
    const newBatch = typeof body.newBatch === "string" ? body.newBatch.trim() : "";

    if (!productId || !palletPositionId) {
      return NextResponse.json({ error: "productId and palletPositionId are required." }, { status: 400 });
    }
    if (!newBatch) {
      return NextResponse.json({ error: "Batch number is required." }, { status: 400 });
    }
    if (newBatch.length > 50) {
      return NextResponse.json({ error: "Batch number is too long (max 50 characters)." }, { status: 400 });
    }
    if (oldBatch !== null && oldBatch === newBatch) {
      return NextResponse.json({ error: "The batch number is unchanged." }, { status: 400 });
    }

    // Records that currently have the old batch (null and "" both count as "no batch")
    const batchWhere = (field: "batchNumber") =>
      oldBatch === null
        ? { OR: [{ [field]: null }, { [field]: "" }] }
        : { [field]: oldBatch };

    const userId = (session.user as any)?.id || null;

    const result = await prisma.$transaction(
      async (tx) => {
        // Lock the affected stock rows so a pick / move cannot run at the same time
        await tx.$queryRaw(
          oldBatch === null
            ? Prisma.sql`SELECT id FROM "StockLedger" WHERE "productId" = ${productId} AND "palletPositionId" = ${palletPositionId} AND ("batchNumber" IS NULL OR "batchNumber" = '') FOR UPDATE`
            : Prisma.sql`SELECT id FROM "StockLedger" WHERE "productId" = ${productId} AND "palletPositionId" = ${palletPositionId} AND "batchNumber" = ${oldBatch} FOR UPDATE`
        );

        const ledgers = await tx.stockLedger.findMany({
          where: { productId, palletPositionId, ...batchWhere("batchNumber") },
          select: { id: true, quantity: true },
        });
        if (ledgers.length === 0) {
          throw new Error("NOT_FOUND");
        }
        const ledgerIds = ledgers.map((l) => l.id);
        const totalQty = ledgers.reduce((s, l) => s + l.quantity, 0);

        const stock = await tx.stockLedger.updateMany({
          where: { id: { in: ledgerIds } },
          data: { batchNumber: newBatch },
        });

        const movements = await tx.stockMovement.updateMany({
          where: { productId, palletPositionId, ...batchWhere("batchNumber") },
          data: { batchNumber: newBatch },
        });

        const picking = await tx.dOPickingItem.updateMany({
          where: { stockLedgerId: { in: ledgerIds } },
          data: { batchNumber: newBatch },
        });

        // Audit trail (ignored by analytics: only inbound/outbound/adjustment are counted)
        await tx.stockMovement.create({
          data: {
            productId,
            palletPositionId,
            movementType: "batch_update",
            quantity: 0,
            quantityBefore: totalQty,
            quantityAfter: totalQty,
            batchNumber: newBatch,
            referenceType: "batch_update",
            notes: `Batch changed from ${oldBatch ?? "(none)"} to ${newBatch}`,
            performedById: userId,
          },
        });

        return {
          stockRecords: stock.count,
          movementRecords: movements.count,
          pickingLines: picking.count,
          totalQty,
        };
      },
      { maxWait: 10000, timeout: 30000 }
    );

    return NextResponse.json({ success: true, batchNumber: newBatch, ...result });
  } catch (error: any) {
    if (error?.message === "NOT_FOUND") {
      return NextResponse.json(
        { error: "No stock found for this product/position with that batch. Refresh the page and try again." },
        { status: 404 }
      );
    }
    console.error("POST /api/warehouse/set-batch error:", error);
    return NextResponse.json({ error: error.message || "Internal server error" }, { status: 500 });
  }
}
